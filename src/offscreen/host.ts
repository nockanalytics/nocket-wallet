/**
 * Chrome MV3 Offscreen Verifier & Wallet RPC Host (`TC-03`, `TC-04`, `SEC-02`, `SEC-04`,
 * `SEC-05`, `SEC-08`, `SEC-10`, `SEC-14`).
 *
 * Thin, injectable I/O and lifecycle sequencer over vendored `nocket-web@3cad86c`:
 * - Zero domain reduction rules here — all note validation, snapshot pinning, tamper
 *   classification, and error mapping are delegated to `src/transport/molds.ts`.
 * - Serializes `configure()` and `resetLocalState()` behind a single async mutex.
 * - Preserves `walletRpcClient` (and SW-owned `sessionSalt`) across identical configs
 *   and across verifier-only resets/reconfigurations.
 */

import type {
  BroadcastResult,
  QuorumNotesResult,
  SyncSnapshot,
  TxAcceptedResult,
} from "../kernel/transport";
import {
  BATCH_SNAPSHOT_RETRY_BACKOFF_MS,
  buildWalletRpcPrivacyConfig,
  computeBatchFetchTimeoutMs,
  computeVerifierIdentityKey,
  computeWalletRpcIdentityKey,
  DEFAULT_BALANCE_PAGE_LIMIT,
  DEFAULT_LEADER_READY_TIMEOUT_MS,
  DEFAULT_RESET_COMPLETION_TIMEOUT_MS,
  DEFAULT_WALLET_RPC_TIMEOUT_MS,
  MAX_BATCH_SNAPSHOT_RETRIES,
  type LockKind,
} from "../transport/config";
import {
  createIdleSyncSnapshot,
  extractRawTxIdBase58,
  mapBroadcastToResult,
  mapClientStatusToSyncSnapshot,
  mapTxAcceptedToResult,
  mapWalletRpcErrorToQuorumResult,
  moldWalletNotesForFirstName,
  reduceAtomicBatchSnapshot,
  shuffleWithCrypto,
  validateAndPrepareFetchFirstNames,
  type NocketClientStatusLike,
  type NocketKernelLimitsLike,
  type PerFirstNameHydratedResult,
  type WalletRpcBalanceResultLike,
  type WalletRpcBroadcastResultLike,
  type WalletRpcTxAcceptedResultLike,
} from "../transport/molds";
import {
  decodeStrictBase64,
  MAX_CHECKPOINT_BYTES,
  MAX_RAW_TX_BYTES,
  moldOffscreenRequest,
  ProtocolMoldError,
  serializeQuorumNotesResult,
  serializeSyncSnapshot,
  SESSION_SALT_BYTES,
  type OffscreenResponse,
  type SerializedTransportConfig,
} from "../transport/protocol";

export interface NocketClientLike {
  start(): void;
  syncNow(): void;
  reset(): void;
  setWatchlist(firstNames: readonly string[]): void;
  getStatus(): NocketClientStatusLike;
  subscribe(listener: (status: NocketClientStatusLike) => void): () => void;
  destroy(): void;
}

export interface WalletRpcClientLike {
  fetchBalanceByFirstName(
    firstNameB58: string,
    options?: { readonly pageLimit?: number; readonly signal?: AbortSignal }
  ): Promise<WalletRpcBalanceResultLike>;
  broadcastTransaction(
    txIdB58: string,
    rawTxProtoBytes: Uint8Array,
    options?: { readonly signal?: AbortSignal }
  ): Promise<WalletRpcBroadcastResultLike>;
  checkTransactionAccepted(
    txIdB58: string,
    options?: { readonly signal?: AbortSignal }
  ): Promise<WalletRpcTxAcceptedResultLike>;
}

export interface CreateNocketClientOptions {
  readonly workerUrl: string;
  readonly mirrorOrigin: string;
  readonly poll: { readonly kind: "interval"; readonly ms: number };
  readonly checkpoint: Uint8Array | null;
  readonly filters: {
    readonly filterMirrorOrigin: string;
    readonly rpcOrigins: readonly string[];
    readonly requiredK: number;
    readonly expectedFirstHeight: bigint | null;
    readonly watchlist: readonly string[];
  };
}

export interface CreateWalletRpcClientOptions {
  readonly config: {
    readonly rpcOrigins: readonly string[];
    readonly requiredK: number;
    readonly rpcTimeoutMs: number;
    readonly privacy:
      | { readonly mode: "off" }
      | {
          readonly mode: "static_pool";
          readonly decoys: number;
          readonly jitterMs: number;
          readonly decoyPool: readonly string[];
        };
  };
  readonly sessionSalt: Uint8Array;
}

export interface OffscreenVerifierHostDeps {
  readonly limits: NocketKernelLimitsLike;
  readonly workerUrl: string;
  readonly createNocketClient: (options: CreateNocketClientOptions) => NocketClientLike;
  readonly createWalletRpcClient: (options: CreateWalletRpcClientOptions) => WalletRpcClientLike;
  readonly onSnapshot?: (snapshot: SyncSnapshot) => void;
  readonly cryptoImpl?: Pick<Crypto, "getRandomValues">;
  readonly sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly leaderReadyTimeoutMs?: number;
  readonly resetCompletionTimeoutMs?: number;
  readonly walletRpcTimeoutMs?: number;
}

function defaultAbortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error("aborted"));
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      globalThis.clearTimeout(timer);
      reject(new Error("aborted"));
    };
    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function isLeaderSettledStatus(status: NocketClientStatusLike): boolean {
  return (
    status.role === "leader" &&
    (status.filterStatus !== null ||
      status.state === "error" ||
      status.state === "tamper_detected")
  );
}

function isPostResetCleanStatus(status: NocketClientStatusLike): boolean {
  return (
    status.state === "idle" &&
    status.tip === null &&
    status.error === null &&
    (status.filterStatus === null ||
      (status.filterStatus.state === "idle" && status.filterStatus.watchlist.length === 0))
  );
}

function composeBatchAbortSignal(
  epochSignal: AbortSignal,
  timeoutMs: number
): { readonly signal: AbortSignal; readonly cleanup: () => void } {
  const controller = new AbortController();
  const onEpochAbort = (): void => {
    controller.abort("reconfigured");
  };
  if (epochSignal.aborted) {
    controller.abort("reconfigured");
  } else {
    epochSignal.addEventListener("abort", onEpochAbort, { once: true });
  }
  const timer = !controller.signal.aborted
    ? globalThis.setTimeout(() => {
        controller.abort("timeout");
      }, timeoutMs)
    : null;
  return {
    signal: controller.signal,
    cleanup(): void {
      if (timer !== null) {
        globalThis.clearTimeout(timer);
      }
      epochSignal.removeEventListener("abort", onEpochAbort);
    },
  };
}

function errResponse(code: string, detail: string): OffscreenResponse {
  return Object.freeze({ ok: false, error: Object.freeze({ code, detail }) });
}

export class OffscreenVerifierHost {
  private readonly deps: OffscreenVerifierHostDeps;
  private readonly cryptoImpl: Pick<Crypto, "getRandomValues">;
  private readonly sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly leaderReadyTimeoutMs: number;
  private readonly resetCompletionTimeoutMs: number;
  private readonly walletRpcTimeoutMs: number;

  private lifecycleChain: Promise<void> = Promise.resolve();
  private activeConfig: SerializedTransportConfig | null = null;
  private activeConfigRawKey: string | null = null;
  private walletRpcIdentityKey: string | null = null;
  private verifierIdentityKey: string | null = null;
  private lockKindByFirstName: ReadonlyMap<string, LockKind> = new Map<string, LockKind>();
  private activeWatchlist: readonly string[] = Object.freeze([]);

  private nocketClient: NocketClientLike | null = null;
  private unsubscribeNocket: (() => void) | null = null;
  private walletRpcClient: WalletRpcClientLike | null = null;
  private leaderReadyPromise: Promise<NocketClientStatusLike> = Promise.resolve({
    state: "idle",
    role: "follower",
    checkpoint: null,
    tip: null,
    error: null,
    filterStatus: null,
  });
  private leaderReadyTimer: ReturnType<typeof setTimeout> | null = null;
  private settleLeaderWaiter: (() => void) | null = null;
  private resetTimer: ReturnType<typeof setTimeout> | null = null;
  private resetWaiter: ((status: NocketClientStatusLike) => void) | null = null;

  private configEpoch = 0;
  private epochAbortController = new AbortController();
  private latestSnapshot: SyncSnapshot = createIdleSyncSnapshot();
  private destroyed = false;

  constructor(deps: OffscreenVerifierHostDeps) {
    this.deps = deps;
    this.cryptoImpl = deps.cryptoImpl ?? globalThis.crypto;
    this.sleepImpl = deps.sleepImpl ?? defaultAbortableSleep;
    this.leaderReadyTimeoutMs = deps.leaderReadyTimeoutMs ?? DEFAULT_LEADER_READY_TIMEOUT_MS;
    this.resetCompletionTimeoutMs =
      deps.resetCompletionTimeoutMs ?? DEFAULT_RESET_COMPLETION_TIMEOUT_MS;
    this.walletRpcTimeoutMs = deps.walletRpcTimeoutMs ?? DEFAULT_WALLET_RPC_TIMEOUT_MS;
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.lifecycleChain;
    let release!: () => void;
    this.lifecycleChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    return prev.then(fn).finally(() => {
      release();
    });
  }

  private bumpEpoch(): void {
    this.configEpoch += 1;
    this.epochAbortController.abort("reconfigured");
    this.epochAbortController = new AbortController();
  }

  private emitSnapshot(snapshot: SyncSnapshot): void {
    this.latestSnapshot = snapshot;
    if (this.deps.onSnapshot !== undefined) {
      try {
        this.deps.onSnapshot(snapshot);
      } catch {
        // Never allow subscriber exceptions to disrupt host status updates.
      }
    }
  }

  private teardownNocketClient(): void {
    if (this.leaderReadyTimer !== null) {
      globalThis.clearTimeout(this.leaderReadyTimer);
      this.leaderReadyTimer = null;
    }
    if (this.settleLeaderWaiter !== null) {
      const settle = this.settleLeaderWaiter;
      this.settleLeaderWaiter = null;
      settle();
    }
    if (this.resetTimer !== null) {
      globalThis.clearTimeout(this.resetTimer);
      this.resetTimer = null;
    }
    if (this.unsubscribeNocket !== null) {
      try {
        this.unsubscribeNocket();
      } catch {
        // Best-effort unsubscribe.
      }
      this.unsubscribeNocket = null;
    }
    if (this.nocketClient !== null) {
      try {
        this.nocketClient.destroy();
      } catch {
        // Best-effort teardown.
      }
      this.nocketClient = null;
    }
    this.resetWaiter = null;
  }

  private createConfiguredNocketClient(
    config: SerializedTransportConfig,
    watchlist: readonly string[]
  ): NocketClientLike {
    const checkpoint =
      config.checkpointB64 !== null
        ? decodeStrictBase64(config.checkpointB64, {
            allowEmpty: false,
            maxBytes: MAX_CHECKPOINT_BYTES,
          })
        : null;
    const expectedFirstHeight =
      config.expectedFirstHeight !== null ? BigInt(config.expectedFirstHeight) : null;

    return this.deps.createNocketClient({
      workerUrl: this.deps.workerUrl,
      mirrorOrigin: config.mirrorOrigin,
      poll: Object.freeze({ kind: "interval", ms: config.pollMs }),
      checkpoint,
      filters: Object.freeze({
        filterMirrorOrigin: config.mirrorOrigin,
        rpcOrigins: Object.freeze([...config.rpcOrigins]),
        requiredK: config.requiredK,
        expectedFirstHeight,
        watchlist: Object.freeze([...watchlist]),
      }),
    });
  }

  private activateNocketClient(client: NocketClientLike): Promise<NocketClientStatusLike> {
    this.teardownNocketClient();
    this.nocketClient = client;

    let resolveLeader!: (status: NocketClientStatusLike) => void;
    let leaderSettled = false;
    const readyPromise = new Promise<NocketClientStatusLike>((resolve) => {
      resolveLeader = resolve;
    });
    const finishLeader = (status: NocketClientStatusLike): void => {
      if (!leaderSettled) {
        leaderSettled = true;
        if (this.leaderReadyTimer !== null) {
          globalThis.clearTimeout(this.leaderReadyTimer);
          this.leaderReadyTimer = null;
        }
        this.settleLeaderWaiter = null;
        resolveLeader(status);
      }
    };
    this.settleLeaderWaiter = () => finishLeader(client.getStatus());
    this.leaderReadyTimer = globalThis.setTimeout(() => {
      finishLeader(client.getStatus());
    }, this.leaderReadyTimeoutMs);

    this.unsubscribeNocket = client.subscribe((rawStatus) => {
      const mapped = mapClientStatusToSyncSnapshot(rawStatus, this.deps.limits);
      this.emitSnapshot(mapped);
      if (!leaderSettled && isLeaderSettledStatus(rawStatus)) {
        finishLeader(rawStatus);
      }
      if (this.resetWaiter !== null && isPostResetCleanStatus(rawStatus)) {
        const cb = this.resetWaiter;
        this.resetWaiter = null;
        cb(rawStatus);
      }
    });

    client.start();
    this.leaderReadyPromise = readyPromise;
    return readyPromise;
  }

  private startNocketClient(
    config: SerializedTransportConfig,
    watchlist: readonly string[]
  ): Promise<NocketClientStatusLike> {
    const client = this.createConfiguredNocketClient(config, watchlist);
    return this.activateNocketClient(client);
  }

  private async reconcileWatchlistAfterLeaderReady(
    leaderStatus: NocketClientStatusLike,
    desiredWatchlist: readonly string[]
  ): Promise<void> {
    if (
      this.nocketClient !== null &&
      leaderStatus.filterStatus !== null &&
      !arraysEqual(leaderStatus.filterStatus.watchlist, desiredWatchlist)
    ) {
      this.nocketClient.setWatchlist(desiredWatchlist);
    }
  }

  /**
   * Configure or update the offscreen verifier and wallet RPC clients (`TC-04`, `SEC-02`, `SEC-05`).
   */
  configure(config: SerializedTransportConfig): Promise<SyncSnapshot> {
    return this.runSerialized(async () => {
      if (this.destroyed) {
        throw new ProtocolMoldError("host_destroyed", "offscreen verifier host has been destroyed");
      }

      const rawKey = JSON.stringify(config);
      if (this.activeConfigRawKey === rawKey && this.walletRpcClient !== null && this.nocketClient !== null) {
        return this.latestSnapshot;
      }

      const nextWalletRpcKey = computeWalletRpcIdentityKey({
        networkId: config.networkId,
        rpcOrigins: config.rpcOrigins,
        requiredK: config.requiredK,
        decoyCount: config.decoyCount,
        sessionSaltB64: config.sessionSaltB64,
      });
      const nextVerifierKey = computeVerifierIdentityKey({
        networkId: config.networkId,
        mirrorOrigin: config.mirrorOrigin,
        rpcOrigins: config.rpcOrigins,
        requiredK: config.requiredK,
        expectedFirstHeight: config.expectedFirstHeight,
        checkpointB64: config.checkpointB64,
        pollMs: config.pollMs,
      });

      const nextLockKinds = new Map<string, LockKind>(config.lockKinds);
      const nextWatchlist = Object.freeze([...config.watchlist]);

      const walletRpcChanged =
        this.walletRpcClient === null || this.walletRpcIdentityKey !== nextWalletRpcKey;
      const verifierChanged =
        this.nocketClient === null || this.verifierIdentityKey !== nextVerifierKey;

      // Construct ALL replacement clients BEFORE tearing down or mutating any host state so
      // invalid origins/checkpoints fail atomically while preserving the working verifier.
      let nextWalletRpcClient = this.walletRpcClient;
      if (walletRpcChanged) {
        const saltBytes = decodeStrictBase64(config.sessionSaltB64, {
          allowEmpty: false,
          maxBytes: SESSION_SALT_BYTES,
        });
        nextWalletRpcClient = this.deps.createWalletRpcClient({
          config: Object.freeze({
            rpcOrigins: Object.freeze([...config.rpcOrigins]),
            requiredK: config.requiredK,
            rpcTimeoutMs: this.walletRpcTimeoutMs,
            privacy: buildWalletRpcPrivacyConfig(config.decoyCount),
          }),
          sessionSalt: saltBytes,
        });
      }

      let nextNocketClient: NocketClientLike | null = null;
      if (verifierChanged) {
        nextNocketClient = this.createConfiguredNocketClient(config, nextWatchlist);
      }

      // Abort in-flight balance batches whenever RPC identity or lockKinds change.
      if (walletRpcChanged || !mapsEqual(this.lockKindByFirstName, nextLockKinds)) {
        this.bumpEpoch();
      }

      this.walletRpcClient = nextWalletRpcClient;
      this.walletRpcIdentityKey = nextWalletRpcKey;
      this.lockKindByFirstName = nextLockKinds;
      this.activeWatchlist = nextWatchlist;
      this.activeConfig = config;
      this.activeConfigRawKey = rawKey;

      if (nextNocketClient !== null) {
        this.verifierIdentityKey = nextVerifierKey;
        const leaderStatus = await this.activateNocketClient(nextNocketClient);
        await this.reconcileWatchlistAfterLeaderReady(leaderStatus, nextWatchlist);
      } else {
        const leaderStatus = await this.leaderReadyPromise;
        await this.reconcileWatchlistAfterLeaderReady(leaderStatus, nextWatchlist);
      }

      return this.latestSnapshot;
    });
  }

  getSnapshot(): SyncSnapshot {
    return this.latestSnapshot;
  }

  syncNow(): Promise<void> {
    return this.runSerialized(async () => {
      if (this.destroyed) {
        throw new ProtocolMoldError("host_destroyed", "offscreen verifier host has been destroyed");
      }
      if (this.nocketClient === null) {
        throw new ProtocolMoldError("not_configured", "offscreen host is not configured");
      }
      await this.leaderReadyPromise;
      if (this.destroyed || this.nocketClient === null) {
        throw new ProtocolMoldError("host_destroyed", "offscreen verifier host has been destroyed");
      }
      this.nocketClient.syncNow();
    });
  }

  setWatchlist(firstNames: readonly string[]): Promise<void> {
    return this.runSerialized(async () => {
      if (this.destroyed) {
        throw new ProtocolMoldError("host_destroyed", "offscreen verifier host has been destroyed");
      }
      if (this.nocketClient === null || this.activeConfig === null) {
        throw new ProtocolMoldError("not_configured", "offscreen host is not configured");
      }
      const frozen = Object.freeze([...firstNames]);
      await this.leaderReadyPromise;
      if (this.destroyed || this.nocketClient === null || this.activeConfig === null) {
        throw new ProtocolMoldError("host_destroyed", "offscreen verifier host has been destroyed");
      }
      this.activeWatchlist = frozen;
      this.activeConfig = Object.freeze({ ...this.activeConfig, watchlist: frozen });
      this.activeConfigRawKey = JSON.stringify(this.activeConfig);
      this.nocketClient.setWatchlist(frozen);
    });
  }

  setLockKinds(lockKinds: readonly (readonly [string, LockKind])[]): Promise<void> {
    return this.runSerialized(async () => {
      if (this.destroyed) {
        throw new ProtocolMoldError("host_destroyed", "offscreen verifier host has been destroyed");
      }
      if (this.activeConfig === null) {
        throw new ProtocolMoldError("not_configured", "offscreen host is not configured");
      }
      const nextMap = new Map<string, LockKind>(lockKinds);
      if (!mapsEqual(this.lockKindByFirstName, nextMap)) {
        this.bumpEpoch();
      }
      this.lockKindByFirstName = nextMap;
      this.activeConfig = Object.freeze({
        ...this.activeConfig,
        lockKinds: Object.freeze(lockKinds.map(([k, v]) => Object.freeze([k, v] as const))),
      });
      this.activeConfigRawKey = JSON.stringify(this.activeConfig);
    });
  }

  /**
   * Serialized OPFS/tamper reset awaiting clean post-reset status then restarting `nocketClient`
   * with active config + watchlist while preserving `walletRpcClient` & `sessionSalt` (`SEC-04`).
   */
  resetLocalState(): Promise<SyncSnapshot> {
    return this.runSerialized(async () => {
      if (this.nocketClient === null || this.activeConfig === null) {
        throw new ProtocolMoldError("not_configured", "offscreen host is not configured");
      }
      this.bumpEpoch();
      await this.leaderReadyPromise;

      const client = this.nocketClient;
      const waitClean = new Promise<void>((resolve) => {
        if (isPostResetCleanStatus(client.getStatus())) {
          resolve();
          return;
        }
        this.resetTimer = globalThis.setTimeout(() => {
          this.resetTimer = null;
          this.resetWaiter = null;
          resolve();
        }, this.resetCompletionTimeoutMs);
        this.resetWaiter = () => {
          if (this.resetTimer !== null) {
            globalThis.clearTimeout(this.resetTimer);
            this.resetTimer = null;
          }
          resolve();
        };
      });

      client.reset();
      await waitClean;

      // Recreate nocketClient cleanly so polling and filter scanning resume with active watchlist.
      const leaderStatus = await this.startNocketClient(this.activeConfig, this.activeWatchlist);
      await this.reconcileWatchlistAfterLeaderReady(leaderStatus, this.activeWatchlist);
      return this.latestSnapshot;
    });
  }

  /**
   * Fetch quorum notes atomically across all requested `firstNames` (`TC-03`, `SEC-08`, `SEC-10`).
   */
  async fetchQuorumNotesByFirstName(firstNames: readonly string[]): Promise<QuorumNotesResult> {
    const rpcClient = this.walletRpcClient;
    const config = this.activeConfig;
    const lockKinds = this.lockKindByFirstName;
    const startEpoch = this.configEpoch;
    const epochSignal = this.epochAbortController.signal;

    if (rpcClient === null || config === null) {
      throw new ProtocolMoldError("not_configured", "offscreen host is not configured");
    }

    const prepared = validateAndPrepareFetchFirstNames(firstNames, lockKinds);
    if (!prepared.ok) {
      return prepared.result;
    }

    const batchTimeoutMs = computeBatchFetchTimeoutMs(
      config.decoyCount,
      prepared.firstNames.length,
      this.walletRpcTimeoutMs
    );
    const guard = composeBatchAbortSignal(epochSignal, batchTimeoutMs);

    try {
      for (let attempt = 0; attempt <= MAX_BATCH_SNAPSHOT_RETRIES; attempt += 1) {
        if (guard.signal.aborted || this.configEpoch !== startEpoch) {
          return Object.freeze({ ok: false, code: "network_error", detail: "aborted" });
        }

        const shuffledOrder = shuffleWithCrypto(prepared.firstNames, this.cryptoImpl);
        const perFirstName: PerFirstNameHydratedResult[] = [];
        let batchFatal: Extract<QuorumNotesResult, { readonly ok: false }> | null = null;
        let sawHeightSkew = false;

        for (const fn of shuffledOrder) {
          if (guard.signal.aborted || this.configEpoch !== startEpoch) {
            return Object.freeze({ ok: false, code: "network_error", detail: "aborted" });
          }
          const rawRes = await rpcClient.fetchBalanceByFirstName(fn, {
            pageLimit: DEFAULT_BALANCE_PAGE_LIMIT,
            signal: guard.signal,
          });
          if (!rawRes.ok) {
            const mappedErr = mapWalletRpcErrorToQuorumResult(rawRes.error);
            if (mappedErr.code === "height_skew") {
              sawHeightSkew = true;
              break;
            }
            batchFatal = mappedErr;
            break;
          }
          const lockKind = lockKinds.get(fn);
          if (lockKind === undefined) {
            return Object.freeze({
              ok: false,
              code: "network_error",
              detail: "unclassified_lock_kind",
            });
          }
          const moldedNotes = moldWalletNotesForFirstName(rawRes.notes, fn, lockKind);
          if (!moldedNotes.ok) {
            batchFatal = moldedNotes.result;
            break;
          }
          perFirstName.push({
            firstName: fn,
            height: rawRes.height,
            blockId: rawRes.blockId,
            notes: moldedNotes.notes,
          });
        }

        if (batchFatal !== null) {
          return batchFatal;
        }

        let skewResult: Extract<QuorumNotesResult, { readonly ok: false }> | null = null;
        if (sawHeightSkew) {
          skewResult = Object.freeze({ ok: false, code: "height_skew", detail: "height_skew" });
        } else {
          const reduced = reduceAtomicBatchSnapshot(perFirstName);
          if (reduced.kind === "ok" || reduced.kind === "divergence") {
            return reduced.result;
          }
          skewResult = reduced.result;
        }

        if (attempt < MAX_BATCH_SNAPSHOT_RETRIES) {
          try {
            await this.sleepImpl(BATCH_SNAPSHOT_RETRY_BACKOFF_MS, guard.signal);
          } catch {
            return Object.freeze({ ok: false, code: "network_error", detail: "aborted" });
          }
          continue;
        }
        return skewResult;
      }

      throw new Error("unreachable");
    } finally {
      guard.cleanup();
    }
  }

  /**
   * Zero-retry transaction broadcast (`TC-02`, `SEC-03`, `SEC-08`).
   */
  async broadcastTransaction(rawTxProtoBytes: Uint8Array): Promise<BroadcastResult> {
    const rpcClient = this.walletRpcClient;
    const config = this.activeConfig;
    if (rpcClient === null || config === null) {
      throw new ProtocolMoldError("not_configured", "offscreen host is not configured");
    }
    const txIdB58 = extractRawTxIdBase58(rawTxProtoBytes);
    if (txIdB58 === null) {
      return Object.freeze({
        acceptedCount: 0,
        requiredK: config.requiredK,
        perUpstream: Object.freeze(
          config.rpcOrigins.map((origin) =>
            Object.freeze({ origin, ok: false as const, error: "invalid_raw_tx" })
          )
        ),
      });
    }
    const rawRes = await rpcClient.broadcastTransaction(txIdB58, rawTxProtoBytes);
    return mapBroadcastToResult(rawRes, config.rpcOrigins, config.requiredK);
  }

  async checkTransactionAccepted(txId: string): Promise<TxAcceptedResult> {
    const rpcClient = this.walletRpcClient;
    if (rpcClient === null) {
      throw new ProtocolMoldError("not_configured", "offscreen host is not configured");
    }
    const rawRes = await rpcClient.checkTransactionAccepted(txId);
    return mapTxAcceptedToResult(rawRes);
  }

  /**
   * Dispatch a raw wire request message and return a closed JSON-safe `OffscreenResponse`.
   */
  async handleMessage(raw: unknown): Promise<OffscreenResponse> {
    let req;
    try {
      req = moldOffscreenRequest(raw);
    } catch (err) {
      if (err instanceof ProtocolMoldError) {
        return errResponse(err.code, err.message);
      }
      return errResponse("invalid_protocol_message", "invalid offscreen request");
    }

    try {
      switch (req.type) {
        case "configure": {
          const snapshot = await this.configure(req.config);
          return Object.freeze({ ok: true, snapshot: serializeSyncSnapshot(snapshot) });
        }
        case "get_snapshot": {
          if (this.activeConfig === null) {
            return errResponse("not_configured", "offscreen host is not configured");
          }
          return Object.freeze({ ok: true, snapshot: serializeSyncSnapshot(this.getSnapshot()) });
        }
        case "sync_now": {
          await this.syncNow();
          return Object.freeze({ ok: true });
        }
        case "set_watchlist": {
          await this.setWatchlist(req.firstNames);
          return Object.freeze({ ok: true });
        }
        case "set_lock_kinds": {
          await this.setLockKinds(req.lockKinds);
          return Object.freeze({ ok: true });
        }
        case "fetch_quorum_notes": {
          const result = await this.fetchQuorumNotesByFirstName(req.firstNames);
          return Object.freeze({ ok: true, result: serializeQuorumNotesResult(result) });
        }
        case "broadcast_tx": {
          const rawBytes = decodeStrictBase64(req.rawTxProtoB64, {
            allowEmpty: false,
            maxBytes: MAX_RAW_TX_BYTES,
          });
          const result = await this.broadcastTransaction(rawBytes);
          return Object.freeze({ ok: true, result });
        }
        case "check_tx_accepted": {
          const result = await this.checkTransactionAccepted(req.txId);
          return Object.freeze({ ok: true, result });
        }
        case "reset_local_state": {
          const snapshot = await this.resetLocalState();
          return Object.freeze({ ok: true, snapshot: serializeSyncSnapshot(snapshot) });
        }
      }
    } catch (err) {
      if (err instanceof ProtocolMoldError) {
        return errResponse(err.code, err.message);
      }
      // Never echo raw unknown error messages that could contain PII; preserve safe vane codes if present.
      const code =
        typeof err === "object" &&
        err !== null &&
        "code" in err &&
        typeof (err as { readonly code?: unknown }).code === "string"
          ? ((err as { readonly code: string }).code || "offscreen_host_error")
          : "offscreen_host_error";
      return errResponse(code, code);
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.bumpEpoch();
    this.teardownNocketClient();
    this.walletRpcClient = null;
    this.activeConfig = null;
    this.activeConfigRawKey = null;
    this.walletRpcIdentityKey = null;
    this.verifierIdentityKey = null;
  }
}

function mapsEqual(a: ReadonlyMap<string, LockKind>, b: ReadonlyMap<string, LockKind>): boolean {
  if (a.size !== b.size) {
    return false;
  }
  for (const [k, v] of a.entries()) {
    if (b.get(k) !== v) {
      return false;
    }
  }
  return true;
}
