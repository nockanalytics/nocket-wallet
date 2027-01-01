import { describe, expect, it, vi } from "vitest";
import { MAX_BATCH_SNAPSHOT_RETRIES, type LockKind } from "../transport/config";
import { MAINNET_DECOY_POOL } from "../transport/decoy-pool";
import type {
  NocketClientStatusLike,
  NocketKernelLimitsLike,
  WalletRpcBalanceResultLike,
  WalletRpcBroadcastResultLike,
} from "../transport/molds";
import {
  encodeStrictBase64,
  OFFSCREEN_CHANNEL_TAG,
  type SerializedTransportConfig,
} from "../transport/protocol";
import {
  OffscreenVerifierHost,
  type CreateNocketClientOptions,
  type CreateWalletRpcClientOptions,
  type NocketClientLike,
  type WalletRpcClientLike,
} from "./host";

const SAMPLE_LIMITS: NocketKernelLimitsLike = {
  tamperReducerErrorCodes: new Set(["header_conflict_with_verified_cache", "checkpoint_conflict"]),
};

const FN_SIMPLE = MAINNET_DECOY_POOL[0] ?? "";
const FN_COINBASE = MAINNET_DECOY_POOL[1] ?? "";
const FN_UNCLASSIFIED = MAINNET_DECOY_POOL[2] ?? "";
const BLOCK_ID_1 = MAINNET_DECOY_POOL[3] ?? "";
const BLOCK_ID_2 = MAINNET_DECOY_POOL[4] ?? "";
const SALT_A = encodeStrictBase64(new Uint8Array(32).fill(0x11));
const SALT_B = encodeStrictBase64(new Uint8Array(32).fill(0x22));

function makeBaseConfig(overrides: Partial<SerializedTransportConfig> = {}): SerializedTransportConfig {
  return Object.freeze({
    networkId: "mainnet",
    mirrorOrigin: "https://snapshots.nockanalytics.com",
    rpcOrigins: ["https://grpc.nockanalytics.com"],
    requiredK: 1,
    decoyCount: 4,
    expectedFirstHeight: "40960",
    checkpointB64: null,
    pollMs: 30_000,
    sessionSaltB64: SALT_A,
    lockKinds: [
      [FN_SIMPLE, "simple"],
      [FN_COINBASE, "coinbase"],
    ] as readonly (readonly [string, LockKind])[],
    watchlist: [FN_SIMPLE, FN_COINBASE],
    ...overrides,
  });
}

function encodeVarint(val: bigint): Uint8Array {
  const out: number[] = [];
  let x = val;
  do {
    let b = Number(x & 0x7fn);
    x >>= 7n;
    if (x > 0n) b |= 0x80;
    out.push(b);
  } while (x > 0n);
  return new Uint8Array(out);
}

function makeMinimalValidRawTx(): Uint8Array {
  const concat = (...parts: Uint8Array[]): Uint8Array => {
    const out = new Uint8Array(parts.reduce((s, p) => s + p.byteLength, 0));
    let off = 0;
    for (const p of parts) {
      out.set(p, off);
      off += p.byteLength;
    }
    return out;
  };
  const lenField = (f: number, p: Uint8Array): Uint8Array =>
    concat(encodeVarint(BigInt((f << 3) | 2)), encodeVarint(BigInt(p.byteLength)), p);
  const belts = [1n, 2n, 3n, 4n, 5n].map((b, i) =>
    lenField(i + 1, concat(new Uint8Array([0x08]), encodeVarint(b)))
  );
  return concat(
    lenField(1, new Uint8Array([0x08, 0x01])),
    lenField(2, concat(...belts)),
    lenField(3, new Uint8Array([0x0a, 0x00]))
  );
}

interface MockNocketHarness {
  readonly client: NocketClientLike;
  readonly setWatchlistCalls: (readonly string[])[];
  readonly resetCalls: number[];
  readonly destroyCalls: number[];
  emitStatus: (status: NocketClientStatusLike) => void;
}

function createMockNocketClient(
  initialStatusOnStart?: NocketClientStatusLike
): MockNocketHarness {
  let current: NocketClientStatusLike = {
    state: "idle",
    role: "follower",
    checkpoint: null,
    tip: null,
    error: null,
    filterStatus: null,
  };
  const listeners = new Set<(s: NocketClientStatusLike) => void>();
  const setWatchlistCalls: (readonly string[])[] = [];
  const resetCalls: number[] = [];
  const destroyCalls: number[] = [];

  const emitStatus = (next: NocketClientStatusLike): void => {
    current = next;
    for (const l of listeners) {
      l(next);
    }
  };

  const client: NocketClientLike = {
    start() {
      if (initialStatusOnStart !== undefined) {
        queueMicrotask(() => {
          emitStatus(initialStatusOnStart);
        });
      }
    },
    syncNow() {},
    reset() {
      resetCalls.push(1);
      queueMicrotask(() => {
        emitStatus({
          state: "idle",
          role: "leader",
          checkpoint: null,
          tip: null,
          error: null,
          filterStatus: {
            state: "idle",
            tipHeight: null,
            watchlist: [],
            balances: [],
            error: null,
          },
        });
      });
    },
    setWatchlist(firstNames) {
      setWatchlistCalls.push([...firstNames]);
    },
    getStatus() {
      return current;
    },
    subscribe(listener) {
      listeners.add(listener);
      listener(current);
      return () => {
        listeners.delete(listener);
      };
    },
    destroy() {
      destroyCalls.push(1);
      listeners.clear();
    },
  };

  return { client, setWatchlistCalls, resetCalls, destroyCalls, emitStatus };
}

describe("OffscreenVerifierHost lifecycle, identity reuse, OPFS sync, reset, and batch safety (TC-04, TC-08, SEC-02, SEC-04, SEC-14)", () => {
  it("preserves walletRpcClient & salt across identical configure and verifier-only updates; recreates iff WalletRpcIdentity changes", async () => {
    const walletFactoryCalls: CreateWalletRpcClientOptions[] = [];
    const nocketFactoryCalls: CreateNocketClientOptions[] = [];
    const nocketHarnesses: MockNocketHarness[] = [];

    const host = new OffscreenVerifierHost({
      limits: SAMPLE_LIMITS,
      workerUrl: "chrome-extension://abcdefghijklmnopabcdefghijklmnop/nocket/worker.js",
      createNocketClient(opts) {
        nocketFactoryCalls.push(opts);
        const h = createMockNocketClient({
          state: "verified",
          role: "leader",
          checkpoint: null,
          tip: { height: 210_900n, blockId: BLOCK_ID_1 },
          error: null,
          filterStatus: {
            state: "synced",
            tipHeight: 210_900n,
            watchlist: opts.filters.watchlist,
            balances: [],
            error: null,
          },
        });
        nocketHarnesses.push(h);
        return h.client;
      },
      createWalletRpcClient(opts) {
        walletFactoryCalls.push(opts);
        return {
          fetchBalanceByFirstName: async () => ({
            ok: true,
            height: 210_900n,
            blockId: BLOCK_ID_1,
            agreeing: [0],
            pagesFetched: 1,
            notes: [],
          }),
          broadcastTransaction: async () => ({
            ok: true,
            requiredK: 1,
            acceptedCount: 1,
            quorumMet: true,
            perUpstream: [{ upstreamId: 0, origin: opts.config.rpcOrigins[0] ?? "", ok: true, reason: null, operatorCode: null }],
          }),
          checkTransactionAccepted: async () => ({ ok: true, accepted: false, agreeing: [0] }),
        };
      },
    });

    const cfg1 = makeBaseConfig();
    await host.configure(cfg1);
    expect(walletFactoryCalls.length).toBe(1);
    expect(nocketFactoryCalls.length).toBe(1);

    // Byte-identical configure -> pure no-op (zero factory calls!)
    await host.configure(makeBaseConfig());
    expect(walletFactoryCalls.length).toBe(1);
    expect(nocketFactoryCalls.length).toBe(1);

    // Verifier-only change (`mirrorOrigin`) -> recreates nocketClient ONLY; walletRpcClient & salt preserved!
    await host.configure(makeBaseConfig({ mirrorOrigin: "https://mirror2.example" }));
    expect(walletFactoryCalls.length).toBe(1);
    expect(nocketFactoryCalls.length).toBe(2);

    // Privacy change (`decoyCount: 4 -> 8`) -> recreates walletRpcClient ONLY; nocketClient untouched!
    await host.configure(makeBaseConfig({ mirrorOrigin: "https://mirror2.example", decoyCount: 8 }));
    expect(walletFactoryCalls.length).toBe(2);
    expect(walletFactoryCalls[1]?.config.privacy.mode).toBe("static_pool");
    expect(nocketFactoryCalls.length).toBe(2);

    // Salt change -> recreates walletRpcClient with new salt
    await host.configure(
      makeBaseConfig({ mirrorOrigin: "https://mirror2.example", decoyCount: 8, sessionSaltB64: SALT_B })
    );
    expect(walletFactoryCalls.length).toBe(3);
    expect(walletFactoryCalls[2]?.sessionSalt).toEqual(new Uint8Array(32).fill(0x22));
    host.destroy();
  });

  it("overwrites stale OPFS watchlist after leader readiness and fast-settles on worker boot error (SEC-02, SEC-14)", async () => {
    const staleHarness = createMockNocketClient({
      state: "verified",
      role: "leader",
      checkpoint: null,
      tip: { height: 210_900n, blockId: BLOCK_ID_1 },
      error: null,
      filterStatus: {
        state: "synced",
        tipHeight: 210_900n,
        // Stale OPFS watchlist missing FN_COINBASE!
        watchlist: [FN_SIMPLE],
        balances: [],
        error: null,
      },
    });

    const host = new OffscreenVerifierHost({
      limits: SAMPLE_LIMITS,
      workerUrl: "chrome-extension://abcdefghijklmnopabcdefghijklmnop/nocket/worker.js",
      createNocketClient: () => staleHarness.client,
      createWalletRpcClient: () => ({
        fetchBalanceByFirstName: async () => ({
          ok: true,
          height: 210_900n,
          blockId: BLOCK_ID_1,
          agreeing: [0],
          pagesFetched: 1,
          notes: [],
        }),
        broadcastTransaction: async () => ({
          ok: true,
          requiredK: 1,
          acceptedCount: 1,
          quorumMet: true,
          perUpstream: [],
        }),
        checkTransactionAccepted: async () => ({ ok: true, accepted: false, agreeing: [0] }),
      }),
    });

    await host.configure(makeBaseConfig({ watchlist: [FN_SIMPLE, FN_COINBASE] }));
    expect(staleHarness.setWatchlistCalls).toEqual([[FN_SIMPLE, FN_COINBASE]]);
    host.destroy();

    // Fast-settle on worker WASM boot error (filterStatus remains null, state === "error") (`SEC-14`)
    const bootFailHarness = createMockNocketClient({
      state: "error",
      role: "leader",
      checkpoint: null,
      tip: null,
      error: { kind: "vane", code: "wasm_init_failed", detail: "worker crashed" },
      filterStatus: null,
    });
    const t0 = Date.now();
    const host2 = new OffscreenVerifierHost({
      limits: SAMPLE_LIMITS,
      workerUrl: "chrome-extension://abcdefghijklmnopabcdefghijklmnop/nocket/worker.js",
      leaderReadyTimeoutMs: 5_000,
      createNocketClient: () => bootFailHarness.client,
      createWalletRpcClient: () => ({
        fetchBalanceByFirstName: async () => ({
          ok: false,
          error: { kind: "vane", code: "network_error", detail: "x" },
        }),
        broadcastTransaction: async () => ({
          ok: false,
          error: { kind: "vane", code: "network_error", detail: "x" },
        }),
        checkTransactionAccepted: async () => ({
          ok: false,
          error: { kind: "vane", code: "network_error", detail: "x" },
        }),
      }),
    });
    const snap = await host2.configure(makeBaseConfig());
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(snap.state).toBe("error");
    expect(snap.error?.code).toBe("wasm_init_failed");
    host2.destroy();
  });

  it("enforces zero-retry broadcast against a multi-shot fake, fails closed on unclassified lockKind sibling, and handles atomic divergence/height_skew (TC-08)", async () => {
    let broadcastAttempts = 0;
    let balanceFetchCalls = 0;
    let balanceScript: (fn: string, callIdx: number) => WalletRpcBalanceResultLike = () => ({
      ok: true,
      height: 100n,
      blockId: BLOCK_ID_1,
      agreeing: [0],
      pagesFetched: 1,
      notes: [],
    });

    const mockRpc: WalletRpcClientLike = {
      async fetchBalanceByFirstName(fn) {
        balanceFetchCalls += 1;
        return balanceScript(fn, balanceFetchCalls);
      },
      async broadcastTransaction(): Promise<WalletRpcBroadcastResultLike> {
        broadcastAttempts += 1;
        if (broadcastAttempts === 1) {
          return {
            ok: true,
            requiredK: 1,
            acceptedCount: 0,
            quorumMet: false,
            perUpstream: [
              {
                upstreamId: 0,
                origin: "https://grpc.nockanalytics.com",
                ok: false,
                reason: "operator_error",
                operatorCode: "poke_failed",
              },
            ],
          };
        }
        // Would succeed on a 2nd attempt if host wrongly retried!
        return {
          ok: true,
          requiredK: 1,
          acceptedCount: 1,
          quorumMet: true,
          perUpstream: [
            {
              upstreamId: 0,
              origin: "https://grpc.nockanalytics.com",
              ok: true,
              reason: null,
              operatorCode: null,
            },
          ],
        };
      },
      async checkTransactionAccepted() {
        return { ok: true, accepted: true, agreeing: [0] };
      },
    };

    const sleepSpy = vi.fn(async () => undefined);
    const host = new OffscreenVerifierHost({
      limits: SAMPLE_LIMITS,
      workerUrl: "chrome-extension://abcdefghijklmnopabcdefghijklmnop/nocket/worker.js",
      createNocketClient: (opts) =>
        createMockNocketClient({
          state: "verified",
          role: "leader",
          checkpoint: null,
          tip: { height: 100n, blockId: BLOCK_ID_1 },
          error: null,
          filterStatus: {
            state: "synced",
            tipHeight: 100n,
            watchlist: opts.filters.watchlist,
            balances: [],
            error: null,
          },
        }).client,
      createWalletRpcClient: () => mockRpc,
      sleepImpl: sleepSpy,
    });

    await host.configure(makeBaseConfig());

    // 1. Multi-shot zero-retry broadcast (`TC-08` #2)
    const bcast = await host.broadcastTransaction(makeMinimalValidRawTx());
    expect(broadcastAttempts).toBe(1);
    expect(bcast.acceptedCount).toBe(0);
    expect(bcast.perUpstream[0]?.error).toBe("operator_error:poke_failed");

    // 2. Unclassified lockKind with classified sibling -> 0 fetches (`TC-08` #3)
    balanceFetchCalls = 0;
    const unclass = await host.fetchQuorumNotesByFirstName([FN_SIMPLE, FN_UNCLASSIFIED]);
    expect(balanceFetchCalls).toBe(0);
    expect(unclass).toEqual({ ok: false, code: "network_error", detail: "unclassified_lock_kind" });

    // 3. Same height, differing blockId across firstNames -> immediate divergence in 1 batch (`TC-08` #4)
    balanceFetchCalls = 0;
    balanceScript = (_fn, idx) => ({
      ok: true,
      height: 500n,
      blockId: idx === 1 ? BLOCK_ID_1 : BLOCK_ID_2,
      agreeing: [0],
      pagesFetched: 1,
      notes: [],
    });
    const divRes = await host.fetchQuorumNotesByFirstName([FN_SIMPLE, FN_COINBASE]);
    expect(divRes.ok).toBe(false);
    if (!divRes.ok) {
      expect(divRes.code).toBe("divergence");
    }
    expect(balanceFetchCalls).toBe(2);

    // 4. Height mismatch across firstNames -> exact MAX_BATCH_SNAPSHOT_RETRIES + 1 full batches then height_skew (`TC-08` #4)
    balanceFetchCalls = 0;
    sleepSpy.mockClear();
    balanceScript = (_fn, idx) => ({
      ok: true,
      height: idx % 2 === 1 ? 500n : 501n,
      blockId: idx % 2 === 1 ? BLOCK_ID_1 : BLOCK_ID_2,
      agreeing: [0],
      pagesFetched: 1,
      notes: [],
    });
    const skewRes = await host.fetchQuorumNotesByFirstName([FN_SIMPLE, FN_COINBASE]);
    expect(skewRes.ok).toBe(false);
    if (!skewRes.ok) {
      expect(skewRes.code).toBe("height_skew");
    }
    expect(balanceFetchCalls).toBe((MAX_BATCH_SNAPSHOT_RETRIES + 1) * 2);
    expect(sleepSpy).toHaveBeenCalledTimes(MAX_BATCH_SNAPSHOT_RETRIES);

    host.destroy();
  });

  it("serializes resetLocalState, awaits clean post-reset status, recreates nocketClient with active watchlist, and preserves walletRpcClient (SEC-04)", async () => {
    let walletCreates = 0;
    const harnesses: MockNocketHarness[] = [];
    const seenWatchlistsOnCreate: (readonly string[])[] = [];

    const host = new OffscreenVerifierHost({
      limits: SAMPLE_LIMITS,
      workerUrl: "chrome-extension://abcdefghijklmnopabcdefghijklmnop/nocket/worker.js",
      createNocketClient(opts) {
        seenWatchlistsOnCreate.push(opts.filters.watchlist);
        const h = createMockNocketClient({
          state: harnesses.length === 0 ? "tamper_detected" : "idle",
          role: "leader",
          checkpoint: null,
          tip: null,
          error:
            harnesses.length === 0
              ? { kind: "kernel_event_rejected", code: "checkpoint_conflict", isTamper: true }
              : null,
          filterStatus: {
            state: "idle",
            tipHeight: null,
            watchlist: opts.filters.watchlist,
            balances: [],
            error: null,
          },
        });
        harnesses.push(h);
        return h.client;
      },
      createWalletRpcClient() {
        walletCreates += 1;
        return {
          fetchBalanceByFirstName: async () => ({
            ok: true,
            height: 1n,
            blockId: BLOCK_ID_1,
            agreeing: [0],
            pagesFetched: 1,
            notes: [],
          }),
          broadcastTransaction: async () => ({
            ok: true,
            requiredK: 1,
            acceptedCount: 1,
            quorumMet: true,
            perUpstream: [],
          }),
          checkTransactionAccepted: async () => ({ ok: true, accepted: false, agreeing: [0] }),
        };
      },
    });

    const beforeReset = await host.configure(makeBaseConfig({ watchlist: [FN_SIMPLE, FN_COINBASE] }));
    expect(beforeReset.state).toBe("tamper_detected");
    expect(walletCreates).toBe(1);

    const afterReset = await host.resetLocalState();
    expect(harnesses[0]?.resetCalls.length).toBe(1);
    expect(harnesses[0]?.destroyCalls.length).toBe(1);
    expect(harnesses.length).toBe(2);
    expect(seenWatchlistsOnCreate[1]).toEqual([FN_SIMPLE, FN_COINBASE]);
    expect(afterReset.state).toBe("idle");
    expect(afterReset.error).toBeNull();
    // walletRpcClient and its sessionSalt were NOT recreated on verifier reset!
    expect(walletCreates).toBe(1);

    // Wire handleMessage test: unconfigured host returns not_configured
    const unconfiguredHost = new OffscreenVerifierHost({
      limits: SAMPLE_LIMITS,
      workerUrl: "chrome-extension://abcdefghijklmnopabcdefghijklmnop/nocket/worker.js",
      createNocketClient: () => createMockNocketClient().client,
      createWalletRpcClient: () => ({
        fetchBalanceByFirstName: async () => ({
          ok: false,
          error: { kind: "vane", code: "network_error", detail: "x" },
        }),
        broadcastTransaction: async () => ({
          ok: false,
          error: { kind: "vane", code: "network_error", detail: "x" },
        }),
        checkTransactionAccepted: async () => ({
          ok: false,
          error: { kind: "vane", code: "network_error", detail: "x" },
        }),
      }),
    });
    const resp = await unconfiguredHost.handleMessage({
      channel: OFFSCREEN_CHANNEL_TAG,
      type: "get_snapshot",
    });
    expect(resp).toEqual({
      ok: false,
      error: { code: "not_configured", detail: "offscreen host is not configured" },
    });

    host.destroy();
    unconfiguredHost.destroy();
  });

  it("preserves existing working nocketClient and host state atomically when a subsequent configure() throws in createNocketClient", async () => {
    const harnesses: MockNocketHarness[] = [];
    let shouldFailCreate = false;

    const host = new OffscreenVerifierHost({
      limits: SAMPLE_LIMITS,
      workerUrl: "chrome-extension://abcdefghijklmnopabcdefghijklmnop/nocket/worker.js",
      createNocketClient(opts) {
        if (shouldFailCreate) {
          throw Object.assign(new Error("invalid_mirror_origin"), { code: "invalid_mirror_origin" });
        }
        const h = createMockNocketClient({
          state: "verified",
          role: "leader",
          checkpoint: null,
          tip: { height: 210_900n, blockId: BLOCK_ID_1 },
          error: null,
          filterStatus: {
            state: "synced",
            tipHeight: 210_900n,
            watchlist: opts.filters.watchlist,
            balances: [],
            error: null,
          },
        });
        harnesses.push(h);
        return h.client;
      },
      createWalletRpcClient: () => ({
        fetchBalanceByFirstName: async () => ({
          ok: true,
          height: 210_900n,
          blockId: BLOCK_ID_1,
          agreeing: [0],
          pagesFetched: 1,
          notes: [],
        }),
        broadcastTransaction: async () => ({
          ok: true,
          requiredK: 1,
          acceptedCount: 1,
          quorumMet: true,
          perUpstream: [],
        }),
        checkTransactionAccepted: async () => ({ ok: true, accepted: false, agreeing: [0] }),
      }),
    });

    const initialSnap = await host.configure(makeBaseConfig());
    expect(initialSnap.state).toBe("verified");
    expect(harnesses.length).toBe(1);
    expect(harnesses[0]?.destroyCalls.length).toBe(0);

    // Attempt invalid reconfiguration that throws inside createNocketClient (e.g. rejected mirrorOrigin)
    shouldFailCreate = true;
    await expect(
      host.configure(makeBaseConfig({ mirrorOrigin: "http://localhost:8080" }))
    ).rejects.toThrow("invalid_mirror_origin");

    // Working nocketClient MUST NOT have been destroyed and host must still operate with original config!
    expect(harnesses[0]?.destroyCalls.length).toBe(0);
    await host.setWatchlist([FN_SIMPLE]);
    expect(harnesses[0]?.setWatchlistCalls).toEqual([[FN_SIMPLE]]);
    host.destroy();
  });
});
