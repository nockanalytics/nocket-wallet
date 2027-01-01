import { describe, expect, it } from "vitest";
import { NICKS_PER_NOCK } from "../kernel/nicks";
import { DEFAULT_WALLET_SETTINGS } from "../kernel/settings";
import {
  createEmptyAccountUtxoState,
  reduceUtxo,
  type AccountUtxoState,
} from "../kernel/utxo";
import { deriveUtxoCacheKey } from "../vault/crypto";
import { VAULT_STORAGE_KEY } from "../vault/storage";
import {
  ChromeLocalUtxoStateStore,
  MemorySettingsStorage,
  MemoryUtxoStateStore,
  SETTINGS_STORAGE_KEY,
  SettingsStorageError,
  UTXO_STORAGE_KEY_PREFIX,
  UtxoStorageError,
  computeUtxoStorageKey,
  parseStrictDecimalBigInt,
} from "./storage";

function makeMockChromeArea(): {
  readonly area: chrome.storage.StorageArea;
  readonly backing: Map<string, unknown>;
} {
  const backing = new Map<string, unknown>();
  const area = {
    get: async (keys?: string | string[] | Record<string, unknown> | null) => {
      if (keys === null || keys === undefined) {
        return Object.fromEntries(backing.entries());
      }
      if (typeof keys === "string") {
        return backing.has(keys) ? { [keys]: backing.get(keys) } : {};
      }
      if (Array.isArray(keys)) {
        const out: Record<string, unknown> = {};
        for (const k of keys) {
          if (backing.has(k)) {
            out[k] = backing.get(k);
          }
        }
        return out;
      }
      return {};
    },
    set: async (items: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(items)) {
        backing.set(k, v);
      }
    },
    remove: async (keys: string | string[]) => {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) {
        backing.delete(k);
      }
    },
    clear: async () => {
      throw new Error("area.clear() must never be called by UTXO storage clearAll()");
    },
  } as unknown as chrome.storage.StorageArea;
  return { area, backing };
}

describe("SettingsStorage & PersistentUtxoStateStore fail-closed molding", () => {
  it("parseStrictDecimalBigInt rejects whitespace, hex, signs, and empty strings", () => {
    expect(parseStrictDecimalBigInt("0")).toBe(0n);
    expect(parseStrictDecimalBigInt("120")).toBe(120n);
    expect(parseStrictDecimalBigInt(" 100 ")).toBeNull();
    expect(parseStrictDecimalBigInt("0x64")).toBeNull();
    expect(parseStrictDecimalBigInt("-1")).toBeNull();
    expect(parseStrictDecimalBigInt("")).toBeNull();
    expect(parseStrictDecimalBigInt(100)).toBeNull();
  });

  it("settings_corrupt_and_roundtrip: absent returns null, corrupt throws SettingsStorageError, valid round-trips bigint", async () => {
    const storage = new MemorySettingsStorage();
    expect(await storage.getSettings()).toBeNull();

    // Null value must fail closed (not fall back to defaults)
    storage.writeRawJsonForTest(null);
    await expect(storage.getSettings()).rejects.toThrow(SettingsStorageError);

    // Malformed JSON
    storage.writeRawJsonForTest("{not-json");
    await expect(storage.getSettings()).rejects.toThrow(SettingsStorageError);

    // Whitespace-padded timelock string
    storage.writeRawJsonForTest(
      JSON.stringify({
        version: 1,
        settings: {
          networkId: "mainnet",
          rpcEndpoints: DEFAULT_WALLET_SETTINGS.rpcEndpoints,
          requiredK: 2,
          mirrorOrigin: DEFAULT_WALLET_SETTINGS.mirrorOrigin,
          decoyCount: 4,
          coinbaseTimelockBlocksStr: " 100 ",
          autoLockMinutes: 15,
          fiatPriceEnabled: false,
        },
      })
    );
    await expect(storage.getSettings()).rejects.toThrow(SettingsStorageError);

    // Hex timelock string
    storage.writeRawJsonForTest(
      JSON.stringify({
        version: 1,
        settings: {
          networkId: "mainnet",
          rpcEndpoints: DEFAULT_WALLET_SETTINGS.rpcEndpoints,
          requiredK: 2,
          mirrorOrigin: DEFAULT_WALLET_SETTINGS.mirrorOrigin,
          decoyCount: 4,
          coinbaseTimelockBlocksStr: "0x64",
          autoLockMinutes: 15,
          fiatPriceEnabled: false,
        },
      })
    );
    await expect(storage.getSettings()).rejects.toThrow(SettingsStorageError);

    // Valid round-trip with custom bigint timelock
    const customSettings = {
      ...DEFAULT_WALLET_SETTINGS,
      decoyCount: 8 as const,
      coinbaseTimelockBlocks: 120n,
      autoLockMinutes: 30,
    };
    await storage.setSettings(customSettings);
    const loaded = await storage.getSettings();
    expect(loaded).not.toBeNull();
    expect(loaded?.coinbaseTimelockBlocks).toBe(120n);
    expect(loaded?.decoyCount).toBe(8);
    expect(loaded?.autoLockMinutes).toBe(30);
  });

  it("utxo_corrupt_reservation_invariants_and_clear_all: rejects broken in_flight invariants and preserves vault/settings on clearAll", async () => {
    const accountPkh = "9yPePjfWAdUnzaQKyxcRXKRa5PpUzKKEwtpECBZsUYt9Jd7egSDEWoV";
    const provenance = "mainnet|https://snapshots.nockanalytics.com|2|https://grpc.nockanalytics.com,https://rpc.nockchain.net";
    const firstName = "6ejfvkjpAaoCeXECbp6iMKWJBEyiCeM7NQbbFge9s2ijboN7LvVT5c4";
    const lastName = "CTs3kPyohQtWTGjiAkQeXi4sj6i5cydkwfHWGupkUYSZLDvdLVxr8Ag";
    const noteId = `${firstName}:${lastName}`;

    // Build a valid reconciled + reserved AccountUtxoState
    let state: AccountUtxoState = createEmptyAccountUtxoState(accountPkh, provenance);
    const rec = reduceUtxo(state, {
      type: "reconcile",
      quorum: {
        ok: true,
        height: 210_000n,
        blockId: "BlockHash210000",
        notesByFirstName: new Map([
          [
            firstName,
            [
              {
                noteId,
                version: 1,
                originPage: 200_000n,
                nameFirst: firstName,
                nameLast: lastName,
                assetsNicks: 10n * NICKS_PER_NOCK,
                noteData: [],
                protoNoteB64: "AA==",
                lockKind: "simple",
              },
            ],
          ],
        ]),
      },
      expectedProvenance: provenance,
      watchedFirstNames: [firstName],
      nowMs: 1_700_000_000_000,
    });
    expect(rec.ok).toBe(true);
    if (!rec.ok) throw new Error("reconcile failed");
    state = rec.state;

    const reserved = reduceUtxo(state, {
      type: "reserve",
      txId: "TxIdPending1",
      noteIds: [noteId],
      recipientPkh: accountPkh,
      amountNicks: 2n * NICKS_PER_NOCK,
      feeNicks: 262_144n,
      changeNicks: 8n * NICKS_PER_NOCK - 262_144n,
      verifiedTipHeight: 210_000n,
      coinbaseTimelockBlocks: 100n,
      expectedProvenance: provenance,
      nowMs: 1_700_000_001_000,
    });
    expect(reserved.ok).toBe(true);
    if (!reserved.ok) throw new Error("reserve failed");
    state = reserved.state;

    // 1. Valid round-trip in MemoryUtxoStateStore
    const memStore = new MemoryUtxoStateStore();
    const absent = await memStore.getState(accountPkh);
    expect(absent.provenance).toBe("");
    expect(absent.lastReconciledHeight).toBeNull();

    await memStore.setState(accountPkh, state);
    const reloaded = await memStore.getState(accountPkh);
    expect(reloaded.reservations.size).toBe(1);
    expect(reloaded.notes.get(noteId)?.lifecycle).toBe("in_flight");

    // 2. Tamper: keep `in_flight` note but drop its reservation -> MUST throw UtxoStorageError
    const hashedKey = await computeUtxoStorageKey(accountPkh);
    expect(hashedKey.startsWith(UTXO_STORAGE_KEY_PREFIX)).toBe(true);
    expect(hashedKey.includes(accountPkh)).toBe(false);

    const { area, backing } = makeMockChromeArea();
    const chromeStore = new ChromeLocalUtxoStateStore(area);
    backing.set(VAULT_STORAGE_KEY, { version: 1, marker: "vault_intact" });
    backing.set(SETTINGS_STORAGE_KEY, { version: 1, marker: "settings_intact" });

    await chromeStore.setState(accountPkh, state);
    const storedEnvelope = backing.get(hashedKey) as Record<string, unknown>;
    backing.set(hashedKey, { ...storedEnvelope, reservations: [] });
    await expect(chromeStore.getState(accountPkh)).rejects.toThrow(UtxoStorageError);

    // 3. clearAll() removes ONLY UTXO keys (never calls area.clear(), never deletes vault/settings)
    await chromeStore.clearAll();
    expect(backing.has(hashedKey)).toBe(false);
    expect(backing.has(VAULT_STORAGE_KEY)).toBe(true);
    expect(backing.has(SETTINGS_STORAGE_KEY)).toBe(true);
  });

  it("encrypted_utxo_cache_v2_roundtrip_and_tamper_refusal: encrypts AccountUtxoState at rest with AES-256-GCM AAD and refuses tamper or plaintext downgrade", async () => {
    const accountPkh = "9yPePjfWAdUnzaQKyxcRXKRa5PpUzKKEwtpECBZsUYt9Jd7egSDEWoV";
    const otherAccountPkh = "6RJZqW9NfrBuvakJ8fMcoH4Qb6A24Soxbp1SELkHW1PnoA6wPU5Hqvr";
    const provenance = "mainnet|https://snapshots.nockanalytics.com|2|https://grpc.nockanalytics.com,https://rpc.nockchain.net";
    const firstName = "6ejfvkjpAaoCeXECbp6iMKWJBEyiCeM7NQbbFge9s2ijboN7LvVT5c4";
    const lastName = "CTs3kPyohQtWTGjiAkQeXi4sj6i5cydkwfHWGupkUYSZLDvdLVxr8Ag";
    const noteId = `${firstName}:${lastName}`;

    let state: AccountUtxoState = createEmptyAccountUtxoState(accountPkh, provenance);
    const rec = reduceUtxo(state, {
      type: "reconcile",
      quorum: {
        ok: true,
        height: 210_000n,
        blockId: "BlockHash210000",
        notesByFirstName: new Map([
          [
            firstName,
            [
              {
                noteId,
                version: 1,
                originPage: 200_000n,
                nameFirst: firstName,
                nameLast: lastName,
                assetsNicks: 10n * NICKS_PER_NOCK,
                noteData: [],
                protoNoteB64: "AA==",
                lockKind: "simple",
              },
            ],
          ],
        ]),
      },
      expectedProvenance: provenance,
      watchedFirstNames: [firstName],
      nowMs: 1_700_000_000_000,
    });
    if (!rec.ok) throw new Error("reconcile failed");
    state = rec.state;

    const salt = new Uint8Array(32).fill(7);
    const cacheKey = await deriveUtxoCacheKey("test-vault-password-123!", salt, 100_000);
    const cacheKeyDifferentIter = await deriveUtxoCacheKey("test-vault-password-123!", salt, 100_001);
    const { area, backing } = makeMockChromeArea();
    const chromeStore = new ChromeLocalUtxoStateStore(area);
    chromeStore.setCacheKeyProvider(() => cacheKey);

    await chromeStore.setState(accountPkh, state);
    const hashedKey = await computeUtxoStorageKey(accountPkh);
    const rawStored = backing.get(hashedKey) as Record<string, unknown>;
    expect(rawStored["version"]).toBe(2);
    expect(typeof rawStored["ivB64"]).toBe("string");
    expect(typeof rawStored["ctB64"]).toBe("string");

    // Different PBKDF2 iteration count derives a distinct key (fails decryption cleanly)
    chromeStore.setCacheKeyProvider(() => cacheKeyDifferentIter);
    await expect(chromeStore.getState(accountPkh)).rejects.toThrow(UtxoStorageError);
    chromeStore.setCacheKeyProvider(() => cacheKey);

    // Zero plaintext PKH, firstName, lastName, or blockId on disk
    const diskJson = JSON.stringify(rawStored);
    expect(diskJson).not.toContain(accountPkh);
    expect(diskJson).not.toContain(firstName);
    expect(diskJson).not.toContain(lastName);
    expect(diskJson).not.toContain("BlockHash210000");

    // Decrypts cleanly for matching accountPkh
    const loaded = await chromeStore.getState(accountPkh);
    expect(loaded.accountId).toBe(accountPkh);
    expect(loaded.lastReconciledHeight).toBe(210_000n);
    expect(loaded.notes.get(noteId)?.note.assetsNicks).toBe(10n * NICKS_PER_NOCK);

    // Cross-account ciphertext swap fails closed via AAD commitment
    const otherKey = await computeUtxoStorageKey(otherAccountPkh);
    backing.set(otherKey, rawStored);
    await expect(chromeStore.getState(otherAccountPkh)).rejects.toThrow(UtxoStorageError);

    // Tampered ciphertext fails closed
    const ctB64 = String(rawStored["ctB64"]);
    const tamperedCt = (ctB64.startsWith("A") ? "B" : "A") + ctB64.slice(1);
    backing.set(hashedKey, { ...rawStored, ctB64: tamperedCt });
    await expect(chromeStore.getState(accountPkh)).rejects.toThrow(UtxoStorageError);

    // Plaintext v1 downgrade while cacheKeyProvider is bound fails closed
    backing.set(hashedKey, { version: 1, accountId: accountPkh, provenance, notes: [], reservations: [], activities: [] });
    await expect(chromeStore.getState(accountPkh)).rejects.toThrow(UtxoStorageError);
  });
});
