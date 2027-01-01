/**
 * `@nockbox/iris-sdk/wasm` lazy initializer, Tip5 digest/belt molds, and Nockchain v1
 * key/PKH/first-name/transaction-builder adapters.
 */

import * as sdkWasm from "@nockbox/iris-sdk/wasm";
import { base58 } from "@scure/base";
import { GOLDILOCKS_PRIME } from "../kernel/nicks";
import { isValidCoinbaseTimelockBlocks } from "../kernel/settings";
import { VaultError } from "./errors";

export { GOLDILOCKS_PRIME };
export const MAX_ACCOUNT_INDEX = 0x7fffffff;
export const CHEETAH_PUBLIC_KEY_BYTES = 97;
export const MAX_DIGEST_BYTE_LENGTH = 40;
export const MAX_DIGEST_BASE58_LENGTH = 55;
export const TIP5_DIGEST_MODULUS = GOLDILOCKS_PRIME ** 5n;
export const MAX_SAFE_BLOCK_HEIGHT = BigInt(Number.MAX_SAFE_INTEGER);

export interface IrisExtendedKeyLike {
  deriveChild(index: number): IrisExtendedKeyLike;
  readonly publicKey: Uint8Array;
  readonly privateKey: Uint8Array | undefined;
  free(): void;
}

export interface IrisPrivateKeyLike {
  readonly publicKey: Uint8Array;
  free(): void;
}

export interface IrisSpendBuilderLike {
  seed(seed: sdkWasm.SeedV1): void;
  computeRefund(includeLockData: boolean): void;
  fee(fee: sdkWasm.Nicks): void;
  isBalanced(): boolean;
  free(): void;
}

export interface IrisTxBuilderLike {
  spend(spend: IrisSpendBuilderLike): IrisSpendBuilderLike | undefined;
  recalcAndSetFee(includeLockData: boolean): void;
  setFeeAndBalanceRefund(fee: sdkWasm.Nicks, adjustFee: boolean, includeLockData: boolean): void;
  curFee(): sdkWasm.Nicks;
  calcFee(): sdkWasm.Nicks;
  sign(signingKey: IrisPrivateKeyLike): Promise<void>;
  validate(): void;
  build(): sdkWasm.NockchainTx;
  free(): void;
}

export interface IrisWasmApi {
  deriveMasterKeyFromMnemonic(mnemonic: string, passphrase?: string | null): IrisExtendedKeyLike;
  hashPublicKey(publicKeyBytes: Uint8Array): string;
  pkhSingle(hash: sdkWasm.Digest): sdkWasm.Pkh;
  spendConditionNewPkh(pkh: sdkWasm.Pkh): sdkWasm.SpendCondition;
  spendConditionFirstName(condition: sdkWasm.SpendCondition): sdkWasm.Digest;
  spendConditionHash(condition: sdkWasm.SpendCondition): sdkWasm.Digest;
  noteV1Hash(note: sdkWasm.NoteV1): sdkWasm.Digest;
  cue(jam: Uint8Array): sdkWasm.Noun;
  basedNounFromNoun(noun: sdkWasm.Noun): sdkWasm.BasedNoun;
  noteDataEmpty(): sdkWasm.NoteData;
  nockchainTxToRawTx(tx: sdkWasm.NockchainTx): sdkWasm.RawTxV1;
  rawTxV1CalcId(tx: sdkWasm.RawTxV1): sdkWasm.Digest;
  rawTxV1InputNames(tx: sdkWasm.RawTxV1): sdkWasm.Name[];
  rawTxToProtobuf(tx: sdkWasm.RawTxV1): sdkWasm.PbCom2RawTransaction;
  createPrivateKey(signingKeyBytes: Uint8Array): IrisPrivateKeyLike;
  createTxBuilder(settings: sdkWasm.TxEngineSettings): IrisTxBuilderLike;
  createSpendBuilder(
    note: sdkWasm.Note,
    lock?: sdkWasm.Lock | null,
    lockSpIndex?: number | null,
    refundLock?: sdkWasm.LockRoot | null
  ): IrisSpendBuilderLike;
  readonly guard: {
    isDigest(value: string): value is sdkWasm.Digest;
  };
}

function createSdkWasmAdapter(): IrisWasmApi {
  return Object.freeze({
    deriveMasterKeyFromMnemonic: (mnemonic: string, passphrase?: string | null) =>
      sdkWasm.deriveMasterKeyFromMnemonic(mnemonic, passphrase),
    hashPublicKey: (publicKeyBytes: Uint8Array) => sdkWasm.hashPublicKey(publicKeyBytes),
    pkhSingle: (hash: sdkWasm.Digest) => sdkWasm.pkhSingle(hash),
    spendConditionNewPkh: (pkh: sdkWasm.Pkh) => sdkWasm.spendConditionNewPkh(pkh),
    spendConditionFirstName: (condition: sdkWasm.SpendCondition) =>
      sdkWasm.spendConditionFirstName(condition),
    spendConditionHash: (condition: sdkWasm.SpendCondition) => sdkWasm.spendConditionHash(condition),
    noteV1Hash: (note: sdkWasm.NoteV1) => sdkWasm.noteV1Hash(note),
    cue: (jam: Uint8Array) => sdkWasm.cue(jam),
    basedNounFromNoun: (noun: sdkWasm.Noun) => sdkWasm.basedNounFromNoun(noun),
    noteDataEmpty: () => sdkWasm.noteDataEmpty(),
    nockchainTxToRawTx: (tx: sdkWasm.NockchainTx) => sdkWasm.nockchainTxToRawTx(tx),
    rawTxV1CalcId: (tx: sdkWasm.RawTxV1) => sdkWasm.rawTxV1CalcId(tx),
    rawTxV1InputNames: (tx: sdkWasm.RawTxV1) => sdkWasm.rawTxV1InputNames(tx),
    rawTxToProtobuf: (tx: sdkWasm.RawTxV1) => sdkWasm.rawTxToProtobuf(tx),
    createPrivateKey: (signingKeyBytes: Uint8Array): IrisPrivateKeyLike =>
      sdkWasm.PrivateKey.fromBytes(signingKeyBytes),
    createTxBuilder: (settings: sdkWasm.TxEngineSettings): IrisTxBuilderLike =>
      new sdkWasm.TxBuilder(settings) as unknown as IrisTxBuilderLike,
    createSpendBuilder: (
      note: sdkWasm.Note,
      lock?: sdkWasm.Lock | null,
      lockSpIndex?: number | null,
      refundLock?: sdkWasm.LockRoot | null
    ): IrisSpendBuilderLike =>
      new sdkWasm.SpendBuilder(note, lock, lockSpIndex, refundLock),
    guard: sdkWasm.guard,
  });
}

let initialized = false;
let initPromise: Promise<IrisWasmApi> | null = null;
let cachedAdapter: IrisWasmApi | null = null;

/**
 * Initialize `@nockbox/iris-sdk/wasm` once (retryable if initialization fails).
 * In Chrome MV3, pass `{ module_or_path: chrome.runtime.getURL(...) }` or omit to use
 * default `initWasm()`; in Node/Vitest, pass a `BufferSource` (`Uint8Array`).
 */
export async function ensureIrisWasm(input?: sdkWasm.InitInput): Promise<IrisWasmApi> {
  if (initialized && cachedAdapter !== null) {
    return cachedAdapter;
  }
  if (initPromise === null) {
    initPromise = sdkWasm
      .initWasm(input !== undefined ? { module_or_path: input } : undefined)
      .then(() => {
        cachedAdapter = createSdkWasmAdapter();
        initialized = true;
        return cachedAdapter;
      })
      .catch(() => {
        initPromise = null;
        throw new VaultError(
          "wasm_error",
          "Failed to initialize Nockchain cryptographic WASM module"
        );
      });
  }
  return initPromise;
}

export function resetIrisWasmForTest(): void {
  initialized = false;
  initPromise = null;
  cachedAdapter = null;
}

export function assertValidAccountIndex(index: number): void {
  if (!Number.isSafeInteger(index) || index < 0 || index > MAX_ACCOUNT_INDEX) {
    throw new VaultError(
      "invalid_account",
      `Account index must be an integer in [0, ${MAX_ACCOUNT_INDEX}]`
    );
  }
}

/**
 * Fail-closed mold converting a `bigint` nick amount in `[0, GOLDILOCKS_PRIME)` into WASM `Nicks`.
 */
export function toWasmNicks(nicks: bigint): sdkWasm.Nicks {
  if (typeof nicks !== "bigint" || nicks < 0n || nicks >= GOLDILOCKS_PRIME) {
    throw new VaultError("invalid_settings", "Nicks value is outside Goldilocks field range");
  }
  return nicks.toString() as sdkWasm.Nicks;
}

/**
 * Fail-closed mold converting a `bigint` block height in `[0, MAX_SAFE_INTEGER]` into WASM `BlockHeight`.
 */
export function toWasmBlockHeight(height: bigint): sdkWasm.BlockHeight {
  if (typeof height !== "bigint" || height < 0n || height > MAX_SAFE_BLOCK_HEIGHT) {
    throw new VaultError("invalid_settings", "Block height is outside safe non-negative range");
  }
  return Number(height) as sdkWasm.BlockHeight;
}

/**
 * Validate a canonical base58-encoded Nockchain Tip5 digest fail-closed (never echoes input).
 *
 * Per Nockchain consensus (`Hash::from_base58`), Tip5 digests are 5 Goldilocks field limbs
 * encoded as `base58(to_atom().to_be_bytes())` with leading zero bytes stripped:
 * - At most 55 base58 characters (`PRIME^5 - 1 < 2^320 < 58^55`)
 * - Passes `@nockbox/iris-wasm` `guard.isDigest` (no leading `'1'` zero padding)
 * - Decodes to `1..=40` bytes with non-zero MSB
 * - Big-endian integer value strictly less than `TIP5_DIGEST_MODULUS`
 */
export function parseCanonicalDigest(api: IrisWasmApi, value: string): sdkWasm.Digest {
  if (typeof value !== "string") {
    throw new VaultError("invalid_digest", "Digest must be a string");
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_DIGEST_BASE58_LENGTH) {
    throw new VaultError(
      "invalid_digest",
      `Digest length must be 1..=${MAX_DIGEST_BASE58_LENGTH} characters`
    );
  }
  if (!api.guard.isDigest(trimmed)) {
    throw new VaultError("invalid_digest", "Digest failed canonical Nockchain Tip5 validation");
  }
  let decoded: Uint8Array;
  try {
    decoded = base58.decode(trimmed);
  } catch {
    throw new VaultError("invalid_digest", "Digest is not valid base58");
  }
  if (decoded.length === 0 || decoded.length > MAX_DIGEST_BYTE_LENGTH || decoded[0] === 0) {
    throw new VaultError(
      "invalid_digest",
      `Digest must decode to 1..=${MAX_DIGEST_BYTE_LENGTH} canonical big-endian bytes`
    );
  }
  let numericValue = 0n;
  for (const byte of decoded) {
    numericValue = (numericValue << 8n) | BigInt(byte);
  }
  if (numericValue >= TIP5_DIGEST_MODULUS) {
    throw new VaultError("invalid_digest", "Digest integer value exceeds Tip5 field domain");
  }
  return trimmed;
}

/**
 * Decompose a canonical base58 Tip5 digest into its exact 5 Goldilocks field limbs
 * (`belt_1` = LSB limb through `belt_5` = MSB limb, `a + b*p + c*p^2 + d*p^3 + e*p^4`).
 */
export function digestToBelts(
  api: IrisWasmApi,
  digestBase58: string
): readonly [bigint, bigint, bigint, bigint, bigint] {
  const canonical = parseCanonicalDigest(api, digestBase58);
  const decoded = base58.decode(canonical);
  let rem = 0n;
  for (const byte of decoded) {
    rem = (rem << 8n) | BigInt(byte);
  }
  const b1 = rem % GOLDILOCKS_PRIME;
  rem /= GOLDILOCKS_PRIME;
  const b2 = rem % GOLDILOCKS_PRIME;
  rem /= GOLDILOCKS_PRIME;
  const b3 = rem % GOLDILOCKS_PRIME;
  rem /= GOLDILOCKS_PRIME;
  const b4 = rem % GOLDILOCKS_PRIME;
  rem /= GOLDILOCKS_PRIME;
  const b5 = rem % GOLDILOCKS_PRIME;
  rem /= GOLDILOCKS_PRIME;
  if (rem !== 0n) {
    throw new VaultError("invalid_digest", "Digest exceeds 5 Goldilocks field limbs");
  }
  return Object.freeze([b1, b2, b3, b4, b5] as const);
}

/**
 * Derive a canonical base58 Nockchain v1 PKH address from a 97-byte Cheetah public key.
 */
export function derivePublicKeyHash(api: IrisWasmApi, publicKey: Uint8Array): string {
  if (publicKey.length !== CHEETAH_PUBLIC_KEY_BYTES) {
    throw new VaultError(
      "invalid_digest",
      `Public key must be ${CHEETAH_PUBLIC_KEY_BYTES} bytes`
    );
  }
  let rawPkh: string;
  try {
    rawPkh = api.hashPublicKey(publicKey);
  } catch {
    throw new VaultError("wasm_error", "Failed to hash Cheetah public key");
  }
  return parseCanonicalDigest(api, rawPkh);
}

/**
 * Derive both canonical v1 note first-name digests (simple PKH and PKH + coinbase relative timelock)
 * for an account PKH under `coinbaseTimelockBlocks`.
 */
export function deriveAccountFirstNames(
  api: IrisWasmApi,
  pkhBase58: string,
  coinbaseTimelockBlocks: bigint
): {
  readonly simpleFirstName: string;
  readonly coinbaseFirstName: string;
} {
  if (!isValidCoinbaseTimelockBlocks(coinbaseTimelockBlocks)) {
    throw new VaultError("invalid_settings", "coinbaseTimelockBlocks out of supported range");
  }
  const pkhDigest = parseCanonicalDigest(api, pkhBase58);
  const timelockNum = toWasmBlockHeight(coinbaseTimelockBlocks);

  let simpleRaw: string;
  let coinbaseRaw: string;
  try {
    const simpleCondition = api.spendConditionNewPkh(api.pkhSingle(pkhDigest));
    simpleRaw = api.spendConditionFirstName(simpleCondition);

    const timPrimitive: sdkWasm.LockPrimitive = {
      tag: "tim",
      rel: { min: timelockNum, max: null },
      abs: { min: null, max: null },
    };
    const coinbaseCondition: sdkWasm.SpendCondition = [...simpleCondition, timPrimitive];
    coinbaseRaw = api.spendConditionFirstName(coinbaseCondition);
  } catch {
    throw new VaultError("wasm_error", "Failed to derive account first-name digests");
  }

  return Object.freeze({
    simpleFirstName: parseCanonicalDigest(api, simpleRaw),
    coinbaseFirstName: parseCanonicalDigest(api, coinbaseRaw),
  });
}
