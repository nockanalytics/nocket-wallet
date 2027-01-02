/**
 * Encrypted Nockchain v1 key vault lifecycle manager.
 *
 * Security invariants:
 * - Zero plaintext secrets at rest (stores ONLY `EncryptedVaultEnvelope`).
 * - Zero plaintext password retained in memory while unlocked (caches non-extractable `CryptoKey`).
 * - Serializes mutating operations (`createVault`, `importVault`, `unlock`, `addAccount`) via
 *   internal vault mutex + monotonic `lockEpoch` guard so `lock()` racing an async op never
 *   re-unlocks memory.
 * - Enforces wall-clock deadline (`now() >= lockDeadlineMs`) on every unlocked entrypoint in
 *   addition to the scheduled timer (prevents OS sleep-drift bypasses).
 * - Single-owner settings: receives `coinbaseTimelockBlocks` and `autoLockMinutes` from
 *   `WalletSettings` with zero independent constructor defaults.
 * - Scoped signing key callback frees every WASM `ExtendedKey` and zeroes private-key buffers
 *   in `finally`, even when the callback throws.
 */

import { generateMnemonic, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import {
  isValidAutoLockMinutes,
  isValidCoinbaseTimelockBlocks,
  type WalletSettings,
} from "../kernel/settings";
import {
  decryptVaultPayload,
  decryptWithDerivedKey,
  encryptVaultPayload,
  encryptWithDerivedKey,
  type EncryptedVaultEnvelope,
  type VaultEnvelopeAadMeta,
} from "./crypto";
import { VaultError } from "./errors";
import { AccountMutexMap } from "./mutex";
import type { VaultStorage } from "./storage";
import {
  MAX_ACCOUNT_INDEX,
  assertValidAccountIndex,
  deriveAccountFirstNames,
  derivePublicKeyHash,
  type IrisExtendedKeyLike,
  type IrisWasmApi,
} from "./wasm";

export interface VaultAccountRecord {
  readonly index: number;
  readonly label: string;
}

export interface VaultPayloadV1 {
  readonly version: 1;
  readonly mnemonic: string;
  readonly accounts: readonly VaultAccountRecord[];
  readonly activeAccountIndex: number;
}

export interface VaultCreateOptions {
  readonly accountLabel?: string;
}

export type VaultSettingsSlice = Pick<
  WalletSettings,
  "coinbaseTimelockBlocks" | "autoLockMinutes"
>;

export interface DerivedAccount {
  readonly index: number;
  readonly label: string;
  readonly pkh: string;
  readonly simpleFirstName: string;
  readonly coinbaseFirstName: string;
}

export interface AccountSigningMaterial {
  readonly privateKeyBytes: Uint8Array;
  readonly publicKeyBytes: Uint8Array;
  readonly pkh: string;
}

export interface TimerDriver {
  setTimeout(cb: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface WalletVaultOptions {
  readonly storage: VaultStorage;
  readonly wasmApi: IrisWasmApi;
  readonly settings: VaultSettingsSlice;
  readonly now?: () => number;
  readonly timer?: TimerDriver;
}

interface UnlockedSession {
  readonly envelope: EncryptedVaultEnvelope;
  readonly sessionKey: CryptoKey;
  readonly utxoCacheKey: CryptoKey;
  readonly aadMeta: VaultEnvelopeAadMeta;
  readonly lastIvB64: string;
  readonly accountRecords: readonly VaultAccountRecord[];
  readonly accounts: readonly DerivedAccount[];
}

const DEFAULT_TIMER: TimerDriver = {
  setTimeout: (cb, ms) => globalThis.setTimeout(cb, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

const VAULT_MUTEX_KEY = "__vault__";
const MAX_LABEL_LENGTH = 64;
const MS_PER_MINUTE = 60_000;

function normalizeMnemonicInput(raw: string): string {
  return raw.trim().toLowerCase().split(/\s+/).join(" ");
}

function normalizeAccountLabel(raw: string | undefined, index: number): string {
  const candidate = raw === undefined ? `Account ${index + 1}` : raw.trim();
  if (candidate.length === 0 || candidate.length > MAX_LABEL_LENGTH) {
    throw new VaultError("invalid_account", `Account label must be 1..=${MAX_LABEL_LENGTH} characters`);
  }
  return candidate;
}

function validateVaultSettingsSlice(settings: VaultSettingsSlice): VaultSettingsSlice {
  if (!isValidCoinbaseTimelockBlocks(settings.coinbaseTimelockBlocks)) {
    throw new VaultError("invalid_settings", "coinbaseTimelockBlocks out of valid range");
  }
  if (!isValidAutoLockMinutes(settings.autoLockMinutes)) {
    throw new VaultError("invalid_settings", "autoLockMinutes out of valid range");
  }
  return Object.freeze({
    coinbaseTimelockBlocks: settings.coinbaseTimelockBlocks,
    autoLockMinutes: settings.autoLockMinutes,
  });
}

function parseVaultPayloadV1(rawJson: string): VaultPayloadV1 {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new VaultError("invalid_password_or_corrupt_vault", "Vault payload is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new VaultError("invalid_password_or_corrupt_vault", "Vault payload must be an object");
  }
  const obj = parsed as Record<string, unknown>;
  if (Object.keys(obj).length !== 4 || obj["version"] !== 1) {
    throw new VaultError("invalid_password_or_corrupt_vault", "Unsupported vault payload schema");
  }
  const mnemonic = obj["mnemonic"];
  if (typeof mnemonic !== "string" || !validateMnemonic(mnemonic, wordlist)) {
    throw new VaultError("invalid_password_or_corrupt_vault", "Vault payload contains invalid mnemonic");
  }
  const accountsRaw = obj["accounts"];
  if (!Array.isArray(accountsRaw) || accountsRaw.length === 0) {
    throw new VaultError("invalid_password_or_corrupt_vault", "Vault payload must contain at least one account");
  }
  const seenIndexes = new Set<number>();
  const accounts: VaultAccountRecord[] = [];
  for (const item of accountsRaw) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new VaultError("invalid_password_or_corrupt_vault", "Corrupt account record in vault");
    }
    const rec = item as Record<string, unknown>;
    if (Object.keys(rec).length !== 2) {
      throw new VaultError("invalid_password_or_corrupt_vault", "Corrupt account record in vault");
    }
    const idx = rec["index"];
    const lbl = rec["label"];
    if (
      typeof idx !== "number" ||
      !Number.isSafeInteger(idx) ||
      idx < 0 ||
      idx > MAX_ACCOUNT_INDEX ||
      typeof lbl !== "string" ||
      lbl.length === 0 ||
      lbl.length > MAX_LABEL_LENGTH ||
      lbl.trim() !== lbl
    ) {
      throw new VaultError("invalid_password_or_corrupt_vault", "Corrupt account fields in vault");
    }
    if (seenIndexes.has(idx)) {
      throw new VaultError("invalid_password_or_corrupt_vault", "Duplicate account index in vault");
    }
    seenIndexes.add(idx);
    accounts.push(Object.freeze({ index: idx, label: lbl }));
  }

  const activeAccountIndex = obj["activeAccountIndex"];
  if (typeof activeAccountIndex !== "number" || !seenIndexes.has(activeAccountIndex)) {
    throw new VaultError("invalid_password_or_corrupt_vault", "Invalid activeAccountIndex in vault");
  }

  return Object.freeze({
    version: 1,
    mnemonic,
    accounts: Object.freeze(accounts),
    activeAccountIndex,
  });
}

function deriveAccountsFromMnemonic(
  api: IrisWasmApi,
  mnemonic: string,
  records: readonly VaultAccountRecord[],
  coinbaseTimelockBlocks: bigint
): readonly DerivedAccount[] {
  let masterKey: IrisExtendedKeyLike;
  try {
    masterKey = api.deriveMasterKeyFromMnemonic(mnemonic, "");
  } catch {
    throw new VaultError("wasm_error", "Failed to derive master key from mnemonic");
  }
  try {
    const derived: DerivedAccount[] = [];
    for (const rec of records) {
      assertValidAccountIndex(rec.index);
      let childKey: IrisExtendedKeyLike;
      try {
        childKey = masterKey.deriveChild(rec.index);
      } catch {
        throw new VaultError("wasm_error", "Failed to derive child account key");
      }
      try {
        const pkh = derivePublicKeyHash(api, childKey.publicKey);
        const { simpleFirstName, coinbaseFirstName } = deriveAccountFirstNames(
          api,
          pkh,
          coinbaseTimelockBlocks
        );
        derived.push(
          Object.freeze({
            index: rec.index,
            label: rec.label,
            pkh,
            simpleFirstName,
            coinbaseFirstName,
          })
        );
      } finally {
        childKey.free();
      }
    }
    return Object.freeze(derived);
  } finally {
    masterKey.free();
  }
}

export class WalletVault {
  private readonly storage: VaultStorage;
  private readonly wasmApi: IrisWasmApi;
  private readonly now: () => number;
  private readonly timer: TimerDriver;
  private readonly vaultMutex = new AccountMutexMap();
  private readonly accountMutex = new AccountMutexMap();

  private settings: VaultSettingsSlice;
  private unlocked: UnlockedSession | null = null;
  private lockDeadlineMs: number | null = null;
  private autoLockTimerHandle: unknown = null;
  private lockEpoch = 0;

  constructor(options: WalletVaultOptions) {
    this.storage = options.storage;
    this.wasmApi = options.wasmApi;
    this.settings = validateVaultSettingsSlice(options.settings);
    this.now = options.now ?? (() => Date.now());
    this.timer = options.timer ?? DEFAULT_TIMER;
  }

  private clearTimer(): void {
    if (this.autoLockTimerHandle !== null) {
      this.timer.clearTimeout(this.autoLockTimerHandle);
      this.autoLockTimerHandle = null;
    }
  }

  private scheduleAutoLock(): void {
    this.clearTimer();
    const timeoutMs = this.settings.autoLockMinutes * MS_PER_MINUTE;
    this.lockDeadlineMs = this.now() + timeoutMs;
    this.autoLockTimerHandle = this.timer.setTimeout(() => {
      this.lock();
    }, timeoutMs);
  }

  private enforceDeadline(): void {
    if (this.unlocked !== null && this.lockDeadlineMs !== null && this.now() >= this.lockDeadlineMs) {
      this.lock();
    }
  }

  private requireUnlocked(): UnlockedSession {
    this.enforceDeadline();
    if (this.unlocked === null) {
      throw new VaultError("vault_locked", "Vault is locked");
    }
    return this.unlocked;
  }

  private extractAadMeta(envelope: EncryptedVaultEnvelope): VaultEnvelopeAadMeta {
    return Object.freeze({
      version: envelope.version,
      kdf: envelope.kdf,
      iterations: envelope.iterations,
      saltB64: envelope.saltB64,
    });
  }

  async hasVault(): Promise<boolean> {
    return (await this.storage.getEnvelope()) !== null;
  }

  isUnlocked(): boolean {
    this.enforceDeadline();
    return this.unlocked !== null;
  }

  lock(): void {
    this.lockEpoch += 1;
    this.clearTimer();
    this.lockDeadlineMs = null;
    this.unlocked = null;
  }

  touchActivity(): void {
    this.requireUnlocked();
    this.scheduleAutoLock();
  }

  applySettings(nextSettings: VaultSettingsSlice): void {
    const validated = validateVaultSettingsSlice(nextSettings);
    const timelockChanged =
      validated.coinbaseTimelockBlocks !== this.settings.coinbaseTimelockBlocks;
    const autoLockChanged = validated.autoLockMinutes !== this.settings.autoLockMinutes;

    this.enforceDeadline();
    if (this.unlocked === null) {
      this.settings = validated;
      return;
    }

    // Derive updated accounts BEFORE committing `this.settings` so a WASM error leaves state intact.
    let nextAccounts = this.unlocked.accounts;
    if (timelockChanged) {
      nextAccounts = Object.freeze(
        this.unlocked.accounts.map((acc) => {
          const { simpleFirstName, coinbaseFirstName } = deriveAccountFirstNames(
            this.wasmApi,
            acc.pkh,
            validated.coinbaseTimelockBlocks
          );
          return Object.freeze({
            ...acc,
            simpleFirstName,
            coinbaseFirstName,
          });
        })
      );
    }

    this.settings = validated;
    if (timelockChanged) {
      this.unlocked = {
        ...this.unlocked,
        accounts: nextAccounts,
      };
    }
    if (autoLockChanged) {
      this.scheduleAutoLock();
    }
  }

  getAccounts(): readonly DerivedAccount[] {
    const session = this.requireUnlocked();
    return session.accounts;
  }

  /**
   * Return the domain-separated non-extractable AES-256-GCM subkey for encrypting
   * cached UTXO state at rest. Fails closed with `vault_locked` when locked.
   */
  getUtxoCacheKey(): CryptoKey {
    return this.requireUnlocked().utxoCacheKey;
  }

  async createVault(
    password: string,
    opts?: VaultCreateOptions
  ): Promise<{ readonly mnemonic: string; readonly account: DerivedAccount }> {
    return this.vaultMutex.withLock(VAULT_MUTEX_KEY, async () => {
      const capturedEpoch = this.lockEpoch;
      if ((await this.storage.getEnvelope()) !== null) {
        throw new VaultError("vault_already_exists", "Vault already exists");
      }

      const mnemonic = generateMnemonic(wordlist, 256);
      const label = normalizeAccountLabel(opts?.accountLabel, 0);
      const payload: VaultPayloadV1 = Object.freeze({
        version: 1,
        mnemonic,
        accounts: Object.freeze([Object.freeze({ index: 0, label })]),
        activeAccountIndex: 0,
      });

      // Derive BEFORE persisting so a WASM failure leaves storage untouched.
      const derivedForTimelock = this.settings.coinbaseTimelockBlocks;
      let accounts = deriveAccountsFromMnemonic(
        this.wasmApi,
        mnemonic,
        payload.accounts,
        derivedForTimelock
      );
      const { envelope, sessionKey, utxoCacheKey } = await encryptVaultPayload(
        JSON.stringify(payload),
        password
      );
      if (capturedEpoch !== this.lockEpoch) {
        throw new VaultError("vault_locked", "Vault was locked while creating");
      }
      await this.storage.setEnvelope(envelope);
      if (capturedEpoch !== this.lockEpoch) {
        throw new VaultError("vault_locked", "Vault was locked while creating");
      }
      if (this.settings.coinbaseTimelockBlocks !== derivedForTimelock) {
        accounts = deriveAccountsFromMnemonic(
          this.wasmApi,
          mnemonic,
          payload.accounts,
          this.settings.coinbaseTimelockBlocks
        );
      }

      this.unlocked = {
        envelope,
        sessionKey,
        utxoCacheKey,
        aadMeta: this.extractAadMeta(envelope),
        lastIvB64: envelope.ivB64,
        accountRecords: payload.accounts,
        accounts,
      };
      this.scheduleAutoLock();

      const firstAccount = accounts[0];
      if (firstAccount === undefined) {
        throw new VaultError("invalid_account", "Failed to derive initial account");
      }
      return { mnemonic, account: firstAccount };
    });
  }

  async importVault(
    mnemonicInput: string,
    password: string,
    opts?: VaultCreateOptions
  ): Promise<{ readonly account: DerivedAccount }> {
    return this.vaultMutex.withLock(VAULT_MUTEX_KEY, async () => {
      const capturedEpoch = this.lockEpoch;
      if ((await this.storage.getEnvelope()) !== null) {
        throw new VaultError("vault_already_exists", "Vault already exists");
      }

      const normalized = normalizeMnemonicInput(mnemonicInput);
      if (!validateMnemonic(normalized, wordlist)) {
        throw new VaultError("invalid_mnemonic", "Recovery phrase is not a valid BIP-39 mnemonic");
      }

      const label = normalizeAccountLabel(opts?.accountLabel, 0);
      const payload: VaultPayloadV1 = Object.freeze({
        version: 1,
        mnemonic: normalized,
        accounts: Object.freeze([Object.freeze({ index: 0, label })]),
        activeAccountIndex: 0,
      });

      // Derive BEFORE persisting so a WASM failure leaves storage untouched.
      const derivedForTimelock = this.settings.coinbaseTimelockBlocks;
      let accounts = deriveAccountsFromMnemonic(
        this.wasmApi,
        normalized,
        payload.accounts,
        derivedForTimelock
      );
      const { envelope, sessionKey, utxoCacheKey } = await encryptVaultPayload(
        JSON.stringify(payload),
        password
      );
      if (capturedEpoch !== this.lockEpoch) {
        throw new VaultError("vault_locked", "Vault was locked while importing");
      }
      await this.storage.setEnvelope(envelope);
      if (capturedEpoch !== this.lockEpoch) {
        throw new VaultError("vault_locked", "Vault was locked while importing");
      }
      if (this.settings.coinbaseTimelockBlocks !== derivedForTimelock) {
        accounts = deriveAccountsFromMnemonic(
          this.wasmApi,
          normalized,
          payload.accounts,
          this.settings.coinbaseTimelockBlocks
        );
      }

      this.unlocked = {
        envelope,
        sessionKey,
        utxoCacheKey,
        aadMeta: this.extractAadMeta(envelope),
        lastIvB64: envelope.ivB64,
        accountRecords: payload.accounts,
        accounts,
      };
      this.scheduleAutoLock();

      const firstAccount = accounts[0];
      if (firstAccount === undefined) {
        throw new VaultError("invalid_account", "Failed to derive initial account");
      }
      return { account: firstAccount };
    });
  }

  async unlock(password: string): Promise<readonly DerivedAccount[]> {
    return this.vaultMutex.withLock(VAULT_MUTEX_KEY, async () => {
      const capturedEpoch = this.lockEpoch;
      const envelope = await this.storage.getEnvelope();
      if (envelope === null) {
        throw new VaultError("vault_not_found", "No encrypted vault exists");
      }

      const { plaintext, sessionKey, utxoCacheKey } = await decryptVaultPayload(envelope, password);
      const payload = parseVaultPayloadV1(plaintext);
      const accounts = deriveAccountsFromMnemonic(
        this.wasmApi,
        payload.mnemonic,
        payload.accounts,
        this.settings.coinbaseTimelockBlocks
      );

      if (capturedEpoch !== this.lockEpoch) {
        throw new VaultError("vault_locked", "Vault was locked while unlocking");
      }

      this.unlocked = {
        envelope,
        sessionKey,
        utxoCacheKey,
        aadMeta: this.extractAadMeta(envelope),
        lastIvB64: envelope.ivB64,
        accountRecords: payload.accounts,
        accounts,
      };
      this.scheduleAutoLock();
      return accounts;
    });
  }

  async addAccount(label?: string): Promise<DerivedAccount> {
    return this.vaultMutex.withLock(VAULT_MUTEX_KEY, async () => {
      const session = this.requireUnlocked();
      const capturedEpoch = this.lockEpoch;

      // Re-read the persisted envelope under lock so a concurrent `addAccount` from another
      // extension surface (e.g. Popup + Sidepanel) is never overwritten by a stale in-memory copy.
      const latestEnvelope = await this.storage.getEnvelope();
      if (capturedEpoch !== this.lockEpoch || this.unlocked === null) {
        throw new VaultError("vault_locked", "Vault was locked while adding account");
      }
      if (latestEnvelope === null) {
        throw new VaultError("vault_not_found", "No encrypted vault exists");
      }
      if (
        latestEnvelope.version !== session.aadMeta.version ||
        latestEnvelope.kdf !== session.aadMeta.kdf ||
        latestEnvelope.iterations !== session.aadMeta.iterations ||
        latestEnvelope.saltB64 !== session.aadMeta.saltB64
      ) {
        throw new VaultError(
          "invalid_password_or_corrupt_vault",
          "Vault metadata changed externally; unlock again"
        );
      }

      const decryptedPlaintext = await decryptWithDerivedKey(session.sessionKey, latestEnvelope);
      if (capturedEpoch !== this.lockEpoch || this.unlocked === null) {
        throw new VaultError("vault_locked", "Vault was locked while adding account");
      }
      const decryptedPayload = parseVaultPayloadV1(decryptedPlaintext);

      let maxIndex = -1;
      for (const acc of decryptedPayload.accounts) {
        if (acc.index > maxIndex) {
          maxIndex = acc.index;
        }
      }
      const nextIndex = maxIndex + 1;
      assertValidAccountIndex(nextIndex);
      const nextLabel = normalizeAccountLabel(label, nextIndex);
      const nextRecord: VaultAccountRecord = Object.freeze({ index: nextIndex, label: nextLabel });

      const nextPayload: VaultPayloadV1 = Object.freeze({
        ...decryptedPayload,
        accounts: Object.freeze([...decryptedPayload.accounts, nextRecord]),
      });

      const nextEnvelope = await encryptWithDerivedKey(
        session.sessionKey,
        session.aadMeta,
        JSON.stringify(nextPayload),
        latestEnvelope.ivB64
      );
      if (capturedEpoch !== this.lockEpoch || this.unlocked === null) {
        throw new VaultError("vault_locked", "Vault was locked while adding account");
      }
      await this.storage.setEnvelope(nextEnvelope);
      if (capturedEpoch !== this.lockEpoch || this.unlocked === null) {
        throw new VaultError("vault_locked", "Vault was locked while persisting new account");
      }

      // Derive all accounts from the fresh payload against latest `this.settings` so both
      // any concurrently added accounts and concurrent `applySettings()` are reflected cleanly.
      const derivedAll = deriveAccountsFromMnemonic(
        this.wasmApi,
        decryptedPayload.mnemonic,
        nextPayload.accounts,
        this.settings.coinbaseTimelockBlocks
      );
      const newAccount = derivedAll.find((acc) => acc.index === nextIndex);
      if (newAccount === undefined) {
        throw new VaultError("invalid_account", "Failed to derive new account");
      }

      const currentSession = this.unlocked;
      this.unlocked = {
        ...currentSession,
        envelope: nextEnvelope,
        accountRecords: nextPayload.accounts,
        lastIvB64: nextEnvelope.ivB64,
        accounts: derivedAll,
      };
      this.scheduleAutoLock();
      return newAccount;
    });
  }

  async withAccountSigningKey<T>(
    accountIndex: number,
    fn: (material: AccountSigningMaterial) => Promise<T>
  ): Promise<T> {
    const session = this.requireUnlocked();
    assertValidAccountIndex(accountIndex);
    const matchedAccount = session.accounts.find((acc) => acc.index === accountIndex);
    if (matchedAccount === undefined) {
      throw new VaultError("invalid_account", `Account index ${accountIndex} does not exist`);
    }

    let privCopy: Uint8Array | null = null;
    let pubCopy: Uint8Array | null = null;
    let pkh = "";

    const capturedEpoch = this.lockEpoch;
    const decryptedPlaintext = await decryptWithDerivedKey(session.sessionKey, session.envelope);
    if (capturedEpoch !== this.lockEpoch || this.unlocked === null) {
      throw new VaultError("vault_locked", "Vault was locked while deriving signing key");
    }
    const decryptedPayload = parseVaultPayloadV1(decryptedPlaintext);

    // Extract signing bytes and release WASM handles BEFORE awaiting async callback `fn`.
    let masterKey: IrisExtendedKeyLike;
    try {
      masterKey = this.wasmApi.deriveMasterKeyFromMnemonic(decryptedPayload.mnemonic, "");
    } catch {
      throw new VaultError("wasm_error", "Failed to derive master key for signing");
    }

    try {
      let childKey: IrisExtendedKeyLike;
      try {
        childKey = masterKey.deriveChild(accountIndex);
      } catch {
        throw new VaultError("wasm_error", "Failed to derive child key for signing");
      }
      let rawPriv: Uint8Array | undefined;
      try {
        rawPriv = childKey.privateKey;
        if (rawPriv === undefined || rawPriv.length === 0) {
          throw new VaultError("wasm_error", "Derived child key does not expose private key bytes");
        }
        privCopy = new Uint8Array(rawPriv);
        pubCopy = new Uint8Array(childKey.publicKey);
        pkh = derivePublicKeyHash(this.wasmApi, pubCopy);
        if (pkh !== matchedAccount.pkh) {
          throw new VaultError("invalid_account", "Derived signing key PKH mismatch");
        }
      } finally {
        if (rawPriv !== undefined) {
          rawPriv.fill(0);
        }
        childKey.free();
      }
    } catch (err) {
      if (privCopy !== null) {
        privCopy.fill(0);
      }
      throw err;
    } finally {
      masterKey.free();
    }

    try {
      this.scheduleAutoLock();
      return await fn({
        privateKeyBytes: privCopy,
        publicKeyBytes: pubCopy,
        pkh,
      });
    } finally {
      privCopy.fill(0);
    }
  }

  withAccountLock<T>(accountPkh: string, fn: () => Promise<T>): Promise<T> {
    return this.accountMutex.withLock(accountPkh, fn);
  }
}
