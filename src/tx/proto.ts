/**
 * Strict, zero-dependency protobuf3 wire serializer for `nockchain.common.v2.RawTransaction`
 * and `SpendableNote -> NoteV1` converter.
 *
 * Wire layout matches `nockchain/common/v2/blockchain.proto`, `nockchain/common/v1/primitives.proto`,
 * `nockchain/common/v1/blockchain.proto`, and `nocket-core`'s `validate_raw_tx_wire` / `pb_v2::RawTransaction::decode`.
 */

import type * as sdkWasm from "@nockbox/iris-sdk/wasm";
import { GOLDILOCKS_PRIME, parseNicksString } from "../kernel/nicks";
import type { SpendableNote } from "../kernel/transport";
import { base64ToBytes } from "../vault/crypto";
import {
  digestToBelts,
  parseCanonicalDigest,
  toWasmBlockHeight,
  toWasmNicks,
  type IrisWasmApi,
} from "../vault/wasm";
import { txErr, txOk, type TxResult } from "./conditions";

// Consensus / proxy wire limits (matching nocket-core rpc::MAX_RAW_TX_BYTES & wire::MAX_TX_IO).
export const DEFAULT_MAX_RAW_TX_BYTES = 1_048_576; // 1 MiB
export const DEFAULT_MAX_TX_IO = 4_096;
export const MAX_NOTE_DATA_ENTRIES = 256;
export const MAX_NOTE_DATA_BLOB_BYTES = 262_144;
export const MAX_SIG_LIMB = (1n << 32n) - 1n;

export interface RawTxWireLimits {
  readonly maxRawTxBytes?: number;
  readonly maxTxIo?: number;
}

const MAX_UINT64 = (1n << 64n) - 1n;
const UTF8_ENCODER = new TextEncoder();

// ---------------------------------------------------------------------------
// NoteData key validation & SpendableNote -> NoteV1 conversion
// ---------------------------------------------------------------------------

/**
 * Validate a Nockchain v1 `note_data` key as a canonical base-field atom
 * (`nockchain-types/src/tx_engine/v1/note.rs:21-37`):
 * - UTF-8 length <= 8 bytes
 * - No trailing NUL byte (`0x00`)
 * - Little-endian u64 interpretation `< GOLDILOCKS_PRIME`
 */
export function validateNoteDataKey(key: string): boolean {
  if (typeof key !== "string") {
    return false;
  }
  const bytes = UTF8_ENCODER.encode(key);
  if (bytes.length > 8) {
    return false;
  }
  if (bytes.length > 0 && bytes[bytes.length - 1] === 0) {
    return false;
  }
  let value = 0n;
  for (const [idx, byte] of bytes.entries()) {
    value |= BigInt(byte) << BigInt(idx * 8);
  }
  return value < GOLDILOCKS_PRIME;
}

/**
 * Convert a verified `SpendableNote` into a `@nockbox/iris-wasm` `NoteV1`,
 * failing closed on any field/domain violation or corrupt jammed `noteData` blob.
 */
export function spendableNoteToWasmNote(
  api: IrisWasmApi,
  note: SpendableNote
): TxResult<sdkWasm.NoteV1> {
  if (note.version !== 1) {
    return txErr("malformed_note", "Only v1 notes are supported");
  }
  if (
    typeof note.assetsNicks !== "bigint" ||
    note.assetsNicks <= 0n ||
    note.assetsNicks >= GOLDILOCKS_PRIME
  ) {
    return txErr("malformed_note", "Note assetsNicks must be in (0, GOLDILOCKS_PRIME)");
  }

  let first: sdkWasm.Digest;
  let last: sdkWasm.Digest;
  let originPage: sdkWasm.BlockHeight;
  let assets: sdkWasm.Nicks;
  try {
    first = parseCanonicalDigest(api, note.nameFirst);
    last = parseCanonicalDigest(api, note.nameLast);
    originPage = toWasmBlockHeight(note.originPage);
    assets = toWasmNicks(note.assetsNicks);
  } catch {
    return txErr("malformed_note", "Note contains invalid digest, height, or asset amount");
  }

  if (note.noteId !== `${first}:${last}`) {
    return txErr("malformed_note", "Note noteId does not match canonical nameFirst:nameLast");
  }

  if (note.noteData.length > MAX_NOTE_DATA_ENTRIES) {
    return txErr(
      "malformed_note",
      `Note noteData exceeds maximum entry count (${MAX_NOTE_DATA_ENTRIES})`
    );
  }

  const seenKeys = new Set<string>();
  const entries: [string, sdkWasm.BasedNoun][] = [];

  for (const entry of note.noteData) {
    if (!validateNoteDataKey(entry.key)) {
      return txErr("malformed_note", "Note noteData key is not a canonical base-field atom");
    }
    if (seenKeys.has(entry.key)) {
      return txErr("malformed_note", "Note noteData contains duplicate key");
    }
    seenKeys.add(entry.key);

    const blobBytes = base64ToBytes(entry.blobB64);
    if (blobBytes === null || blobBytes.length > MAX_NOTE_DATA_BLOB_BYTES) {
      return txErr("malformed_note", "Note noteData entry has invalid or oversized base64 blob");
    }
    try {
      const noun = api.cue(blobBytes);
      const based = api.basedNounFromNoun(noun);
      entries.push([entry.key, based]);
    } catch {
      return txErr("malformed_note", "Failed to cue noteData jammed noun into based noun");
    }
  }

  const noteData: sdkWasm.NoteData = entries.length === 0 ? api.noteDataEmpty() : entries;

  return txOk({
    version: 1,
    origin_page: originPage,
    name: { first, last, _sig: 0 },
    note_data: noteData,
    assets,
  });
}

// ---------------------------------------------------------------------------
// Minimal Strict Protobuf3 Wire Writer
// ---------------------------------------------------------------------------

class ProtoWriter {
  private readonly chunks: Uint8Array[] = [];
  private totalLen = 0;

  writeVarint(value: bigint): void {
    if (value < 0n || value > MAX_UINT64) {
      throw new Error("varint out of uint64 range");
    }
    const bytes: number[] = [];
    let v = value;
    while (v >= 0x80n) {
      bytes.push(Number((v & 0x7fn) | 0x80n));
      v >>= 7n;
    }
    bytes.push(Number(v));
    this.pushBytes(new Uint8Array(bytes));
  }

  writeTag(fieldNumber: number, wireType: 0 | 2): void {
    this.writeVarint(BigInt((fieldNumber << 3) | wireType));
  }

  writeUint64Field(fieldNumber: number, value: bigint, emitZero = false): void {
    if (value === 0n && !emitZero) {
      return;
    }
    this.writeTag(fieldNumber, 0);
    this.writeVarint(value);
  }

  writeBoolField(fieldNumber: number, value: boolean): void {
    if (!value) {
      return;
    }
    this.writeTag(fieldNumber, 0);
    this.writeVarint(1n);
  }

  writeBytesField(fieldNumber: number, bytes: Uint8Array, emitEmpty = false): void {
    if (bytes.length === 0 && !emitEmpty) {
      return;
    }
    this.writeTag(fieldNumber, 2);
    this.writeVarint(BigInt(bytes.length));
    if (bytes.length > 0) {
      this.pushBytes(bytes);
    }
  }

  writeStringField(fieldNumber: number, text: string, emitEmpty = false): void {
    const encoded = UTF8_ENCODER.encode(text);
    this.writeBytesField(fieldNumber, encoded, emitEmpty);
  }

  /** Always emits length-delimited submessage (including 0-byte empty submessages). */
  writeSubmessage(fieldNumber: number, payload: Uint8Array): void {
    this.writeTag(fieldNumber, 2);
    this.writeVarint(BigInt(payload.length));
    if (payload.length > 0) {
      this.pushBytes(payload);
    }
  }

  private pushBytes(bytes: Uint8Array): void {
    this.chunks.push(bytes);
    this.totalLen += bytes.length;
  }

  finish(): Uint8Array {
    const out = new Uint8Array(this.totalLen);
    let offset = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }
}

function parseUnsignedDecimal(raw: string | number | undefined, field: string): bigint {
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      throw new Error(`Invalid unsigned integer for ${field}`);
    }
    return BigInt(raw);
  }
  if (typeof raw === "string") {
    return parseNicksString(raw);
  }
  throw new Error(`Missing integer value for ${field}`);
}

function parseBeltValue(belt: sdkWasm.PbCom1Belt | null | undefined, field: string): bigint {
  if (belt === undefined || belt === null) {
    throw new Error(`Missing Belt for ${field}`);
  }
  const v = parseUnsignedDecimal(belt.value, field);
  if (v >= GOLDILOCKS_PRIME) {
    throw new Error(`Belt out of Goldilocks field for ${field}`);
  }
  return v;
}

function encodeBeltMsg(value: bigint): Uint8Array {
  if (value < 0n || value >= GOLDILOCKS_PRIME) {
    throw new Error("Belt out of Goldilocks field");
  }
  const w = new ProtoWriter();
  w.writeUint64Field(1, value, false);
  return w.finish();
}

function encodeUint64Wrapper(value: bigint): Uint8Array {
  const w = new ProtoWriter();
  w.writeUint64Field(1, value, false);
  return w.finish();
}

function encodeBeltSequence(
  belts: readonly bigint[],
  field: string,
  maxLimb?: bigint
): Uint8Array {
  const w = new ProtoWriter();
  for (const [idx, belt] of belts.entries()) {
    if (maxLimb !== undefined && belt > maxLimb) {
      throw new Error(`Belt limb exceeds canonical upper bound in ${field}`);
    }
    w.writeSubmessage(idx + 1, encodeBeltMsg(belt));
  }
  return w.finish();
}

function encodeHashFromDigest(api: IrisWasmApi, digestB58: string): Uint8Array {
  return encodeBeltSequence(digestToBelts(api, digestB58), "hash");
}

function encodeHashFromPbOrDigest(
  api: IrisWasmApi,
  raw: string | sdkWasm.PbCom1Hash | undefined,
  field: string
): Uint8Array {
  if (typeof raw === "string") {
    return encodeHashFromDigest(api, raw);
  }
  if (raw !== undefined && typeof raw === "object") {
    return encodeBeltSequence(
      [
        parseBeltValue(raw.belt_1, `${field}.belt_1`),
        parseBeltValue(raw.belt_2, `${field}.belt_2`),
        parseBeltValue(raw.belt_3, `${field}.belt_3`),
        parseBeltValue(raw.belt_4, `${field}.belt_4`),
        parseBeltValue(raw.belt_5, `${field}.belt_5`),
      ],
      field
    );
  }
  throw new Error(`Missing Hash for ${field}`);
}

function encodeSixBelt(raw: sdkWasm.PbCom1SixBelt | null | undefined, field: string): Uint8Array {
  if (raw === undefined || raw === null) {
    throw new Error(`Missing SixBelt for ${field}`);
  }
  return encodeBeltSequence(
    [
      parseBeltValue(raw.belt_1, `${field}.belt_1`),
      parseBeltValue(raw.belt_2, `${field}.belt_2`),
      parseBeltValue(raw.belt_3, `${field}.belt_3`),
      parseBeltValue(raw.belt_4, `${field}.belt_4`),
      parseBeltValue(raw.belt_5, `${field}.belt_5`),
      parseBeltValue(raw.belt_6, `${field}.belt_6`),
    ],
    field
  );
}

function encodeCanonicalEightBelt(
  raw: sdkWasm.PbCom1EightBelt | null | undefined,
  field: string
): Uint8Array {
  if (raw === undefined || raw === null) {
    throw new Error(`Missing EightBelt for ${field}`);
  }
  return encodeBeltSequence(
    [
      parseBeltValue(raw.belt_1, `${field}.belt_1`),
      parseBeltValue(raw.belt_2, `${field}.belt_2`),
      parseBeltValue(raw.belt_3, `${field}.belt_3`),
      parseBeltValue(raw.belt_4, `${field}.belt_4`),
      parseBeltValue(raw.belt_5, `${field}.belt_5`),
      parseBeltValue(raw.belt_6, `${field}.belt_6`),
      parseBeltValue(raw.belt_7, `${field}.belt_7`),
      parseBeltValue(raw.belt_8, `${field}.belt_8`),
    ],
    field,
    MAX_SIG_LIMB
  );
}

function encodeName(api: IrisWasmApi, name: sdkWasm.PbCom1Name | undefined): Uint8Array {
  if (name === undefined) {
    throw new Error("Missing SpendEntry.name");
  }
  const w = new ProtoWriter();
  w.writeSubmessage(1, encodeHashFromDigest(api, name.first));
  w.writeSubmessage(2, encodeHashFromDigest(api, name.last));
  return w.finish();
}

function encodeByteArray(raw: readonly number[], field: string): Uint8Array {
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    const b = raw[i];
    if (b === undefined || !Number.isSafeInteger(b) || b < 0 || b > 255) {
      throw new Error(`Invalid byte in ${field}`);
    }
    out[i] = b;
  }
  return out;
}

function encodeNoteData(raw: sdkWasm.PbCom2NoteData | null | undefined): Uint8Array {
  const w = new ProtoWriter();
  const entries = raw?.entries ?? [];
  if (entries.length > MAX_NOTE_DATA_ENTRIES) {
    throw new Error("NoteData exceeds entry limit");
  }
  for (const entry of entries) {
    if (!validateNoteDataKey(entry.key)) {
      throw new Error("Invalid NoteData key");
    }
    const blob = encodeByteArray(entry.blob, "note_data.blob");
    if (blob.length > MAX_NOTE_DATA_BLOB_BYTES) {
      throw new Error("NoteData blob exceeds size limit");
    }
    const ew = new ProtoWriter();
    ew.writeStringField(1, entry.key, false);
    ew.writeBytesField(2, blob, false);
    w.writeSubmessage(1, ew.finish());
  }
  return w.finish();
}

function encodeTimeLockRange(
  raw:
    | sdkWasm.PbCom1TimeLockRangeRelative
    | sdkWasm.PbCom1TimeLockRangeAbsolute
    | undefined,
  prefix: "tim.rel" | "tim.abs"
): Uint8Array {
  const w = new ProtoWriter();
  if (raw?.min !== undefined && raw.min !== null) {
    const v = parseUnsignedDecimal(raw.min.value, `${prefix}.min`);
    if (v >= GOLDILOCKS_PRIME) {
      throw new Error(`${prefix}.min out of field`);
    }
    w.writeSubmessage(1, encodeUint64Wrapper(v));
  }
  if (raw?.max !== undefined && raw.max !== null) {
    const v = parseUnsignedDecimal(raw.max.value, `${prefix}.max`);
    if (v >= GOLDILOCKS_PRIME) {
      throw new Error(`${prefix}.max out of field`);
    }
    w.writeSubmessage(2, encodeUint64Wrapper(v));
  }
  return w.finish();
}

function assertSingleOneofKey(obj: unknown, field: string): string {
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
    throw new Error(`Invalid oneof object for ${field}`);
  }
  const keys = Object.keys(obj);
  if (keys.length !== 1 || keys[0] === undefined) {
    throw new Error(`Expected exactly one active oneof variant for ${field}`);
  }
  return keys[0];
}

function encodeLockPrimitive(api: IrisWasmApi, prim: sdkWasm.PbCom2LockPrimitive): Uint8Array {
  const variant = prim.primitive;
  const key = assertSingleOneofKey(variant, "LockPrimitive.primitive");
  const w = new ProtoWriter();

  if (key === "Pkh" && variant !== undefined && "Pkh" in variant) {
    const pkh = variant.Pkh;
    const m = parseUnsignedDecimal(pkh.m, "pkh.m");
    if (m === 0n || m >= GOLDILOCKS_PRIME) {
      throw new Error("Invalid pkh.m");
    }
    const pw = new ProtoWriter();
    pw.writeUint64Field(1, m, false);
    for (const h of pkh.hashes) {
      pw.writeSubmessage(2, encodeHashFromDigest(api, h));
    }
    w.writeSubmessage(1, pw.finish());
    return w.finish();
  }

  if (key === "Tim" && variant !== undefined && "Tim" in variant) {
    const tim = variant.Tim;
    const tw = new ProtoWriter();
    // Both `rel = 1` and `abs = 2` are required submessages in nockapp-grpc-proto v2/convert.rs.
    tw.writeSubmessage(1, encodeTimeLockRange(tim.rel, "tim.rel"));
    tw.writeSubmessage(2, encodeTimeLockRange(tim.abs, "tim.abs"));
    w.writeSubmessage(2, tw.finish());
    return w.finish();
  }

  if (key === "Hax" && variant !== undefined && "Hax" in variant) {
    const hax = variant.Hax;
    const hw = new ProtoWriter();
    for (const h of hax.hashes) {
      hw.writeSubmessage(1, encodeHashFromPbOrDigest(api, h, "hax.hashes"));
    }
    w.writeSubmessage(3, hw.finish());
    return w.finish();
  }

  if (key === "Burn" && variant !== undefined && "Burn" in variant) {
    w.writeSubmessage(4, new Uint8Array(0));
    return w.finish();
  }

  throw new Error(`Unsupported LockPrimitive variant: ${key}`);
}

function encodeSpendCondition(
  api: IrisWasmApi,
  sc: sdkWasm.PbCom2SpendCondition | null | undefined
): Uint8Array {
  if (sc === null || sc === undefined || sc.primitives.length === 0) {
    throw new Error("Missing SpendCondition primitives");
  }
  const w = new ProtoWriter();
  for (const prim of sc.primitives) {
    w.writeSubmessage(1, encodeLockPrimitive(api, prim));
  }
  return w.finish();
}

function encodeMerkleProof(
  api: IrisWasmApi,
  proof: sdkWasm.PbCom2MerkleProof | null | undefined
): Uint8Array {
  if (proof === null || proof === undefined) {
    throw new Error("Missing MerkleProof");
  }
  const w = new ProtoWriter();
  w.writeSubmessage(1, encodeHashFromDigest(api, proof.root));
  for (const node of proof.path) {
    w.writeSubmessage(2, encodeHashFromDigest(api, node));
  }
  return w.finish();
}

function encodeLockMerkleProof(
  api: IrisWasmApi,
  lmp: sdkWasm.PbCom2LockMerkleProof | null | undefined
): Uint8Array {
  if (lmp === null || lmp === undefined) {
    throw new Error("Missing LockMerkleProof");
  }
  const axis = parseUnsignedDecimal(lmp.axis, "lmp.axis");
  if (axis === 0n || axis >= GOLDILOCKS_PRIME) {
    throw new Error("Invalid LockMerkleProof.axis");
  }
  const w = new ProtoWriter();
  w.writeSubmessage(1, encodeSpendCondition(api, lmp.spend_condition));
  w.writeUint64Field(2, axis, false);
  w.writeSubmessage(3, encodeMerkleProof(api, lmp.proof));
  if (lmp.lmp_version !== undefined && lmp.lmp_version !== null) {
    const ver = parseUnsignedDecimal(lmp.lmp_version, "lmp.lmp_version");
    // proto3 optional uint64: always emit tag when explicitly present (even if 0).
    w.writeUint64Field(4, ver, true);
  }
  return w.finish();
}

function encodeSchnorrPubkey(pk: sdkWasm.PbCom1SchnorrPubkey | undefined): Uint8Array {
  const pt = pk?.value;
  if (pt === undefined || pt === null) {
    throw new Error("Missing SchnorrPubkey.value");
  }
  if (pt.inf !== false) {
    throw new Error("CheetahPoint at infinity is not a valid SchnorrPubkey");
  }
  const ptWriter = new ProtoWriter();
  ptWriter.writeSubmessage(1, encodeSixBelt(pt.x, "pubkey.x"));
  ptWriter.writeSubmessage(2, encodeSixBelt(pt.y, "pubkey.y"));
  ptWriter.writeBoolField(3, pt.inf);

  // `message SchnorrPubkey { CheetahPoint value = 1; }`
  const pkWriter = new ProtoWriter();
  pkWriter.writeSubmessage(1, ptWriter.finish());
  return pkWriter.finish();
}

function encodeSchnorrSignature(sig: sdkWasm.PbCom1SchnorrSignature | undefined): Uint8Array {
  if (sig === undefined) {
    throw new Error("Missing SchnorrSignature");
  }
  const w = new ProtoWriter();
  w.writeSubmessage(1, encodeCanonicalEightBelt(sig.chal, "signature.chal"));
  w.writeSubmessage(2, encodeCanonicalEightBelt(sig.sig, "signature.sig"));
  return w.finish();
}

function encodePkhSignature(
  api: IrisWasmApi,
  pkhSig: sdkWasm.PbCom2PkhSignature | null | undefined
): Uint8Array {
  const w = new ProtoWriter();
  const entries = pkhSig?.entries ?? [];
  for (const entry of entries) {
    const ew = new ProtoWriter();
    ew.writeSubmessage(1, encodeHashFromDigest(api, entry.hash));
    ew.writeSubmessage(2, encodeSchnorrPubkey(entry.pubkey));
    ew.writeSubmessage(3, encodeSchnorrSignature(entry.signature));
    w.writeSubmessage(1, ew.finish());
  }
  return w.finish();
}

function encodeHaxPreimage(api: IrisWasmApi, preimage: sdkWasm.PbCom2HaxPreimage): Uint8Array {
  const w = new ProtoWriter();
  w.writeSubmessage(1, encodeHashFromPbOrDigest(api, preimage.hash, "hax.hash"));
  w.writeBytesField(2, encodeByteArray(preimage.value, "hax.value"), false);
  return w.finish();
}

function encodeWitness(
  api: IrisWasmApi,
  witness: sdkWasm.PbCom2Witness | null | undefined
): Uint8Array {
  if (witness === null || witness === undefined) {
    throw new Error("Missing WitnessSpend.witness");
  }
  const w = new ProtoWriter();
  w.writeSubmessage(1, encodeLockMerkleProof(api, witness.lock_merkle_proof));
  // Required submessage in nockapp-grpc-proto v2/convert.rs (always emitted).
  w.writeSubmessage(2, encodePkhSignature(api, witness.pkh_signature));
  for (const hax of witness.hax) {
    w.writeSubmessage(3, encodeHaxPreimage(api, hax));
  }
  return w.finish();
}

function encodeSource(api: IrisWasmApi, source: sdkWasm.PbCom1Source): Uint8Array {
  if (typeof source.coinbase !== "boolean") {
    throw new Error("Source.coinbase must be a boolean");
  }
  const w = new ProtoWriter();
  w.writeSubmessage(1, encodeHashFromPbOrDigest(api, source.hash, "source.hash"));
  w.writeBoolField(2, source.coinbase);
  return w.finish();
}

function encodeSeed(api: IrisWasmApi, seed: sdkWasm.PbCom2Seed): Uint8Array {
  const gift = parseUnsignedDecimal(seed.gift?.value, "seed.gift");
  if (gift >= GOLDILOCKS_PRIME) {
    throw new Error("Seed gift exceeds Goldilocks field");
  }
  const w = new ProtoWriter();
  if (seed.output_source !== undefined && seed.output_source !== null) {
    w.writeSubmessage(1, encodeSource(api, seed.output_source));
  }
  w.writeSubmessage(2, encodeHashFromDigest(api, seed.lock_root));
  // Required submessage in nockapp-grpc-proto v2/convert.rs (always emitted, 0x1a 0x00 when empty).
  w.writeSubmessage(3, encodeNoteData(seed.note_data));
  w.writeSubmessage(4, encodeUint64Wrapper(gift));
  w.writeSubmessage(5, encodeHashFromDigest(api, seed.parent_hash));
  return w.finish();
}

function encodeWitnessSpend(api: IrisWasmApi, ws: sdkWasm.PbCom2WitnessSpend): Uint8Array {
  const fee = parseUnsignedDecimal(ws.fee?.value, "spend.fee");
  if (fee >= GOLDILOCKS_PRIME) {
    throw new Error("Spend fee exceeds Goldilocks field");
  }
  const w = new ProtoWriter();
  w.writeSubmessage(1, encodeWitness(api, ws.witness));
  for (const seed of ws.seeds) {
    w.writeSubmessage(2, encodeSeed(api, seed));
  }
  w.writeSubmessage(3, encodeUint64Wrapper(fee));
  return w.finish();
}

function encodeSpendEntry(api: IrisWasmApi, entry: sdkWasm.PbCom2SpendEntry): Uint8Array {
  const kind = entry.spend?.spend_kind;
  const variantKey = assertSingleOneofKey(kind, "Spend.spend_kind");
  if (variantKey !== "Witness" || kind === undefined || !("Witness" in kind)) {
    throw new Error("Only v1 Witness spends are supported");
  }
  const spendWriter = new ProtoWriter();
  spendWriter.writeSubmessage(2, encodeWitnessSpend(api, kind.Witness));

  const entryWriter = new ProtoWriter();
  entryWriter.writeSubmessage(1, encodeName(api, entry.name));
  entryWriter.writeSubmessage(2, spendWriter.finish());
  return entryWriter.finish();
}

/**
 * Serialize a `PbCom2RawTransaction` (from `iris-wasm`'s `rawTxToProtobuf`) into canonical
 * protobuf3 wire bytes for `nockchain.common.v2.RawTransaction`.
 */
export function encodeRawTransactionProto(
  api: IrisWasmApi,
  pb: sdkWasm.PbCom2RawTransaction,
  limits?: RawTxWireLimits
): TxResult<Uint8Array> {
  const maxRawTxBytes = limits?.maxRawTxBytes ?? DEFAULT_MAX_RAW_TX_BYTES;
  const maxTxIo = limits?.maxTxIo ?? DEFAULT_MAX_TX_IO;

  if (!Number.isSafeInteger(maxRawTxBytes) || maxRawTxBytes <= 0) {
    return txErr("tx_too_large", "Invalid maxRawTxBytes limit");
  }
  if (!Number.isSafeInteger(maxTxIo) || maxTxIo <= 0) {
    return txErr("tx_too_large", "Invalid maxTxIo limit");
  }

  if (!Array.isArray(pb.spends) || pb.spends.length === 0) {
    return txErr("malformed_note", "RawTransaction must contain at least one spend entry");
  }
  if (pb.spends.length > maxTxIo) {
    return txErr("tx_too_large", `RawTransaction spends (${pb.spends.length}) exceed maxTxIo (${maxTxIo})`);
  }

  try {
    const version = parseUnsignedDecimal(pb.version?.value, "raw_tx.version");
    if (version !== 1n) {
      return txErr("malformed_note", "Only v1 RawTransaction encoding is supported");
    }

    const w = new ProtoWriter();
    w.writeSubmessage(1, encodeUint64Wrapper(version));
    w.writeSubmessage(2, encodeHashFromDigest(api, pb.id));
    for (const spendEntry of pb.spends) {
      w.writeSubmessage(3, encodeSpendEntry(api, spendEntry));
    }

    const bytes = w.finish();
    if (bytes.length > maxRawTxBytes) {
      return txErr(
        "tx_too_large",
        `Encoded RawTransaction (${bytes.length} bytes) exceeds limit (${maxRawTxBytes} bytes)`
      );
    }
    return txOk(bytes);
  } catch {
    return txErr("malformed_note", "Failed to serialize RawTransaction to canonical protobuf wire bytes");
  }
}
