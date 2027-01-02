import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { base58 } from "@scure/base";
import { beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_WALLET_SETTINGS } from "../kernel/settings";
import {
  DEFAULT_PBKDF2_ITERATIONS,
  VAULT_IV_BYTES,
  VAULT_MIN_CT_BYTES,
  VAULT_SALT_BYTES,
  base64ToBytes,
  bytesToBase64,
  deriveVaultKey,
  type EncryptedVaultEnvelope,
} from "./crypto";
import { VaultError } from "./errors";
import { AccountMutexMap } from "./mutex";
import {
  ChromeLocalVaultStorage,
  MemoryVaultStorage,
  VAULT_STORAGE_KEY,
  type VaultStorage,
} from "./storage";
import { WalletVault, type TimerDriver, type VaultSettingsSlice } from "./vault";
import {
  MAX_DIGEST_BYTE_LENGTH,
  TIP5_DIGEST_MODULUS,
  deriveAccountFirstNames,
  ensureIrisWasm,
  parseCanonicalDigest,
  type IrisWasmApi,
} from "./wasm";

const DEFAULT_VAULT_SETTINGS: VaultSettingsSlice = {
  coinbaseTimelockBlocks: DEFAULT_WALLET_SETTINGS.coinbaseTimelockBlocks,
  autoLockMinutes: DEFAULT_WALLET_SETTINGS.autoLockMinutes,
};

const TEST_PASSWORD = "correct-horse-battery-staple-99";

// Standard BIP-39 12-word test vector (well-known public test vector, never used on mainnet).
const TEST_MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

let wasmApi: IrisWasmApi;

class FakeTimerDriver implements TimerDriver {
  private nextId = 1;
  private readonly pending = new Map<number, { cb: () => void; delayMs: number }>();

  setTimeout(cb: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.pending.set(id, { cb, delayMs: ms });
    return id;
  }

  clearTimeout(handle: unknown): void {
    if (typeof handle === "number") {
      this.pending.delete(handle);
    }
  }

  get activeCount(): number {
    return this.pending.size;
  }

  lastDelayMs(): number | null {
    let last: number | null = null;
    for (const item of this.pending.values()) {
      last = item.delayMs;
    }
    return last;
  }

  fireAll(): void {
    const callbacks = [...this.pending.values()].map((item) => item.cb);
    this.pending.clear();
    for (const cb of callbacks) {
      cb();
    }
  }
}

async function expectVaultError(
  fn: () => Promise<unknown> | unknown,
  expectedCode: VaultError["code"]
): Promise<VaultError> {
  let caught: unknown;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(VaultError);
  const ve = caught as VaultError;
  expect(ve.code).toBe(expectedCode);
  return ve;
}

function flipFirstBitB64(b64: string): string {
  const bytes = base64ToBytes(b64);
  if (bytes === null || bytes.length === 0) {
    throw new Error("Expected non-empty valid base64");
  }
  const mutated = new Uint8Array(bytes);
  mutated[0] = (mutated[0] ?? 0) ^ 0x01;
  return bytesToBase64(mutated);
}

function assertCanonicalTip5Digest(digest: string): void {
  const decoded = base58.decode(digest);
  expect(decoded.length).toBeGreaterThanOrEqual(1);
  expect(decoded.length).toBeLessThanOrEqual(MAX_DIGEST_BYTE_LENGTH);
  expect(decoded[0]).not.toBe(0);
  let value = 0n;
  for (const byte of decoded) {
    value = (value << 8n) | BigInt(byte);
  }
  expect(value).toBeLessThan(TIP5_DIGEST_MODULUS);
}

function bigIntToMinimalBeBytes(value: bigint): Uint8Array {
  const bytes: number[] = [];
  let remaining = value;
  while (remaining > 0n) {
    bytes.push(Number(remaining & 0xffn));
    remaining >>= 8n;
  }
  bytes.reverse();
  return new Uint8Array(bytes);
}

beforeAll(async () => {
  const sdkReq = createRequire(resolve(process.cwd(), "node_modules/@nockbox/iris-sdk/package.json"));
  const wasmPath = sdkReq.resolve("@nockbox/iris-wasm/iris_wasm_bg.wasm");
  const wasmBytes = readFileSync(wasmPath);
  wasmApi = await ensureIrisWasm(wasmBytes);
});

describe("encrypted vault, real WASM derivation, mutex, and auto-lock (T4)", () => {
  it("create_and_envelope_integrity: encrypts vault at 600k PBKDF2 with zero plaintext at rest and valid 40B digests", async () => {
    const storage = new MemoryVaultStorage();
    const timer = new FakeTimerDriver();
    const vault = new WalletVault({
      storage,
      wasmApi,
      settings: DEFAULT_VAULT_SETTINGS,
      now: () => 10_000,
      timer,
    });

    const { mnemonic, account } = await vault.createVault(TEST_PASSWORD, {
      accountLabel: "Primary",
    });

    expect(mnemonic.split(" ")).toHaveLength(24);
    expect(account.index).toBe(0);
    expect(account.label).toBe("Primary");
    assertCanonicalTip5Digest(account.pkh);
    assertCanonicalTip5Digest(account.simpleFirstName);
    assertCanonicalTip5Digest(account.coinbaseFirstName);
    expect(account.simpleFirstName).not.toBe(account.coinbaseFirstName);
    expect(account.simpleFirstName).not.toBe(account.pkh);

    const envelope = await storage.getEnvelope();
    expect(envelope).not.toBeNull();
    if (envelope === null) throw new Error("unreachable");

    expect(envelope.version).toBe(1);
    expect(envelope.kdf).toBe("pbkdf2-sha256");
    expect(envelope.iterations).toBe(DEFAULT_PBKDF2_ITERATIONS);
    expect(base64ToBytes(envelope.saltB64)).toHaveLength(VAULT_SALT_BYTES);
    expect(base64ToBytes(envelope.ivB64)).toHaveLength(VAULT_IV_BYTES);
    expect((base64ToBytes(envelope.ctB64)?.length ?? 0) >= VAULT_MIN_CT_BYTES).toBe(true);

    // Zero plaintext mnemonic words or password leaked into persisted envelope JSON/ciphertext
    const serialized = JSON.stringify(envelope);
    const envelopeKeys = new Set(Object.keys(envelope));
    expect(serialized).not.toContain(TEST_PASSWORD);
    expect(serialized).not.toContain(mnemonic);
    for (const word of mnemonic.split(" ")) {
      if (word.length >= 4) {
        expect(envelope.ctB64).not.toContain(word);
        const matchesKey = [...envelopeKeys].some((k) => k.toLowerCase().includes(word));
        if (!matchesKey) {
          expect(serialized).not.toContain(word);
        }
      }
    }

    // Creating again when vault exists fails closed
    await expectVaultError(() => vault.createVault(TEST_PASSWORD), "vault_already_exists");
  });

  it("import_determinism_and_redaction: derives identical PKH and first-names across imports and redacts invalid phrases", async () => {
    const s1 = new MemoryVaultStorage();
    const s2 = new MemoryVaultStorage();
    const v1 = new WalletVault({
      storage: s1,
      wasmApi,
      settings: DEFAULT_VAULT_SETTINGS,
      timer: new FakeTimerDriver(),
    });
    const v2 = new WalletVault({
      storage: s2,
      wasmApi,
      settings: DEFAULT_VAULT_SETTINGS,
      timer: new FakeTimerDriver(),
    });

    const r1 = await v1.importVault(TEST_MNEMONIC, TEST_PASSWORD);
    const r2 = await v2.importVault(`  ${TEST_MNEMONIC.toUpperCase().replace(/ /g, "   ")}  `, TEST_PASSWORD);

    expect(r1.account.pkh).toBe(r2.account.pkh);
    expect(r1.account.simpleFirstName).toBe(r2.account.simpleFirstName);
    expect(r1.account.coinbaseFirstName).toBe(r2.account.coinbaseFirstName);

    // Invalid mnemonic fails closed without echoing any secret words in error message
    const secretBogusPhrase = "canary-secret-phrase-never-echo-alpha beta gamma";
    const s3 = new MemoryVaultStorage();
    const v3 = new WalletVault({
      storage: s3,
      wasmApi,
      settings: DEFAULT_VAULT_SETTINGS,
      timer: new FakeTimerDriver(),
    });
    const err = await expectVaultError(
      () => v3.importVault(secretBogusPhrase, TEST_PASSWORD),
      "invalid_mnemonic"
    );
    expect(err.message).not.toContain("canary");
    expect(err.message).not.toContain("alpha");

    // Weak password fails closed without echoing password
    const weakPw = "shortpw";
    const pwErr = await expectVaultError(
      () => v3.importVault(TEST_MNEMONIC, weakPw),
      "weak_password"
    );
    expect(pwErr.message).not.toContain(weakPw);

    // Non-canonical base64 padding bits fail closed
    expect(base64ToBytes("AB==")).toBeNull();
    expect(base64ToBytes("AA==")).toEqual(new Uint8Array([0]));

    // WASM derivation error during createVault leaves storage completely untouched (zero partial write)
    const untouchedStorage = new MemoryVaultStorage();
    const failingWasmApi: IrisWasmApi = {
      ...wasmApi,
      deriveMasterKeyFromMnemonic: () => {
        throw new Error("simulated-wasm-crash");
      },
    };
    const vFail = new WalletVault({
      storage: untouchedStorage,
      wasmApi: failingWasmApi,
      settings: DEFAULT_VAULT_SETTINGS,
      timer: new FakeTimerDriver(),
    });
    await expectVaultError(() => vFail.createVault(TEST_PASSWORD), "wasm_error");
    expect(await untouchedStorage.getEnvelope()).toBeNull();
  });

  it("canonical_tip5_digest_and_consensus_golden: accepts 39B leading-zero-stripped Tip5 digests, rejects >= PRIME^5, and matches mainnet coinbase golden vector", () => {
    // 1. Valid 39-byte Tip5 digest (MSB 0x00 stripped by canonical big-endian encoding)
    const valid39Bytes = new Uint8Array(39);
    valid39Bytes[0] = 0x7f;
    valid39Bytes[38] = 0x01;
    const valid39B58 = base58.encode(valid39Bytes);
    expect(parseCanonicalDigest(wasmApi, valid39B58)).toBe(valid39B58);

    // 2. Exact upper bound PRIME^5 - 1 succeeds; PRIME^5 fails out-of-domain
    const maxValidB58 = base58.encode(bigIntToMinimalBeBytes(TIP5_DIGEST_MODULUS - 1n));
    expect(parseCanonicalDigest(wasmApi, maxValidB58)).toBe(maxValidB58);

    const overflowExactB58 = base58.encode(bigIntToMinimalBeBytes(TIP5_DIGEST_MODULUS));
    expect(() => parseCanonicalDigest(wasmApi, overflowExactB58)).toThrow(VaultError);

    // 3. Non-canonical leading-'1' (leading 0x00 byte) fails
    expect(() => parseCanonicalDigest(wasmApi, `1${valid39B58}`)).toThrow(VaultError);

    // 4. Mainnet v1 consensus golden vector from Nockchain tx-engine-1.hoon:
    // protocol fund PKH with coinbase relative timelock = 100 blocks -> exact fund first_name
    const mainnetProtocolFundPkh = "9EhcJiGhAPcWLYrR9DL4ZPjU2Z9XT6FT2ZFkEEwmSQv7ES2TMC7p6Up";
    const expectedMainnetFundFirstName = "8TvVfU7sbFoY8qV53ffUdBag7Kcqw8LXjsnYgY71nQ1biWE6giRYzkn";
    const derived = deriveAccountFirstNames(wasmApi, mainnetProtocolFundPkh, 100n);
    expect(derived.coinbaseFirstName).toBe(expectedMainnetFundFirstName);
  });

  it("wrong_password_and_aad_commitment: fails uniformly on wrong/short password or tamper and independently proves AES-GCM AAD commitment", async () => {
    const storage = new MemoryVaultStorage();
    const vault = new WalletVault({
      storage,
      wasmApi,
      settings: DEFAULT_VAULT_SETTINGS,
      timer: new FakeTimerDriver(),
    });

    await vault.importVault(TEST_MNEMONIC, TEST_PASSWORD);
    vault.lock();

    // Wrong password and short password produce identical VaultError code
    await expectVaultError(() => vault.unlock("wrong-password-123456"), "invalid_password_or_corrupt_vault");
    await expectVaultError(() => vault.unlock("short"), "invalid_password_or_corrupt_vault");

    const original = await storage.getEnvelope();
    if (original === null) throw new Error("expected envelope");

    // 1-bit tamper in ciphertext fails closed
    await storage.setEnvelope({ ...original, ctB64: flipFirstBitB64(original.ctB64) });
    await expectVaultError(() => vault.unlock(TEST_PASSWORD), "invalid_password_or_corrupt_vault");

    // 1-bit tamper in IV fails closed
    await storage.setEnvelope({ ...original, ivB64: flipFirstBitB64(original.ivB64) });
    await expectVaultError(() => vault.unlock(TEST_PASSWORD), "invalid_password_or_corrupt_vault");
  });

  it("aad_commitment_verified_independently: raw WebCrypto decrypt succeeds only with canonical AAD and rejects mutated or empty AAD", async () => {
    const storage = new MemoryVaultStorage();
    const vault = new WalletVault({
      storage,
      wasmApi,
      settings: DEFAULT_VAULT_SETTINGS,
      timer: new FakeTimerDriver(),
    });

    await vault.importVault(TEST_MNEMONIC, TEST_PASSWORD);
    const original = await storage.getEnvelope();
    if (original === null) throw new Error("expected envelope");

    const saltBytes = base64ToBytes(original.saltB64);
    const ivBytes = base64ToBytes(original.ivB64);
    const ctBytes = base64ToBytes(original.ctB64);
    if (saltBytes === null || ivBytes === null || ctBytes === null) {
      throw new Error("expected valid base64 fields");
    }

    const key = await deriveVaultKey(TEST_PASSWORD, saltBytes, original.iterations);
    const ivBuf = new Uint8Array(new ArrayBuffer(ivBytes.length));
    ivBuf.set(ivBytes);
    const ctBuf = new Uint8Array(new ArrayBuffer(ctBytes.length));
    ctBuf.set(ctBytes);

    // 1) Independent literal canonical AAD template decrypts cleanly (does NOT call buildVaultAad)
    const canonicalAad = new TextEncoder().encode(
      `nocket-wallet-vault|v=1|kdf=pbkdf2-sha256|iter=${original.iterations}|salt=${original.saltB64}`
    );
    const decryptedBuf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: ivBuf, additionalData: canonicalAad },
      key,
      ctBuf
    );
    const parsed = JSON.parse(new TextDecoder().decode(decryptedBuf)) as { mnemonic: string };
    expect(parsed.mnemonic).toBe(TEST_MNEMONIC);

    // 2) Mutated AAD (v=2) MUST throw OperationError (proves metadata is authenticated in GCM tag)
    const mutatedAad = new TextEncoder().encode(
      `nocket-wallet-vault|v=2|kdf=${original.kdf}|iter=${original.iterations}|salt=${original.saltB64}`
    );
    await expect(
      crypto.subtle.decrypt({ name: "AES-GCM", iv: ivBuf, additionalData: mutatedAad }, key, ctBuf)
    ).rejects.toThrow();

    // 3) Empty AAD MUST throw OperationError (kills any mutant returning empty AAD!)
    await expect(
      crypto.subtle.decrypt(
        { name: "AES-GCM", iv: ivBuf, additionalData: new Uint8Array(0) },
        key,
        ctBuf
      )
    ).rejects.toThrow();
  });

  it("lock_zeroes_keys_and_blocks_races: zeroes signing key on success/throw and aborts in-flight addAccount on concurrent lock()", async () => {
    const persistGate: { release: () => void; notifyStarted: () => void } = {
      release: () => undefined,
      notifyStarted: () => undefined,
    };
    const persistStarted = new Promise<void>((resolve) => {
      persistGate.notifyStarted = resolve;
    });

    const inner = new MemoryVaultStorage();
    let deferNextSet = false;
    const racingStorage: VaultStorage = {
      getEnvelope: () => inner.getEnvelope(),
      clearEnvelope: () => inner.clearEnvelope(),
      async setEnvelope(envelope: EncryptedVaultEnvelope): Promise<void> {
        if (deferNextSet) {
          deferNextSet = false;
          persistGate.notifyStarted();
          await new Promise<void>((resolve) => {
            persistGate.release = resolve;
          });
        }
        await inner.setEnvelope(envelope);
      },
    };

    const vault = new WalletVault({
      storage: racingStorage,
      wasmApi,
      settings: DEFAULT_VAULT_SETTINGS,
      timer: new FakeTimerDriver(),
    });

    const { account } = await vault.importVault(TEST_MNEMONIC, TEST_PASSWORD);

    // withAccountSigningKey exposes non-zero privateKeyBytes during callback and zeroes it after
    let leakedRef: Uint8Array | null = null;
    await vault.withAccountSigningKey(0, async (material) => {
      expect(material.pkh).toBe(account.pkh);
      expect(material.privateKeyBytes.some((b) => b !== 0)).toBe(true);
      leakedRef = material.privateKeyBytes;
    });
    expect(leakedRef).not.toBeNull();
    expect((leakedRef as unknown as Uint8Array).every((b) => b === 0)).toBe(true);

    // Zeroes privateKeyBytes even when callback throws
    let leakedOnThrow: Uint8Array | null = null;
    await expect(
      vault.withAccountSigningKey(0, async (material) => {
        expect(material.privateKeyBytes.some((b) => b !== 0)).toBe(true);
        leakedOnThrow = material.privateKeyBytes;
        throw new Error("simulated-signer-failure");
      })
    ).rejects.toThrow("simulated-signer-failure");
    expect(leakedOnThrow).not.toBeNull();
    expect((leakedOnThrow as unknown as Uint8Array).every((b) => b === 0)).toBe(true);

    // Race test 1: concurrent applySettings during addAccount await must NOT leave stale coinbaseFirstName
    deferNextSet = true;
    const expectedAccount0After = deriveAccountFirstNames(wasmApi, account.pkh, 250n);
    const addWithSettingsPromise = vault.addAccount("SettingsRace");
    await persistStarted;
    vault.applySettings({ coinbaseTimelockBlocks: 250n, autoLockMinutes: 15 });
    persistGate.release();
    const addedAfterSettings = await addWithSettingsPromise;
    const accountsAfterSettings = vault.getAccounts();
    expect(accountsAfterSettings).toHaveLength(2);
    expect(accountsAfterSettings[0]?.coinbaseFirstName).toBe(
      expectedAccount0After.coinbaseFirstName
    );
    const expectedAccount1After = deriveAccountFirstNames(wasmApi, addedAfterSettings.pkh, 250n);
    expect(addedAfterSettings.coinbaseFirstName).toBe(expectedAccount1After.coinbaseFirstName);

    // Race test 2: lock() fired while addAccount() is awaiting storage.setEnvelope() must abort via lockEpoch
    const persistStarted2 = new Promise<void>((resolve) => {
      persistGate.notifyStarted = resolve;
    });
    deferNextSet = true;
    const addPromise = vault.addAccount("Second");
    await persistStarted2;
    vault.lock();
    expect(vault.isUnlocked()).toBe(false);
    persistGate.release();

    await expectVaultError(() => addPromise, "vault_locked");
    expect(vault.isUnlocked()).toBe(false);
    await expectVaultError(() => vault.getAccounts(), "vault_locked");
  });

  it("autolock_and_settings_sync: enforces timer, wall-clock sleep-drift, touchActivity, and re-derives coinbaseFirstName on applySettings", async () => {
    let nowMs = 1_000_000;
    const timer = new FakeTimerDriver();
    const storage = new MemoryVaultStorage();
    const vault = new WalletVault({
      storage,
      wasmApi,
      settings: { coinbaseTimelockBlocks: 100n, autoLockMinutes: 5 },
      now: () => nowMs,
      timer,
    });

    const { account: initialAccount } = await vault.importVault(TEST_MNEMONIC, TEST_PASSWORD);
    expect(timer.lastDelayMs()).toBe(5 * 60_000);
    expect(vault.isUnlocked()).toBe(true);

    // touchActivity extends deadline
    nowMs += 4 * 60_000;
    vault.touchActivity();
    expect(vault.isUnlocked()).toBe(true);

    // applySettings with new coinbaseTimelockBlocks immediately re-derives coinbaseFirstName
    vault.applySettings({ coinbaseTimelockBlocks: 200n, autoLockMinutes: 10 });
    expect(timer.lastDelayMs()).toBe(10 * 60_000);
    const updatedAccount = vault.getAccounts()[0];
    if (updatedAccount === undefined) throw new Error("expected account");
    expect(updatedAccount.pkh).toBe(initialAccount.pkh);
    expect(updatedAccount.simpleFirstName).toBe(initialAccount.simpleFirstName);
    expect(updatedAccount.coinbaseFirstName).not.toBe(initialAccount.coinbaseFirstName);

    // OS sleep-drift: wall clock jumps past deadline even though timer has NOT fired -> fails closed immediately!
    nowMs += 10 * 60_000;
    expect(vault.isUnlocked()).toBe(false);
    await expectVaultError(() => vault.getAccounts(), "vault_locked");

    // Re-unlock and prove timer callback itself locks the vault
    await vault.unlock(TEST_PASSWORD);
    expect(vault.isUnlocked()).toBe(true);
    timer.fireAll();
    expect(vault.isUnlocked()).toBe(false);
  });

  it("add_account_fresh_iv: rotates IV on re-encryption and derives distinct accounts", async () => {
    const storage = new MemoryVaultStorage();
    const vault = new WalletVault({
      storage,
      wasmApi,
      settings: DEFAULT_VAULT_SETTINGS,
      timer: new FakeTimerDriver(),
    });

    const { account: a0 } = await vault.importVault(TEST_MNEMONIC, TEST_PASSWORD);
    const envBefore = await storage.getEnvelope();
    if (envBefore === null) throw new Error("expected envelope");

    const a1 = await vault.addAccount("Savings");
    const envAfter = await storage.getEnvelope();
    if (envAfter === null) throw new Error("expected envelope");

    expect(a1.index).toBe(1);
    expect(a1.label).toBe("Savings");
    expect(a1.pkh).not.toBe(a0.pkh);
    expect(a1.simpleFirstName).not.toBe(a0.simpleFirstName);
    expect(envAfter.saltB64).toBe(envBefore.saltB64);
    expect(envAfter.ivB64).not.toBe(envBefore.ivB64);

    // Lock and unlock verifies persistence of both accounts
    vault.lock();
    const unlocked = await vault.unlock(TEST_PASSWORD);
    expect(unlocked).toHaveLength(2);
    expect(unlocked[0]?.pkh).toBe(a0.pkh);
    expect(unlocked[1]?.pkh).toBe(a1.pkh);
  });

  it("account_mutex_fifo: serializes per account in FIFO order, allows cross-account parallelism, and releases on throw", async () => {
    const mutex = new AccountMutexMap();
    const order: string[] = [];

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const p1 = mutex.withLock("acct-A", async () => {
      order.push("A1-start");
      await firstGate;
      order.push("A1-end");
      return "r1";
    });
    const p2 = mutex.withLock("acct-A", async () => {
      order.push("A2-start");
      throw new Error("boom");
    });
    const p3 = mutex.withLock("acct-A", async () => {
      order.push("A3-start");
      return "r3";
    });
    // Distinct account B must run immediately without waiting for A1
    const pB = mutex.withLock("acct-B", async () => {
      order.push("B1-run");
      return "rB";
    });

    expect(await pB).toBe("rB");
    expect(order).toEqual(["A1-start", "B1-run"]);

    releaseFirst();
    expect(await p1).toBe("r1");
    await expect(p2).rejects.toThrow("boom");
    expect(await p3).toBe("r3");

    expect(order).toEqual(["A1-start", "B1-run", "A1-end", "A2-start", "A3-start"]);
    expect(mutex.activeKeyCount()).toBe(0);
  });

  it("unlocked_session_zero_plaintext_mnemonic_and_corrupt_null_storage: omits mnemonic from unlocked memory while decrypting on demand and rejects explicit null vault", async () => {
    const storage = new MemoryVaultStorage();
    const vault = new WalletVault({
      storage,
      wasmApi,
      settings: DEFAULT_VAULT_SETTINGS,
      timer: new FakeTimerDriver(),
    });
    await vault.importVault(TEST_MNEMONIC, TEST_PASSWORD);

    // Inspect unlocked runtime object directly: plaintext mnemonic must NOT live in UnlockedSession
    const unlockedView = JSON.stringify(
      (vault as unknown as { unlocked: Record<string, unknown> }).unlocked,
      (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)
    );
    expect(unlockedView).not.toContain("abandon");
    expect(unlockedView).not.toContain(TEST_MNEMONIC);

    // On-demand decryption still derives new accounts and signing keys cleanly
    const acc1 = await vault.addAccount("Second");
    expect(acc1.index).toBe(1);
    const sigLen = await vault.withAccountSigningKey(
      1,
      async (mat) => mat.privateKeyBytes.length
    );
    expect(sigLen).toBeGreaterThan(0);
    expect(vault.getUtxoCacheKey()).toBeTruthy();

    // ChromeLocalVaultStorage: absent key -> null; explicit null value -> fail-closed corrupt_vault
    const backing = new Map<string, unknown>();
    const mockArea = {
      get: async (key: string) => (backing.has(key) ? { [key]: backing.get(key) } : {}),
      set: async (items: Record<string, unknown>) => {
        for (const [k, v] of Object.entries(items)) backing.set(k, v);
      },
      remove: async (key: string) => {
        backing.delete(key);
      },
    } as unknown as chrome.storage.StorageArea;
    const chromeVaultStorage = new ChromeLocalVaultStorage(mockArea);
    expect(await chromeVaultStorage.getEnvelope()).toBeNull();
    backing.set(VAULT_STORAGE_KEY, null);
    await expectVaultError(() => chromeVaultStorage.getEnvelope(), "invalid_password_or_corrupt_vault");

    // Cross-surface addAccount: two unlocked WalletVault instances sharing storage must not clobber each other
    const sharedStorage = new MemoryVaultStorage();
    const surfaceA = new WalletVault({
      storage: sharedStorage,
      wasmApi,
      settings: DEFAULT_VAULT_SETTINGS,
      timer: new FakeTimerDriver(),
    });
    const surfaceB = new WalletVault({
      storage: sharedStorage,
      wasmApi,
      settings: DEFAULT_VAULT_SETTINGS,
      timer: new FakeTimerDriver(),
    });
    await surfaceA.importVault(TEST_MNEMONIC, TEST_PASSWORD);
    await surfaceB.unlock(TEST_PASSWORD);
    const addedFromA = await surfaceA.addAccount("Surface A Account");
    expect(addedFromA.index).toBe(1);
    const addedFromB = await surfaceB.addAccount("Surface B Account");
    expect(addedFromB.index).toBe(2);
    expect(surfaceB.getAccounts().map((a) => a.index)).toEqual([0, 1, 2]);
    // Re-unlocking from storage sees all 3 accounts intact
    const surfaceC = new WalletVault({
      storage: sharedStorage,
      wasmApi,
      settings: DEFAULT_VAULT_SETTINGS,
      timer: new FakeTimerDriver(),
    });
    const reUnlocked = await surfaceC.unlock(TEST_PASSWORD);
    expect(reUnlocked.map((a) => a.index)).toEqual([0, 1, 2]);
  });
});
