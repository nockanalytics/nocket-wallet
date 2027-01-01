// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import * as sdkWasm from "@nockbox/iris-sdk/wasm";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { encode as encodeQr } from "uqr";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  NICKS_PER_NOCK,
  formatNicks,
  formatNicksToNock,
  parseNockToNicksFloor,
} from "../kernel/nicks";
import { DEFAULT_WALLET_SETTINGS, computeNetworkProvenance } from "../kernel/settings";
import type {
  BroadcastResult,
  PrivateChainTransport,
  QuorumNotesResult,
  SpendableNote,
  SyncSnapshot,
  TxAcceptedResult,
} from "../kernel/transport";
import { createEmptyAccountUtxoState, reduceUtxo } from "../kernel/utxo";
import { MemoryVaultStorage } from "../vault/storage";
import { WalletVault } from "../vault/vault";
import { ensureIrisWasm, type IrisWasmApi } from "../vault/wasm";
import { WalletApp } from "./WalletApp";
import { createWalletRuntime, type WalletRuntime } from "./runtime";
import { MemorySettingsStorage, MemoryUtxoStateStore } from "./storage";
import { reduceWalletUi, selectActiveAccount } from "./store";

const TEST_MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const TEST_PASSWORD = "CorrectHorseBatteryStaple!99";

function serializeForSecretScan(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
}

let wasmApi: IrisWasmApi;

beforeAll(async () => {
  const sdkReq = createRequire(
    resolve(process.cwd(), "node_modules/@nockbox/iris-sdk/package.json")
  );
  const wasmPath = sdkReq.resolve("@nockbox/iris-wasm/iris_wasm_bg.wasm");
  wasmApi = await ensureIrisWasm(readFileSync(wasmPath));
});

afterEach(() => {
  cleanup();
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

interface FakeTransportController {
  readonly transport: PrivateChainTransport;
  emitSync(snapshot: SyncSnapshot): void;
  setQuorumResult(res: QuorumNotesResult): void;
  setBroadcastHandler(fn: (rawTx: Uint8Array) => Promise<BroadcastResult>): void;
  setTxAcceptedResult(res: TxAcceptedResult): void;
  getResetCount(): number;
  getBroadcastCount(): number;
}

function createFakeTransport(initialSnapshot: SyncSnapshot): FakeTransportController {
  let snap = initialSnapshot;
  let quorumResult: QuorumNotesResult = {
    ok: true,
    height: initialSnapshot.tipHeight ?? 0n,
    blockId: initialSnapshot.tipBlockId ?? "Block0",
    notesByFirstName: new Map(),
  };
  let txAcceptedResult: TxAcceptedResult = { ok: true, accepted: false };
  let broadcastCount = 0;
  let resetCount = 0;
  let broadcastHandler: (rawTx: Uint8Array) => Promise<BroadcastResult> = async () => ({
    acceptedCount: 2,
    requiredK: 2,
    perUpstream: [
      { origin: "https://grpc.nockanalytics.com", ok: true },
      { origin: "https://rpc.nockchain.net", ok: true },
    ],
  });

  const subs = new Set<(s: SyncSnapshot) => void>();

  const transport: PrivateChainTransport = {
    getSyncSnapshot: () => snap,
    subscribeSync: (cb) => {
      subs.add(cb);
      return () => subs.delete(cb);
    },
    setWatchlist: async () => {},
    fetchQuorumNotesByFirstName: async () => quorumResult,
    broadcastTransaction: async (raw) => {
      broadcastCount += 1;
      return broadcastHandler(raw);
    },
    checkTransactionAccepted: async () => txAcceptedResult,
    resetLocalState: async () => {
      resetCount += 1;
    },
  };

  return {
    transport,
    emitSync: (next) => {
      snap = next;
      for (const cb of subs) cb(next);
    },
    setQuorumResult: (res) => {
      quorumResult = res;
    },
    setBroadcastHandler: (fn) => {
      broadcastHandler = fn;
    },
    setTxAcceptedResult: (res) => {
      txAcceptedResult = res;
    },
    getResetCount: () => resetCount,
    getBroadcastCount: () => broadcastCount,
  };
}

function makeVerifiedSnap(
  tipHeight: bigint,
  tipBlockId: string,
  balances: readonly [string, bigint][],
  checkpointHeight: bigint | null = 100_000n
): SyncSnapshot {
  return {
    state: "verified",
    tipHeight,
    tipBlockId,
    checkpointHeight,
    checkpointId: checkpointHeight === null ? null : `Checkpoint${checkpointHeight.toString()}`,
    filterTipHeight: tipHeight,
    watchBalancesByFirstName: new Map(
      balances.map(([fn, bal]) => [fn, { status: "exact", balanceNicks: bal }])
    ),
    error: null,
  };
}

async function seedUnlockedRuntime(opts?: {
  readonly settings?: typeof DEFAULT_WALLET_SETTINGS;
  readonly now?: () => number;
  readonly timer?: {
    setTimeout(cb: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
  };
  readonly seedUtxoState?: (ctx: {
    readonly accountPkh: string;
    readonly recipientPkh: string;
    readonly simpleFirstName: string;
    readonly coinbaseFirstName: string;
  }) => ReturnType<typeof createEmptyAccountUtxoState>;
}): Promise<{
  readonly runtime: WalletRuntime;
  readonly fake: FakeTransportController;
  readonly vaultStorage: MemoryVaultStorage;
  readonly utxoStore: MemoryUtxoStateStore;
  readonly accountPkh: string;
  readonly recipientPkh: string;
  readonly simpleFirstName: string;
  readonly coinbaseFirstName: string;
}> {
  const settings = opts?.settings ?? DEFAULT_WALLET_SETTINGS;
  const vaultStorage = new MemoryVaultStorage();
  const settingsStorage = new MemorySettingsStorage();
  await settingsStorage.setSettings(settings);
  const utxoStore = new MemoryUtxoStateStore();

  const seedVault = new WalletVault({
    storage: vaultStorage,
    wasmApi,
    settings,
  });
  const { account } = await seedVault.importVault(TEST_MNEMONIC, TEST_PASSWORD);
  const recipient = await seedVault.addAccount("Recipient");
  if (opts?.seedUtxoState !== undefined) {
    utxoStore.setCacheKeyProvider(() => seedVault.getUtxoCacheKey());
    await utxoStore.setState(
      account.pkh,
      opts.seedUtxoState({
        accountPkh: account.pkh,
        recipientPkh: recipient.pkh,
        simpleFirstName: account.simpleFirstName,
        coinbaseFirstName: account.coinbaseFirstName,
      })
    );
  }
  seedVault.lock();

  const initialSnap = makeVerifiedSnap(210_000n, "Block210000", [
    [account.simpleFirstName, 0n],
    [account.coinbaseFirstName, 0n],
  ]);
  const fake = createFakeTransport(initialSnap);
  fake.setQuorumResult({
    ok: true,
    height: 210_000n,
    blockId: "Block210000",
    notesByFirstName: new Map([
      [account.simpleFirstName, []],
      [account.coinbaseFirstName, []],
    ]),
  });

  const runtime = createWalletRuntime({
    wasmApi,
    transport: fake.transport,
    vaultStorage,
    settingsStorage,
    utxoStore,
    now: opts?.now,
    timer: opts?.timer,
  });
  await runtime.boot();

  return {
    runtime,
    fake,
    vaultStorage,
    utxoStore,
    accountPkh: account.pkh,
    recipientPkh: recipient.pkh,
    simpleFirstName: account.simpleFirstName,
    coinbaseFirstName: account.coinbaseFirstName,
  };
}

describe("WalletApp RTL + real WASM integration tests (jsdom)", () => {
  it("auto_lock_and_sleep_drift_wipe_state: window focus after clock jump past autoLockMinutes transitions to locked & drops accounts", async () => {
    let fakeNow = 1_700_000_000_000;
    const noopTimer = {
      // Never fires callback — simulates OS sleep / Chrome throttled timer!
      setTimeout: () => 1,
      clearTimeout: () => {},
    };

    const { runtime } = await seedUnlockedRuntime({
      now: () => fakeNow,
      timer: noopTimer,
    });
    render(<WalletApp runtime={runtime} surface="popup" />);

    // Unlock via LockedScreen
    fireEvent.change(screen.getByTestId("unlock-password-input"), {
      target: { value: TEST_PASSWORD },
    });
    fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
    await waitFor(() => expect(screen.getByTestId("home-screen")).toBeTruthy());
    expect(runtime.getSnapshot().phase).toBe("ready");

    // Advance wall clock past 15-minute auto-lock without firing timer callback
    fakeNow += 16 * 60_000;
    window.dispatchEvent(new Event("focus"));

    await waitFor(() => expect(screen.getByTestId("locked-screen")).toBeTruthy());
    const snap = runtime.getSnapshot();
    expect(snap.phase).toBe("locked");
    expect("accounts" in snap).toBe(false);

    runtime.dispose();
  });

  it("onboarding_create_import_verify_and_wipe_secrets: presence-then-absence on Import cancel/timeout/unmount & Create backup-verify flow", async () => {
    const vaultStorage = new MemoryVaultStorage();
    const settingsStorage = new MemorySettingsStorage();
    const utxoStore = new MemoryUtxoStateStore();
    const fake = createFakeTransport({
      state: "idle",
      tipHeight: null,
      tipBlockId: null,
      checkpointHeight: null,
      checkpointId: null,
      filterTipHeight: null,
      watchBalancesByFirstName: new Map(),
      error: null,
    });

    let idleCb: (() => void) | null = null;
    const controlledTimer = {
      setTimeout: (cb: () => void) => {
        idleCb = cb;
        return 1;
      },
      clearTimeout: () => {
        idleCb = null;
      },
    };
    const rngDraws = [0, 5, 11];
    let drawIdx = 0;

    const runtime = createWalletRuntime({
      wasmApi,
      transport: fake.transport,
      vaultStorage,
      settingsStorage,
      utxoStore,
      timer: controlledTimer,
      challengeRng: () => rngDraws[drawIdx++ % rngDraws.length] ?? 0,
    });
    await runtime.boot();

    const { unmount } = render(<WalletApp runtime={runtime} surface="popup" />);

    // --- 1. Import path: mnemonic stays in local component state (NEVER in WalletUiState) and clears on Cancel ---
    fireEvent.click(screen.getByRole("button", { name: "Import Recovery Phrase" }));
    const importInput1 = screen.getByTestId("import-mnemonic-input") as HTMLTextAreaElement;
    fireEvent.change(importInput1, {
      target: { value: TEST_MNEMONIC },
    });
    expect(importInput1.value).toBe(TEST_MNEMONIC);
    const afterPaste = runtime.getSnapshot();
    expect(afterPaste.phase).toBe("onboarding");
    if (afterPaste.phase === "onboarding") {
      expect(afterPaste.onboarding.step).toBe("import");
      if (afterPaste.onboarding.step === "import") {
        expect(afterPaste.onboarding.idleEpoch).toBeGreaterThan(0);
      }
    }
    expect(serializeForSecretScan(afterPaste)).not.toContain("abandon");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    const afterCancel = runtime.getSnapshot();
    expect(afterCancel.phase === "onboarding" && afterCancel.onboarding.step === "choose").toBe(true);
    expect(serializeForSecretScan(afterCancel)).not.toContain("abandon");

    // --- 2. Import path: idle timeout resets onboarding to choose & clears local input ---
    fireEvent.click(screen.getByRole("button", { name: "Import Recovery Phrase" }));
    const importInput2 = screen.getByTestId("import-mnemonic-input") as HTMLTextAreaElement;
    fireEvent.change(importInput2, {
      target: { value: TEST_MNEMONIC },
    });
    expect(importInput2.value).toBe(TEST_MNEMONIC);
    const beforeTimeout = runtime.getSnapshot();
    expect(
      beforeTimeout.phase === "onboarding" && beforeTimeout.onboarding.step === "import"
    ).toBe(true);
    expect(serializeForSecretScan(beforeTimeout)).not.toContain("abandon");
    expect(idleCb).not.toBeNull();
    if (idleCb !== null) {
      const fireIdle = idleCb as () => void;
      act(() => {
        fireIdle();
      });
    }
    const afterTimeout = runtime.getSnapshot();
    expect(afterTimeout.phase === "onboarding" && afterTimeout.onboarding.step === "choose").toBe(true);
    expect(serializeForSecretScan(afterTimeout)).not.toContain("abandon");

    // --- 3. Import path: unmount wipes onboarding state ---
    fireEvent.click(screen.getByRole("button", { name: "Import Recovery Phrase" }));
    const importInput3 = screen.getByTestId("import-mnemonic-input") as HTMLTextAreaElement;
    fireEvent.change(importInput3, {
      target: { value: TEST_MNEMONIC },
    });
    expect(importInput3.value).toBe(TEST_MNEMONIC);
    const beforeUnmount = runtime.getSnapshot();
    expect(
      beforeUnmount.phase === "onboarding" && beforeUnmount.onboarding.step === "import"
    ).toBe(true);
    unmount();
    const afterUnmount = runtime.getSnapshot();
    expect(afterUnmount.phase === "onboarding" && afterUnmount.onboarding.step === "choose").toBe(true);
    expect(serializeForSecretScan(afterUnmount)).not.toContain("abandon");

    // --- 4. Create flow: Backup (no copy button!) -> wrong word rejected -> 3 right words -> Password -> Home ---
    render(<WalletApp runtime={runtime} surface="popup" />);
    fireEvent.click(screen.getByRole("button", { name: "Create New Wallet" }));
    await waitFor(() => expect(screen.getByTestId("backup-mnemonic-grid")).toBeTruthy());
    // Backup screen must never offer a Copy button for the recovery phrase
    expect(screen.queryByRole("button", { name: /copy/i })).toBeNull();

    const createSnap = runtime.getSnapshot();
    if (createSnap.phase !== "onboarding" || createSnap.onboarding.step !== "backup") {
      throw new Error("expected onboarding backup step");
    }
    const generatedMnemonic = createSnap.onboarding.mnemonic;
    const words = generatedMnemonic.split(" ");
    const [c0, c1, c2] = createSnap.onboarding.challengeIndices;
    expect([c0, c1, c2]).toEqual([1, 6, 12]);

    fireEvent.click(screen.getByRole("button", { name: /I Wrote It Down/i }));
    // Wrong word rejected
    fireEvent.change(screen.getByTestId("verify-word-0"), { target: { value: "wrongword" } });
    fireEvent.change(screen.getByTestId("verify-word-1"), { target: { value: words[c1 - 1] ?? "" } });
    fireEvent.change(screen.getByTestId("verify-word-2"), { target: { value: words[c2 - 1] ?? "" } });
    fireEvent.click(screen.getByRole("button", { name: "Verify Backup" }));
    expect(screen.getByRole("alert").textContent).toContain("did not match");

    // Correct 3 words advance to password
    fireEvent.change(screen.getByTestId("verify-word-0"), { target: { value: words[c0 - 1] ?? "" } });
    fireEvent.change(screen.getByTestId("verify-word-1"), { target: { value: words[c1 - 1] ?? "" } });
    fireEvent.change(screen.getByTestId("verify-word-2"), { target: { value: words[c2 - 1] ?? "" } });
    fireEvent.click(screen.getByRole("button", { name: "Verify Backup" }));

    await waitFor(() => expect(screen.getByTestId("onboarding-password")).toBeTruthy());
    fireEvent.change(screen.getByTestId("onboarding-password"), {
      target: { value: TEST_PASSWORD },
    });
    fireEvent.change(screen.getByTestId("onboarding-confirm-password"), {
      target: { value: TEST_PASSWORD },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create Encrypted Vault" }));

    await waitFor(() => expect(screen.getByTestId("home-screen")).toBeTruthy());
    // Mnemonic and password must be completely absent from DOM and runtime snapshot!
    expect(document.body.textContent ?? "").not.toContain(generatedMnemonic);
    expect(document.body.textContent ?? "").not.toContain(TEST_PASSWORD);
    expect(serializeForSecretScan(runtime.getSnapshot())).not.toContain(generatedMnemonic);
    expect(serializeForSecretScan(runtime.getSnapshot())).not.toContain(TEST_PASSWORD);

    runtime.dispose();
  });

  it("home_exact_bigint_balances_and_privacy_strip: renders exact BigInt Available, Maturing, Pending (> 2^53) and interpolated privacy strip", async () => {
    const settings = { ...DEFAULT_WALLET_SETTINGS, decoyCount: 8 as const };
    const provenance = computeNetworkProvenance(settings);
    const availableNicks = 10n ** 18n + 7n;
    const maturingNicks = 10n ** 17n + 3n;
    const pendingNicks = 65_537n;

    let noteAvail!: SpendableNote;
    let noteMaturing!: SpendableNote;
    let notePending!: SpendableNote;

    const { runtime, fake, simpleFirstName, coinbaseFirstName } = await seedUnlockedRuntime({
      settings,
      seedUtxoState: ({ accountPkh, recipientPkh, simpleFirstName: sFn, coinbaseFirstName: cFn }) => {
        noteAvail = makeNote(sFn, 101n, availableNicks, 100_000n, "simple");
        noteMaturing = makeNote(cFn, 102n, maturingNicks, 123_400n, "coinbase");
        notePending = makeNote(sFn, 103n, pendingNicks, 100_000n, "simple");

        const rec = reduceUtxo(createEmptyAccountUtxoState(accountPkh, provenance), {
          type: "reconcile",
          quorum: {
            ok: true,
            height: 123_456n,
            blockId: "Block123456",
            notesByFirstName: new Map([
              [sFn, [noteAvail, notePending]],
              [cFn, [noteMaturing]],
            ]),
          },
          expectedProvenance: provenance,
          watchedFirstNames: [sFn, cFn],
          nowMs: 1_700_000_000_000,
        });
        if (!rec.ok) throw new Error("reconcile failed");

        const res = reduceUtxo(rec.state, {
          type: "reserve",
          txId: "PendingTx1",
          noteIds: [notePending.noteId],
          recipientPkh,
          amountNicks: 30_000n,
          feeNicks: 35_537n,
          changeNicks: 0n,
          verifiedTipHeight: 123_456n,
          coinbaseTimelockBlocks: 100n,
          expectedProvenance: provenance,
          nowMs: 1_700_000_001_000,
        });
        if (!res.ok) throw new Error("reserve failed");
        return res.state;
      },
    });

    fake.setQuorumResult({
      ok: true,
      height: 123_456n,
      blockId: "Block123456",
      notesByFirstName: new Map([
        [simpleFirstName, [noteAvail, notePending]],
        [coinbaseFirstName, [noteMaturing]],
      ]),
    });
    fake.emitSync(
      makeVerifiedSnap(
        123_456n,
        "Block123456",
        [
          [simpleFirstName, availableNicks + pendingNicks],
          [coinbaseFirstName, maturingNicks],
        ],
        100_000n
      )
    );

    render(<WalletApp runtime={runtime} surface="sidepanel" />);
    fireEvent.change(screen.getByTestId("unlock-password-input"), {
      target: { value: TEST_PASSWORD },
    });
    fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
    await waitFor(() => expect(screen.getByTestId("home-screen")).toBeTruthy());

    await waitFor(() => {
      expect(screen.getByTestId("balance-available-nicks").textContent).toBe(
        `${formatNicks(availableNicks)} nicks`
      );
    });
    expect(screen.getByTestId("balance-available-nock").textContent).toBe(
      `${formatNicksToNock(availableNicks, { useGrouping: true })} NOCK`
    );
    expect(screen.getByTestId("balance-maturing-nock").textContent).toBe(
      `${formatNicksToNock(maturingNicks, { useGrouping: true })} NOCK`
    );
    expect(screen.getByTestId("balance-maturing-nicks").textContent).toBe(
      `${formatNicks(maturingNicks)} nicks`
    );
    expect(screen.getByTestId("balance-pending-nock").textContent).toBe(
      `${formatNicksToNock(pendingNicks, { useGrouping: true })} NOCK`
    );
    expect(screen.getByTestId("balance-pending-nicks").textContent).toBe(
      `${formatNicks(pendingNicks)} nicks`
    );

    const stripText = screen.getByTestId("privacy-status-strip").textContent ?? "";
    expect(stripText).toContain("Local filters · decoy-covered RPC sync");
    expect(stripText).toContain("Decoys: 8");
    expect(stripText).toContain("PoW verified tip #123456");
    expect(stripText).toContain("Bootstrap anchor #100000 · Mirror-pinned");
    expect(stripText).toContain("1/1 · single RPC (no quorum)");

    // Settings screen disables unsupported "testnet" option (`SEC-08`)
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    await waitFor(() => {
      expect(screen.getByTestId("settings-screen")).toBeDefined();
    });
    const networkSelect = screen.getByTestId("settings-network-select") as HTMLSelectElement;
    const testnetOpt = Array.from(networkSelect.options).find((o) => o.value === "testnet");
    expect(testnetOpt?.disabled).toBe(true);

    runtime.dispose();
  });

  it("send_blocked_in_ui_and_reducer_on_halt: disables Send & blocks confirm_send on tamper_detected, rpc_divergence, and balance_mismatch", async () => {
    const { runtime, fake, simpleFirstName, coinbaseFirstName } = await seedUnlockedRuntime();
    const note = makeNote(simpleFirstName, 201n, 10n * NICKS_PER_NOCK);
    fake.setQuorumResult({
      ok: true,
      height: 210_000n,
      blockId: "Block210000",
      notesByFirstName: new Map([
        [simpleFirstName, [note]],
        [coinbaseFirstName, []],
      ]),
    });
    fake.emitSync(
      makeVerifiedSnap(210_000n, "Block210000", [
        [simpleFirstName, 10n * NICKS_PER_NOCK],
        [coinbaseFirstName, 0n],
      ])
    );

    render(<WalletApp runtime={runtime} surface="popup" />);
    fireEvent.change(screen.getByTestId("unlock-password-input"), {
      target: { value: TEST_PASSWORD },
    });
    fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
    await waitFor(() =>
      expect((screen.getByTestId("home-send-button") as HTMLButtonElement).disabled).toBe(false)
    );

    const haltCases: readonly {
      readonly expectedKind: string;
      readonly snapshot: SyncSnapshot;
    }[] = [
      {
        expectedKind: "tamper_halted",
        snapshot: {
          ...makeVerifiedSnap(210_000n, "Block210000", [
            [simpleFirstName, 10n * NICKS_PER_NOCK],
            [coinbaseFirstName, 0n],
          ]),
          state: "tamper_detected",
          error: { code: "tamper", detail: "bad pow", isTamper: true },
        },
      },
      {
        expectedKind: "divergence_halted",
        snapshot: {
          ...makeVerifiedSnap(210_000n, "Block210000", [
            [simpleFirstName, 10n * NICKS_PER_NOCK],
            [coinbaseFirstName, 0n],
          ]),
          state: "error",
          error: { code: "divergence", detail: "rpc split", isTamper: false },
        },
      },
      {
        expectedKind: "balance_mismatch_halted",
        snapshot: makeVerifiedSnap(210_000n, "Block210000", [
          [simpleFirstName, 9n * NICKS_PER_NOCK],
          [coinbaseFirstName, 0n],
        ]),
      },
    ];

    for (const tc of haltCases) {
      fake.emitSync(tc.snapshot);
      await waitFor(() => {
        expect(screen.getByTestId("integrity-halt-banner").getAttribute("data-banner-kind")).toBe(
          tc.expectedKind
        );
      });
      expect((screen.getByTestId("home-send-button") as HTMLButtonElement).disabled).toBe(true);

      // Pure reducer seam: construct an active `review` step matching account/reconciled state
      // so `confirm_send` reaches the `!selectCanSend(state)` guard and still emits 0 cards.
      const snap = runtime.getSnapshot();
      expect(snap.phase).toBe("ready");
      if (snap.phase === "ready") {
        const active = selectActiveAccount(snap);
        const reviewSnap = {
          ...snap,
          sendSession: {
            step: "review" as const,
            isSubmitting: false,
            reviewed: {
              accountIndex: active.index,
              accountPkh: active.pkh,
              provenance: computeNetworkProvenance(snap.settings),
              reconciledHeight: snap.utxoState.lastReconciledHeight ?? 0n,
              reconciledBlockId: snap.utxoState.lastReconciledBlockId ?? "",
              availableNoteIds: [note.noteId],
              recipientPkh: active.pkh,
              sendMax: false,
              feeOverrideNicks: null,
              plan: {
                inputNoteIds: [note.noteId],
                selectedTotalNicks: 10n * NICKS_PER_NOCK,
                amountNicks: NICKS_PER_NOCK,
                feeNicks: 262_144n,
                minimumFeeNicks: 262_144n,
                changeNicks: 9n * NICKS_PER_NOCK - 262_144n,
              },
            },
          },
        };
        const reduced = reduceWalletUi(reviewSnap, { type: "confirm_send" });
        expect(reduced.cards.length).toBe(0);
        if (reduced.state.phase === "ready") {
          expect(reduced.state.sendInFlight).toBe(false);
        }
      }
    }

    runtime.dispose();
  });

  it("receive_pkh_first_names_and_exact_uqr_svg: renders exact uqr matrix, zero external img/links, and expandable first names", async () => {
    const { runtime, accountPkh, simpleFirstName, coinbaseFirstName } =
      await seedUnlockedRuntime();

    render(<WalletApp runtime={runtime} surface="popup" />);
    fireEvent.change(screen.getByTestId("unlock-password-input"), {
      target: { value: TEST_PASSWORD },
    });
    fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
    await waitFor(() => expect(screen.getByTestId("home-screen")).toBeTruthy());

    fireEvent.click(screen.getByTestId("home-receive-button"));
    await waitFor(() => expect(screen.getByTestId("receive-screen")).toBeTruthy());

    expect(screen.getByTestId("receive-pkh").textContent).toBe(accountPkh);
    expect(document.querySelectorAll('img[src^="http"], a[href^="http"]').length).toBe(0);

    // Verify rendered SVG <rect> coordinates match independent uqr.encode(pkh, { ecc: "M", border: 4 })
    const expectedQr = encodeQr(accountPkh, { ecc: "M", border: 4 });
    const svg = screen.getByTestId("receive-qr-svg");
    expect(svg.getAttribute("data-qr-size")).toBe(String(expectedQr.size));

    const renderedDarkCoords = new Set<string>();
    const rects = svg.querySelectorAll("rect");
    for (const r of Array.from(rects)) {
      if (r.getAttribute("fill") === "#0a0a0a") {
        renderedDarkCoords.add(`${r.getAttribute("x")},${r.getAttribute("y")}`);
      }
    }
    const expectedDarkCoords = new Set<string>();
    for (let y = 0; y < expectedQr.size; y += 1) {
      const row = expectedQr.data[y];
      if (row === undefined) continue;
      for (let x = 0; x < expectedQr.size; x += 1) {
        if (row[x] === true) expectedDarkCoords.add(`${x},${y}`);
      }
    }
    expect(renderedDarkCoords.size).toBe(expectedDarkCoords.size);
    for (const coord of expectedDarkCoords) {
      expect(renderedDarkCoords.has(coord)).toBe(true);
    }

    // Derived first names collapsed by default, shown when expanded
    expect(screen.queryByTestId("receive-simple-first-name")).toBeNull();
    fireEvent.click(screen.getByTestId("toggle-first-names"));
    expect(screen.getByTestId("receive-simple-first-name").textContent).toBe(simpleFirstName);
    expect(screen.getByTestId("receive-coinbase-first-name").textContent).toBe(coinbaseFirstName);

    runtime.dispose();
  });

  it("send_review_broadcast_rollback_and_success_confirm: covers non-dyadic floor helper, broadcast failure rollback, and 2/2 success + confirm poll", async () => {
    const { runtime, fake, recipientPkh, simpleFirstName, coinbaseFirstName } =
      await seedUnlockedRuntime();
    const initialAmount = 20n * NICKS_PER_NOCK;
    const note = makeNote(simpleFirstName, 301n, initialAmount);

    fake.setQuorumResult({
      ok: true,
      height: 210_000n,
      blockId: "Block210000",
      notesByFirstName: new Map([
        [simpleFirstName, [note]],
        [coinbaseFirstName, []],
      ]),
    });
    fake.emitSync(
      makeVerifiedSnap(210_000n, "Block210000", [
        [simpleFirstName, initialAmount],
        [coinbaseFirstName, 0n],
      ])
    );

    render(<WalletApp runtime={runtime} surface="popup" />);
    fireEvent.change(screen.getByTestId("unlock-password-input"), {
      target: { value: TEST_PASSWORD },
    });
    fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
    await waitFor(() =>
      expect((screen.getByTestId("home-send-button") as HTMLButtonElement).disabled).toBe(false)
    );

    // Go to Send screen
    fireEvent.click(screen.getByTestId("home-send-button"));
    await waitFor(() => expect(screen.getByTestId("send-screen")).toBeTruthy());

    // 1. Non-dyadic "0.1" input refused fail-closed, with clickable floor helper
    fireEvent.change(screen.getByTestId("send-recipient-input"), {
      target: { value: recipientPkh },
    });
    fireEvent.change(screen.getByTestId("send-amount-input"), { target: { value: "0.1" } });
    expect(screen.getByTestId("send-amount-error").textContent).toContain("exact multiple");
    const expectedFloor = parseNockToNicksFloor("0.1");
    fireEvent.click(screen.getByTestId("send-floor-helper-button"));
    expect((screen.getByTestId("send-amount-input") as HTMLInputElement).value).toBe(
      expectedFloor.exactNock
    );

    // 2. Custom fee unit toggle clears raw feeInput (prevents 65,536x fee burn)
    fireEvent.click(screen.getByLabelText("Custom fee override"));
    fireEvent.change(screen.getByTestId("send-fee-input"), { target: { value: "300000" } });
    expect((screen.getByTestId("send-fee-input") as HTMLInputElement).value).toBe("300000");
    fireEvent.change(screen.getByTestId("send-fee-unit-select"), { target: { value: "nock" } });
    expect((screen.getByTestId("send-fee-input") as HTMLInputElement).value).toBe("");
    fireEvent.click(screen.getByLabelText("Custom fee override"));

    // 3. High-fee warning & acknowledgement gate when feeNicks > amountNicks (2 NOCK < 3.9375 NOCK min fee)
    fireEvent.change(screen.getByTestId("send-amount-input"), { target: { value: "2" } });
    await waitFor(() => {
      expect(screen.getByTestId("send-estimate-preview")).toBeTruthy();
      expect((screen.getByTestId("review-send-button") as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByTestId("review-send-button"));
    await waitFor(() => expect(screen.getByTestId("send-review-step")).toBeTruthy());
    expect(screen.getByTestId("high-fee-warning")).toBeTruthy();
    expect((screen.getByTestId("confirm-sign-send-button") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId("confirm-high-fee-checkbox"));
    expect((screen.getByTestId("confirm-sign-send-button") as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => expect(screen.getByTestId("send-amount-input")).toBeTruthy());

    // 4. Definitive broadcast failure across all RPCs -> rolls UI balance cleanly back to 20 NOCK Available
    fireEvent.change(screen.getByTestId("send-amount-input"), { target: { value: "5" } });
    await waitFor(() => expect(screen.getByTestId("send-estimate-preview")).toBeTruthy());

    fake.setBroadcastHandler(async () => ({
      acceptedCount: 0,
      requiredK: 2,
      perUpstream: [
        { origin: "https://grpc.nockanalytics.com", ok: false, error: "operator_error:poke_failed" },
        { origin: "https://rpc.nockchain.net", ok: false, error: "operator_error:invalid_request" },
      ],
    }));

    fireEvent.click(screen.getByTestId("review-send-button"));
    await waitFor(() => expect(screen.getByTestId("send-review-step")).toBeTruthy());
    expect(screen.queryByTestId("high-fee-warning")).toBeNull();
    fireEvent.click(screen.getByTestId("confirm-sign-send-button"));

    await waitFor(() => expect(screen.getByTestId("send-result-step")).toBeTruthy());
    expect(screen.getByTestId("send-result-error").textContent).toContain("automatically returned");

    // Return to Home -> Available balance is back to exact 20 NOCK and Pending is 0!
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.getByTestId("home-screen")).toBeTruthy());
    expect(screen.getByTestId("balance-available-nicks").textContent).toBe(
      `${formatNicks(initialAmount)} nicks`
    );
    expect(screen.getByTestId("balance-pending-nicks").textContent).toBe("0 nicks");

    // 5. 2/2 broadcast success + Check Confirmation polling -> Confirmed
    fake.setBroadcastHandler(async () => ({
      acceptedCount: 2,
      requiredK: 2,
      perUpstream: [
        { origin: "https://grpc.nockanalytics.com", ok: true },
        { origin: "https://rpc.nockchain.net", ok: true },
      ],
    }));
    fake.setTxAcceptedResult({ ok: true, accepted: true });

    fireEvent.click(screen.getByTestId("home-send-button"));
    fireEvent.change(screen.getByTestId("send-recipient-input"), {
      target: { value: recipientPkh },
    });
    fireEvent.change(screen.getByTestId("send-amount-input"), { target: { value: "5" } });
    await waitFor(() => {
      expect(screen.getByTestId("send-estimate-preview")).toBeTruthy();
      expect((screen.getByTestId("review-send-button") as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByTestId("review-send-button"));
    await waitFor(() => expect(screen.getByTestId("send-review-step")).toBeTruthy());
    fireEvent.click(screen.getByTestId("confirm-sign-send-button"));

    await waitFor(() => expect(screen.getByTestId("send-result-txid")).toBeTruthy());
    const rpcListText = screen.getByTestId("per-rpc-broadcast-list").textContent ?? "";
    expect(rpcListText).toContain("https://grpc.nockanalytics.com");
    expect(rpcListText).toContain("https://rpc.nockchain.net");

    fireEvent.click(screen.getByTestId("check-tx-accepted-button"));
    await waitFor(() =>
      expect(screen.getByTestId("tx-confirmation-status").textContent).toBe("Confirmed")
    );

    runtime.dispose();
  });

  it("settings_rpc_quorum_decoys_and_reset_preserves_vault: edits RPC/decoys/autoLock, warns on pending tx, resets verifier while vault remains intact", async () => {
    const provenance = computeNetworkProvenance(DEFAULT_WALLET_SETTINGS);
    let note!: SpendableNote;
    const { runtime, fake, vaultStorage, utxoStore, accountPkh, simpleFirstName } =
      await seedUnlockedRuntime({
        seedUtxoState: ({ accountPkh: pkh, recipientPkh, simpleFirstName: sFn }) => {
          note = makeNote(sFn, 401n, 10n * NICKS_PER_NOCK);
          const rec = reduceUtxo(createEmptyAccountUtxoState(pkh, provenance), {
            type: "reconcile",
            quorum: {
              ok: true,
              height: 210_000n,
              blockId: "Block210000",
              notesByFirstName: new Map([[sFn, [note]]]),
            },
            expectedProvenance: provenance,
            watchedFirstNames: [sFn],
            nowMs: 1_700_000_000_000,
          });
          if (!rec.ok) throw new Error("reconcile failed");
          const res = reduceUtxo(rec.state, {
            type: "reserve",
            txId: "TxPendingReset1",
            noteIds: [note.noteId],
            recipientPkh,
            amountNicks: 2n * NICKS_PER_NOCK,
            feeNicks: 262_144n,
            changeNicks: 8n * NICKS_PER_NOCK - 262_144n,
            verifiedTipHeight: 210_000n,
            coinbaseTimelockBlocks: 100n,
            expectedProvenance: provenance,
            nowMs: 1_700_000_001_000,
          });
          if (!res.ok) throw new Error("reserve failed");
          return res.state;
        },
      });
    fake.setQuorumResult({
      ok: true,
      height: 210_000n,
      blockId: "Block210000",
      notesByFirstName: new Map([[simpleFirstName, [note]]]),
    });

    render(<WalletApp runtime={runtime} surface="popup" />);
    fireEvent.change(screen.getByTestId("unlock-password-input"), {
      target: { value: TEST_PASSWORD },
    });
    fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
    await waitFor(() => expect(screen.getByTestId("home-screen")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    await waitFor(() => expect(screen.getByTestId("settings-screen")).toBeTruthy());

    // Pending warning is visible
    expect(screen.getByTestId("reset-pending-warning").textContent).toContain("1 pending");

    // Add 3rd RPC, change decoys to 8, auto-lock to 30, save
    fireEvent.change(screen.getByTestId("add-rpc-label-input"), {
      target: { value: "Local Node" },
    });
    fireEvent.change(screen.getByTestId("add-rpc-origin-input"), {
      target: { value: "http://127.0.0.1:5556" },
    });
    fireEvent.click(screen.getByTestId("add-rpc-button"));
    fireEvent.click(screen.getByTestId("decoy-option-8"));
    fireEvent.change(screen.getByTestId("settings-autolock-input"), { target: { value: "30" } });
    fireEvent.click(screen.getByTestId("save-settings-button"));

    await waitFor(() => {
      const snap = runtime.getSnapshot();
      expect(snap.phase === "ready" && snap.settings.decoyCount === 8).toBe(true);
    });
    const afterSave = runtime.getSnapshot();
    if (afterSave.phase === "ready") {
      expect(afterSave.settings.rpcEndpoints.length).toBe(3);
      expect(afterSave.settings.autoLockMinutes).toBe(30);
      expect(selectActiveAccount(afterSave).pkh).toBe(accountPkh);
    }

    // Two-click Reset Local Verifier State
    fireEvent.click(screen.getByTestId("reset-verifier-arm-button"));
    fireEvent.click(screen.getByTestId("reset-verifier-confirm-button"));

    await waitFor(() => expect(fake.getResetCount()).toBe(1));
    expect(utxoStore.sizeForTest()).toBe(0);
    // Encrypted vault MUST remain untouched!
    expect(await vaultStorage.getEnvelope()).not.toBeNull();

    runtime.dispose();
  });

  it("unverified_badge_banner_two_step_reset_and_uncertain_check_confirmation: badges unverified balances, requires two-step banner reset, and offers Check Confirmation on broadcast_uncertain", async () => {
    const provenance = computeNetworkProvenance(DEFAULT_WALLET_SETTINGS);
    const initialAmount = 20n * NICKS_PER_NOCK;
    let note!: SpendableNote;
    const { runtime, fake, simpleFirstName, coinbaseFirstName, recipientPkh } =
      await seedUnlockedRuntime({
        seedUtxoState: ({ accountPkh: pkh, simpleFirstName: sFn, coinbaseFirstName: cFn }) => {
          note = makeNote(sFn, 501n, initialAmount);
          const rec = reduceUtxo(createEmptyAccountUtxoState(pkh, provenance), {
            type: "reconcile",
            quorum: {
              ok: true,
              height: 210_000n,
              blockId: "Block210000",
              notesByFirstName: new Map([
                [sFn, [note]],
                [cFn, []],
              ]),
            },
            expectedProvenance: provenance,
            watchedFirstNames: [sFn, cFn],
            nowMs: 1_700_000_000_000,
          });
          if (!rec.ok) throw new Error("reconcile failed");
          return rec.state;
        },
      });

    fake.setQuorumResult({
      ok: true,
      height: 210_000n,
      blockId: "Block210000",
      notesByFirstName: new Map([
        [simpleFirstName, [note]],
        [coinbaseFirstName, []],
      ]),
    });

    // Emit syncing (unverified) state -> HomeScreen & ActivityList MUST show explicit badge!
    fake.emitSync({
      state: "syncing",
      tipHeight: null,
      tipBlockId: null,
      checkpointHeight: null,
      checkpointId: null,
      filterTipHeight: null,
      watchBalancesByFirstName: new Map(),
      error: null,
    });

    render(<WalletApp runtime={runtime} surface="popup" />);
    fireEvent.change(screen.getByTestId("unlock-password-input"), {
      target: { value: TEST_PASSWORD },
    });
    fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
    await waitFor(() => expect(screen.getByTestId("home-screen")).toBeTruthy());

    expect(screen.getByTestId("balance-verification-badge").textContent).toBe("Syncing");
    expect(screen.getAllByTestId("activity-unverified-badge").length).toBeGreaterThanOrEqual(1);

    // Emit tamper_detected -> IntegrityBanner requires 2-step reset (1st click arms, does NOT reset!)
    fake.emitSync({
      state: "tamper_detected",
      tipHeight: null,
      tipBlockId: null,
      checkpointHeight: null,
      checkpointId: null,
      filterTipHeight: null,
      watchBalancesByFirstName: new Map(),
      error: { code: "pow_mismatch", detail: "bad pow", isTamper: true },
    });
    await waitFor(() => expect(screen.getByTestId("integrity-halt-banner")).toBeTruthy());
    expect(screen.getByTestId("balance-verification-badge").textContent).toBe("Unverified");
    fireEvent.click(screen.getByTestId("banner-reset-arm-button"));
    expect(fake.getResetCount()).toBe(0);
    expect(screen.getByTestId("banner-reset-confirm-button")).toBeTruthy();

    // Restore verified state and test broadcast_uncertain renders Check Confirmation button
    fake.emitSync(
      makeVerifiedSnap(210_000n, "Block210000", [
        [simpleFirstName, initialAmount],
        [coinbaseFirstName, 0n],
      ])
    );
    await waitFor(() =>
      expect((screen.getByTestId("home-send-button") as HTMLButtonElement).disabled).toBe(false)
    );

    fake.setBroadcastHandler(async () => {
      throw new Error("socket closed mid-broadcast");
    });
    fireEvent.click(screen.getByTestId("home-send-button"));
    fireEvent.change(screen.getByTestId("send-recipient-input"), {
      target: { value: recipientPkh },
    });
    fireEvent.change(screen.getByTestId("send-amount-input"), { target: { value: "5" } });
    await waitFor(() => {
      expect(screen.getByTestId("send-estimate-preview")).toBeTruthy();
      expect((screen.getByTestId("review-send-button") as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByTestId("review-send-button"));
    await waitFor(() => expect(screen.getByTestId("send-review-step")).toBeTruthy());
    fireEvent.click(screen.getByTestId("confirm-sign-send-button"));

    await waitFor(() => expect(screen.getByTestId("send-result-step")).toBeTruthy());
    expect(screen.getByTestId("send-result-error")).toBeTruthy();
    expect(screen.getByTestId("check-tx-accepted-button")).toBeTruthy();

    runtime.dispose();
  });
});
