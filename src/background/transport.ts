/**
 * Chrome MV3 Background Service Worker `PrivateChainTransport` implementation
 * (`SEC-01`, `SEC-05`, `SEC-08`, `SEC-10`, `SEC-13`, `TC-07`, `TC-08`).
 *
 * - Owns the per-browser-session 32-byte `sessionSalt` in memory-only
 *   `chrome.storage.session` (`TRUSTED_CONTEXTS`), serialized against concurrent
 *   cold-SW races (`SEC-13`).
 * - Enforces strict Offscreen Document sender auth on incoming `sync_snapshot` pushes.
 * - Maintains `cachedSyncSnapshot` as a single-owner peek updated strictly from molded
 *   offscreen events & responses; fails closed before `configure()`.
 * - Preserves strict zero-retry indeterminate broadcast safety (`SEC-08`).
 */

import type { WalletSettings } from "../kernel/settings";
import type {
  BroadcastResult,
  PrivateChainTransport,
  QuorumNotesResult,
  SyncSnapshot,
  TxAcceptedResult,
} from "../kernel/transport";
import {
  buildTransportConfigFromSettings,
  computeBatchFetchTimeoutMs,
  DEFAULT_CONTROL_RPC_TIMEOUT_MS,
  isDefinitiveZeroAcceptBroadcast,
  PRE_DISPATCH_BROADCAST_REJECTION_CODES,
  SW_RPC_TIMEOUT_OVERHEAD_MS,
  type BuiltTransportConfig,
  type LockKind,
} from "../transport/config";
import { createIdleSyncSnapshot } from "../transport/molds";
import {
  BroadcastIndeterminateError,
  decodeStrictBase64,
  encodeStrictBase64,
  MAX_CHECKPOINT_BYTES,
  MAX_RAW_TX_BYTES,
  moldAckResponse,
  moldBroadcastResponse,
  moldOffscreenSyncEvent,
  moldQuorumNotesResponse,
  moldSnapshotResponse,
  moldTxAcceptedResponse,
  OFFSCREEN_CHANNEL_TAG,
  ProtocolMoldError,
  RpcTimeoutError,
  serializeLockKinds,
  SESSION_SALT_BYTES,
  withRpcTimeout,
  type OffscreenRequest,
  type SerializedTransportConfig,
} from "../transport/protocol";
import { isAuthorizedOffscreenSender } from "../transport/sender-auth";
import { OffscreenDocumentManager } from "./offscreen-manager";

export { isAuthorizedOffscreenSender };

export const SESSION_SALT_STORAGE_KEY = "nocket_wallet_decoy_session_salt_v1";

export interface SessionSaltStorageLike {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  setAccessLevel?: (options: { readonly accessLevel: "TRUSTED_CONTEXTS" }) => Promise<void>;
}

export interface ChromeRuntimeBridgeLike {
  readonly extensionId: string;
  readonly sendMessage: (message: OffscreenRequest) => Promise<unknown>;
  readonly addMessageListener: (
    listener: (message: unknown, sender: chrome.runtime.MessageSender) => void
  ) => () => void;
}

export interface ConfigureTransportOptions {
  readonly lockKinds?: ReadonlyMap<string, LockKind>;
  readonly watchlist?: readonly string[];
  readonly checkpointBytes?: Uint8Array | null;
  readonly pollMs?: number;
  readonly expectedFirstHeight?: bigint | null;
}

export interface NocketPrivateChainTransport extends PrivateChainTransport {
  configure(settings: WalletSettings, options?: ConfigureTransportOptions): Promise<SyncSnapshot>;
  setFirstNameLockKinds(lockKinds: ReadonlyMap<string, LockKind>): Promise<void>;
  refreshSyncSnapshot(): Promise<SyncSnapshot>;
  syncNow(): Promise<void>;
  destroy(): void;
}

export interface CreateOffscreenTransportOptions {
  readonly offscreenManager?: OffscreenDocumentManager;
  readonly runtimeBridge?: ChromeRuntimeBridgeLike;
  readonly sessionStorage?: SessionSaltStorageLike;
  readonly cryptoImpl?: Pick<Crypto, "getRandomValues">;
  readonly controlRpcTimeoutMs?: number;
}

function createDefaultRuntimeBridge(): ChromeRuntimeBridgeLike {
  return {
    extensionId: chrome.runtime.id,
    sendMessage: (message) => chrome.runtime.sendMessage(message),
    addMessageListener: (listener) => {
      const wrapped = (
        message: unknown,
        sender: chrome.runtime.MessageSender
      ): boolean => {
        listener(message, sender);
        return false;
      };
      chrome.runtime.onMessage.addListener(wrapped);
      return () => {
        chrome.runtime.onMessage.removeListener(wrapped);
      };
    },
  };
}

function createDefaultSessionStorage(): SessionSaltStorageLike {
  return {
    get: (key) => chrome.storage.session.get(key),
    set: (items) => chrome.storage.session.set(items),
    setAccessLevel:
      typeof chrome.storage.session.setAccessLevel === "function"
        ? (opts) =>
            chrome.storage.session.setAccessLevel({
              accessLevel: opts.accessLevel as chrome.storage.AccessLevel,
            })
        : undefined,
  };
}

export function createOffscreenPrivateChainTransport(
  options: CreateOffscreenTransportOptions = {}
): NocketPrivateChainTransport {
  const offscreenManager = options.offscreenManager ?? new OffscreenDocumentManager();
  const runtimeBridge = options.runtimeBridge ?? createDefaultRuntimeBridge();
  const sessionStorage = options.sessionStorage ?? createDefaultSessionStorage();
  const cryptoImpl = options.cryptoImpl ?? globalThis.crypto;
  const controlRpcTimeoutMs = options.controlRpcTimeoutMs ?? DEFAULT_CONTROL_RPC_TIMEOUT_MS;

  const offscreenUrl = offscreenManager.getOffscreenUrl();
  const subscribers = new Set<(snapshot: SyncSnapshot) => void>();

  let cachedSnapshot: SyncSnapshot = createIdleSyncSnapshot();
  let configuredSettings: BuiltTransportConfig | null = null;
  let configuredCheckpointB64: string | null = null;
  let configuredLockKinds: readonly (readonly [string, LockKind])[] = Object.freeze([]);
  let configuredWatchlist: readonly string[] = Object.freeze([]);
  let sessionSaltB64: string | null = null;
  let sessionSaltPromise: Promise<string> | null = null;
  let destroyed = false;
  let mutationQueue: Promise<void> = Promise.resolve();

  function runSerializedMutation<T>(fn: () => Promise<T>): Promise<T> {
    const next = mutationQueue.then(fn, fn);
    mutationQueue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  function updateCachedSnapshot(next: SyncSnapshot): void {
    cachedSnapshot = next;
    for (const cb of subscribers) {
      try {
        cb(next);
      } catch {
        // Never allow subscriber exceptions to break snapshot fanout.
      }
    }
  }

  const removeListener = runtimeBridge.addMessageListener((message, sender) => {
    if (destroyed) {
      return;
    }
    if (!isAuthorizedOffscreenSender(sender, runtimeBridge.extensionId, offscreenUrl)) {
      return;
    }
    try {
      const snapshot = moldOffscreenSyncEvent(message);
      if (snapshot !== null) {
        updateCachedSnapshot(snapshot);
      }
    } catch {
      // Ignore malformed push events fail-closed.
    }
  });

  /**
   * Serialized per-browser-session 32-byte `sessionSalt` loader/generator (`SEC-05`, `SEC-13`).
   */
  function getOrCreateSessionSalt(): Promise<string> {
    if (sessionSaltB64 !== null) {
      return Promise.resolve(sessionSaltB64);
    }
    if (sessionSaltPromise !== null) {
      return sessionSaltPromise;
    }
    const task = (async (): Promise<string> => {
      if (sessionStorage.setAccessLevel !== undefined) {
        try {
          await sessionStorage.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
        } catch {
          // Best-effort access level tightening in environments supporting it.
        }
      }
      const stored = await sessionStorage.get(SESSION_SALT_STORAGE_KEY);
      const raw = stored[SESSION_SALT_STORAGE_KEY];
      if (typeof raw === "string") {
        try {
          const bytes = decodeStrictBase64(raw, {
            allowEmpty: false,
            maxBytes: SESSION_SALT_BYTES,
          });
          if (bytes.byteLength === SESSION_SALT_BYTES) {
            sessionSaltB64 = raw;
            return raw;
          }
        } catch {
          // Fall through to generate a fresh valid 32-byte session salt.
        }
      }
      const fresh = new Uint8Array(SESSION_SALT_BYTES);
      cryptoImpl.getRandomValues(fresh);
      const encoded = encodeStrictBase64(fresh);
      await sessionStorage.set({ [SESSION_SALT_STORAGE_KEY]: encoded });
      sessionSaltB64 = encoded;
      return encoded;
    })();
    sessionSaltPromise = task;
    return task.finally(() => {
      if (sessionSaltPromise === task) {
        sessionSaltPromise = null;
      }
    });
  }

  function buildSerializedConfig(
    settings: BuiltTransportConfig,
    checkpointB64: string | null,
    lockKinds: readonly (readonly [string, LockKind])[],
    watchlist: readonly string[],
    saltB64: string
  ): SerializedTransportConfig {
    return Object.freeze({
      networkId: settings.networkId,
      mirrorOrigin: settings.mirrorOrigin,
      rpcOrigins: settings.rpcOrigins,
      requiredK: settings.requiredK,
      decoyCount: settings.decoyCount,
      expectedFirstHeight:
        settings.expectedFirstHeight === null ? null : settings.expectedFirstHeight.toString(),
      checkpointB64,
      pollMs: settings.pollMs,
      sessionSaltB64: saltB64,
      lockKinds,
      watchlist,
    });
  }

  function buildActiveSerializedConfig(saltB64: string): SerializedTransportConfig {
    if (configuredSettings === null) {
      throw new ProtocolMoldError("transport_not_configured", "transport_not_configured");
    }
    return buildSerializedConfig(
      configuredSettings,
      configuredCheckpointB64,
      configuredLockKinds,
      configuredWatchlist,
      saltB64
    );
  }

  async function sendConfigureToOffscreen(config: SerializedTransportConfig): Promise<SyncSnapshot> {
    const req: OffscreenRequest = Object.freeze({
      channel: OFFSCREEN_CHANNEL_TAG,
      type: "configure",
      config,
    });
    const raw = await withRpcTimeout(
      runtimeBridge.sendMessage(req),
      controlRpcTimeoutMs,
      "offscreen_rpc_timeout"
    );
    const molded = moldSnapshotResponse(raw);
    if (!molded.ok) {
      throw new ProtocolMoldError(molded.error.code, molded.error.detail);
    }
    updateCachedSnapshot(molded.snapshot);
    return molded.snapshot;
  }

  async function ensureReadyAndConfigured(
    overrideConfig?: (saltB64: string) => SerializedTransportConfig
  ): Promise<string> {
    if (destroyed) {
      throw new ProtocolMoldError("transport_destroyed", "transport_destroyed");
    }
    if (configuredSettings === null) {
      throw new ProtocolMoldError("transport_not_configured", "transport_not_configured");
    }
    const saltB64 = await getOrCreateSessionSalt();
    const newlyCreated = await offscreenManager.ensureDocument();
    if (newlyCreated) {
      const cfg = overrideConfig ? overrideConfig(saltB64) : buildActiveSerializedConfig(saltB64);
      await sendConfigureToOffscreen(cfg);
    }
    return saltB64;
  }

  function configure(
    settings: WalletSettings,
    cfgOptions: ConfigureTransportOptions = {}
  ): Promise<SyncSnapshot> {
    return runSerializedMutation(async () => {
      if (destroyed) {
        throw new ProtocolMoldError("transport_destroyed", "transport_destroyed");
      }
      const built = buildTransportConfigFromSettings(settings, {
        pollMs: cfgOptions.pollMs,
        expectedFirstHeight: cfgOptions.expectedFirstHeight,
      });
      if (!built.ok) {
        throw new ProtocolMoldError(built.code, built.detail);
      }

      let nextCheckpointB64: string | null = configuredCheckpointB64;
      if (cfgOptions.checkpointBytes !== undefined) {
        if (cfgOptions.checkpointBytes === null) {
          nextCheckpointB64 = null;
        } else {
          if (
            !(cfgOptions.checkpointBytes instanceof Uint8Array) ||
            cfgOptions.checkpointBytes.byteLength === 0 ||
            cfgOptions.checkpointBytes.byteLength > MAX_CHECKPOINT_BYTES
          ) {
            throw new ProtocolMoldError("invalid_checkpoint", "checkpointBytes out of bounds");
          }
          nextCheckpointB64 = encodeStrictBase64(cfgOptions.checkpointBytes);
        }
      }

      const nextLockKinds: readonly (readonly [string, LockKind])[] =
        cfgOptions.lockKinds !== undefined
          ? serializeLockKinds(cfgOptions.lockKinds)
          : configuredLockKinds;
      const nextWatchlist: readonly string[] =
        cfgOptions.watchlist !== undefined
          ? Object.freeze([...cfgOptions.watchlist])
          : configuredWatchlist;

      const saltB64 = await getOrCreateSessionSalt();
      await offscreenManager.ensureDocument();
      const candidateConfig = buildSerializedConfig(
        built.config,
        nextCheckpointB64,
        nextLockKinds,
        nextWatchlist,
        saltB64
      );
      const snapshot = await sendConfigureToOffscreen(candidateConfig);

      // Commit live state ONLY after offscreen acknowledges candidateConfig (zero rollback race).
      configuredSettings = built.config;
      configuredCheckpointB64 = nextCheckpointB64;
      configuredLockKinds = nextLockKinds;
      configuredWatchlist = nextWatchlist;
      return snapshot;
    });
  }

  function getSyncSnapshot(): SyncSnapshot {
    return cachedSnapshot;
  }

  function subscribeSync(cb: (s: SyncSnapshot) => void): () => void {
    subscribers.add(cb);
    return () => {
      subscribers.delete(cb);
    };
  }

  async function sendWithAutoConfigure<T>(
    req: OffscreenRequest,
    mold: (raw: unknown) =>
      | ({ readonly ok: true } & T)
      | { readonly ok: false; readonly error: { readonly code: string; readonly detail: string } },
    timeoutMs: number,
    overrideConfig?: (saltB64: string) => SerializedTransportConfig
  ): Promise<{ readonly ok: true } & T> {
    const saltB64 = await ensureReadyAndConfigured(overrideConfig);
    let molded = mold(
      await withRpcTimeout(runtimeBridge.sendMessage(req), timeoutMs, "offscreen_rpc_timeout")
    );
    if (!molded.ok && molded.error.code === "not_configured") {
      const cfg = overrideConfig ? overrideConfig(saltB64) : buildActiveSerializedConfig(saltB64);
      await sendConfigureToOffscreen(cfg);
      molded = mold(
        await withRpcTimeout(runtimeBridge.sendMessage(req), timeoutMs, "offscreen_rpc_timeout")
      );
    }
    if (!molded.ok) {
      throw new ProtocolMoldError(molded.error.code, molded.error.detail);
    }
    return molded;
  }

  async function refreshSyncSnapshot(): Promise<SyncSnapshot> {
    const req: OffscreenRequest = Object.freeze({
      channel: OFFSCREEN_CHANNEL_TAG,
      type: "get_snapshot",
    });
    const molded = await sendWithAutoConfigure(req, moldSnapshotResponse, controlRpcTimeoutMs);
    updateCachedSnapshot(molded.snapshot);
    return molded.snapshot;
  }

  async function syncNow(): Promise<void> {
    const req: OffscreenRequest = Object.freeze({
      channel: OFFSCREEN_CHANNEL_TAG,
      type: "sync_now",
    });
    await sendWithAutoConfigure(req, moldAckResponse, controlRpcTimeoutMs);
  }

  function setWatchlist(firstNames: readonly string[]): Promise<void> {
    return runSerializedMutation(async () => {
      if (destroyed) {
        throw new ProtocolMoldError("transport_destroyed", "transport_destroyed");
      }
      const settings = configuredSettings;
      if (settings === null) {
        throw new ProtocolMoldError("transport_not_configured", "transport_not_configured");
      }
      const frozen = Object.freeze([...firstNames]);
      const req: OffscreenRequest = Object.freeze({
        channel: OFFSCREEN_CHANNEL_TAG,
        type: "set_watchlist",
        firstNames: frozen,
      });
      await sendWithAutoConfigure(req, moldAckResponse, controlRpcTimeoutMs, (saltB64) =>
        buildSerializedConfig(
          settings,
          configuredCheckpointB64,
          configuredLockKinds,
          frozen,
          saltB64
        )
      );
      configuredWatchlist = frozen;
    });
  }

  function setFirstNameLockKinds(lockKinds: ReadonlyMap<string, LockKind>): Promise<void> {
    return runSerializedMutation(async () => {
      if (destroyed) {
        throw new ProtocolMoldError("transport_destroyed", "transport_destroyed");
      }
      const settings = configuredSettings;
      if (settings === null) {
        throw new ProtocolMoldError("transport_not_configured", "transport_not_configured");
      }
      const entries = serializeLockKinds(lockKinds);
      const req: OffscreenRequest = Object.freeze({
        channel: OFFSCREEN_CHANNEL_TAG,
        type: "set_lock_kinds",
        lockKinds: entries,
      });
      await sendWithAutoConfigure(req, moldAckResponse, controlRpcTimeoutMs, (saltB64) =>
        buildSerializedConfig(
          settings,
          configuredCheckpointB64,
          entries,
          configuredWatchlist,
          saltB64
        )
      );
      configuredLockKinds = entries;
    });
  }

  async function fetchQuorumNotesByFirstName(
    firstNames: readonly string[]
  ): Promise<QuorumNotesResult> {
    if (destroyed) {
      return Object.freeze({ ok: false, code: "network_error", detail: "transport_destroyed" });
    }
    if (configuredSettings === null) {
      return Object.freeze({ ok: false, code: "network_error", detail: "transport_not_configured" });
    }
    const rpcTimeoutMs =
      computeBatchFetchTimeoutMs(configuredSettings.decoyCount, firstNames.length) +
      SW_RPC_TIMEOUT_OVERHEAD_MS;
    try {
      const req: OffscreenRequest = Object.freeze({
        channel: OFFSCREEN_CHANNEL_TAG,
        type: "fetch_quorum_notes",
        firstNames: Object.freeze([...firstNames]),
      });
      const molded = await sendWithAutoConfigure(req, moldQuorumNotesResponse, rpcTimeoutMs);
      return molded.result;
    } catch (err) {
      if (err instanceof RpcTimeoutError) {
        return Object.freeze({ ok: false, code: "network_error", detail: "offscreen_rpc_timeout" });
      }
      if (err instanceof ProtocolMoldError) {
        return Object.freeze({ ok: false, code: "network_error", detail: err.code });
      }
      return Object.freeze({ ok: false, code: "network_error", detail: "offscreen_rpc_failed" });
    }
  }

  /**
   * Zero-retry broadcast with explicit pre-dispatch vs indeterminate post-dispatch errors (`SEC-08`).
   */
  async function broadcastTransaction(rawTxProtoBytes: Uint8Array): Promise<BroadcastResult> {
    const cfg = configuredSettings;
    if (destroyed || cfg === null) {
      throw new ProtocolMoldError("transport_not_configured", "transport_not_configured");
    }
    const failAll = (errorToken: string): BroadcastResult =>
      Object.freeze({
        acceptedCount: 0,
        requiredK: cfg.requiredK,
        perUpstream: Object.freeze(
          cfg.rpcOrigins.map((origin) =>
            Object.freeze({ origin, ok: false as const, error: errorToken })
          )
        ),
      });

    if (
      !(rawTxProtoBytes instanceof Uint8Array) ||
      rawTxProtoBytes.byteLength === 0 ||
      rawTxProtoBytes.byteLength > MAX_RAW_TX_BYTES
    ) {
      return failAll("invalid_raw_tx");
    }

    let saltB64: string;
    try {
      saltB64 = await ensureReadyAndConfigured();
    } catch {
      return failAll("not_configured");
    }

    const req: OffscreenRequest = Object.freeze({
      channel: OFFSCREEN_CHANNEL_TAG,
      type: "broadcast_tx",
      rawTxProtoB64: encodeStrictBase64(rawTxProtoBytes),
    });

    const enforceBroadcastSafety = (result: BroadcastResult): BroadcastResult => {
      if (result.acceptedCount > 0 || isDefinitiveZeroAcceptBroadcast(result)) {
        return result;
      }
      throw new BroadcastIndeterminateError(
        "indeterminate_upstream",
        "Zero upstreams accepted with non-definitive upstream failure"
      );
    };

    try {
      const raw1 = await withRpcTimeout(
        runtimeBridge.sendMessage(req),
        controlRpcTimeoutMs,
        "offscreen_rpc_timeout"
      );
      const molded1 = moldBroadcastResponse(raw1);
      if (molded1.ok) {
        return enforceBroadcastSafety(molded1.result);
      }
      // ONLY retry once if offscreen explicitly returned `not_configured` (proving zero network dispatch).
      if (molded1.error.code === "not_configured") {
        await sendConfigureToOffscreen(buildActiveSerializedConfig(saltB64));
        const raw2 = await withRpcTimeout(
          runtimeBridge.sendMessage(req),
          controlRpcTimeoutMs,
          "offscreen_rpc_timeout"
        );
        const molded2 = moldBroadcastResponse(raw2);
        if (molded2.ok) {
          return enforceBroadcastSafety(molded2.result);
        }
        if (PRE_DISPATCH_BROADCAST_REJECTION_CODES.has(molded2.error.code)) {
          return failAll(molded2.error.code);
        }
        throw new BroadcastIndeterminateError(
          "indeterminate_upstream",
          "Offscreen broadcast failed after dispatch"
        );
      }
      if (PRE_DISPATCH_BROADCAST_REJECTION_CODES.has(molded1.error.code)) {
        return failAll(molded1.error.code);
      }
      throw new BroadcastIndeterminateError(
        "indeterminate_upstream",
        "Offscreen broadcast failed with non-pre-dispatch error"
      );
    } catch (err) {
      if (err instanceof BroadcastIndeterminateError) {
        throw err;
      }
      if (err instanceof RpcTimeoutError) {
        throw new BroadcastIndeterminateError("indeterminate_timeout", "Offscreen broadcast timed out");
      }
      if (err instanceof ProtocolMoldError) {
        throw new BroadcastIndeterminateError(
          "indeterminate_malformed_response",
          "Offscreen broadcast response failed wire mold"
        );
      }
      throw new BroadcastIndeterminateError(
        "indeterminate_disconnect",
        "Offscreen broadcast IPC disconnected"
      );
    }
  }

  async function checkTransactionAccepted(txId: string): Promise<TxAcceptedResult> {
    if (destroyed) {
      return Object.freeze({ ok: false, code: "network_error", detail: "transport_destroyed" });
    }
    if (configuredSettings === null) {
      return Object.freeze({ ok: false, code: "network_error", detail: "transport_not_configured" });
    }
    try {
      const req: OffscreenRequest = Object.freeze({
        channel: OFFSCREEN_CHANNEL_TAG,
        type: "check_tx_accepted",
        txId,
      });
      const molded = await sendWithAutoConfigure(req, moldTxAcceptedResponse, controlRpcTimeoutMs);
      return molded.result;
    } catch (err) {
      if (err instanceof RpcTimeoutError) {
        return Object.freeze({ ok: false, code: "network_error", detail: "offscreen_rpc_timeout" });
      }
      if (err instanceof ProtocolMoldError) {
        return Object.freeze({ ok: false, code: "network_error", detail: err.code });
      }
      return Object.freeze({ ok: false, code: "network_error", detail: "offscreen_rpc_failed" });
    }
  }

  async function resetLocalState(): Promise<void> {
    const req: OffscreenRequest = Object.freeze({
      channel: OFFSCREEN_CHANNEL_TAG,
      type: "reset_local_state",
    });
    const molded = await sendWithAutoConfigure(req, moldSnapshotResponse, controlRpcTimeoutMs);
    updateCachedSnapshot(molded.snapshot);
  }

  function destroy(): void {
    if (destroyed) {
      return;
    }
    destroyed = true;
    removeListener();
    subscribers.clear();
  }

  return Object.freeze({
    configure,
    getSyncSnapshot,
    subscribeSync,
    refreshSyncSnapshot,
    syncNow,
    setWatchlist,
    setFirstNameLockKinds,
    fetchQuorumNotesByFirstName,
    broadcastTransaction,
    checkTransactionAccepted,
    resetLocalState,
    destroy,
  });
}
