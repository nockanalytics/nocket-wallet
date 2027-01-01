import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_WALLET_SETTINGS, type WalletSettings } from "../kernel/settings";
import type { SyncSnapshot } from "../kernel/transport";
import type { LockKind } from "../transport/config";
import { MAINNET_DECOY_POOL } from "../transport/decoy-pool";
import { MemoryVaultStorage } from "../vault/storage";
import { ensureIrisWasm, type IrisWasmApi } from "../vault/wasm";
import type { ConfigurablePrivateChainTransport } from "./background-transport";
import {
  buildAccountWatchState,
  createIdleSyncSnapshot,
  createWalletRuntime,
} from "./runtime";
import { MemorySettingsStorage, MemoryUtxoStateStore } from "./storage";

function findIrisWasmBgPath(): string {
  const pnpmDir = path.resolve(process.cwd(), "node_modules/.pnpm");
  for (const entry of fs.readdirSync(pnpmDir)) {
    if (entry.startsWith("@nockbox+iris-wasm@")) {
      const candidate = path.join(
        pnpmDir,
        entry,
        "node_modules/@nockbox/iris-wasm/iris_wasm_bg.wasm"
      );
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }
  throw new Error("iris_wasm_bg.wasm not found");
}

function createFakeConfigurableTransport(opts?: {
  readonly failConfigureCode?: string;
}): {
  readonly transport: ConfigurablePrivateChainTransport;
  readonly configureCalls: {
    readonly settings: WalletSettings;
    readonly watch:
      | { readonly firstNames: readonly string[]; readonly lockKinds: ReadonlyMap<string, LockKind> }
      | undefined;
  }[];
  readonly watchStateCalls: {
    readonly firstNames: readonly string[];
    readonly lockKinds: ReadonlyMap<string, LockKind>;
  }[];
  readonly resetCalls: number[];
  readonly disposeCalls: number[];
} {
  let snapshot: SyncSnapshot = createIdleSyncSnapshot();
  const subs = new Set<(s: SyncSnapshot) => void>();
  const configureCalls: {
    readonly settings: WalletSettings;
    readonly watch:
      | { readonly firstNames: readonly string[]; readonly lockKinds: ReadonlyMap<string, LockKind> }
      | undefined;
  }[] = [];
  const watchStateCalls: {
    readonly firstNames: readonly string[];
    readonly lockKinds: ReadonlyMap<string, LockKind>;
  }[] = [];
  const resetCalls: number[] = [];
  const disposeCalls: number[] = [];

  const emit = (next: SyncSnapshot): void => {
    snapshot = next;
    for (const s of subs) s(next);
  };

  const transport: ConfigurablePrivateChainTransport = {
    async configureTransport(settings, watch) {
      configureCalls.push({ settings, watch });
      if (opts?.failConfigureCode !== undefined) {
        emit({
          ...snapshot,
          state: "error",
          error: {
            code: opts.failConfigureCode,
            detail: opts.failConfigureCode,
            isTamper: false,
          },
        });
        throw new Error(opts.failConfigureCode);
      }
      return snapshot;
    },
    async setWatchState(firstNames, lockKinds) {
      watchStateCalls.push({ firstNames: [...firstNames], lockKinds: new Map(lockKinds) });
    },
    getSyncSnapshot: () => snapshot,
    subscribeSync: (cb) => {
      subs.add(cb);
      return () => subs.delete(cb);
    },
    setWatchlist: async () => {},
    fetchQuorumNotesByFirstName: async () => ({
      ok: true,
      height: 210_900n,
      blockId: MAINNET_DECOY_POOL[0] ?? "blk",
      notesByFirstName: new Map(),
    }),
    broadcastTransaction: async () => ({
      acceptedCount: 1,
      requiredK: 1,
      perUpstream: [{ origin: "https://grpc.nockanalytics.com", ok: true }],
    }),
    checkTransactionAccepted: async () => ({ ok: true, accepted: true }),
    resetLocalState: async () => {
      resetCalls.push(1);
    },
    dispose: () => {
      disposeCalls.push(1);
      subs.clear();
    },
  };

  return { transport, configureCalls, watchStateCalls, resetCalls, disposeCalls };
}

async function waitForPhase(
  getPhase: () => string,
  expected: string,
  timeoutMs = 5_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (getPhase() === expected) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for phase=${expected}, got=${getPhase()}`);
}

describe("src/ui/runtime.ts production-path transport lifecycle & LockKind collision guards (TC-04, TC-07, SEC-04, SEC-08)", () => {
  it("fails closed on cross-account and intra-account LockKind collisions in buildAccountWatchState", () => {
    const fn = MAINNET_DECOY_POOL[0] ?? "";
    const other = MAINNET_DECOY_POOL[1] ?? "";
    // Intra-account collision
    expect(() =>
      buildAccountWatchState([
        { index: 0, label: "A1", pkh: "p1", simpleFirstName: fn, coinbaseFirstName: fn },
      ])
    ).toThrow("Conflicting lock kinds");
    // Cross-account collision (`acc0.simpleFirstName === acc1.coinbaseFirstName`)
    expect(() =>
      buildAccountWatchState([
        { index: 0, label: "A1", pkh: "p1", simpleFirstName: fn, coinbaseFirstName: other },
        { index: 1, label: "A2", pkh: "p2", simpleFirstName: MAINNET_DECOY_POOL[2] ?? "", coinbaseFirstName: fn },
      ])
    ).toThrow("Conflicting lock kinds");
  });

  it("surfaces boot configureTransport error directly as error SyncSnapshot (never masks as idle)", async () => {
    const wasmApi: IrisWasmApi = await ensureIrisWasm(fs.readFileSync(findIrisWasmBgPath()));
    const fake = createFakeConfigurableTransport({ failConfigureCode: "offscreen_init_failed" });
    const runtime = createWalletRuntime({
      wasmApi,
      transport: fake.transport,
      vaultStorage: new MemoryVaultStorage(),
      settingsStorage: new MemorySettingsStorage(),
      utxoStore: new MemoryUtxoStateStore(),
    });
    await runtime.boot();
    const snap = runtime.getSnapshot();
    expect(snap.phase).toBe("onboarding");
    if (snap.phase === "onboarding") {
      expect(snap.syncSnapshot.state).toBe("error");
      expect(snap.syncSnapshot.error?.code).toBe("offscreen_init_failed");
    }
    expect(fake.configureCalls.length).toBe(1);
    expect(fake.configureCalls[0]?.watch).toBeUndefined();
    runtime.dispose();
    expect(fake.disposeCalls.length).toBe(1);
  });

  it("wires boot, import, add_account, settings save, reset_verifier, lock_vault watch clear, unlock, and dispose end-to-end", async () => {
    const wasmApi: IrisWasmApi = await ensureIrisWasm(fs.readFileSync(findIrisWasmBgPath()));
    const vaultStorage = new MemoryVaultStorage();
    const settingsStorage = new MemorySettingsStorage();
    const utxoStore = new MemoryUtxoStateStore();
    const fake = createFakeConfigurableTransport();

    const runtime = createWalletRuntime({
      wasmApi,
      transport: fake.transport,
      vaultStorage,
      settingsStorage,
      utxoStore,
    });
    await runtime.boot();

    // Boot configured transport with settings only (`watch: undefined`)
    expect(fake.configureCalls.length).toBe(1);
    expect(fake.configureCalls[0]?.watch).toBeUndefined();

    // Import vault -> registers Account 0 `simple` + `coinbase` lockKinds + watchlist
    runtime.dispatch({ type: "start_import" });
    runtime.dispatch({
      type: "update_import_mnemonic",
      mnemonic:
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
    });
    runtime.dispatch({
      type: "submit_onboarding_password",
      password: "Runtime-Test-Password-99!",
      confirmPassword: "Runtime-Test-Password-99!",
    });
    await waitForPhase(() => runtime.getSnapshot().phase, "ready");
    expect(fake.watchStateCalls.length).toBe(1);
    expect(fake.watchStateCalls[0]?.firstNames.length).toBe(2);
    expect(fake.watchStateCalls[0]?.lockKinds.size).toBe(2);

    // Add account -> expands watch state to 4 firstNames
    runtime.dispatch({ type: "add_account_requested", label: "Savings" });
    await vi.waitFor(() => {
      expect(fake.watchStateCalls.length).toBe(2);
    });
    expect(fake.watchStateCalls[1]?.firstNames.length).toBe(4);

    // Save settings -> calls configureTransport with updated settings + active 4-entry watch state
    const updatedSettings: WalletSettings = { ...DEFAULT_WALLET_SETTINGS, decoyCount: 8 };
    runtime.dispatch({ type: "save_settings_requested", settings: updatedSettings });
    await vi.waitFor(() => {
      expect(fake.configureCalls.length).toBe(2);
    });
    expect(fake.configureCalls[1]?.settings.decoyCount).toBe(8);
    expect(fake.configureCalls[1]?.watch?.firstNames.length).toBe(4);

    // Reset verifier -> calls transport.resetLocalState()
    runtime.dispatch({ type: "reset_verifier_requested" });
    await vi.waitFor(() => {
      expect(fake.resetCalls.length).toBe(1);
    });

    // Lock vault -> MUST immediately clear SW/Offscreen watch state (`[]`, empty map) (`SEC-04`)!
    runtime.dispatch({ type: "lock_requested" });
    await waitForPhase(() => runtime.getSnapshot().phase, "locked");
    const lastClear = fake.watchStateCalls[fake.watchStateCalls.length - 1];
    expect(lastClear?.firstNames).toEqual([]);
    expect(lastClear?.lockKinds.size).toBe(0);

    // Unlock vault -> re-registers 4 firstNames + lockKinds
    runtime.dispatch({ type: "submit_unlock", password: "Runtime-Test-Password-99!" });
    await waitForPhase(() => runtime.getSnapshot().phase, "ready");
    const afterUnlock = fake.watchStateCalls[fake.watchStateCalls.length - 1];
    expect(afterUnlock?.firstNames.length).toBe(4);

    // Dispose while unlocked -> clears watch state AND disposes transport!
    runtime.dispose();
    const afterDispose = fake.watchStateCalls[fake.watchStateCalls.length - 1];
    expect(afterDispose?.firstNames).toEqual([]);
    expect(fake.disposeCalls.length).toBe(1);
  });
});
