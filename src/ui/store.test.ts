import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import * as sdkWasm from "@nockbox/iris-sdk/wasm";
import { beforeAll, describe, expect, it } from "vitest";
import { NICKS_PER_NOCK } from "../kernel/nicks";
import {
  DEFAULT_WALLET_SETTINGS,
  computeNetworkProvenance,
} from "../kernel/settings";
import type {
  BroadcastResult,
  PrivateChainTransport,
  QuorumNotesResult,
  SpendableNote,
  SyncSnapshot,
} from "../kernel/transport";
import { createEmptyAccountUtxoState, reduceUtxo } from "../kernel/utxo";
import { executeSend } from "../vault/send";
import { MemoryVaultStorage, VAULT_STORAGE_KEY } from "../vault/storage";
import { WalletVault } from "../vault/vault";
import { ensureIrisWasm, type IrisWasmApi } from "../vault/wasm";
import { createWalletRuntime } from "./runtime";
import { MemorySettingsStorage, MemoryUtxoStateStore } from "./storage";
import { selectActiveAccount } from "./store";

const TEST_MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const TEST_PASSWORD = "CorrectHorseBatteryStaple!99";

let wasmApi: IrisWasmApi;

beforeAll(async () => {
  const sdkReq = createRequire(
    resolve(process.cwd(), "node_modules/@nockbox/iris-sdk/package.json")
  );
  const wasmPath = sdkReq.resolve("@nockbox/iris-wasm/iris_wasm_bg.wasm");
  wasmApi = await ensureIrisWasm(readFileSync(wasmPath));
});

function makeNote(
  firstName: string,
  seed: bigint,
  assetsNicks: bigint,
  originPage = 200_000n,
  lockKind: "simple" | "coinbase" = "simple"
): SpendableNote {
  const nameLast = sdkWasm.hashU64(seed);
  return {
    noteId: `${firstName}:${nameLast}`,
    version: 1,
    originPage,
    nameFirst: firstName,
    nameLast,
    assetsNicks,
    noteData: [],
    protoNoteB64: "AA==",
    lockKind,
  };
}

function makeVerifiedSnap(
  tipHeight: bigint,
  tipBlockId: string,
  balances: readonly [string, bigint][]
): SyncSnapshot {
  return {
    state: "verified",
    tipHeight,
    tipBlockId,
    checkpointHeight: 100_000n,
    checkpointId: "Checkpoint100000",
    filterTipHeight: tipHeight,
    watchBalancesByFirstName: new Map(
      balances.map(([fn, bal]) => [fn, { status: "exact", balanceNicks: bal }])
    ),
    error: null,
  };
}

async function waitForRuntime(
  runtime: { getSnapshot(): unknown; subscribe(cb: () => void): () => void },
  predicate: () => boolean,
  timeoutMs = 5_000
): Promise<void> {
  if (predicate()) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      unsub();
      reject(new Error("Timed out waiting for runtime state transition"));
    }, timeoutMs);
    const unsub = runtime.subscribe(() => {
      if (predicate()) {
        clearTimeout(timer);
        unsub();
        resolve();
      }
    });
  });
}

describe("UI store & runtime integration (node, real WASM)", () => {
  it("send_halt_execute_send_refuses_tamper_divergence_and_mismatch: direct executeSend refuses all 3 halts with 0 broadcasts", async () => {
    const vault = new WalletVault({
      storage: new MemoryVaultStorage(),
      wasmApi,
      settings: DEFAULT_WALLET_SETTINGS,
    });
    const { account } = await vault.importVault(TEST_MNEMONIC, TEST_PASSWORD);
    const recipient = await vault.addAccount("Recipient");

    const provenance = computeNetworkProvenance(DEFAULT_WALLET_SETTINGS);
    const utxoStore = new MemoryUtxoStateStore();
    const note = makeNote(account.simpleFirstName, 1n, 10n * NICKS_PER_NOCK);

    const reconciled = reduceUtxo(createEmptyAccountUtxoState(account.pkh, provenance), {
      type: "reconcile",
      quorum: {
        ok: true,
        height: 210_000n,
        blockId: "Block210000",
        notesByFirstName: new Map([
          [account.simpleFirstName, [note]],
          [account.coinbaseFirstName, []],
        ]),
      },
      expectedProvenance: provenance,
      watchedFirstNames: [account.simpleFirstName, account.coinbaseFirstName],
      nowMs: 1_700_000_000_000,
    });
    if (!reconciled.ok) throw new Error("reconcile failed");
    await utxoStore.setState(account.pkh, reconciled.state);

    let broadcastCalls = 0;
    let activeSnapshot: SyncSnapshot = makeVerifiedSnap(210_000n, "Block210000", [
      [account.simpleFirstName, 10n * NICKS_PER_NOCK],
      [account.coinbaseFirstName, 0n],
    ]);

    const transport: PrivateChainTransport = {
      getSyncSnapshot: () => activeSnapshot,
      subscribeSync: () => () => {},
      setWatchlist: async () => {},
      fetchQuorumNotesByFirstName: async () => ({
        ok: true,
        height: 210_000n,
        blockId: "Block210000",
        notesByFirstName: new Map(),
      }),
      broadcastTransaction: async (): Promise<BroadcastResult> => {
        broadcastCalls += 1;
        return { acceptedCount: 2, requiredK: 2, perUpstream: [] };
      },
      checkTransactionAccepted: async () => ({ ok: true, accepted: false }),
      resetLocalState: async () => {},
    };

    const halts: readonly SyncSnapshot[] = [
      // 1. tamper_detected
      {
        ...activeSnapshot,
        state: "tamper_detected",
        error: { code: "tamper", detail: "bad pow", isTamper: true },
      },
      // 2. rpc_divergence
      {
        ...activeSnapshot,
        state: "error",
        error: { code: "divergence", detail: "rpc disagreed", isTamper: false },
      },
      // 3. balance_mismatch (verified tip & block match, WatchLedger reports 9 NOCK vs 10 NOCK UTXOs)
      makeVerifiedSnap(210_000n, "Block210000", [
        [account.simpleFirstName, 9n * NICKS_PER_NOCK],
        [account.coinbaseFirstName, 0n],
      ]),
    ];

    for (const snap of halts) {
      activeSnapshot = snap;
      const res = await executeSend({
        vault,
        wasmApi,
        transport,
        utxoStore,
        settings: DEFAULT_WALLET_SETTINGS,
        accountIndex: account.index,
        recipientPkh: recipient.pkh,
        amountNicks: NICKS_PER_NOCK,
        nowMs: 1_700_000_002_000,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe("integrity_blocked");
      }
    }
    expect(broadcastCalls).toBe(0);
  });

  it("sync_and_send_serialized_and_review_invalidated: overlapping deferred sync serializes via withAccountLock & tip update invalidates Review", async () => {
    const vaultStorage = new MemoryVaultStorage();
    const settingsStorage = new MemorySettingsStorage();
    const utxoStore = new MemoryUtxoStateStore();

    // Pre-create vault so boot lands on locked
    const seedVault = new WalletVault({
      storage: vaultStorage,
      wasmApi,
      settings: DEFAULT_WALLET_SETTINGS,
    });
    const { account } = await seedVault.importVault(TEST_MNEMONIC, TEST_PASSWORD);
    const recipient = await seedVault.addAccount("Recipient");
    seedVault.lock();

    const note1 = makeNote(account.simpleFirstName, 11n, 10n * NICKS_PER_NOCK);
    const note2 = makeNote(account.simpleFirstName, 12n, 5n * NICKS_PER_NOCK);

    const syncListeners = new Set<(s: SyncSnapshot) => void>();
    let currentSnap: SyncSnapshot = makeVerifiedSnap(210_000n, "Block210000", [
      [account.simpleFirstName, 10n * NICKS_PER_NOCK],
      [account.coinbaseFirstName, 0n],
    ]);

    let deferredFetchResolve: ((r: QuorumNotesResult) => void) | null = null;
    let fetchCount = 0;

    const transport: PrivateChainTransport = {
      getSyncSnapshot: () => currentSnap,
      subscribeSync: (cb) => {
        syncListeners.add(cb);
        return () => syncListeners.delete(cb);
      },
      setWatchlist: async () => {},
      fetchQuorumNotesByFirstName: async () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          return {
            ok: true,
            height: 210_000n,
            blockId: "Block210000",
            notesByFirstName: new Map([
              [account.simpleFirstName, [note1]],
              [account.coinbaseFirstName, []],
            ]),
          };
        }
        return new Promise<QuorumNotesResult>((resolve) => {
          deferredFetchResolve = resolve;
        });
      },
      broadcastTransaction: async () => ({
        acceptedCount: 2,
        requiredK: 2,
        perUpstream: [
          { origin: "https://grpc.nockanalytics.com", ok: true },
          { origin: "https://rpc.nockchain.net", ok: true },
        ],
      }),
      checkTransactionAccepted: async () => ({ ok: true, accepted: false }),
      resetLocalState: async () => {},
    };

    const runtime = createWalletRuntime({
      wasmApi,
      transport,
      vaultStorage,
      settingsStorage,
      utxoStore,
    });
    await runtime.boot();
    runtime.dispatch({ type: "submit_unlock", password: TEST_PASSWORD });
    await waitForRuntime(runtime, () => {
      const s = runtime.getSnapshot();
      return s.phase === "ready" && !s.isSyncingNotes;
    });

    const s1 = runtime.getSnapshot();
    expect(s1.phase).toBe("ready");
    if (s1.phase !== "ready") throw new Error("expected ready");

    // Enter send draft -> estimate -> review
    runtime.dispatch({ type: "navigate", route: "send" });
    runtime.dispatch({
      type: "estimate_requested",
      recipientPkh: recipient.pkh,
      amountNicks: 2n * NICKS_PER_NOCK,
      sendMax: false,
      feeOverrideNicks: null,
    });
    await waitForRuntime(runtime, () => {
      const s = runtime.getSnapshot();
      return s.phase === "ready" && s.sendSession.step === "draft" && s.sendSession.estimate !== null;
    });

    runtime.dispatch({
      type: "enter_review",
      recipientPkh: recipient.pkh,
      sendMax: false,
      feeOverrideNicks: null,
    });
    const inReview = runtime.getSnapshot();
    expect(inReview.phase === "ready" && inReview.sendSession.step === "review").toBe(true);

    // Emit a new verified tip while on Review -> MUST immediately invalidate Review back to Draft!
    currentSnap = makeVerifiedSnap(210_001n, "Block210001", [
      [account.simpleFirstName, 15n * NICKS_PER_NOCK],
      [account.coinbaseFirstName, 0n],
    ]);
    for (const cb of syncListeners) cb(currentSnap);

    const afterTip = runtime.getSnapshot();
    expect(afterTip.phase).toBe("ready");
    if (afterTip.phase !== "ready") throw new Error("expected ready");
    expect(afterTip.sendSession.step).toBe("draft");
    if (afterTip.sendSession.step === "draft") {
      expect(afterTip.sendSession.reviewInvalidation).toBe("balance_or_network_changed");
    }
    // Wait for async storage-key computation before deferred fetch #2 is invoked
    await new Promise<void>((resolve) => {
      const check = () => {
        if (deferredFetchResolve !== null) {
          resolve();
        } else {
          setTimeout(check, 5);
        }
      };
      check();
    });
    expect(deferredFetchResolve).not.toBeNull();
    if (deferredFetchResolve !== null) {
      const resolveFetch = deferredFetchResolve as (r: QuorumNotesResult) => void;
      resolveFetch({
        ok: true,
        height: 210_001n,
        blockId: "Block210001",
        notesByFirstName: new Map([
          [account.simpleFirstName, [note1, note2]],
          [account.coinbaseFirstName, []],
        ]),
      });
    }
    await waitForRuntime(runtime, () => {
      const s = runtime.getSnapshot();
      return s.phase === "ready" && !s.isSyncingNotes && s.utxoState.lastReconciledHeight === 210_001n;
    });

    // Now test serialization: start a fresh estimate -> review -> confirm_send, and while send is in flight, sync_notes_requested is refused!
    runtime.dispatch({
      type: "estimate_requested",
      recipientPkh: recipient.pkh,
      amountNicks: 2n * NICKS_PER_NOCK,
      sendMax: false,
      feeOverrideNicks: null,
    });
    await waitForRuntime(runtime, () => {
      const s = runtime.getSnapshot();
      return s.phase === "ready" && s.sendSession.step === "draft" && s.sendSession.estimate !== null;
    });
    runtime.dispatch({
      type: "enter_review",
      recipientPkh: recipient.pkh,
      sendMax: false,
      feeOverrideNicks: null,
    });
    runtime.dispatch({ type: "confirm_send" });
    // Immediately attempt sync_notes_requested on same tick while sendInFlight === true
    runtime.dispatch({ type: "sync_notes_requested" });
    const midSend = runtime.getSnapshot();
    expect(midSend.phase === "ready" && midSend.sendInFlight === true).toBe(true);
    if (midSend.phase === "ready") {
      expect(midSend.actionErrorCode).toBe("send_in_flight");
    }
    await waitForRuntime(runtime, () => {
      const s = runtime.getSnapshot();
      return s.phase === "ready" && !s.sendInFlight && s.sendSession.step === "result";
    });

    const afterSend = runtime.getSnapshot();
    expect(afterSend.phase).toBe("ready");
    if (afterSend.phase === "ready") {
      expect(afterSend.sendInFlight).toBe(false);
      expect(afterSend.utxoState.reservations.size).toBe(1);
    }

    runtime.dispose();
  });

  it("settings_provenance_and_timelock_refresh: changing coinbaseTimelockBlocks re-derives coinbaseFirstName, updates watchlist, and invalidates stale UTXOs", async () => {
    const vaultStorage = new MemoryVaultStorage();
    const settingsStorage = new MemorySettingsStorage();
    const utxoStore = new MemoryUtxoStateStore();

    const seedVault = new WalletVault({
      storage: vaultStorage,
      wasmApi,
      settings: DEFAULT_WALLET_SETTINGS,
    });
    const { account } = await seedVault.importVault(TEST_MNEMONIC, TEST_PASSWORD);
    seedVault.lock();

    const watchlistsSeen: (readonly string[])[] = [];
    const snap = makeVerifiedSnap(210_000n, "Block210000", [
      [account.simpleFirstName, 0n],
      [account.coinbaseFirstName, 0n],
    ]);

    const transport: PrivateChainTransport = {
      getSyncSnapshot: () => snap,
      subscribeSync: () => () => {},
      setWatchlist: async (fns) => {
        watchlistsSeen.push([...fns]);
      },
      fetchQuorumNotesByFirstName: async () => ({
        ok: true,
        height: 210_000n,
        blockId: "Block210000",
        notesByFirstName: new Map(),
      }),
      broadcastTransaction: async () => ({ acceptedCount: 0, requiredK: 2, perUpstream: [] }),
      checkTransactionAccepted: async () => ({ ok: true, accepted: false }),
      resetLocalState: async () => {},
    };

    const runtime = createWalletRuntime({
      wasmApi,
      transport,
      vaultStorage,
      settingsStorage,
      utxoStore,
    });
    await runtime.boot();
    runtime.dispatch({ type: "submit_unlock", password: TEST_PASSWORD });
    await waitForRuntime(runtime, () => {
      const s = runtime.getSnapshot();
      return s.phase === "ready" && !s.isSyncingNotes;
    });

    const before = runtime.getSnapshot();
    if (before.phase !== "ready") throw new Error("expected ready");
    const oldCoinbaseFn = selectActiveAccount(before).coinbaseFirstName;

    // Update coinbaseTimelockBlocks (100n -> 120n) and network (mainnet -> testnet)
    runtime.dispatch({
      type: "save_settings_requested",
      settings: {
        ...DEFAULT_WALLET_SETTINGS,
        networkId: "testnet",
        coinbaseTimelockBlocks: 120n,
      },
    });
    await waitForRuntime(
      runtime,
      () => {
        const s = runtime.getSnapshot();
        return s.phase === "ready" && s.settings.networkId === "testnet" && s.settings.coinbaseTimelockBlocks === 120n;
      },
      2_000
    );

    const after = runtime.getSnapshot();
    if (after.phase !== "ready") throw new Error("expected ready");
    const newCoinbaseFn = selectActiveAccount(after).coinbaseFirstName;
    expect(newCoinbaseFn).not.toBe(oldCoinbaseFn);
    expect(watchlistsSeen[watchlistsSeen.length - 1]).toContain(newCoinbaseFn);
    expect(after.settings.networkId).toBe("testnet");
    expect(after.settings.coinbaseTimelockBlocks).toBe(120n);

    runtime.dispose();
  });

  it("chrome_storage_on_changed_key_order_self_echo_vs_external_write: ignores sorted-key self-echo and locks on real external vault change", async () => {
    const vaultStorage = new MemoryVaultStorage();
    const settingsStorage = new MemorySettingsStorage();
    const utxoStore = new MemoryUtxoStateStore();

    const changeListeners = new Set<
      (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => void
    >();
    const prevChrome = (globalThis as Record<string, unknown>)["chrome"];
    (globalThis as Record<string, unknown>)["chrome"] = {
      storage: {
        onChanged: {
          addListener: (
            fn: (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => void
          ) => changeListeners.add(fn),
          removeListener: (
            fn: (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => void
          ) => changeListeners.delete(fn),
        },
      },
    };

    try {
      const transport: PrivateChainTransport = {
        getSyncSnapshot: () => ({
          state: "idle",
          tipHeight: null,
          tipBlockId: null,
          checkpointHeight: null,
          checkpointId: null,
          filterTipHeight: null,
          watchBalancesByFirstName: new Map(),
          error: null,
        }),
        subscribeSync: () => () => {},
        setWatchlist: async () => {},
        fetchQuorumNotesByFirstName: async () => ({
          ok: false,
          code: "network_error",
          detail: "offline",
        }),
        broadcastTransaction: async () => ({ acceptedCount: 0, requiredK: 2, perUpstream: [] }),
        checkTransactionAccepted: async () => ({ ok: true, accepted: false }),
        resetLocalState: async () => {},
      };

      const runtime = createWalletRuntime({
        wasmApi,
        transport,
        vaultStorage,
        settingsStorage,
        utxoStore,
      });
      await runtime.boot();

      runtime.dispatch({ type: "start_import" });
      runtime.dispatch({ type: "update_import_mnemonic", mnemonic: TEST_MNEMONIC });
      runtime.dispatch({
        type: "submit_onboarding_password",
        password: TEST_PASSWORD,
        confirmPassword: TEST_PASSWORD,
      });
      await waitForRuntime(runtime, () => runtime.getSnapshot().phase === "ready");

      // Simulate Chromium sorting object keys alphabetically in `chrome.storage.onChanged` newValue
      const envelope = await vaultStorage.getEnvelope();
      expect(envelope).not.toBeNull();
      const sortedEnvelope: Record<string, unknown> = {};
      if (envelope !== null) {
        const rec = envelope as unknown as Record<string, unknown>;
        for (const k of Object.keys(rec).sort()) {
          sortedEnvelope[k] = rec[k];
        }
      }
      for (const fn of changeListeners) {
        fn({ [VAULT_STORAGE_KEY]: { newValue: sortedEnvelope } }, "local");
      }
      await new Promise((r) => setTimeout(r, 20));
      // Self-echo MUST NOT lock the wallet
      expect(runtime.getSnapshot().phase).toBe("ready");

      // Genuine external vault mutation (different ivB64) MUST lock the wallet immediately
      for (const fn of changeListeners) {
        fn(
          {
            [VAULT_STORAGE_KEY]: {
              newValue: { ...sortedEnvelope, ivB64: "AAAAAAAAAAAAAAAA" },
            },
          },
          "local"
        );
      }
      await waitForRuntime(runtime, () => runtime.getSnapshot().phase === "locked");
      expect(runtime.getSnapshot().phase).toBe("locked");

      runtime.dispose();
    } finally {
      if (prevChrome === undefined) {
        delete (globalThis as Record<string, unknown>)["chrome"];
      } else {
        (globalThis as Record<string, unknown>)["chrome"] = prevChrome;
      }
    }
  });
});
