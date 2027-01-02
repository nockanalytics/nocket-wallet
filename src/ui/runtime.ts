/**
 * Thin card interpreter and extension runtime connecting the pure UI state machine
 * (`src/ui/store.ts`) to `WalletVault`, `PrivateChainTransport`, `SettingsStorage`,
 * `PersistentUtxoStateStore`, `@nockbox/iris-sdk/wasm`, and browser lifecycle hooks.
 */

import { generateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import {
  DEFAULT_WALLET_SETTINGS,
  computeNetworkProvenance,
  validateSettings,
} from "../kernel/settings";
import type { PrivateChainTransport } from "../kernel/transport";
import {
  computeAccountBalances,
  extractVerifiedTipHeight,
  reduceUtxo,
} from "../kernel/utxo";
import type { LockKind } from "../transport/config";
import { createIdleSyncSnapshot } from "../transport/molds";
import { estimateSend } from "../tx/builder";
import { getAvailableMatureNotes } from "../tx/selection";
import { VaultError } from "../vault/errors";
import { executeSend } from "../vault/send";
import { ChromeLocalVaultStorage, VAULT_STORAGE_KEY, type VaultStorage } from "../vault/storage";
import { WalletVault, type DerivedAccount, type TimerDriver } from "../vault/vault";
import { ensureIrisWasm, parseCanonicalDigest, type IrisWasmApi } from "../vault/wasm";
import {
  createBackgroundChainTransport,
  isConfigurableTransport,
} from "./background-transport";
import {
  ChromeLocalSettingsStorage,
  ChromeLocalUtxoStateStore,
  SETTINGS_STORAGE_KEY,
  SettingsStorageError,
  UTXO_STORAGE_KEY_PREFIX,
  UtxoStorageError,
  serializeSettingsEnvelope,
  serializeUtxoEnvelope,
  type PersistentUtxoStateStore,
  type SettingsStorage,
} from "./storage";
import {
  initWalletUiState,
  reduceWalletUi,
  selectActiveAccount,
  selectProvenance,
  type FatalStorageCode,
  type WalletCard,
  type WalletEvent,
  type WalletUiState,
} from "./store";
import { selectMnemonicChallengeIndices } from "./view-model";

export const ONBOARDING_IDLE_TIMEOUT_MS = 5 * 60_000;
const ACTIVITY_TOUCH_THROTTLE_MS = 10_000;
const DELETED_SENTINEL = "__deleted__";
const MAX_SELF_WRITE_QUEUE = 16;

export { createIdleSyncSnapshot };

export interface AccountWatchState {
  readonly firstNames: readonly string[];
  readonly lockKinds: ReadonlyMap<string, LockKind>;
}

/**
 * Single-owner account watchlist + `LockKind` builder (`TC-01`, `SEC-04`).
 * Fails closed on any intra-account or cross-account `simpleFirstName`/`coinbaseFirstName` collision.
 */
export function buildAccountWatchState(accounts: readonly DerivedAccount[]): AccountWatchState {
  const firstNames: string[] = [];
  const lockKinds = new Map<string, LockKind>();
  const addEntry = (fn: string, kind: LockKind): void => {
    const existing = lockKinds.get(fn);
    if (existing !== undefined && existing !== kind) {
      throw new VaultError("invalid_account", "Conflicting lock kinds for derived firstName");
    }
    if (existing === undefined) {
      lockKinds.set(fn, kind);
      firstNames.push(fn);
    }
  };
  for (const acc of accounts) {
    addEntry(acc.simpleFirstName, "simple");
    addEntry(acc.coinbaseFirstName, "coinbase");
  }
  return Object.freeze({
    firstNames: Object.freeze(firstNames),
    lockKinds,
  });
}

export interface WalletRuntimeOptions {
  readonly wasmApi: IrisWasmApi;
  readonly transport: PrivateChainTransport;
  readonly vaultStorage: VaultStorage;
  readonly settingsStorage: SettingsStorage;
  readonly utxoStore: PersistentUtxoStateStore;
  readonly now?: () => number;
  readonly timer?: TimerDriver;
  readonly challengeRng?: () => number;
  readonly onboardingIdleTimeoutMs?: number;
}

export interface WalletRuntime {
  getSnapshot(): WalletUiState;
  subscribe(listener: () => void): () => void;
  dispatch(event: WalletEvent): void;
  syncLockState(): void;
  getWasmApi(): IrisWasmApi;
  boot(): Promise<void>;
  dispose(): void;
}

const DEFAULT_TIMER: TimerDriver = {
  setTimeout: (cb, ms) => globalThis.setTimeout(cb, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

// Per-key in-process FIFO fallback lock used when `navigator.locks` is unavailable.
const fallbackLockTails = new Map<string, Promise<void>>();

async function withCrossSurfaceLock<T>(
  lockName: string,
  fn: () => Promise<T>,
  mode: "exclusive" | "shared" = "exclusive"
): Promise<T> {
  if (
    typeof navigator !== "undefined" &&
    navigator.locks !== undefined &&
    typeof navigator.locks.request === "function"
  ) {
    return navigator.locks.request(lockName, { mode }, fn);
  }

  const prev = fallbackLockTails.get(lockName) ?? Promise.resolve();
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const nextTail = prev.then(() => gate);
  fallbackLockTails.set(lockName, nextTail);

  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (fallbackLockTails.get(lockName) === nextTail) {
      fallbackLockTails.delete(lockName);
    }
  }
}

function classifyStorageError(err: unknown): FatalStorageCode | null {
  if (err instanceof VaultError) {
    if (err.code === "invalid_password_or_corrupt_vault") {
      return "corrupt_vault";
    }
    if (err.code === "storage_unavailable") {
      return "storage_unavailable";
    }
  }
  if (err instanceof SettingsStorageError) {
    return err.code === "storage_unavailable" ? "storage_unavailable" : "corrupt_settings";
  }
  if (err instanceof UtxoStorageError) {
    return err.code === "storage_unavailable" ? "storage_unavailable" : "corrupt_utxo_state";
  }
  return null;
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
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

function canonicalizeForFingerprint(value: unknown): unknown {
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (Array.isArray(value)) {
    return value.map(canonicalizeForFingerprint);
  }
  if (typeof value === "object" && value !== null) {
    const src = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(src).sort()) {
      const v = src[key];
      if (v !== undefined) {
        sorted[key] = canonicalizeForFingerprint(v);
      }
    }
    return sorted;
  }
  return value;
}

function fingerprintChangeValue(value: unknown): string | null {
  if (value === undefined) {
    return DELETED_SENTINEL;
  }
  try {
    return JSON.stringify(canonicalizeForFingerprint(value));
  } catch {
    return null;
  }
}

export function createWalletRuntime(options: WalletRuntimeOptions): WalletRuntime {
  const now = options.now ?? (() => Date.now());
  const baseTimer = options.timer ?? DEFAULT_TIMER;
  const onboardingTimeoutMs = options.onboardingIdleTimeoutMs ?? ONBOARDING_IDLE_TIMEOUT_MS;

  let state: WalletUiState = initWalletUiState();
  const listeners = new Set<() => void>();
  let disposed = false;
  let onboardingTimerHandle: unknown = null;
  let lastTouchMs = 0;

  // Per-key expected-value fingerprints suppress asynchronous Chrome MV3 `onChanged`
  // self-echoes without ever swallowing unrelated external surface writes.
  const pendingSelfWrites = new Map<string, string[]>();

  const recordSelfWrite = (key: string, fingerprint: string | null): void => {
    if (fingerprint === null) {
      return;
    }
    const queue = pendingSelfWrites.get(key) ?? [];
    queue.push(fingerprint);
    if (queue.length > MAX_SELF_WRITE_QUEUE) {
      queue.shift();
    }
    pendingSelfWrites.set(key, queue);
  };

  const consumeSelfWrite = (key: string, newValue: unknown): boolean => {
    const queue = pendingSelfWrites.get(key);
    if (queue === undefined || queue.length === 0) {
      return false;
    }
    const fp = fingerprintChangeValue(newValue);
    if (fp === null) {
      return false;
    }
    const idx = queue.indexOf(fp);
    if (idx === -1) {
      return false;
    }
    queue.splice(idx, 1);
    if (queue.length === 0) {
      pendingSelfWrites.delete(key);
    }
    return true;
  };

  const trackedVaultStorage: VaultStorage = {
    getEnvelope: () => options.vaultStorage.getEnvelope(),
    setEnvelope: async (envelope) => {
      recordSelfWrite(VAULT_STORAGE_KEY, fingerprintChangeValue(envelope));
      await options.vaultStorage.setEnvelope(envelope);
    },
    clearEnvelope: async () => {
      recordSelfWrite(VAULT_STORAGE_KEY, DELETED_SENTINEL);
      await options.vaultStorage.clearEnvelope();
    },
  };

  const trackedSettingsStorage: SettingsStorage = {
    getSettings: () => options.settingsStorage.getSettings(),
    setSettings: async (settings) => {
      recordSelfWrite(
        SETTINGS_STORAGE_KEY,
        fingerprintChangeValue(serializeSettingsEnvelope(settings))
      );
      await options.settingsStorage.setSettings(settings);
    },
    clearSettings: async () => {
      recordSelfWrite(SETTINGS_STORAGE_KEY, DELETED_SENTINEL);
      await options.settingsStorage.clearSettings();
    },
  };

  const hasEnvelopeObserver = typeof options.utxoStore.setEnvelopeObserver === "function";
  if (hasEnvelopeObserver) {
    options.utxoStore.setEnvelopeObserver?.((key, rawEnvelope) => {
      recordSelfWrite(key, fingerprintChangeValue(rawEnvelope));
    });
  }

  const trackedUtxoStore: PersistentUtxoStateStore = {
    getStorageKey: (accountPkh) => options.utxoStore.getStorageKey(accountPkh),
    getState: (accountPkh) => options.utxoStore.getState(accountPkh),
    setState: async (accountPkh, nextState) => {
      if (!hasEnvelopeObserver) {
        const key = await options.utxoStore.getStorageKey(accountPkh);
        recordSelfWrite(key, fingerprintChangeValue(serializeUtxoEnvelope(nextState)));
      }
      await options.utxoStore.setState(accountPkh, nextState);
    },
    clearAll: async () => {
      if (vault.isUnlocked()) {
        for (const acc of vault.getAccounts()) {
          const key = await options.utxoStore.getStorageKey(acc.pkh);
          recordSelfWrite(key, DELETED_SENTINEL);
        }
      }
      await options.utxoStore.clearAll();
    },
  };

  let bootResolve: (() => void) | null = null;
  let bootPromise: Promise<void> | null = null;

  const notify = (): void => {
    for (const listener of Array.from(listeners)) {
      listener();
    }
  };

  const clearOnboardingTimer = (): void => {
    if (onboardingTimerHandle !== null) {
      baseTimer.clearTimeout(onboardingTimerHandle);
      onboardingTimerHandle = null;
    }
  };

  // Wrap TimerDriver so auto-lock timer fire synchronously notifies the UI state machine.
  const vaultTimer: TimerDriver = {
    setTimeout: (cb, ms) =>
      baseTimer.setTimeout(() => {
        cb();
        if (!disposed) {
          syncLockState();
        }
      }, ms),
    clearTimeout: (handle) => baseTimer.clearTimeout(handle),
  };

  const vault = new WalletVault({
    storage: trackedVaultStorage,
    wasmApi: options.wasmApi,
    settings: DEFAULT_WALLET_SETTINGS,
    now,
    timer: vaultTimer,
  });
  options.utxoStore.setCacheKeyProvider?.(() => vault.getUtxoCacheKey());

  const applyWatchStateToTransport = async (accounts: readonly DerivedAccount[]): Promise<void> => {
    const watch = buildAccountWatchState(accounts);
    if (isConfigurableTransport(options.transport)) {
      await options.transport.setWatchState(watch.firstNames, watch.lockKinds);
    } else {
      await options.transport.setWatchlist(watch.firstNames);
    }
  };

  const clearWatchStateOnTransport = (): void => {
    if (isConfigurableTransport(options.transport)) {
      void options.transport.setWatchState([], new Map()).catch(() => undefined);
    }
  };

  const syncLockState = (): void => {
    if (disposed) {
      return;
    }
    if (state.phase === "ready" && !vault.isUnlocked()) {
      clearWatchStateOnTransport();
      dispatch({ type: "vault_locked" });
    }
  };

  const handleVaultLockedIfNeeded = (err: unknown): boolean => {
    if (err instanceof VaultError && err.code === "vault_locked") {
      clearWatchStateOnTransport();
      dispatch({ type: "vault_locked" });
      return true;
    }
    return false;
  };

  const interpretCard = (card: WalletCard): void => {
    if (disposed) {
      return;
    }
    switch (card.type) {
      case "boot": {
        void (async () => {
          try {
            const loadedSettings = await trackedSettingsStorage.getSettings();
            const effectiveSettings = loadedSettings ?? DEFAULT_WALLET_SETTINGS;
            vault.applySettings(effectiveSettings);
            const hasVault = await vault.hasVault();
            if (isConfigurableTransport(options.transport)) {
              try {
                // Omit `watch` so a locked Popup boot never clobbers an unlocked Sidepanel (`SEC-04`).
                await options.transport.configureTransport(effectiveSettings);
              } catch {
                // `configureTransport` already updated `getSyncSnapshot()` to a sanitized error snapshot (`TC-04`).
              }
            }
            const syncSnapshot = options.transport.getSyncSnapshot();
            if (!disposed) {
              dispatch({
                type: "boot_completed",
                hasVault,
                settings: effectiveSettings,
                syncSnapshot,
              });
            }
          } catch (err) {
            if (!disposed) {
              dispatch({
                type: "fatal_storage_detected",
                fatalCode: classifyStorageError(err) ?? "storage_unavailable",
              });
            }
          } finally {
            if (bootResolve !== null) {
              const resolve = bootResolve;
              bootResolve = null;
              resolve();
            }
          }
        })();
        return;
      }

      case "reset_corrupt_settings": {
        void (async () => {
          try {
            await trackedSettingsStorage.clearSettings();
            if (!disposed) {
              dispatch({ type: "boot_requested" });
            }
          } catch (err) {
            if (!disposed) {
              dispatch({
                type: "fatal_storage_detected",
                fatalCode: classifyStorageError(err) ?? "storage_unavailable",
              });
            }
          }
        })();
        return;
      }

      case "reset_corrupt_utxo": {
        void (async () => {
          try {
            await withCrossSurfaceLock(
              "nocket_utxo_reset_lock",
              async () => {
                clearWatchStateOnTransport();
                await trackedUtxoStore.clearAll();
                await options.transport.resetLocalState();
              },
              "exclusive"
            );
            if (!disposed) {
              dispatch({ type: "boot_requested" });
            }
          } catch (err) {
            if (!disposed) {
              dispatch({
                type: "fatal_storage_detected",
                fatalCode: classifyStorageError(err) ?? "storage_unavailable",
              });
            }
          }
        })();
        return;
      }

      case "generate_mnemonic": {
        const mnemonic = generateMnemonic(wordlist, 256);
        const words = mnemonic.split(" ");
        const challengeIndices = selectMnemonicChallengeIndices(words.length, options.challengeRng);
        dispatch({
          type: "mnemonic_generated",
          sessionEpoch: card.sessionEpoch,
          idleEpoch: card.idleEpoch,
          mnemonic,
          challengeIndices,
        });
        return;
      }

      case "arm_onboarding_idle_timer": {
        clearOnboardingTimer();
        onboardingTimerHandle = baseTimer.setTimeout(() => {
          onboardingTimerHandle = null;
          if (!disposed) {
            dispatch({ type: "onboarding_idle_timeout", idleEpoch: card.idleEpoch });
          }
        }, onboardingTimeoutMs);
        return;
      }

      case "clear_onboarding_idle_timer": {
        clearOnboardingTimer();
        return;
      }

      case "import_vault": {
        void (async () => {
          try {
            const { account } = await vault.importVault(card.mnemonic, card.password);
            if (disposed || state.sessionEpoch !== card.sessionEpoch) {
              vault.lock();
              return;
            }
            const accounts = vault.getAccounts();
            const utxoState = await trackedUtxoStore.getState(account.pkh);
            if (disposed || state.sessionEpoch !== card.sessionEpoch) {
              vault.lock();
              return;
            }
            await applyWatchStateToTransport(accounts);
            if (disposed || state.sessionEpoch !== card.sessionEpoch) {
              vault.lock();
              clearWatchStateOnTransport();
              return;
            }
            dispatch({
              type: "vault_unlocked",
              sessionEpoch: card.sessionEpoch,
              accounts,
              activeAccountIndex: account.index,
              utxoState,
            });
          } catch (err) {
            if (vault.isUnlocked()) {
              vault.lock();
            }
            if (disposed) {
              return;
            }
            if (err instanceof UtxoStorageError) {
              dispatch({
                type: "fatal_storage_detected",
                fatalCode:
                  err.code === "storage_unavailable" ? "storage_unavailable" : "corrupt_utxo_state",
              });
              return;
            }
            const code = err instanceof VaultError ? err.code : "wasm_error";
            dispatch({
              type: "onboarding_failed",
              sessionEpoch: card.sessionEpoch,
              code,
            });
          }
        })();
        return;
      }

      case "unlock_vault": {
        void (async () => {
          try {
            const accounts = await vault.unlock(card.password);
            if (disposed || state.sessionEpoch !== card.sessionEpoch) {
              vault.lock();
              return;
            }
            const first = accounts[0];
            if (first === undefined) {
              vault.lock();
              dispatch({
                type: "unlock_failed",
                sessionEpoch: card.sessionEpoch,
                code: "invalid_account",
              });
              return;
            }
            const utxoState = await trackedUtxoStore.getState(first.pkh);
            if (disposed || state.sessionEpoch !== card.sessionEpoch) {
              vault.lock();
              return;
            }
            await applyWatchStateToTransport(accounts);
            if (disposed || state.sessionEpoch !== card.sessionEpoch) {
              vault.lock();
              clearWatchStateOnTransport();
              return;
            }
            dispatch({
              type: "vault_unlocked",
              sessionEpoch: card.sessionEpoch,
              accounts,
              activeAccountIndex: first.index,
              utxoState,
            });
          } catch (err) {
            if (vault.isUnlocked()) {
              vault.lock();
            }
            if (disposed) {
              return;
            }
            if (err instanceof UtxoStorageError) {
              dispatch({
                type: "fatal_storage_detected",
                fatalCode:
                  err.code === "storage_unavailable" ? "storage_unavailable" : "corrupt_utxo_state",
              });
              return;
            }
            const code = err instanceof VaultError ? err.code : "invalid_password_or_corrupt_vault";
            dispatch({
              type: "unlock_failed",
              sessionEpoch: card.sessionEpoch,
              code,
            });
          }
        })();
        return;
      }

      case "lock_vault": {
        vault.lock();
        clearWatchStateOnTransport();
        return;
      }

      case "load_account_utxo": {
        void (async () => {
          try {
            const utxoState = await trackedUtxoStore.getState(card.accountPkh);
            if (!disposed) {
              dispatch({
                type: "account_utxo_loaded",
                sessionEpoch: card.sessionEpoch,
                switchEpoch: card.switchEpoch,
                accountIndex: card.accountIndex,
                accountPkh: card.accountPkh,
                utxoState,
              });
            }
          } catch (err) {
            if (disposed || handleVaultLockedIfNeeded(err)) {
              return;
            }
            dispatch({
              type: "fatal_storage_detected",
              fatalCode: classifyStorageError(err) ?? "corrupt_utxo_state",
            });
          }
        })();
        return;
      }

      case "add_account": {
        void (async () => {
          try {
            await withCrossSurfaceLock("nocket_vault_lock", async () => {
              const added = await vault.addAccount(card.label);
              const accounts = vault.getAccounts();
              const utxoState = await trackedUtxoStore.getState(added.pkh);
              await applyWatchStateToTransport(accounts);
              if (!disposed) {
                dispatch({
                  type: "account_added",
                  sessionEpoch: card.sessionEpoch,
                  accounts,
                  activeAccountIndex: added.index,
                  utxoState,
                });
              }
            });
          } catch (err) {
            if (disposed || handleVaultLockedIfNeeded(err)) {
              return;
            }
            if (err instanceof UtxoStorageError) {
              dispatch({
                type: "fatal_storage_detected",
                fatalCode:
                  err.code === "storage_unavailable" ? "storage_unavailable" : "corrupt_utxo_state",
              });
              return;
            }
            dispatch({
              type: "action_failed",
              sessionEpoch: card.sessionEpoch,
              code: err instanceof VaultError ? err.code : "invalid_account",
            });
          }
        })();
        return;
      }

      case "persist_zero_hit_tip": {
        void (async () => {
          try {
            const key = await trackedUtxoStore.getStorageKey(card.accountPkh);
            await withCrossSurfaceLock(
              "nocket_utxo_reset_lock",
              async () => {
                await withCrossSurfaceLock(`nocket_utxo_lock:${key}`, async () => {
                  await vault.withAccountLock(card.accountPkh, async () => {
                    if (
                      disposed ||
                      state.phase !== "ready" ||
                      state.sessionEpoch !== card.sessionEpoch ||
                      !vault.isUnlocked()
                    ) {
                      return;
                    }
                    const active = selectActiveAccount(state);
                    if (active.pkh !== card.accountPkh) {
                      return;
                    }
                    // Read-modify-write against persisted storage so a concurrent surface's
                    // reservation or higher-height reconciliation is never clobbered.
                    const persisted = await trackedUtxoStore.getState(card.accountPkh);
                    const advanced = reduceUtxo(persisted, {
                      type: "advance_zero_hit",
                      syncSnapshot: card.syncSnapshot,
                      expectedProvenance: card.expectedProvenance,
                      watchedFirstNames: card.watchedFirstNames,
                    });
                    if (!advanced.ok) {
                      return;
                    }
                    await trackedUtxoStore.setState(card.accountPkh, advanced.state);
                  });
                });
              },
              "shared"
            );
          } catch (err) {
            if (!disposed) {
              handleVaultLockedIfNeeded(err);
            }
          }
        })();
        return;
      }

      case "sync_active_account": {
        void (async () => {
          try {
            const key = await trackedUtxoStore.getStorageKey(card.accountPkh);
            await withCrossSurfaceLock(
              "nocket_utxo_reset_lock",
              async () => {
                await withCrossSurfaceLock(`nocket_utxo_lock:${key}`, async () => {
                  await vault.withAccountLock(card.accountPkh, async () => {
                    if (
                      disposed ||
                      state.phase !== "ready" ||
                      state.sessionEpoch !== card.sessionEpoch ||
                      state.syncEpoch !== card.syncEpoch
                    ) {
                      return;
                    }
                    const active = selectActiveAccount(state);
                    if (active.pkh !== card.accountPkh) {
                      return;
                    }

                    // Gate reconciliation on PoW-verified tip parity BEFORE calling RPC.
                    const preSnap = options.transport.getSyncSnapshot();
                    if (
                      preSnap.state !== "verified" ||
                      preSnap.error !== null ||
                      preSnap.tipHeight === null ||
                      preSnap.tipBlockId === null
                    ) {
                      dispatch({
                        type: "quorum_sync_completed",
                        sessionEpoch: card.sessionEpoch,
                        syncEpoch: card.syncEpoch,
                        accountPkh: card.accountPkh,
                        provenance: card.provenance,
                        result: { ok: false, code: "height_skew" },
                      });
                      return;
                    }

                    const watched = [active.simpleFirstName, active.coinbaseFirstName];
                    const currentState = await trackedUtxoStore.getState(card.accountPkh);
                    const quorum = await options.transport.fetchQuorumNotesByFirstName(watched);

                    if (
                      disposed ||
                      state.phase !== "ready" ||
                      state.sessionEpoch !== card.sessionEpoch ||
                      state.syncEpoch !== card.syncEpoch ||
                      selectProvenance(state.settings) !== card.provenance
                    ) {
                      return;
                    }

                    if (!quorum.ok) {
                      dispatch({
                        type: "quorum_sync_completed",
                        sessionEpoch: card.sessionEpoch,
                        syncEpoch: card.syncEpoch,
                        accountPkh: card.accountPkh,
                        provenance: card.provenance,
                        result: { ok: false, code: quorum.code },
                      });
                      return;
                    }

                    // Re-verify PoW tip parity AFTER RPC fetch before reconciling or persisting.
                    const postSnap = options.transport.getSyncSnapshot();
                    if (
                      postSnap.state !== "verified" ||
                      postSnap.error !== null ||
                      postSnap.tipHeight === null ||
                      postSnap.tipBlockId === null ||
                      quorum.height !== postSnap.tipHeight ||
                      quorum.blockId !== postSnap.tipBlockId
                    ) {
                      dispatch({
                        type: "quorum_sync_completed",
                        sessionEpoch: card.sessionEpoch,
                        syncEpoch: card.syncEpoch,
                        accountPkh: card.accountPkh,
                        provenance: card.provenance,
                        result: { ok: false, code: "height_skew" },
                      });
                      return;
                    }

                    const invalidated = reduceUtxo(currentState, {
                      type: "invalidate_provenance",
                      expectedProvenance: card.provenance,
                    });
                    const baseState = invalidated.ok ? invalidated.state : currentState;

                    // Resolve active reservations with missing inputs via quorum `checkTransactionAccepted`.
                    const txAcceptedByTxId = new Map<string, boolean>();
                    if (baseState.reservations.size > 0) {
                      const quorumNoteIds = new Set<string>();
                      for (const list of quorum.notesByFirstName.values()) {
                        for (const n of list) {
                          quorumNoteIds.add(n.noteId);
                        }
                      }
                      for (const [txId, res] of baseState.reservations.entries()) {
                        const anyAbsent = res.inputNoteIds.some((id) => !quorumNoteIds.has(id));
                        if (!anyAbsent) {
                          continue;
                        }
                        try {
                          const acceptedRes = await options.transport.checkTransactionAccepted(txId);
                          if (acceptedRes.ok) {
                            txAcceptedByTxId.set(txId, acceptedRes.accepted);
                          }
                        } catch {
                          // Leave unresolved -> kernel fails closed keeping reservation in_flight.
                        }
                      }
                    }

                    if (
                      disposed ||
                      state.phase !== "ready" ||
                      state.sessionEpoch !== card.sessionEpoch ||
                      state.syncEpoch !== card.syncEpoch ||
                      selectProvenance(state.settings) !== card.provenance
                    ) {
                      return;
                    }

                    const reduced = reduceUtxo(baseState, {
                      type: "reconcile",
                      quorum,
                      expectedProvenance: card.provenance,
                      watchedFirstNames: watched,
                      nowMs: now(),
                      verifiedTip: { height: postSnap.tipHeight, blockId: postSnap.tipBlockId },
                      txAcceptedByTxId,
                    });

                    if (!reduced.ok) {
                      dispatch({
                        type: "quorum_sync_completed",
                        sessionEpoch: card.sessionEpoch,
                        syncEpoch: card.syncEpoch,
                        accountPkh: card.accountPkh,
                        provenance: card.provenance,
                        result: { ok: false, code: "network_error" },
                      });
                      return;
                    }

                    await trackedUtxoStore.setState(card.accountPkh, reduced.state);
                    if (!disposed) {
                      dispatch({
                        type: "quorum_sync_completed",
                        sessionEpoch: card.sessionEpoch,
                        syncEpoch: card.syncEpoch,
                        accountPkh: card.accountPkh,
                        provenance: card.provenance,
                        result: { ok: true, utxoState: reduced.state },
                      });
                    }
                  });
                });
              },
              "shared"
            );
          } catch (err) {
            if (disposed || handleVaultLockedIfNeeded(err)) {
              return;
            }
            if (err instanceof UtxoStorageError) {
              dispatch({
                type: "fatal_storage_detected",
                fatalCode:
                  err.code === "storage_unavailable" ? "storage_unavailable" : "corrupt_utxo_state",
              });
              return;
            }
            dispatch({
              type: "quorum_sync_completed",
              sessionEpoch: card.sessionEpoch,
              syncEpoch: card.syncEpoch,
              accountPkh: card.accountPkh,
              provenance: card.provenance,
              result: { ok: false, code: "network_error" },
            });
          }
        })();
        return;
      }

      case "estimate_send": {
        void (async () => {
          try {
            try {
              parseCanonicalDigest(options.wasmApi, card.request.recipientPkh);
            } catch {
              if (!disposed) {
                dispatch({
                  type: "estimate_completed",
                  sessionEpoch: card.sessionEpoch,
                  draftEpoch: card.draftEpoch,
                  request: card.request,
                  result: { ok: false, code: "invalid_recipient" },
                });
              }
              return;
            }

            const tipHeight = extractVerifiedTipHeight(card.syncSnapshot);
            if (tipHeight === null) {
              if (!disposed) {
                dispatch({
                  type: "estimate_completed",
                  sessionEpoch: card.sessionEpoch,
                  draftEpoch: card.draftEpoch,
                  request: card.request,
                  result: { ok: false, code: "integrity_blocked" },
                });
              }
              return;
            }

            const availableMatureNotes = getAvailableMatureNotes(
              card.utxoState,
              tipHeight,
              card.settings.coinbaseTimelockBlocks
            );

            const res = await estimateSend(options.wasmApi, {
              senderPkh: card.accountPkh,
              recipientPkh: card.request.recipientPkh,
              amountNicks: card.request.sendMax ? undefined : (card.request.amountNicks ?? undefined),
              sendMax: card.request.sendMax,
              feeOverrideNicks: card.request.feeOverrideNicks ?? undefined,
              availableMatureNotes,
              networkId: card.settings.networkId,
              verifiedTipHeight: tipHeight,
              coinbaseTimelockBlocks: card.settings.coinbaseTimelockBlocks,
            });

            if (!disposed) {
              dispatch({
                type: "estimate_completed",
                sessionEpoch: card.sessionEpoch,
                draftEpoch: card.draftEpoch,
                request: card.request,
                result: res.ok ? { ok: true, plan: res.value } : { ok: false, code: res.code },
              });
            }
          } catch {
            if (!disposed) {
              dispatch({
                type: "estimate_completed",
                sessionEpoch: card.sessionEpoch,
                draftEpoch: card.draftEpoch,
                request: card.request,
                result: { ok: false, code: "wasm_build_failed" },
              });
            }
          }
        })();
        return;
      }

      case "execute_send": {
        void (async () => {
          const reviewed = card.reviewed;
          try {
            const key = await trackedUtxoStore.getStorageKey(reviewed.accountPkh);
            const result = await withCrossSurfaceLock(
              "nocket_utxo_reset_lock",
              async () =>
                withCrossSurfaceLock(`nocket_utxo_lock:${key}`, async () => {
                  // Verify persisted state still matches the exact reviewed snapshot before calling executeSend.
                  const persisted = await trackedUtxoStore.getState(reviewed.accountPkh);
                  const tipHeight = extractVerifiedTipHeight(options.transport.getSyncSnapshot());
                  const currentBalances = computeAccountBalances(
                    persisted,
                    tipHeight,
                    card.settings.coinbaseTimelockBlocks
                  );
                  const currentAvailableIds = currentBalances.availableNotes.map((n) => n.noteId);
                  if (
                    persisted.provenance !== reviewed.provenance ||
                    persisted.lastReconciledHeight !== reviewed.reconciledHeight ||
                    persisted.lastReconciledBlockId !== reviewed.reconciledBlockId ||
                    !sameStringArray(currentAvailableIds, reviewed.availableNoteIds)
                  ) {
                    return {
                      ok: false as const,
                      code: "intent_mismatch" as const,
                      detail: "Account UTXO state changed since review",
                      utxoState: persisted,
                    };
                  }

                  return executeSend({
                    vault,
                    wasmApi: options.wasmApi,
                    transport: options.transport,
                    utxoStore: trackedUtxoStore,
                    settings: card.settings,
                    accountIndex: reviewed.accountIndex,
                    recipientPkh: reviewed.recipientPkh,
                    amountNicks: reviewed.sendMax ? undefined : reviewed.plan.amountNicks,
                    sendMax: reviewed.sendMax,
                    feeOverrideNicks: reviewed.feeOverrideNicks ?? undefined,
                    nowMs: now(),
                    expectedPlan: reviewed.plan,
                  });
                }),
              "shared"
            );

            if (!disposed) {
              if (!result.ok && result.code === "vault_error" && !vault.isUnlocked()) {
                clearWatchStateOnTransport();
                dispatch({ type: "vault_locked" });
                return;
              }
              dispatch({
                type: "send_completed",
                sessionEpoch: card.sessionEpoch,
                accountPkh: reviewed.accountPkh,
                result,
              });
            }
          } catch (err) {
            if (disposed || handleVaultLockedIfNeeded(err)) {
              return;
            }
            if (err instanceof UtxoStorageError) {
              dispatch({
                type: "fatal_storage_detected",
                fatalCode:
                  err.code === "storage_unavailable" ? "storage_unavailable" : "corrupt_utxo_state",
              });
              return;
            }
            dispatch({
              type: "send_completed",
              sessionEpoch: card.sessionEpoch,
              accountPkh: reviewed.accountPkh,
              result: {
                ok: false,
                code: "vault_error",
                detail: "Unexpected error during transaction execution",
              },
            });
          }
        })();
        return;
      }

      case "check_tx_accepted": {
        void (async () => {
          try {
            const res = await options.transport.checkTransactionAccepted(card.txId);
            if (!disposed) {
              dispatch({
                type: "tx_accepted_completed",
                sessionEpoch: card.sessionEpoch,
                txId: card.txId,
                result: res.ok
                  ? { ok: true, accepted: res.accepted }
                  : { ok: false, code: res.code },
              });
            }
          } catch {
            if (!disposed) {
              dispatch({
                type: "tx_accepted_completed",
                sessionEpoch: card.sessionEpoch,
                txId: card.txId,
                result: { ok: false, code: "network_error" },
              });
            }
          }
        })();
        return;
      }

      case "apply_and_persist_settings": {
        void (async () => {
          const validated = validateSettings(card.settings);
          if (!validated.ok) {
            if (!disposed) {
              dispatch({
                type: "action_failed",
                sessionEpoch: card.sessionEpoch,
                code: validated.code,
              });
            }
            return;
          }
          try {
            const key = await trackedUtxoStore.getStorageKey(card.activeAccountPkh);
            await withCrossSurfaceLock(
              "nocket_utxo_reset_lock",
              async () => {
                await withCrossSurfaceLock(`nocket_utxo_lock:${key}`, async () => {
                  await vault.withAccountLock(card.activeAccountPkh, async () => {
                    // Verify unlocked BEFORE mutating persisted settings.
                    if (!vault.isUnlocked()) {
                      clearWatchStateOnTransport();
                      if (!disposed) {
                        dispatch({ type: "vault_locked" });
                      }
                      return;
                    }
                    const prevSettings =
                      state.phase === "ready" ? state.settings : DEFAULT_WALLET_SETTINGS;
                    const prevAccounts = vault.getAccounts();
                    const prevWatch = buildAccountWatchState(prevAccounts);

                    vault.applySettings(validated.settings);
                    const accounts = vault.getAccounts();
                    const watch = buildAccountWatchState(accounts);
                    // Validate & configure transport BEFORE persisting settings to storage;
                    // roll back vault settings if transport rejects the configuration.
                    try {
                      if (isConfigurableTransport(options.transport)) {
                        await options.transport.configureTransport(validated.settings, watch);
                      } else {
                        await options.transport.setWatchlist(watch.firstNames);
                      }
                    } catch (err) {
                      try {
                        vault.applySettings(prevSettings);
                      } catch {
                        // Best-effort rollback if vault locked concurrently.
                      }
                      throw err;
                    }
                    try {
                      await trackedSettingsStorage.setSettings(validated.settings);
                    } catch (err) {
                      try {
                        vault.applySettings(prevSettings);
                        if (isConfigurableTransport(options.transport)) {
                          await options.transport.configureTransport(prevSettings, prevWatch);
                        } else {
                          await options.transport.setWatchlist(prevWatch.firstNames);
                        }
                      } catch {
                        // Best-effort rollback before propagating storage error.
                      }
                      throw err;
                    }
                    const nextProvenance = computeNetworkProvenance(validated.settings);
                    const currentUtxo = await trackedUtxoStore.getState(card.activeAccountPkh);
                    let nextUtxo = currentUtxo;
                    if (currentUtxo.provenance !== nextProvenance) {
                      const inv = reduceUtxo(currentUtxo, {
                        type: "invalidate_provenance",
                        expectedProvenance: nextProvenance,
                      });
                      if (inv.ok) {
                        nextUtxo = inv.state;
                        await trackedUtxoStore.setState(card.activeAccountPkh, nextUtxo);
                      }
                    }
                    if (!disposed) {
                      dispatch({
                        type: "settings_saved",
                        sessionEpoch: card.sessionEpoch,
                        settings: validated.settings,
                        accounts,
                        utxoState: nextUtxo,
                      });
                    }
                  });
                });
              },
              "shared"
            );
          } catch (err) {
            if (disposed || handleVaultLockedIfNeeded(err)) {
              return;
            }
            const fatal = classifyStorageError(err);
            if (fatal !== null) {
              dispatch({ type: "fatal_storage_detected", fatalCode: fatal });
              return;
            }
            dispatch({
              type: "action_failed",
              sessionEpoch: card.sessionEpoch,
              code: err instanceof VaultError ? err.code : "invalid_settings",
            });
          }
        })();
        return;
      }

      case "reset_verifier": {
        void (async () => {
          try {
            const key = await trackedUtxoStore.getStorageKey(card.activeAccountPkh);
            await withCrossSurfaceLock(
              "nocket_utxo_reset_lock",
              async () => {
                await withCrossSurfaceLock(`nocket_utxo_lock:${key}`, async () => {
                  await vault.withAccountLock(card.activeAccountPkh, async () => {
                    await options.transport.resetLocalState();
                    await trackedUtxoStore.clearAll();
                  });
                });
              },
              "exclusive"
            );
            if (!disposed) {
              dispatch({
                type: "verifier_reset_completed",
                sessionEpoch: card.sessionEpoch,
              });
            }
          } catch (err) {
            if (disposed || handleVaultLockedIfNeeded(err)) {
              return;
            }
            dispatch({
              type: "action_failed",
              sessionEpoch: card.sessionEpoch,
              code: "storage_unavailable",
            });
          }
        })();
        return;
      }
    }
  };

  const dispatch = (event: WalletEvent): void => {
    if (disposed) {
      return;
    }
    const { state: nextState, cards } = reduceWalletUi(state, event);
    const changed = nextState !== state;
    state = nextState;
    if (changed) {
      notify();
    }
    for (const card of cards) {
      interpretCard(card);
    }
  };

  // Subscribe to transport sync snapshots
  const unsubscribeTransport = options.transport.subscribeSync((snapshot) => {
    if (!disposed) {
      dispatch({ type: "sync_snapshot_received", snapshot });
    }
  });

  // Register browser visibility/focus sleep-drift checks and throttled user activity touch
  const onVisibilityOrFocus = (): void => {
    syncLockState();
  };

  const onUserActivity = (): void => {
    if (disposed || state.phase !== "ready") {
      return;
    }
    const currentNow = now();
    if (currentNow - lastTouchMs < ACTIVITY_TOUCH_THROTTLE_MS) {
      return;
    }
    lastTouchMs = currentNow;
    try {
      vault.touchActivity();
    } catch (err) {
      handleVaultLockedIfNeeded(err);
    }
  };

  const cleanups: (() => void)[] = [];
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", onVisibilityOrFocus);
    document.addEventListener("pointerdown", onUserActivity, { passive: true });
    document.addEventListener("keydown", onUserActivity, { passive: true });
    cleanups.push(() => {
      document.removeEventListener("visibilitychange", onVisibilityOrFocus);
      document.removeEventListener("pointerdown", onUserActivity);
      document.removeEventListener("keydown", onUserActivity);
    });
  }
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("focus", onVisibilityOrFocus);
    cleanups.push(() => {
      window.removeEventListener("focus", onVisibilityOrFocus);
    });
  }

  // Subscribe to cross-surface `chrome.storage.onChanged` with per-key self-echo suppression
  if (typeof chrome !== "undefined" && chrome.storage?.onChanged !== undefined) {
    const onStorageChanged = (
      changes: Record<string, chrome.storage.StorageChange>,
      areaName: string
    ): void => {
      if (disposed || areaName !== "local") {
        return;
      }

      if (Object.prototype.hasOwnProperty.call(changes, VAULT_STORAGE_KEY)) {
        const change = changes[VAULT_STORAGE_KEY];
        if (!consumeSelfWrite(VAULT_STORAGE_KEY, change?.newValue)) {
          void (async () => {
            try {
              const hasVault = await vault.hasVault();
              if (!disposed) {
                dispatch({ type: "external_vault_changed", hasVault });
              }
            } catch (err) {
              if (!disposed) {
                dispatch({
                  type: "fatal_storage_detected",
                  fatalCode: classifyStorageError(err) ?? "corrupt_vault",
                });
              }
            }
          })();
        }
      }

      if (Object.prototype.hasOwnProperty.call(changes, SETTINGS_STORAGE_KEY)) {
        const change = changes[SETTINGS_STORAGE_KEY];
        if (!consumeSelfWrite(SETTINGS_STORAGE_KEY, change?.newValue)) {
          void (async () => {
            try {
              const reloaded = await trackedSettingsStorage.getSettings();
              const nextSettings = reloaded ?? DEFAULT_WALLET_SETTINGS;
              vault.applySettings(nextSettings);
              if (disposed) {
                return;
              }
              if (state.phase === "ready") {
                if (!vault.isUnlocked()) {
                  clearWatchStateOnTransport();
                  dispatch({ type: "vault_locked" });
                  return;
                }
                const accounts = vault.getAccounts();
                const watch = buildAccountWatchState(accounts);
                try {
                  if (isConfigurableTransport(options.transport)) {
                    await options.transport.configureTransport(nextSettings, watch);
                  } else {
                    await options.transport.setWatchlist(watch.firstNames);
                  }
                } catch {
                  // Transport configure errors emit a sanitized error snapshot; never misclassify as corrupt_settings.
                }
                if (disposed || state.phase !== "ready" || !vault.isUnlocked()) {
                  return;
                }
                const active = selectActiveAccount(state);
                const utxoState = await trackedUtxoStore.getState(active.pkh);
                if (disposed || state.phase !== "ready" || !vault.isUnlocked()) {
                  return;
                }
                dispatch({
                  type: "external_settings_reloaded",
                  settings: nextSettings,
                  accounts,
                  utxoState,
                });
              } else {
                if (isConfigurableTransport(options.transport)) {
                  try {
                    await options.transport.configureTransport(nextSettings);
                  } catch {
                    // Error snapshot already emitted by configureTransport.
                  }
                }
                if (!disposed) {
                  dispatch({ type: "external_settings_reloaded", settings: nextSettings });
                }
              }
            } catch (err) {
              if (disposed || handleVaultLockedIfNeeded(err)) {
                return;
              }
              dispatch({
                type: "fatal_storage_detected",
                fatalCode: classifyStorageError(err) ?? "corrupt_settings",
              });
            }
          })();
        }
      }

      const utxoChangedKeys = Object.keys(changes).filter((k) => {
        if (!k.startsWith(UTXO_STORAGE_KEY_PREFIX)) {
          return false;
        }
        const change = changes[k];
        return !consumeSelfWrite(k, change?.newValue);
      });

      if (utxoChangedKeys.length > 0 && state.phase === "ready") {
        const activePkh = selectActiveAccount(state).pkh;
        void (async () => {
          try {
            const expectedKey = await trackedUtxoStore.getStorageKey(activePkh);
            if (!utxoChangedKeys.includes(expectedKey)) {
              return;
            }
            const utxoState = await trackedUtxoStore.getState(activePkh);
            if (!disposed) {
              dispatch({ type: "external_utxo_reloaded", accountPkh: activePkh, utxoState });
            }
          } catch (err) {
            if (disposed || handleVaultLockedIfNeeded(err)) {
              return;
            }
            dispatch({
              type: "fatal_storage_detected",
              fatalCode: classifyStorageError(err) ?? "corrupt_utxo_state",
            });
          }
        })();
      }
    };

    chrome.storage.onChanged.addListener(onStorageChanged);
    cleanups.push(() => {
      chrome.storage.onChanged.removeListener(onStorageChanged);
    });
  }

  return {
    getSnapshot: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispatch,
    syncLockState,
    getWasmApi: () => options.wasmApi,
    boot: () => {
      if (bootPromise !== null) {
        return bootPromise;
      }
      bootPromise = new Promise<void>((resolve) => {
        bootResolve = resolve;
      });
      dispatch({ type: "boot_requested" });
      return bootPromise;
    },
    dispose: () => {
      const wasUnlocked = vault.isUnlocked();
      disposed = true;
      options.utxoStore.setCacheKeyProvider?.(null);
      options.utxoStore.setEnvelopeObserver?.(null);
      clearOnboardingTimer();
      unsubscribeTransport();
      for (const cleanup of cleanups) {
        cleanup();
      }
      listeners.clear();
      vault.lock();
      if (wasUnlocked) {
        clearWatchStateOnTransport();
      }
      if (isConfigurableTransport(options.transport)) {
        options.transport.dispose();
      }
    },
  };
}

/**
 * Create the Chrome MV3 extension runtime backed strictly by `chrome.storage.local`
 * and the authenticated Background Service Worker transport bridge.
 */
export async function createExtensionRuntime(
  transport: PrivateChainTransport = createBackgroundChainTransport()
): Promise<WalletRuntime> {
  const wasmApi = await ensureIrisWasm();
  const runtime = createWalletRuntime({
    wasmApi,
    transport,
    vaultStorage: new ChromeLocalVaultStorage(),
    settingsStorage: new ChromeLocalSettingsStorage(),
    utxoStore: new ChromeLocalUtxoStateStore(),
  });
  await runtime.boot();
  return runtime;
}
