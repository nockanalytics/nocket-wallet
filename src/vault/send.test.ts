import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import * as sdkWasm from "@nockbox/iris-sdk/wasm";
import { beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_WALLET_SETTINGS, computeNetworkProvenance } from "../kernel/settings";
import type {
  BroadcastResult,
  PrivateChainTransport,
  QuorumNotesResult,
  SpendableNote,
  SyncSnapshot,
  TxAcceptedResult,
} from "../kernel/transport";
import {
  createEmptyAccountUtxoState,
  extractVerifiedTipHeight,
  reduceUtxo,
  type AccountUtxoState,
} from "../kernel/utxo";
import { executeSend, type UtxoStateStore } from "./send";
import { MemoryVaultStorage } from "./storage";
import { WalletVault, type TimerDriver } from "./vault";
import { derivePublicKeyHash, ensureIrisWasm, type IrisWasmApi } from "./wasm";

const TEST_MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const TEST_PASSWORD = "correct-horse-battery-staple-99";
const PROVENANCE = computeNetworkProvenance(DEFAULT_WALLET_SETTINGS);

class NoopTimer implements TimerDriver {
  setTimeout(): unknown {
    return 1;
  }
  clearTimeout(): void {
    // no-op
  }
}

class LoggedUtxoStore implements UtxoStateStore {
  private readonly states = new Map<string, AccountUtxoState>();
  readonly log: string[] = [];
  throwOnSetCallNumber: number | null = null;
  private setCalls = 0;

  seed(accountPkh: string, state: AccountUtxoState): void {
    this.states.set(accountPkh, state);
  }

  peek(accountPkh: string): AccountUtxoState | undefined {
    return this.states.get(accountPkh);
  }

  setCallCount(): number {
    return this.setCalls;
  }

  async getState(accountPkh: string): Promise<AccountUtxoState> {
    this.log.push("getState");
    const st = this.states.get(accountPkh);
    if (st === undefined) {
      throw new Error("missing state");
    }
    return st;
  }

  async setState(accountPkh: string, state: AccountUtxoState): Promise<void> {
    this.setCalls += 1;
    const tag =
      state.reservations.size > 0
        ? [...state.reservations.values()][0]?.status === "broadcasted"
          ? "setState:broadcasted"
          : "setState:reserved"
        : "setState:rolled_back";
    this.log.push(tag);
    if (this.throwOnSetCallNumber === this.setCalls) {
      throw new Error("simulated-storage-write-error");
    }
    this.states.set(accountPkh, state);
  }
}

let wasmApi: IrisWasmApi;
let recipientPkh: string;

function makeNote(params: {
  nameFirst: string;
  idSeed: bigint;
  originPage: bigint;
  assetsNicks: bigint;
  lockKind: "simple" | "coinbase";
}): SpendableNote {
  const nameLast = sdkWasm.hashU64(params.idSeed);
  return {
    noteId: `${params.nameFirst}:${nameLast}`,
    version: 1,
    originPage: params.originPage,
    nameFirst: params.nameFirst,
    nameLast,
    assetsNicks: params.assetsNicks,
    noteData: [],
    protoNoteB64: "CgEB",
    lockKind: params.lockKind,
  };
}

function makeReconciledState(
  accountPkh: string,
  watchedFirstNames: readonly string[],
  height: bigint,
  blockId: string,
  notes: readonly SpendableNote[],
  provenance = PROVENANCE
): AccountUtxoState {
  const notesByFirst = new Map<string, SpendableNote[]>();
  for (const n of notes) {
    const list = notesByFirst.get(n.nameFirst) ?? [];
    list.push(n);
    notesByFirst.set(n.nameFirst, list);
  }
  const init = createEmptyAccountUtxoState(accountPkh, provenance);
  const res = reduceUtxo(init, {
    type: "reconcile",
    quorum: { ok: true, height, blockId, notesByFirstName: notesByFirst },
    expectedProvenance: provenance,
    watchedFirstNames,
    nowMs: 1_000,
  });
  if (!res.ok) throw new Error(`reconcile failed: ${res.code} ${res.detail}`);
  return res.state;
}

function makeVerifiedSnapshot(
  height: bigint,
  blockId: string,
  simpleFirstName: string,
  simpleBalance: bigint,
  coinbaseFirstName: string,
  coinbaseBalance: bigint
): SyncSnapshot {
  return {
    state: "verified",
    tipHeight: height,
    tipBlockId: blockId,
    checkpointHeight: 50_000n,
    checkpointId: "chk-50000",
    filterTipHeight: height,
    watchBalancesByFirstName: new Map([
      [simpleFirstName, { status: "exact", balanceNicks: simpleBalance }],
      [coinbaseFirstName, { status: "exact", balanceNicks: coinbaseBalance }],
    ]),
    error: null,
  };
}

function makeMockTransport(params: {
  snapshot: SyncSnapshot;
  log: string[];
  onBroadcast: (rawTxBytes: Uint8Array) => Promise<BroadcastResult>;
}): PrivateChainTransport & { readonly broadcastPayloads: Uint8Array[] } {
  const broadcastPayloads: Uint8Array[] = [];
  return {
    broadcastPayloads,
    getSyncSnapshot: () => params.snapshot,
    subscribeSync: () => () => undefined,
    setWatchlist: async () => undefined,
    fetchQuorumNotesByFirstName: async (): Promise<QuorumNotesResult> => ({
      ok: false,
      code: "network_error",
      detail: "unused",
    }),
    broadcastTransaction: async (rawTxProtoBytes: Uint8Array): Promise<BroadcastResult> => {
      params.log.push("broadcastTransaction");
      broadcastPayloads.push(new Uint8Array(rawTxProtoBytes));
      return params.onBroadcast(rawTxProtoBytes);
    },
    checkTransactionAccepted: async (): Promise<TxAcceptedResult> => ({
      ok: true,
      accepted: false,
    }),
    resetLocalState: async () => undefined,
  };
}

async function createUnlockedTestVault(): Promise<{
  vault: WalletVault;
  pkh: string;
  simpleFirstName: string;
  coinbaseFirstName: string;
}> {
  const vault = new WalletVault({
    storage: new MemoryVaultStorage(),
    wasmApi,
    settings: {
      coinbaseTimelockBlocks: DEFAULT_WALLET_SETTINGS.coinbaseTimelockBlocks,
      autoLockMinutes: DEFAULT_WALLET_SETTINGS.autoLockMinutes,
    },
    timer: new NoopTimer(),
  });
  const { account } = await vault.importVault(TEST_MNEMONIC, TEST_PASSWORD);
  return {
    vault,
    pkh: account.pkh,
    simpleFirstName: account.simpleFirstName,
    coinbaseFirstName: account.coinbaseFirstName,
  };
}

beforeAll(async () => {
  const sdkReq = createRequire(
    resolve(process.cwd(), "node_modules/@nockbox/iris-sdk/package.json")
  );
  const wasmPath = sdkReq.resolve("@nockbox/iris-wasm/iris_wasm_bg.wasm");
  wasmApi = await ensureIrisWasm(readFileSync(wasmPath));

  const master = wasmApi.deriveMasterKeyFromMnemonic(TEST_MNEMONIC, "");
  try {
    const child1 = master.deriveChild(1);
    try {
      recipientPkh = derivePublicKeyHash(wasmApi, child1.publicKey);
    } finally {
      child1.free();
    }
  } finally {
    master.free();
  }
});

describe("end-to-end atomic send orchestrator (T4)", () => {
  it("happy_path_ordering: persists reserved state strictly BEFORE broadcastTransaction, sends signed bytes, then marks broadcasted", async () => {
    const { vault, pkh, simpleFirstName, coinbaseFirstName } = await createUnlockedTestVault();
    const note = makeNote({
      nameFirst: simpleFirstName,
      idSeed: 1n,
      originPage: 55_000n,
      assetsNicks: 2_000_000n,
      lockKind: "simple",
    });

    const store = new LoggedUtxoStore();
    store.seed(
      pkh,
      makeReconciledState(pkh, [simpleFirstName, coinbaseFirstName], 60_000n, "blk-60000", [note])
    );

    const transport = makeMockTransport({
      snapshot: makeVerifiedSnapshot(60_000n, "blk-60000", simpleFirstName, 2_000_000n, coinbaseFirstName, 0n),
      log: store.log,
      onBroadcast: async () => ({
        acceptedCount: 2,
        requiredK: 2,
        perUpstream: [
          { origin: "https://grpc.nockanalytics.com", ok: true },
          { origin: "https://rpc.nockchain.net", ok: true },
        ],
      }),
    });

    const res = await executeSend({
      vault,
      wasmApi,
      transport,
      utxoStore: store,
      settings: DEFAULT_WALLET_SETTINGS,
      accountIndex: 0,
      recipientPkh,
      amountNicks: 100_000n,
      nowMs: 2_000,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(`${res.code}: ${res.detail}`);

    // Strict call ordering: getState -> setState:reserved -> broadcastTransaction -> setState:broadcasted
    expect(store.log).toEqual([
      "getState",
      "setState:reserved",
      "broadcastTransaction",
      "setState:broadcasted",
    ]);
    expect(transport.broadcastPayloads).toHaveLength(1);
    expect(transport.broadcastPayloads[0]?.length).toBeGreaterThan(100);
    // Protobuf v1 RawTransaction leading header bytes
    expect([...(transport.broadcastPayloads[0]?.slice(0, 5) ?? [])]).toEqual([
      0x0a, 0x02, 0x08, 0x01, 0x12,
    ]);

    const persisted = store.peek(pkh);
    expect(persisted?.notes.get(note.noteId)?.lifecycle).toBe("in_flight");
    expect(persisted?.reservations.get(res.txId)?.status).toBe("broadcasted");
  });

  it("integrity_hard_halt: halts on tamper, divergence, balance_mismatch, and every failing extractVerifiedTipHeight clause with zero writes/broadcasts", async () => {
    const { vault, pkh, simpleFirstName, coinbaseFirstName } = await createUnlockedTestVault();
    const note = makeNote({
      nameFirst: simpleFirstName,
      idSeed: 2n,
      originPage: 55_000n,
      assetsNicks: 2_000_000n,
      lockKind: "simple",
    });

    const baseSnap = makeVerifiedSnapshot(
      60_000n,
      "blk-60000",
      simpleFirstName,
      2_000_000n,
      coinbaseFirstName,
      0n
    );

    // Direct extractVerifiedTipHeight check for tipBlockId === null
    expect(extractVerifiedTipHeight({ ...baseSnap, tipBlockId: null })).toBeNull();

    const failingCases: readonly { label: string; snap: SyncSnapshot; expectedToken: string }[] = [
      {
        label: "tamper_detected",
        snap: {
          ...baseSnap,
          state: "tamper_detected",
          error: { code: "bad_pow", detail: "bad", isTamper: true },
        },
        expectedToken: "tamper_detected",
      },
      {
        label: "rpc_divergence",
        snap: {
          ...baseSnap,
          state: "error",
          error: { code: "divergence", detail: "split", isTamper: false },
        },
        expectedToken: "rpc_divergence",
      },
      {
        label: "balance_mismatch",
        snap: makeVerifiedSnapshot(60_000n, "blk-60000", simpleFirstName, 1_999_999n, coinbaseFirstName, 0n),
        expectedToken: "balance_mismatch",
      },
      {
        label: "unverified_state",
        snap: { ...baseSnap, state: "syncing" },
        expectedToken: "not_verified",
      },
      {
        label: "null_tip_height",
        snap: { ...baseSnap, tipHeight: null },
        expectedToken: "not_verified",
      },
      {
        label: "null_tip_block_id",
        snap: { ...baseSnap, tipBlockId: null },
        expectedToken: "not_verified",
      },
    ];

    for (const tc of failingCases) {
      const store = new LoggedUtxoStore();
      store.seed(
        pkh,
        makeReconciledState(pkh, [simpleFirstName, coinbaseFirstName], 60_000n, "blk-60000", [note])
      );
      const transport = makeMockTransport({
        snapshot: tc.snap,
        log: store.log,
        onBroadcast: async () => {
          throw new Error("must not broadcast");
        },
      });

      const res = await executeSend({
        vault,
        wasmApi,
        transport,
        utxoStore: store,
        settings: DEFAULT_WALLET_SETTINGS,
        accountIndex: 0,
        recipientPkh,
        amountNicks: 100_000n,
        nowMs: 2_000,
      });

      expect(res.ok, tc.label).toBe(false);
      if (!res.ok) {
        expect(res.code, tc.label).toBe("integrity_blocked");
        expect(res.detail, tc.label).toContain(tc.expectedToken);
      }
      expect(store.log, tc.label).toEqual(["getState"]);
      expect(store.setCallCount(), tc.label).toBe(0);
      expect(transport.broadcastPayloads, tc.label).toHaveLength(0);
    }

    // Negative tipHeight (-1n) with matching negative reconciled state (exercises extractVerifiedTipHeight directly!)
    const negStore = new LoggedUtxoStore();
    const baseEmpty = createEmptyAccountUtxoState(pkh, PROVENANCE);
    const negState: AccountUtxoState = {
      ...baseEmpty,
      lastReconciledHeight: -1n,
      lastReconciledBlockId: "blk-neg",
    };
    negStore.seed(pkh, negState);
    const negSnap = makeVerifiedSnapshot(-1n, "blk-neg", simpleFirstName, 0n, coinbaseFirstName, 0n);
    const negTransport = makeMockTransport({
      snapshot: negSnap,
      log: negStore.log,
      onBroadcast: async () => {
        throw new Error("must not broadcast");
      },
    });
    const negRes = await executeSend({
      vault,
      wasmApi,
      transport: negTransport,
      utxoStore: negStore,
      settings: DEFAULT_WALLET_SETTINGS,
      accountIndex: 0,
      recipientPkh,
      amountNicks: 100_000n,
      nowMs: 2_000,
    });
    expect(negRes.ok).toBe(false);
    if (!negRes.ok) {
      expect(negRes.code).toBe("integrity_blocked");
      expect(negRes.detail).toContain("verified_tip_unavailable:");
    }
    expect(negStore.log).toEqual(["getState"]);
    expect(negStore.setCallCount()).toBe(0);
    expect(negTransport.broadcastPayloads).toHaveLength(0);
  });

  it("gates immature coinbase note at origin + timelock - 1 and allows send at origin + timelock", async () => {
    const { vault, pkh, simpleFirstName, coinbaseFirstName } = await createUnlockedTestVault();
    const cbNote = makeNote({
      nameFirst: coinbaseFirstName,
      idSeed: 3n,
      originPage: 60_000n,
      assetsNicks: 2_000_000n,
      lockKind: "coinbase",
    });

    // At height 60_099 (1 block before maturity) -> insufficient_funds, zero writes/broadcasts
    const storeEarly = new LoggedUtxoStore();
    storeEarly.seed(
      pkh,
      makeReconciledState(pkh, [simpleFirstName, coinbaseFirstName], 60_099n, "blk-60099", [cbNote])
    );
    const earlyTransport = makeMockTransport({
      snapshot: makeVerifiedSnapshot(60_099n, "blk-60099", simpleFirstName, 0n, coinbaseFirstName, 2_000_000n),
      log: storeEarly.log,
      onBroadcast: async () => {
        throw new Error("must not broadcast");
      },
    });
    const earlyRes = await executeSend({
      vault,
      wasmApi,
      transport: earlyTransport,
      utxoStore: storeEarly,
      settings: DEFAULT_WALLET_SETTINGS,
      accountIndex: 0,
      recipientPkh,
      amountNicks: 100_000n,
      nowMs: 2_000,
    });
    expect(earlyRes).toMatchObject({ ok: false, code: "insufficient_funds" });
    expect(storeEarly.setCallCount()).toBe(0);

    // At height 60_100 (exact maturity) -> succeeds!
    const storeMature = new LoggedUtxoStore();
    storeMature.seed(
      pkh,
      makeReconciledState(pkh, [simpleFirstName, coinbaseFirstName], 60_100n, "blk-60100", [cbNote])
    );
    const matureTransport = makeMockTransport({
      snapshot: makeVerifiedSnapshot(60_100n, "blk-60100", simpleFirstName, 0n, coinbaseFirstName, 2_000_000n),
      log: storeMature.log,
      onBroadcast: async () => ({
        acceptedCount: 2,
        requiredK: 2,
        perUpstream: [
          { origin: "https://grpc.nockanalytics.com", ok: true },
          { origin: "https://rpc.nockchain.net", ok: true },
        ],
      }),
    });
    const matureRes = await executeSend({
      vault,
      wasmApi,
      transport: matureTransport,
      utxoStore: storeMature,
      settings: DEFAULT_WALLET_SETTINGS,
      accountIndex: 0,
      recipientPkh,
      amountNicks: 100_000n,
      nowMs: 2_100,
    });
    expect(matureRes.ok).toBe(true);
  });

  it("zero_accept_rollback_and_retry: rolls back on acceptedCount === 0 and allows deterministic retry of the exact same send", async () => {
    const { vault, pkh, simpleFirstName, coinbaseFirstName } = await createUnlockedTestVault();
    const note = makeNote({
      nameFirst: simpleFirstName,
      idSeed: 4n,
      originPage: 55_000n,
      assetsNicks: 2_000_000n,
      lockKind: "simple",
    });

    const store = new LoggedUtxoStore();
    store.seed(
      pkh,
      makeReconciledState(pkh, [simpleFirstName, coinbaseFirstName], 60_000n, "blk-60000", [note])
    );

    let attempt = 0;
    const transport = makeMockTransport({
      snapshot: makeVerifiedSnapshot(60_000n, "blk-60000", simpleFirstName, 2_000_000n, coinbaseFirstName, 0n),
      log: store.log,
      onBroadcast: async () => {
        attempt += 1;
        if (attempt === 1) {
          return {
            acceptedCount: 0,
            requiredK: 2,
            perUpstream: [
              {
                origin: "https://grpc.nockanalytics.com",
                ok: false,
                error: "operator_error:poke_failed",
              },
              {
                origin: "https://rpc.nockchain.net",
                ok: false,
                error: "operator_error:invalid_request",
              },
            ],
          };
        }
        return {
          acceptedCount: 2,
          requiredK: 2,
          perUpstream: [
            { origin: "https://grpc.nockanalytics.com", ok: true },
            { origin: "https://rpc.nockchain.net", ok: true },
          ],
        };
      },
    });

    const first = await executeSend({
      vault,
      wasmApi,
      transport,
      utxoStore: store,
      settings: DEFAULT_WALLET_SETTINGS,
      accountIndex: 0,
      recipientPkh,
      amountNicks: 100_000n,
      nowMs: 2_000,
    });
    expect(first).toMatchObject({ ok: false, code: "broadcast_failed" });
    expect(store.peek(pkh)?.notes.get(note.noteId)?.lifecycle).toBe("available");
    expect(store.peek(pkh)?.reservations.size).toBe(0);

    // Retry exact same deterministic send -> MUST succeed with identical txId and zero duplicate activities!
    const retry = await executeSend({
      vault,
      wasmApi,
      transport,
      utxoStore: store,
      settings: DEFAULT_WALLET_SETTINGS,
      accountIndex: 0,
      recipientPkh,
      amountNicks: 100_000n,
      nowMs: 3_000,
    });
    expect(retry.ok).toBe(true);
    if (!retry.ok || first.ok) throw new Error("unexpected");
    expect(retry.txId).toBe(first.txId);
    expect(store.peek(pkh)?.activities.filter((a) => a.id === retry.txId)).toHaveLength(1);
    expect(store.peek(pkh)?.notes.get(note.noteId)?.lifecycle).toBe("in_flight");
  });

  it("partial_broadcast_preserves_inflight: never rolls back when acceptedCount > 0 < requiredK, and kernel refuses subsequent rollback", async () => {
    const { vault, pkh, simpleFirstName, coinbaseFirstName } = await createUnlockedTestVault();
    const note = makeNote({
      nameFirst: simpleFirstName,
      idSeed: 5n,
      originPage: 55_000n,
      assetsNicks: 2_000_000n,
      lockKind: "simple",
    });

    const store = new LoggedUtxoStore();
    store.seed(
      pkh,
      makeReconciledState(pkh, [simpleFirstName, coinbaseFirstName], 60_000n, "blk-60000", [note])
    );

    const transport = makeMockTransport({
      snapshot: makeVerifiedSnapshot(60_000n, "blk-60000", simpleFirstName, 2_000_000n, coinbaseFirstName, 0n),
      log: store.log,
      onBroadcast: async () => ({
        acceptedCount: 1,
        requiredK: 2,
        perUpstream: [
          { origin: "https://grpc.nockanalytics.com", ok: true },
          { origin: "https://rpc.nockchain.net", ok: false, error: "503" },
        ],
      }),
    });

    const res = await executeSend({
      vault,
      wasmApi,
      transport,
      utxoStore: store,
      settings: DEFAULT_WALLET_SETTINGS,
      accountIndex: 0,
      recipientPkh,
      amountNicks: 100_000n,
      nowMs: 2_000,
    });

    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("expected partial broadcast failure");
    expect(res.code).toBe("partial_broadcast_quorum_not_met");
    expect(res.txId).toBeDefined();
    const persisted = store.peek(pkh);
    expect(persisted?.notes.get(note.noteId)?.lifecycle).toBe("in_flight");
    expect(persisted?.reservations.get(res.txId ?? "")?.status).toBe("broadcasted");

    // Kernel itself MUST refuse rollback on this broadcasted state!
    if (persisted === undefined || res.txId === undefined) throw new Error("unreachable");
    const illegalRollback = reduceUtxo(persisted, {
      type: "rollback",
      txId: res.txId,
      reason: "attempt_illegal_rollback",
      nowMs: 2_500,
    });
    expect(illegalRollback).toMatchObject({
      ok: false,
      code: "reservation_already_broadcasted",
    });
  });

  it("broadcast_throw_and_malformed_preserve_inflight: keeps inputs in_flight on transport throw, count mismatch, or requiredK downgrade", async () => {
    const { vault, pkh, simpleFirstName, coinbaseFirstName } = await createUnlockedTestVault();
    const note = makeNote({
      nameFirst: simpleFirstName,
      idSeed: 6n,
      originPage: 55_000n,
      assetsNicks: 2_000_000n,
      lockKind: "simple",
    });

    const badBroadcasts: readonly {
      label: string;
      handler: () => Promise<BroadcastResult>;
    }[] = [
      {
        label: "transport_throw",
        handler: async () => {
          throw new Error("socket reset mid-fanout");
        },
      },
      {
        label: "accepted_count_mismatch",
        handler: async () => ({
          acceptedCount: 2,
          requiredK: 2,
          perUpstream: [
            { origin: "https://grpc.nockanalytics.com", ok: true },
            { origin: "https://rpc.nockchain.net", ok: false },
          ],
        }),
      },
      {
        label: "requiredK_downgrade",
        handler: async () => ({
          acceptedCount: 1,
          requiredK: 1, // settings.requiredK === 2!
          perUpstream: [{ origin: "https://grpc.nockanalytics.com", ok: true }],
        }),
      },
    ];

    const twoOfTwoSettings = {
      ...DEFAULT_WALLET_SETTINGS,
      rpcEndpoints: DEFAULT_WALLET_SETTINGS.rpcEndpoints.map((ep) => ({ ...ep, enabled: true })),
      requiredK: 2,
    };

    for (const tc of badBroadcasts) {
      const store = new LoggedUtxoStore();
      store.seed(
        pkh,
        makeReconciledState(
          pkh,
          [simpleFirstName, coinbaseFirstName],
          60_000n,
          "blk-60000",
          [note],
          computeNetworkProvenance(twoOfTwoSettings)
        )
      );
      const transport = makeMockTransport({
        snapshot: makeVerifiedSnapshot(60_000n, "blk-60000", simpleFirstName, 2_000_000n, coinbaseFirstName, 0n),
        log: store.log,
        onBroadcast: tc.handler,
      });

      const res = await executeSend({
        vault,
        wasmApi,
        transport,
        utxoStore: store,
        settings: twoOfTwoSettings,
        accountIndex: 0,
        recipientPkh,
        amountNicks: 100_000n,
        nowMs: 2_000,
      });

      expect(res, tc.label).toMatchObject({ ok: false, code: "broadcast_uncertain" });
      expect(store.log, tc.label).toEqual(["getState", "setState:reserved", "broadcastTransaction"]);
      expect(store.peek(pkh)?.notes.get(note.noteId)?.lifecycle, tc.label).toBe("in_flight");
    }
  });

  it("persist_failure_boundaries: handles setState throws at reserve, rollback, and mark_broadcasted cleanly", async () => {
    const { vault, pkh, simpleFirstName, coinbaseFirstName } = await createUnlockedTestVault();
    const note = makeNote({
      nameFirst: simpleFirstName,
      idSeed: 7n,
      originPage: 55_000n,
      assetsNicks: 2_000_000n,
      lockKind: "simple",
    });

    // 1. Throw on reserve persist (call #1) -> zero broadcasts, returns currentState
    const s1 = new LoggedUtxoStore();
    const init1 = makeReconciledState(pkh, [simpleFirstName, coinbaseFirstName], 60_000n, "blk-60000", [note]);
    s1.seed(pkh, init1);
    s1.throwOnSetCallNumber = 1;
    const t1 = makeMockTransport({
      snapshot: makeVerifiedSnapshot(60_000n, "blk-60000", simpleFirstName, 2_000_000n, coinbaseFirstName, 0n),
      log: s1.log,
      onBroadcast: async () => {
        throw new Error("must not broadcast");
      },
    });
    const r1 = await executeSend({
      vault,
      wasmApi,
      transport: t1,
      utxoStore: s1,
      settings: DEFAULT_WALLET_SETTINGS,
      accountIndex: 0,
      recipientPkh,
      amountNicks: 100_000n,
      nowMs: 2_000,
    });
    expect(r1).toMatchObject({ ok: false, code: "persistence_failed", utxoState: init1 });
    expect(t1.broadcastPayloads).toHaveLength(0);

    // 2. Throw on rollback persist after acceptedCount === 0 (call #2) -> returns reserved.state
    const s2 = new LoggedUtxoStore();
    s2.seed(pkh, makeReconciledState(pkh, [simpleFirstName, coinbaseFirstName], 60_000n, "blk-60000", [note]));
    s2.throwOnSetCallNumber = 2;
    const t2 = makeMockTransport({
      snapshot: makeVerifiedSnapshot(60_000n, "blk-60000", simpleFirstName, 2_000_000n, coinbaseFirstName, 0n),
      log: s2.log,
      onBroadcast: async () => ({
        acceptedCount: 0,
        requiredK: 2,
        perUpstream: [
          {
            origin: "https://grpc.nockanalytics.com",
            ok: false,
            error: "operator_error:poke_failed",
          },
          {
            origin: "https://rpc.nockchain.net",
            ok: false,
            error: "operator_error:invalid_request",
          },
        ],
      }),
    });
    const r2 = await executeSend({
      vault,
      wasmApi,
      transport: t2,
      utxoStore: s2,
      settings: DEFAULT_WALLET_SETTINGS,
      accountIndex: 0,
      recipientPkh,
      amountNicks: 100_000n,
      nowMs: 2_000,
    });
    expect(r2).toMatchObject({ ok: false, code: "persistence_failed" });
    if (!r2.ok) {
      expect(r2.utxoState?.notes.get(note.noteId)?.lifecycle).toBe("in_flight");
    }

    // 3. Throw on mark_broadcasted persist after acceptedCount === 2 (call #2) -> returns reserved.state, zero rollback
    const s3 = new LoggedUtxoStore();
    s3.seed(pkh, makeReconciledState(pkh, [simpleFirstName, coinbaseFirstName], 60_000n, "blk-60000", [note]));
    s3.throwOnSetCallNumber = 2;
    const t3 = makeMockTransport({
      snapshot: makeVerifiedSnapshot(60_000n, "blk-60000", simpleFirstName, 2_000_000n, coinbaseFirstName, 0n),
      log: s3.log,
      onBroadcast: async () => ({
        acceptedCount: 2,
        requiredK: 2,
        perUpstream: [
          { origin: "https://grpc.nockanalytics.com", ok: true },
          { origin: "https://rpc.nockchain.net", ok: true },
        ],
      }),
    });
    const r3 = await executeSend({
      vault,
      wasmApi,
      transport: t3,
      utxoStore: s3,
      settings: DEFAULT_WALLET_SETTINGS,
      accountIndex: 0,
      recipientPkh,
      amountNicks: 100_000n,
      nowMs: 2_000,
    });
    expect(r3).toMatchObject({ ok: false, code: "persistence_failed" });
    expect(s3.log).toEqual([
      "getState",
      "setState:reserved",
      "broadcastTransaction",
      "setState:broadcasted",
    ]);
    if (!r3.ok) {
      expect(r3.utxoState?.notes.get(note.noteId)?.lifecycle).toBe("in_flight");
    }
  });

  it("concurrent_double_click: serializes overlapping sends via withAccountLock so only 1 succeeds and 0 double-spends occur", async () => {
    const { vault, pkh, simpleFirstName, coinbaseFirstName } = await createUnlockedTestVault();
    const loneNote = makeNote({
      nameFirst: simpleFirstName,
      idSeed: 8n,
      originPage: 55_000n,
      assetsNicks: 2_000_000n,
      lockKind: "simple",
    });

    const store = new LoggedUtxoStore();
    store.seed(
      pkh,
      makeReconciledState(pkh, [simpleFirstName, coinbaseFirstName], 60_000n, "blk-60000", [loneNote])
    );

    const transport = makeMockTransport({
      snapshot: makeVerifiedSnapshot(60_000n, "blk-60000", simpleFirstName, 2_000_000n, coinbaseFirstName, 0n),
      log: store.log,
      onBroadcast: async () => {
        await new Promise((r) => setTimeout(r, 15));
        return {
          acceptedCount: 2,
          requiredK: 2,
          perUpstream: [
            { origin: "https://grpc.nockanalytics.com", ok: true },
            { origin: "https://rpc.nockchain.net", ok: true },
          ],
        };
      },
    });

    const [first, second] = await Promise.all([
      executeSend({
        vault,
        wasmApi,
        transport,
        utxoStore: store,
        settings: DEFAULT_WALLET_SETTINGS,
        accountIndex: 0,
        recipientPkh,
        amountNicks: 100_000n,
        nowMs: 2_000,
      }),
      executeSend({
        vault,
        wasmApi,
        transport,
        utxoStore: store,
        settings: DEFAULT_WALLET_SETTINGS,
        accountIndex: 0,
        recipientPkh,
        amountNicks: 100_000n,
        nowMs: 2_001,
      }),
    ]);

    expect(first.ok).toBe(true);
    expect(second).toMatchObject({ ok: false, code: "insufficient_funds" });
    expect(transport.broadcastPayloads).toHaveLength(1);
  });

  it("non_definitive_zero_accept_and_wysiwys_and_mid_sign_lock: fails closed on ambiguous zero-accept, expectedPlan drift, and lock before broadcast", async () => {
    const { vault, pkh, simpleFirstName, coinbaseFirstName } = await createUnlockedTestVault();
    const note = makeNote({
      nameFirst: simpleFirstName,
      idSeed: 91n,
      originPage: 55_000n,
      assetsNicks: 2_000_000n,
      lockKind: "simple",
    });

    // 1. acceptedCount === 0 with non-definitive upstream error ("timeout") MUST NOT roll back!
    const store1 = new LoggedUtxoStore();
    store1.seed(
      pkh,
      makeReconciledState(pkh, [simpleFirstName, coinbaseFirstName], 60_000n, "blk-60000", [note])
    );
    const t1 = makeMockTransport({
      snapshot: makeVerifiedSnapshot(
        60_000n,
        "blk-60000",
        simpleFirstName,
        2_000_000n,
        coinbaseFirstName,
        0n
      ),
      log: store1.log,
      onBroadcast: async () => ({
        acceptedCount: 0,
        requiredK: 2,
        perUpstream: [
          { origin: "https://grpc.nockanalytics.com", ok: false, error: "timeout" },
          { origin: "https://rpc.nockchain.net", ok: false, error: "operator_error:internal_error" },
        ],
      }),
    });
    const uncertainRes = await executeSend({
      vault,
      wasmApi,
      transport: t1,
      utxoStore: store1,
      settings: DEFAULT_WALLET_SETTINGS,
      accountIndex: 0,
      recipientPkh,
      amountNicks: 100_000n,
      nowMs: 2_000,
    });
    expect(uncertainRes).toMatchObject({ ok: false, code: "broadcast_uncertain" });
    expect(store1.peek(pkh)?.notes.get(note.noteId)?.lifecycle).toBe("in_flight");
    expect(store1.peek(pkh)?.reservations.size).toBe(1);

    // 2. WYSIWYS expectedPlan mismatch aborts BEFORE signing, reserving, or broadcasting
    const store2 = new LoggedUtxoStore();
    store2.seed(
      pkh,
      makeReconciledState(pkh, [simpleFirstName, coinbaseFirstName], 60_000n, "blk-60000", [note])
    );
    const t2 = makeMockTransport({
      snapshot: makeVerifiedSnapshot(
        60_000n,
        "blk-60000",
        simpleFirstName,
        2_000_000n,
        coinbaseFirstName,
        0n
      ),
      log: store2.log,
      onBroadcast: async () => {
        throw new Error("must not broadcast on WYSIWYS mismatch");
      },
    });
    const mismatched = await executeSend({
      vault,
      wasmApi,
      transport: t2,
      utxoStore: store2,
      settings: DEFAULT_WALLET_SETTINGS,
      accountIndex: 0,
      recipientPkh,
      amountNicks: 100_000n,
      expectedPlan: {
        inputNoteIds: [note.noteId],
        selectedTotalNicks: note.assetsNicks,
        amountNicks: 99_999n, // differs from reviewed/re-planned amount!
        feeNicks: 258_048n,
        minimumFeeNicks: 258_048n,
        changeNicks: note.assetsNicks - 99_999n - 258_048n,
      },
      nowMs: 2_000,
    });
    expect(mismatched).toMatchObject({ ok: false, code: "intent_mismatch" });
    expect(t2.broadcastPayloads).toHaveLength(0);
    expect(store2.peek(pkh)?.reservations.size).toBe(0);

    // 3. Locking the vault between signing and reserving aborts before reserve or broadcast
    const store3 = new LoggedUtxoStore();
    store3.seed(
      pkh,
      makeReconciledState(pkh, [simpleFirstName, coinbaseFirstName], 60_000n, "blk-60000", [note])
    );
    const t3 = makeMockTransport({
      snapshot: makeVerifiedSnapshot(
        60_000n,
        "blk-60000",
        simpleFirstName,
        2_000_000n,
        coinbaseFirstName,
        0n
      ),
      log: store3.log,
      onBroadcast: async () => {
        throw new Error("must not broadcast after lock");
      },
    });
    const origWithSigningKey = vault.withAccountSigningKey.bind(vault);
    const spyVault = Object.create(vault) as WalletVault;
    spyVault.withAccountSigningKey = async (idx, fn) => {
      const res = await origWithSigningKey(idx, fn);
      vault.lock();
      return res;
    };
    const lockedMidSign = await executeSend({
      vault: spyVault,
      wasmApi,
      transport: t3,
      utxoStore: store3,
      settings: DEFAULT_WALLET_SETTINGS,
      accountIndex: 0,
      recipientPkh,
      amountNicks: 100_000n,
      nowMs: 2_000,
    });
    expect(lockedMidSign).toMatchObject({ ok: false, code: "vault_error" });
    expect(t3.broadcastPayloads).toHaveLength(0);
    expect(store3.peek(pkh)?.reservations.size).toBe(0);
  });
});
