/**
 * Thin persistence adapters storing strictly the encrypted `EncryptedVaultEnvelope`
 * (zero plaintext addresses, mnemonics, or account metadata at rest).
 */

import { isValidEncryptedVaultEnvelope, type EncryptedVaultEnvelope } from "./crypto";
import { VaultError } from "./errors";

export const VAULT_STORAGE_KEY = "nocket_wallet_vault_v1";

export interface VaultStorage {
  getEnvelope(): Promise<EncryptedVaultEnvelope | null>;
  setEnvelope(envelope: EncryptedVaultEnvelope): Promise<void>;
  clearEnvelope(): Promise<void>;
}

/**
 * Chrome MV3 `chrome.storage.local` adapter.
 */
export class ChromeLocalVaultStorage implements VaultStorage {
  private readonly area: chrome.storage.StorageArea;
  private readonly key: string;

  constructor(area?: chrome.storage.StorageArea, key = VAULT_STORAGE_KEY) {
    if (area !== undefined) {
      this.area = area;
    } else if (typeof chrome !== "undefined" && chrome.storage?.local !== undefined) {
      this.area = chrome.storage.local;
    } else {
      throw new VaultError(
        "storage_unavailable",
        "chrome.storage.local is unavailable in this environment"
      );
    }
    this.key = key;
  }

  async getEnvelope(): Promise<EncryptedVaultEnvelope | null> {
    const result = await this.area.get(this.key);
    if (!Object.prototype.hasOwnProperty.call(result, this.key) || result[this.key] === undefined) {
      return null;
    }
    const raw: unknown = result[this.key];
    if (!isValidEncryptedVaultEnvelope(raw)) {
      throw new VaultError("invalid_password_or_corrupt_vault", "Stored vault envelope is corrupt");
    }
    return Object.freeze({ ...raw });
  }

  async setEnvelope(envelope: EncryptedVaultEnvelope): Promise<void> {
    if (!isValidEncryptedVaultEnvelope(envelope)) {
      throw new VaultError("invalid_password_or_corrupt_vault", "Refusing to store invalid vault envelope");
    }
    await this.area.set({ [this.key]: { ...envelope } });
  }

  async clearEnvelope(): Promise<void> {
    await this.area.remove(this.key);
  }
}

/**
 * Deterministic in-memory `VaultStorage` for unit tests.
 */
export class MemoryVaultStorage implements VaultStorage {
  private rawJson: string | null = null;

  async getEnvelope(): Promise<EncryptedVaultEnvelope | null> {
    if (this.rawJson === null) {
      return null;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(this.rawJson);
    } catch {
      throw new VaultError("invalid_password_or_corrupt_vault", "Stored vault envelope is corrupt");
    }
    if (!isValidEncryptedVaultEnvelope(parsed)) {
      throw new VaultError("invalid_password_or_corrupt_vault", "Stored vault envelope is corrupt");
    }
    return Object.freeze({ ...parsed });
  }

  async setEnvelope(envelope: EncryptedVaultEnvelope): Promise<void> {
    if (!isValidEncryptedVaultEnvelope(envelope)) {
      throw new VaultError("invalid_password_or_corrupt_vault", "Refusing to store invalid vault envelope");
    }
    this.rawJson = JSON.stringify(envelope);
  }

  async clearEnvelope(): Promise<void> {
    this.rawJson = null;
  }

  /** Test inspection helper returning raw persisted JSON string. */
  inspectRawJson(): string | null {
    return this.rawJson;
  }

  /** Test corruption helper allowing tests to inject tampered JSON directly. */
  writeRawJsonForTest(json: string): void {
    this.rawJson = json;
  }
}
