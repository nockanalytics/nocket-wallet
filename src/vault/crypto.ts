/**
 * WebCrypto PBKDF2-SHA256 + AES-256-GCM vault encryption with canonical AAD binding.
 *
 * Security properties:
 * - Non-extractable (`extractable: false`) AES-256-GCM session keys.
 * - 600,000 PBKDF2-SHA256 default iterations; strict `[100_000, 5_000_000]` bounds on decrypt.
 * - 32-byte random salt, 12-byte random IV, canonical UTF-8 AAD binding `(version, kdf, iterations, saltB64)`.
 * - Plaintext `Uint8Array` buffers zeroed in `finally` on both encrypt and decrypt.
 * - Zero plaintext secrets or password echoes in thrown `VaultError`s.
 */

import { VaultError } from "./errors";

export const DEFAULT_PBKDF2_ITERATIONS = 600_000;
export const MIN_PBKDF2_ITERATIONS = 100_000;
export const MAX_PBKDF2_ITERATIONS = 5_000_000;
export const VAULT_SALT_BYTES = 32;
export const VAULT_IV_BYTES = 12;
export const VAULT_MIN_CT_BYTES = 16;

export const MIN_PASSWORD_LENGTH = 12;
export const MIN_TRIMMED_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 1_024;

export interface EncryptedVaultEnvelope {
  readonly version: 1;
  readonly kdf: "pbkdf2-sha256";
  readonly iterations: number;
  readonly saltB64: string;
  readonly ivB64: string;
  readonly ctB64: string;
}

export interface EncryptedUtxoCacheEnvelope {
  readonly version: 2;
  readonly ivB64: string;
  readonly ctB64: string;
}

export type VaultEnvelopeAadMeta = Pick<
  EncryptedVaultEnvelope,
  "version" | "kdf" | "iterations" | "saltB64"
>;

const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array | null {
  if (typeof b64 !== "string" || b64.length === 0 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) {
    return null;
  }
  try {
    const binary = atob(b64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    if (bytesToBase64(out) !== b64) {
      return null;
    }
    return out;
  } catch {
    return null;
  }
}

function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(new ArrayBuffer(length));
  crypto.getRandomValues(buf);
  return buf;
}

function toArrayBufferCopy(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
}

/**
 * Encode UTF-8 directly into a single zeroable `ArrayBuffer`-backed `Uint8Array`
 * (zero intermediate un-zeroed `TextEncoder.encode()` copies).
 */
function encodeUtf8Zeroable(text: string): {
  readonly view: Uint8Array<ArrayBuffer>;
  readonly backing: Uint8Array<ArrayBuffer>;
} {
  // Worst-case UTF-8 expansion is 3 bytes per UTF-16 code unit (surrogate pairs take 4 bytes for 2 units).
  const backing = new Uint8Array(new ArrayBuffer(text.length * 3));
  const { written } = new TextEncoder().encodeInto(text, backing);
  const view = new Uint8Array(backing.buffer, 0, written);
  return { view, backing };
}

/**
 * Validate a newly chosen vault password (used on `createVault` / `importVault`).
 */
export function validateNewPassword(password: string): void {
  if (
    typeof password !== "string" ||
    password.length < MIN_PASSWORD_LENGTH ||
    password.length > MAX_PASSWORD_LENGTH ||
    password.trim().length < MIN_TRIMMED_PASSWORD_LENGTH
  ) {
    throw new VaultError(
      "weak_password",
      `Password must be ${MIN_PASSWORD_LENGTH}..=${MAX_PASSWORD_LENGTH} characters with at least ${MIN_TRIMMED_PASSWORD_LENGTH} non-whitespace characters`
    );
  }
}

/**
 * Canonical UTF-8 AAD binding envelope metadata into the AES-256-GCM authentication tag.
 */
export function buildVaultAad(meta: VaultEnvelopeAadMeta): Uint8Array<ArrayBuffer> {
  const text = `nocket-wallet-vault|v=${meta.version}|kdf=${meta.kdf}|iter=${meta.iterations}|salt=${meta.saltB64}`;
  return toArrayBufferCopy(new TextEncoder().encode(text));
}

/**
 * Validate structural integrity of an `EncryptedVaultEnvelope` before any WebCrypto call.
 */
export function isValidEncryptedVaultEnvelope(raw: unknown): raw is EncryptedVaultEnvelope {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return false;
  }
  const obj = raw as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== 6) {
    return false;
  }
  if (obj["version"] !== 1 || obj["kdf"] !== "pbkdf2-sha256") {
    return false;
  }
  const iterations = obj["iterations"];
  if (
    typeof iterations !== "number" ||
    !Number.isSafeInteger(iterations) ||
    iterations < MIN_PBKDF2_ITERATIONS ||
    iterations > MAX_PBKDF2_ITERATIONS
  ) {
    return false;
  }
  const saltB64 = obj["saltB64"];
  const ivB64 = obj["ivB64"];
  const ctB64 = obj["ctB64"];
  if (typeof saltB64 !== "string" || typeof ivB64 !== "string" || typeof ctB64 !== "string") {
    return false;
  }
  const saltBytes = base64ToBytes(saltB64);
  const ivBytes = base64ToBytes(ivB64);
  const ctBytes = base64ToBytes(ctB64);
  if (
    saltBytes === null ||
    saltBytes.length !== VAULT_SALT_BYTES ||
    ivBytes === null ||
    ivBytes.length !== VAULT_IV_BYTES ||
    ctBytes === null ||
    ctBytes.length < VAULT_MIN_CT_BYTES
  ) {
    return false;
  }
  return true;
}

/**
 * Derive a non-extractable 256-bit AES-GCM `CryptoKey` via PBKDF2-SHA256.
 */
export async function deriveVaultKey(
  password: string,
  saltBytes: Uint8Array,
  iterations: number
): Promise<CryptoKey> {
  if (
    !Number.isSafeInteger(iterations) ||
    iterations < MIN_PBKDF2_ITERATIONS ||
    iterations > MAX_PBKDF2_ITERATIONS
  ) {
    throw new VaultError("invalid_password_or_corrupt_vault", "Invalid KDF iteration count");
  }
  if (saltBytes.length !== VAULT_SALT_BYTES) {
    throw new VaultError("invalid_password_or_corrupt_vault", "Invalid KDF salt length");
  }
  const { view: passwordBytes, backing: passwordBacking } = encodeUtf8Zeroable(password);
  const saltCopy = toArrayBufferCopy(saltBytes);
  try {
    const baseKey = await crypto.subtle.importKey(
      "raw",
      passwordBytes,
      { name: "PBKDF2" },
      false,
      ["deriveKey"]
    );
    return await crypto.subtle.deriveKey(
      {
        name: "PBKDF2",
        salt: saltCopy,
        iterations,
        hash: "SHA-256",
      },
      baseKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
  } finally {
    passwordBacking.fill(0);
  }
}

/**
 * Encrypt UTF-8 plaintext using an already-derived non-extractable session `CryptoKey`
 * with a fresh 12-byte random IV (strictly distinct from `prevIvB64` if supplied).
 */
export async function encryptWithDerivedKey(
  key: CryptoKey,
  meta: VaultEnvelopeAadMeta,
  plaintext: string,
  prevIvB64?: string
): Promise<EncryptedVaultEnvelope> {
  let ivBytes = randomBytes(VAULT_IV_BYTES);
  let ivB64 = bytesToBase64(ivBytes);
  if (prevIvB64 !== undefined && ivB64 === prevIvB64) {
    ivBytes = randomBytes(VAULT_IV_BYTES);
    ivB64 = bytesToBase64(ivBytes);
    if (ivB64 === prevIvB64) {
      throw new VaultError("invalid_password_or_corrupt_vault", "RNG produced duplicate IV");
    }
  }

  const { view: plaintextBytes, backing: plaintextBacking } = encodeUtf8Zeroable(plaintext);
  const aad = buildVaultAad(meta);
  try {
    const ctBuf = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: ivBytes, additionalData: aad },
      key,
      plaintextBytes
    );
    return Object.freeze({
      version: meta.version,
      kdf: meta.kdf,
      iterations: meta.iterations,
      saltB64: meta.saltB64,
      ivB64,
      ctB64: bytesToBase64(new Uint8Array(ctBuf)),
    });
  } finally {
    plaintextBacking.fill(0);
  }
}

export function buildUtxoCacheAad(storageKey: string): Uint8Array<ArrayBuffer> {
  return toArrayBufferCopy(new TextEncoder().encode(`nocket-wallet-utxo-cache|v=2|key=${storageKey}`));
}

export function isValidEncryptedUtxoCacheEnvelope(raw: unknown): raw is EncryptedUtxoCacheEnvelope {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return false;
  }
  const obj = raw as Record<string, unknown>;
  if (Object.keys(obj).length !== 3 || obj["version"] !== 2) {
    return false;
  }
  const ivB64 = obj["ivB64"];
  const ctB64 = obj["ctB64"];
  if (typeof ivB64 !== "string" || typeof ctB64 !== "string") {
    return false;
  }
  const ivBytes = base64ToBytes(ivB64);
  const ctBytes = base64ToBytes(ctB64);
  return (
    ivBytes !== null &&
    ivBytes.length === VAULT_IV_BYTES &&
    ctBytes !== null &&
    ctBytes.length >= VAULT_MIN_CT_BYTES
  );
}

/**
 * Derive a domain-separated non-extractable 256-bit AES-GCM subkey for encrypting cached
 * UTXO state at rest in `chrome.storage.local` (distinct from the vault encryption key).
 */
export async function deriveUtxoCacheKey(
  password: string,
  saltBytes: Uint8Array,
  iterations: number = DEFAULT_PBKDF2_ITERATIONS
): Promise<CryptoKey> {
  if (saltBytes.length !== VAULT_SALT_BYTES) {
    throw new VaultError("invalid_password_or_corrupt_vault", "Invalid KDF salt length");
  }
  const prefix = new TextEncoder().encode("nocket-wallet-utxo-cache-v1|");
  const domainInput = new Uint8Array(prefix.length + saltBytes.length);
  domainInput.set(prefix, 0);
  domainInput.set(saltBytes, prefix.length);
  const cacheSalt = new Uint8Array(await crypto.subtle.digest("SHA-256", domainInput));
  return deriveVaultKey(password, cacheSalt, iterations);
}

/**
 * Decrypt an `EncryptedVaultEnvelope` on demand using an already-derived non-extractable
 * `sessionKey` (avoids holding plaintext mnemonics in memory across an unlocked session).
 */
export async function decryptWithDerivedKey(
  key: CryptoKey,
  envelope: EncryptedVaultEnvelope
): Promise<string> {
  if (!isValidEncryptedVaultEnvelope(envelope)) {
    throw new VaultError("invalid_password_or_corrupt_vault", "Invalid password or corrupt vault");
  }
  const ivBytes = base64ToBytes(envelope.ivB64);
  const ctBytes = base64ToBytes(envelope.ctB64);
  if (ivBytes === null || ctBytes === null) {
    throw new VaultError("invalid_password_or_corrupt_vault", "Invalid password or corrupt vault");
  }
  const aad = buildVaultAad({
    version: envelope.version,
    kdf: envelope.kdf,
    iterations: envelope.iterations,
    saltB64: envelope.saltB64,
  });
  let plaintextBytes: Uint8Array | null = null;
  try {
    const ptBuf = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: toArrayBufferCopy(ivBytes),
        additionalData: aad,
      },
      key,
      toArrayBufferCopy(ctBytes)
    );
    plaintextBytes = new Uint8Array(ptBuf);
    return new TextDecoder("utf-8", { fatal: true }).decode(plaintextBytes);
  } catch {
    throw new VaultError("invalid_password_or_corrupt_vault", "Invalid password or corrupt vault");
  } finally {
    if (plaintextBytes !== null) {
      plaintextBytes.fill(0);
    }
  }
}

export async function encryptUtxoCachePayload(
  key: CryptoKey,
  storageKey: string,
  plaintext: string
): Promise<EncryptedUtxoCacheEnvelope> {
  const ivBytes = randomBytes(VAULT_IV_BYTES);
  const { view: plaintextBytes, backing: plaintextBacking } = encodeUtf8Zeroable(plaintext);
  const aad = buildUtxoCacheAad(storageKey);
  try {
    const ctBuf = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: ivBytes, additionalData: aad },
      key,
      plaintextBytes
    );
    return Object.freeze({
      version: 2 as const,
      ivB64: bytesToBase64(ivBytes),
      ctB64: bytesToBase64(new Uint8Array(ctBuf)),
    });
  } finally {
    plaintextBacking.fill(0);
  }
}

export async function decryptUtxoCachePayload(
  key: CryptoKey,
  storageKey: string,
  raw: unknown
): Promise<string> {
  if (!isValidEncryptedUtxoCacheEnvelope(raw)) {
    throw new Error("Stored UTXO cache envelope is corrupt");
  }
  const ivBytes = base64ToBytes(raw.ivB64);
  const ctBytes = base64ToBytes(raw.ctB64);
  if (ivBytes === null || ctBytes === null) {
    throw new Error("Stored UTXO cache envelope encoding is invalid");
  }
  const aad = buildUtxoCacheAad(storageKey);
  let plaintextBytes: Uint8Array | null = null;
  try {
    const ptBuf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: toArrayBufferCopy(ivBytes), additionalData: aad },
      key,
      toArrayBufferCopy(ctBytes)
    );
    plaintextBytes = new Uint8Array(ptBuf);
    return new TextDecoder("utf-8", { fatal: true }).decode(plaintextBytes);
  } finally {
    if (plaintextBytes !== null) {
      plaintextBytes.fill(0);
    }
  }
}

/**
 * Encrypt a brand-new vault payload with fresh 32-byte salt and 12-byte IV.
 */
export async function encryptVaultPayload(
  plaintext: string,
  password: string,
  iterations = DEFAULT_PBKDF2_ITERATIONS
): Promise<{
  readonly envelope: EncryptedVaultEnvelope;
  readonly sessionKey: CryptoKey;
  readonly utxoCacheKey: CryptoKey;
}> {
  validateNewPassword(password);
  if (
    !Number.isSafeInteger(iterations) ||
    iterations < MIN_PBKDF2_ITERATIONS ||
    iterations > MAX_PBKDF2_ITERATIONS
  ) {
    throw new VaultError(
      "invalid_settings",
      `PBKDF2 iterations must be in [${MIN_PBKDF2_ITERATIONS}, ${MAX_PBKDF2_ITERATIONS}]`
    );
  }

  const saltBytes = randomBytes(VAULT_SALT_BYTES);
  const saltB64 = bytesToBase64(saltBytes);
  const [sessionKey, utxoCacheKey] = await Promise.all([
    deriveVaultKey(password, saltBytes, iterations),
    deriveUtxoCacheKey(password, saltBytes, iterations),
  ]);
  const meta: VaultEnvelopeAadMeta = {
    version: 1,
    kdf: "pbkdf2-sha256",
    iterations,
    saltB64,
  };
  const envelope = await encryptWithDerivedKey(sessionKey, meta, plaintext);
  return { envelope, sessionKey, utxoCacheKey };
}

/**
 * Decrypt a stored `EncryptedVaultEnvelope` using `password`.
 * Fails uniformly with `VaultError("invalid_password_or_corrupt_vault")` on wrong/short
 * password, corrupted envelope, or tampered ciphertext/IV/AAD.
 */
export async function decryptVaultPayload(
  envelope: EncryptedVaultEnvelope,
  password: string
): Promise<{
  readonly plaintext: string;
  readonly sessionKey: CryptoKey;
  readonly utxoCacheKey: CryptoKey;
}> {
  if (typeof password !== "string" || password.length === 0 || password.length > MAX_PASSWORD_LENGTH) {
    throw new VaultError("invalid_password_or_corrupt_vault", "Invalid password or corrupt vault");
  }
  if (!isValidEncryptedVaultEnvelope(envelope)) {
    throw new VaultError("invalid_password_or_corrupt_vault", "Invalid password or corrupt vault");
  }

  const saltBytes = base64ToBytes(envelope.saltB64);
  if (saltBytes === null) {
    throw new VaultError("invalid_password_or_corrupt_vault", "Invalid password or corrupt vault");
  }

  const sessionKey = await deriveVaultKey(password, saltBytes, envelope.iterations);
  const plaintext = await decryptWithDerivedKey(sessionKey, envelope);
  const utxoCacheKey = await deriveUtxoCacheKey(password, saltBytes, envelope.iterations);
  return { plaintext, sessionKey, utxoCacheKey };
}
