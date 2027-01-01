/**
 * Pure domain molds and reducers for PR 5 (`TC-01`, `TC-02`, `TC-03`, `TC-06`, `TC-09`,
 * `SEC-03`, `SEC-07`, `SEC-10`, `SEC-12`).
 *
 * Zero Chrome APIs, zero network I/O, zero `Math.random()`, zero PII in error strings.
 */

import { base58 } from "@scure/base";
import type {
  BroadcastResult,
  QuorumNotesResult,
  SpendableNote,
  SyncSnapshot,
  TxAcceptedResult,
  WatchBalanceEntry,
} from "../kernel/transport";
import {
  EXTRA_INTEGRITY_TAMPER_CODES,
  MAX_FETCH_FIRST_NAMES,
  type LockKind,
} from "./config";
import { MAX_BASE58_DIGEST_LEN, MAX_RAW_TX_BYTES } from "./protocol";

const GOLDILOCKS_PRIME = 0xffffffff00000001n;
const UINT32_MOD = 0x1_0000_0000;

// ---------------------------------------------------------------------------
// Structural Interfaces for `nocket-web@3cad86c` Outputs
// ---------------------------------------------------------------------------

export interface NocketKernelLimitsLike {
  readonly tamperReducerErrorCodes: ReadonlySet<string>;
}

export type NocketErrorLike =
  | { readonly kind: "vane"; readonly code: string; readonly detail: string }
  | { readonly kind: "kernel_verify"; readonly code: string }
  | { readonly kind: "kernel_event_rejected"; readonly code: string; readonly isTamper?: boolean }
  | { readonly kind: "kernel_scanner"; readonly code: string }
  | { readonly kind: "kernel_wallet_rpc"; readonly code: string }
  | { readonly kind: "unrecognized_kernel_code"; readonly rawCode: string }
  | { readonly kind: string; readonly code?: string; readonly detail?: string };

export interface NocketFilterBalanceLike {
  readonly firstName: string;
  readonly status:
    | { readonly tag: "exact"; readonly balanceNicks: bigint }
    | { readonly tag: "bounded"; readonly minNicks: bigint; readonly maxNicks: bigint | null }
    | { readonly tag: "underflow"; readonly totalReceived: bigint; readonly exactSpent: bigint };
}

export interface NocketFilterStatusLike {
  readonly state: string;
  readonly tipHeight: bigint | null;
  readonly watchlist: readonly string[];
  readonly balances: readonly NocketFilterBalanceLike[];
  readonly error: NocketErrorLike | null;
}

export interface NocketClientStatusLike {
  readonly state: string;
  readonly role?: string;
  readonly checkpoint: { readonly height: bigint; readonly checkpointId: string } | null;
  readonly tip: { readonly height: bigint; readonly blockId: string } | null;
  readonly error: NocketErrorLike | null;
  readonly filterStatus: NocketFilterStatusLike | null;
}

export interface MoldedWalletNoteLike {
  readonly noteId: string;
  readonly version: number;
  readonly originPage: bigint;
  readonly nameFirst: string;
  readonly nameLast: string;
  readonly assetsNicks: bigint;
  readonly noteData: readonly { readonly key: string; readonly blobB64: string }[];
  readonly protoNoteB64: string;
}

export type WalletRpcBalanceResultLike =
  | {
      readonly ok: true;
      readonly height: bigint;
      readonly blockId: string;
      readonly agreeing: readonly number[];
      readonly pagesFetched: number;
      readonly notes: readonly MoldedWalletNoteLike[];
    }
  | { readonly ok: false; readonly error: NocketErrorLike };

export type WalletRpcBroadcastResultLike =
  | {
      readonly ok: true;
      readonly requiredK: number;
      readonly acceptedCount: number;
      readonly quorumMet: boolean;
      readonly perUpstream: readonly {
        readonly upstreamId: number;
        readonly origin: string;
        readonly ok: boolean;
        readonly reason: string | null;
        readonly operatorCode: string | null;
      }[];
    }
  | { readonly ok: false; readonly error: NocketErrorLike };

export type WalletRpcTxAcceptedResultLike =
  | { readonly ok: true; readonly accepted: boolean; readonly agreeing: readonly number[] }
  | { readonly ok: false; readonly error: NocketErrorLike };

// ---------------------------------------------------------------------------
// 1. `extractRawTxIdBase58` — Documented Jet of `nocket-core/src/wire.rs`
// ---------------------------------------------------------------------------

interface ProtoCursor {
  pos: number;
}

function readVarintU64(bytes: Uint8Array, cursor: ProtoCursor, end: number): bigint | null {
  let value = 0n;
  for (let step = 0; step < 10; step += 1) {
    if (cursor.pos >= end) {
      return null;
    }
    const byte = bytes[cursor.pos];
    if (byte === undefined) {
      return null;
    }
    cursor.pos += 1;
    // Byte 9 holds only bit 63 (values 0 or 1); anything > 1 overflows u64 (`wire.rs:245`).
    if (step === 9 && byte > 1) {
      return null;
    }
    value |= BigInt(byte & 0x7f) << BigInt(step * 7);
    if ((byte & 0x80) === 0) {
      return value;
    }
  }
  return null;
}

function readLengthDelimitedSlice(
  bytes: Uint8Array,
  cursor: ProtoCursor,
  end: number
): { readonly start: number; readonly end: number } | null {
  const rawLen = readVarintU64(bytes, cursor, end);
  if (rawLen === null || rawLen > BigInt(end - cursor.pos)) {
    return null;
  }
  const len = Number(rawLen);
  const start = cursor.pos;
  cursor.pos = start + len;
  return { start, end: start + len };
}

/**
 * Matches `validate_strict_single_varint_wrapper` (`wire.rs:1183-1204`):
 * accepts 0 occurrences (Proto3 default `0n`) or 1 occurrence of field `1` wire type `0`.
 */
function readStrictSingleVarintWrapper(
  bytes: Uint8Array,
  start: number,
  end: number
): bigint | null {
  const cursor: ProtoCursor = { pos: start };
  let seen = false;
  let value = 0n;
  while (cursor.pos < end) {
    const tag = readVarintU64(bytes, cursor, end);
    if (tag === null) {
      return null;
    }
    const fieldNum = tag >> 3n;
    const wireType = Number(tag & 0x07n);
    if (fieldNum !== 1n || wireType !== 0) {
      return null;
    }
    if (seen) {
      return null;
    }
    seen = true;
    const decoded = readVarintU64(bytes, cursor, end);
    if (decoded === null) {
      return null;
    }
    value = decoded;
  }
  return value;
}

/**
 * Matches `validate_strict_hash_wire` (`wire.rs:1206-1235`):
 * requires fields `1..=5` (`belt_1..belt_5`, wire type `2`) each exactly once, each `< GOLDILOCKS_PRIME`.
 */
function readStrictHashBelts(
  bytes: Uint8Array,
  start: number,
  end: number
): readonly [bigint, bigint, bigint, bigint, bigint] | null {
  const cursor: ProtoCursor = { pos: start };
  const belts: (bigint | null)[] = [null, null, null, null, null];
  while (cursor.pos < end) {
    const tag = readVarintU64(bytes, cursor, end);
    if (tag === null) {
      return null;
    }
    const fieldNum = tag >> 3n;
    const wireType = Number(tag & 0x07n);
    if (fieldNum < 1n || fieldNum > 5n || wireType !== 2) {
      return null;
    }
    const idx = Number(fieldNum - 1n);
    if (belts[idx] !== null) {
      return null;
    }
    const child = readLengthDelimitedSlice(bytes, cursor, end);
    if (child === null) {
      return null;
    }
    const beltVal = readStrictSingleVarintWrapper(bytes, child.start, child.end);
    if (beltVal === null || beltVal >= GOLDILOCKS_PRIME) {
      return null;
    }
    belts[idx] = beltVal;
  }
  const b0 = belts[0];
  const b1 = belts[1];
  const b2 = belts[2];
  const b3 = belts[3];
  const b4 = belts[4];
  if (
    b0 === null ||
    b0 === undefined ||
    b1 === null ||
    b1 === undefined ||
    b2 === null ||
    b2 === undefined ||
    b3 === null ||
    b3 === undefined ||
    b4 === null ||
    b4 === undefined
  ) {
    return null;
  }
  return [b0, b1, b2, b3, b4] as const;
}

/**
 * Canonical Tip5 digest encoding matching `crates/nocket-pow/src/header.rs:79-114`:
 * `atom = b0 + b1*P + b2*P^2 + b3*P^3 + b4*P^4`; `atom === 0n` -> `"1"`, else minimal
 * big-endian bytes (strictly non-zero MSB) encoded with Base58.
 */
export function beltsToCanonicalBase58(
  belts: readonly [bigint, bigint, bigint, bigint, bigint]
): string | null {
  let atom = 0n;
  let pow = 1n;
  for (let i = 0; i < 5; i += 1) {
    const b = belts[i];
    if (b === undefined || b < 0n || b >= GOLDILOCKS_PRIME) {
      return null;
    }
    atom += b * pow;
    pow *= GOLDILOCKS_PRIME;
  }
  if (atom === 0n) {
    return base58.encode(new Uint8Array([0]));
  }
  const revBytes: number[] = [];
  let x = atom;
  while (x > 0n) {
    revBytes.push(Number(x & 0xffn));
    x >>= 8n;
  }
  revBytes.reverse();
  const beBytes = new Uint8Array(revBytes);
  if (beBytes.byteLength === 0 || beBytes[0] === 0) {
    return null;
  }
  return base58.encode(beBytes);
}

/**
 * Anti-smuggling `common.v2.RawTransaction` field-2 `id` extractor (`TC-02`, `SEC-03`).
 * Documented jet of `crates/nocket-core/src/wire.rs:1242-1398` + `nocket-pow/src/header.rs:79-114`.
 * Returns canonical Base58 `txId` or `null` on any malformed/smuggled wire input.
 */
export function extractRawTxIdBase58(rawTxProtoBytes: Uint8Array): string | null {
  if (
    !(rawTxProtoBytes instanceof Uint8Array) ||
    rawTxProtoBytes.byteLength === 0 ||
    rawTxProtoBytes.byteLength > MAX_RAW_TX_BYTES
  ) {
    return null;
  }
  const end = rawTxProtoBytes.byteLength;
  const cursor: ProtoCursor = { pos: 0 };
  let versionCount = 0;
  let idCount = 0;
  let spendsCount = 0;
  let extractedBelts: readonly [bigint, bigint, bigint, bigint, bigint] | null = null;

  while (cursor.pos < end) {
    const tag = readVarintU64(rawTxProtoBytes, cursor, end);
    if (tag === null) {
      return null;
    }
    const fieldNum = tag >> 3n;
    const wireType = Number(tag & 0x07n);
    if (fieldNum === 0n) {
      return null;
    }

    if (fieldNum === 1n) {
      if (wireType !== 2) {
        return null;
      }
      versionCount += 1;
      if (versionCount > 1) {
        return null;
      }
      const child = readLengthDelimitedSlice(rawTxProtoBytes, cursor, end);
      if (child === null) {
        return null;
      }
      const ver = readStrictSingleVarintWrapper(rawTxProtoBytes, child.start, child.end);
      if (ver === null || ver > 1n) {
        return null;
      }
    } else if (fieldNum === 2n) {
      if (wireType !== 2) {
        return null;
      }
      idCount += 1;
      if (idCount > 1) {
        return null;
      }
      const child = readLengthDelimitedSlice(rawTxProtoBytes, cursor, end);
      if (child === null) {
        return null;
      }
      const belts = readStrictHashBelts(rawTxProtoBytes, child.start, child.end);
      if (belts === null) {
        return null;
      }
      extractedBelts = belts;
    } else if (fieldNum === 3n) {
      if (wireType !== 2) {
        return null;
      }
      const child = readLengthDelimitedSlice(rawTxProtoBytes, cursor, end);
      if (child === null) {
        return null;
      }
      spendsCount += 1;
      if (spendsCount > 4_096) {
        return null;
      }
    } else if (wireType === 0) {
      if (readVarintU64(rawTxProtoBytes, cursor, end) === null) {
        return null;
      }
    } else if (wireType === 1) {
      if (cursor.pos + 8 > end) {
        return null;
      }
      cursor.pos += 8;
    } else if (wireType === 5) {
      if (cursor.pos + 4 > end) {
        return null;
      }
      cursor.pos += 4;
    } else if (wireType === 2) {
      if (readLengthDelimitedSlice(rawTxProtoBytes, cursor, end) === null) {
        return null;
      }
    } else {
      // Reject deprecated/invalid wire types 3, 4, 6, 7 (`SEC-03`).
      return null;
    }
  }

  if (versionCount !== 1 || idCount !== 1 || spendsCount < 1 || extractedBelts === null) {
    return null;
  }
  return beltsToCanonicalBase58(extractedBelts);
}

// ---------------------------------------------------------------------------
// 2. Error Extraction, Tamper Classification & SyncSnapshot Mapping
// ---------------------------------------------------------------------------

export function createIdleSyncSnapshot(): SyncSnapshot {
  return Object.freeze({
    state: "idle",
    tipHeight: null,
    tipBlockId: null,
    checkpointHeight: null,
    checkpointId: null,
    filterTipHeight: null,
    watchBalancesByFirstName: new Map<string, WatchBalanceEntry>(),
    error: null,
  });
}

/**
 * Exhaustive `nocket-web` error noun extractor (`SEC-07`). Never emits undefined code/detail.
 */
export function extractNocketError(err: NocketErrorLike): {
  readonly code: string;
  readonly detail: string;
} {
  switch (err.kind) {
    case "vane": {
      const code = typeof err.code === "string" && err.code.length > 0 ? err.code : "vane_error";
      const detail = typeof err.detail === "string" && err.detail.length > 0 ? err.detail : code;
      return { code, detail };
    }
    case "kernel_verify":
    case "kernel_event_rejected":
    case "kernel_scanner":
    case "kernel_wallet_rpc": {
      const code = typeof err.code === "string" && err.code.length > 0 ? err.code : err.kind;
      return { code, detail: code };
    }
    case "unrecognized_kernel_code":
      return { code: "unrecognized_kernel_code", detail: "unrecognized_kernel_code" };
    default:
      return { code: "unknown_error", detail: "unknown_error" };
  }
}

/**
 * Single-owner tamper classifier composing `limits.tamperReducerErrorCodes`,
 * `EXTRA_INTEGRITY_TAMPER_CODES`, and typed `err.kind` checks (`TC-01`, `SEC-07`, `SEC-12`).
 */
export function isTamperNocketError(
  err: NocketErrorLike,
  limits: NocketKernelLimitsLike
): boolean {
  if (err.kind === "unrecognized_kernel_code" || err.kind === "kernel_verify") {
    return true;
  }
  if (err.kind === "kernel_event_rejected") {
    if ("isTamper" in err && err.isTamper === true) {
      return true;
    }
    return typeof err.code === "string" && limits.tamperReducerErrorCodes.has(err.code);
  }
  if (
    err.kind !== "vane" &&
    err.kind !== "kernel_scanner" &&
    err.kind !== "kernel_wallet_rpc"
  ) {
    return true;
  }
  const code = typeof err.code === "string" ? err.code : "";
  if (code === "divergence") {
    return false;
  }
  return limits.tamperReducerErrorCodes.has(code) || EXTRA_INTEGRITY_TAMPER_CODES.has(code);
}

/**
 * Total mold mapping `nocket-web` `ClientStatus` -> locked `SyncSnapshot` (`SEC-07`).
 * Guarantees `WatchBalanceEntry` shapes satisfy `moldWatchBalanceEntry` in `src/kernel/utxo.ts`
 * (zero extra `minNicks`/`maxNicks` properties on `"exact"` or `"underflow"`).
 */
export function mapClientStatusToSyncSnapshot(
  status: NocketClientStatusLike,
  limits: NocketKernelLimitsLike
): SyncSnapshot {
  const watchMap = new Map<string, WatchBalanceEntry>();
  let balanceIntegrityErrorCode: string | null = null;

  if (status.filterStatus !== null) {
    for (const entry of status.filterStatus.balances) {
      if (watchMap.has(entry.firstName)) {
        balanceIntegrityErrorCode = "duplicate_watch_balance";
        break;
      }
      if (entry.status.tag === "exact") {
        watchMap.set(
          entry.firstName,
          Object.freeze({
            status: "exact" as const,
            balanceNicks: entry.status.balanceNicks,
          })
        );
      } else if (entry.status.tag === "bounded") {
        watchMap.set(
          entry.firstName,
          Object.freeze({
            status: "bounded" as const,
            balanceNicks: entry.status.minNicks,
            minNicks: entry.status.minNicks,
            maxNicks: entry.status.maxNicks,
          })
        );
      } else if (entry.status.tag === "underflow") {
        watchMap.set(
          entry.firstName,
          Object.freeze({
            status: "underflow" as const,
            balanceNicks: 0n,
          })
        );
      } else {
        balanceIntegrityErrorCode = "invalid_watch_balance_tag";
        break;
      }
    }
  }

  const tipHeight = status.tip !== null ? status.tip.height : null;
  const tipBlockId = status.tip !== null ? status.tip.blockId : null;
  const checkpointHeight = status.checkpoint !== null ? status.checkpoint.height : null;
  const checkpointId = status.checkpoint !== null ? status.checkpoint.checkpointId : null;
  const filterTipHeight = status.filterStatus !== null ? status.filterStatus.tipHeight : null;

  if (balanceIntegrityErrorCode !== null) {
    return Object.freeze({
      state: "tamper_detected",
      tipHeight,
      tipBlockId,
      checkpointHeight,
      checkpointId,
      filterTipHeight,
      watchBalancesByFirstName: new Map<string, WatchBalanceEntry>(),
      error: Object.freeze({
        code: balanceIntegrityErrorCode,
        detail: balanceIntegrityErrorCode,
        isTamper: true,
      }),
    });
  }

  const topErr = status.error;
  const filterErr = status.filterStatus !== null ? status.filterStatus.error : null;

  // 1. Tamper precedence (fail-closed)
  if (status.state === "tamper_detected" || (topErr !== null && isTamperNocketError(topErr, limits))) {
    const extracted =
      topErr !== null
        ? extractNocketError(topErr)
        : { code: "tamper_detected", detail: "tamper_detected" };
    return Object.freeze({
      state: "tamper_detected",
      tipHeight,
      tipBlockId,
      checkpointHeight,
      checkpointId,
      filterTipHeight,
      watchBalancesByFirstName: watchMap,
      error: Object.freeze({ code: extracted.code, detail: extracted.detail, isTamper: true }),
    });
  }
  if (filterErr !== null && isTamperNocketError(filterErr, limits)) {
    const extracted = extractNocketError(filterErr);
    return Object.freeze({
      state: "tamper_detected",
      tipHeight,
      tipBlockId,
      checkpointHeight,
      checkpointId,
      filterTipHeight,
      watchBalancesByFirstName: watchMap,
      error: Object.freeze({ code: extracted.code, detail: extracted.detail, isTamper: true }),
    });
  }

  // 2. Top-level non-tamper error
  if (status.state === "error" || topErr !== null) {
    const extracted =
      topErr !== null ? extractNocketError(topErr) : { code: "verifier_error", detail: "verifier_error" };
    return Object.freeze({
      state: "error",
      tipHeight,
      tipBlockId,
      checkpointHeight,
      checkpointId,
      filterTipHeight,
      watchBalancesByFirstName: watchMap,
      error: Object.freeze({ code: extracted.code, detail: extracted.detail, isTamper: false }),
    });
  }

  // 3. Filter non-tamper error (preserves `"divergence"` verbatim for `crossCheckWatchLedger`)
  if (
    status.filterStatus !== null &&
    (status.filterStatus.state === "error" || filterErr !== null)
  ) {
    const extracted =
      filterErr !== null
        ? extractNocketError(filterErr)
        : { code: "filter_error", detail: "filter_error" };
    return Object.freeze({
      state: "error",
      tipHeight,
      tipBlockId,
      checkpointHeight,
      checkpointId,
      filterTipHeight,
      watchBalancesByFirstName: watchMap,
      error: Object.freeze({ code: extracted.code, detail: extracted.detail, isTamper: false }),
    });
  }

  // 4. Syncing / scanning
  if (
    status.state === "syncing" ||
    (status.filterStatus !== null && status.filterStatus.state === "scanning")
  ) {
    return Object.freeze({
      state: "syncing",
      tipHeight,
      tipBlockId,
      checkpointHeight,
      checkpointId,
      filterTipHeight,
      watchBalancesByFirstName: watchMap,
      error: null,
    });
  }

  // 5. Verified
  if (status.state === "verified") {
    return Object.freeze({
      state: "verified",
      tipHeight,
      tipBlockId,
      checkpointHeight,
      checkpointId,
      filterTipHeight,
      watchBalancesByFirstName: watchMap,
      error: null,
    });
  }

  // 6. Idle / paused (fail closed on any unrecognized verifier state)
  if (status.state === "idle" || status.state === "paused") {
    return Object.freeze({
      state: "idle",
      tipHeight,
      tipBlockId,
      checkpointHeight,
      checkpointId,
      filterTipHeight,
      watchBalancesByFirstName: watchMap,
      error: null,
    });
  }

  return Object.freeze({
    state: "tamper_detected",
    tipHeight,
    tipBlockId,
    checkpointHeight,
    checkpointId,
    filterTipHeight,
    watchBalancesByFirstName: new Map<string, WatchBalanceEntry>(),
    error: Object.freeze({
      code: "unknown_verifier_state",
      detail: "unknown_verifier_state",
      isTamper: true,
    }),
  });
}

// ---------------------------------------------------------------------------
// 3. Closed Wallet-RPC Domain Molds & Batch Snapshot Pin Reducer (`TC-03`, `TC-06`, `TC-09`)
// ---------------------------------------------------------------------------

type QuorumErrorCode = Extract<QuorumNotesResult, { readonly ok: false }>["code"];
type TxAcceptedErrorCode = Extract<TxAcceptedResult, { readonly ok: false }>["code"];

export const QUORUM_RESULT_CODE_MAP: Readonly<Record<string, QuorumErrorCode>> = Object.freeze({
  // Non-retryable adversarial / protocol-integrity faults -> `"divergence"`
  divergence: "divergence",
  expected_first_name_mismatch: "divergence",
  cursor_progress_violation: "divergence",
  // Transient tip movement -> `"height_skew"`
  height_skew: "height_skew",
  // Quorum insufficiency / propagation -> `"quorum_not_met"`
  quorum_not_met: "quorum_not_met",
  incomparable_pagination: "quorum_not_met",
  snapshot_cursor_mismatch: "quorum_not_met",
  propagation_skew: "quorum_not_met",
  // Enumerated nocket-wasm `wallet_rpc_error_codes` + `packs.js` / `wallet_rpc.js` vane errors -> `"network_error"`
  timeout: "network_error",
  aborted: "network_error",
  network_error: "network_error",
  http_status: "network_error",
  redirect_forbidden: "network_error",
  invalid_content_type: "network_error",
  unsupported_grpc_encoding: "network_error",
  grpc_status_error: "network_error",
  response_too_large: "network_error",
  too_many_balance_pages: "network_error",
  too_many_balance_notes: "network_error",
  height_skew_too_large: "network_error",
  invalid_base58_digest: "network_error",
  invalid_base58_hash: "network_error",
  invalid_base58_pubkey: "network_error",
  unsupported_legacy_pubkey: "network_error",
  page_limit_too_large: "network_error",
  invalid_page_limit: "network_error",
  invalid_rpc_request: "network_error",
  invalid_wallet_rpc_config: "network_error",
  insufficient_decoy_pool: "network_error",
  invalid_session_salt: "network_error",
  invalid_crypto: "network_error",
  invalid_random_bound: "network_error",
  invalid_wasm_module: "network_error",
  disallowed_rpc_path: "network_error",
  invalid_mirror_origin: "network_error",
  invalid_timeout: "network_error",
  invalid_wasm_json: "network_error",
  zero_quorum: "network_error",
  empty_upstreams: "network_error",
  quorum_exceeds_upstreams: "network_error",
  too_many_upstreams: "network_error",
  duplicate_upstream: "network_error",
  invalid_upstream_id: "network_error",
  duplicate_upstream_reply: "network_error",
  round_already_finalized: "network_error",
  round_incomplete: "network_error",
  no_more_pages: "network_error",
  page_not_finalized: "network_error",
  invalid_quorum_input: "network_error",
  grpc_web_frame_too_large: "network_error",
  grpc_web_malformed_frame: "network_error",
  grpc_web_unsupported_compression: "network_error",
  grpc_web_missing_status: "network_error",
  grpc_web_error_status: "network_error",
  rpc_payload_too_large: "network_error",
  wire_decode: "network_error",
  missing_field: "network_error",
  invalid_field: "network_error",
  field_too_large: "network_error",
  invalid_enum_value: "network_error",
  belt_out_of_field: "network_error",
  non_canonical_bignum: "network_error",
  inconsistent_field: "network_error",
  duplicate_entry: "network_error",
  too_many_entries: "network_error",
});

export const TX_ACCEPTED_CODE_MAP: Readonly<Record<string, TxAcceptedErrorCode>> = Object.freeze({
  divergence: "divergence",
  quorum_not_met: "quorum_not_met",
  propagation_skew: "quorum_not_met",
  timeout: "network_error",
  aborted: "network_error",
  network_error: "network_error",
  http_status: "network_error",
  redirect_forbidden: "network_error",
  invalid_content_type: "network_error",
  unsupported_grpc_encoding: "network_error",
  grpc_status_error: "network_error",
  response_too_large: "network_error",
  invalid_base58_digest: "network_error",
  invalid_base58_hash: "network_error",
  invalid_base58_pubkey: "network_error",
  invalid_rpc_request: "network_error",
  invalid_wallet_rpc_config: "network_error",
  invalid_session_salt: "network_error",
  invalid_crypto: "network_error",
  invalid_random_bound: "network_error",
  invalid_wasm_module: "network_error",
  disallowed_rpc_path: "network_error",
  invalid_mirror_origin: "network_error",
  invalid_timeout: "network_error",
  invalid_wasm_json: "network_error",
  zero_quorum: "network_error",
  empty_upstreams: "network_error",
  quorum_exceeds_upstreams: "network_error",
  too_many_upstreams: "network_error",
  duplicate_upstream: "network_error",
  invalid_upstream_id: "network_error",
  duplicate_upstream_reply: "network_error",
  round_already_finalized: "network_error",
  round_incomplete: "network_error",
  invalid_quorum_input: "network_error",
  grpc_web_frame_too_large: "network_error",
  grpc_web_malformed_frame: "network_error",
  grpc_web_unsupported_compression: "network_error",
  grpc_web_missing_status: "network_error",
  grpc_web_error_status: "network_error",
  rpc_payload_too_large: "network_error",
  wire_decode: "network_error",
  missing_field: "network_error",
  invalid_field: "network_error",
  field_too_large: "network_error",
  invalid_enum_value: "network_error",
  belt_out_of_field: "network_error",
  non_canonical_bignum: "network_error",
  inconsistent_field: "network_error",
  duplicate_entry: "network_error",
  too_many_entries: "network_error",
});

/**
 * Closed exhaustive mold from `wallet_rpc.js` error -> `QuorumNotesResult` (`TC-06`, `TC-09`).
 * Unrecognized or unmapped codes fail closed as non-retryable `"divergence"`.
 */
export function mapWalletRpcErrorToQuorumResult(
  err: NocketErrorLike
): Extract<QuorumNotesResult, { readonly ok: false }> {
  if (err.kind === "unrecognized_kernel_code") {
    return Object.freeze({ ok: false, code: "divergence", detail: "unrecognized_vane_error" });
  }
  const { code } = extractNocketError(err);
  if (Object.prototype.hasOwnProperty.call(QUORUM_RESULT_CODE_MAP, code)) {
    const mapped = QUORUM_RESULT_CODE_MAP[code];
    if (mapped !== undefined) {
      return Object.freeze({ ok: false, code: mapped, detail: code });
    }
  }
  return Object.freeze({ ok: false, code: "divergence", detail: "unrecognized_vane_error" });
}

/**
 * Closed exhaustive mold from `wallet_rpc.js` error -> `TxAcceptedResult` (`TC-06`, `TC-09`).
 */
export function mapWalletRpcErrorToTxAcceptedResult(
  err: NocketErrorLike
): Extract<TxAcceptedResult, { readonly ok: false }> {
  if (err.kind === "unrecognized_kernel_code") {
    return Object.freeze({ ok: false, code: "divergence", detail: "unrecognized_vane_error" });
  }
  const { code } = extractNocketError(err);
  if (Object.prototype.hasOwnProperty.call(TX_ACCEPTED_CODE_MAP, code)) {
    const mapped = TX_ACCEPTED_CODE_MAP[code];
    if (mapped !== undefined) {
      return Object.freeze({ ok: false, code: mapped, detail: code });
    }
  }
  return Object.freeze({ ok: false, code: "divergence", detail: "unrecognized_vane_error" });
}

export type PrepareFirstNamesResult =
  | { readonly ok: true; readonly firstNames: readonly string[] }
  | { readonly ok: false; readonly result: Extract<QuorumNotesResult, { readonly ok: false }> };

/**
 * Validate `firstNames` strictly (no silent trimming, no duplicates, bounded) and enforce
 * complete `lockKind` coverage before touching the network (`TC-03`, `SEC-10`).
 */
export function validateAndPrepareFetchFirstNames(
  firstNames: readonly string[],
  lockKindByFirstName: ReadonlyMap<string, LockKind>
): PrepareFirstNamesResult {
  if (!Array.isArray(firstNames) || firstNames.length === 0 || firstNames.length > MAX_FETCH_FIRST_NAMES) {
    return {
      ok: false,
      result: Object.freeze({
        ok: false,
        code: "network_error",
        detail: "invalid_first_names_length",
      }),
    };
  }
  const seen = new Set<string>();
  const validated: string[] = [];
  for (const fn of firstNames) {
    if (
      typeof fn !== "string" ||
      fn.length === 0 ||
      fn.length > MAX_BASE58_DIGEST_LEN ||
      fn.trim() !== fn
    ) {
      return {
        ok: false,
        result: Object.freeze({
          ok: false,
          code: "network_error",
          detail: "invalid_first_name_input",
        }),
      };
    }
    if (seen.has(fn)) {
      return {
        ok: false,
        result: Object.freeze({
          ok: false,
          code: "network_error",
          detail: "duplicate_first_name_input",
        }),
      };
    }
    if (!lockKindByFirstName.has(fn)) {
      return {
        ok: false,
        result: Object.freeze({
          ok: false,
          code: "network_error",
          detail: "unclassified_lock_kind",
        }),
      };
    }
    seen.add(fn);
    validated.push(fn);
  }
  return { ok: true, firstNames: Object.freeze(validated) };
}

/**
 * Unbiased CSPRNG Fisher-Yates shuffle (zero `Math.random()`, `SEC-10`).
 */
export function shuffleWithCrypto<T>(
  items: readonly T[],
  cryptoImpl: Pick<Crypto, "getRandomValues"> = globalThis.crypto
): T[] {
  const copy = [...items];
  if (copy.length <= 1) {
    return copy;
  }
  const buf = new Uint32Array(1);
  for (let i = copy.length - 1; i >= 1; i -= 1) {
    const bound = i + 1;
    const threshold = UINT32_MOD - (UINT32_MOD % bound);
    let j = 0;
    for (;;) {
      cryptoImpl.getRandomValues(buf);
      const raw = buf[0];
      if (raw === undefined) {
        throw new Error("crypto_buffer_empty");
      }
      if (raw < threshold) {
        j = raw % bound;
        break;
      }
    }
    const tmp = copy[i];
    const swap = copy[j];
    if (tmp !== undefined && swap !== undefined) {
      copy[i] = swap;
      copy[j] = tmp;
    }
  }
  return copy;
}

/**
 * Total mold over `wallet_rpc.js` notes for one `firstName` -> `SpendableNote[]` (`TC-03`, `SEC-10`).
 */
export function moldWalletNotesForFirstName(
  rawNotes: readonly MoldedWalletNoteLike[],
  expectedFirstName: string,
  lockKind: LockKind
):
  | { readonly ok: true; readonly notes: readonly SpendableNote[] }
  | { readonly ok: false; readonly result: Extract<QuorumNotesResult, { readonly ok: false }> } {
  const seenIds = new Set<string>();
  const out: SpendableNote[] = [];
  for (const raw of rawNotes) {
    if (raw.version !== 1) {
      return {
        ok: false,
        result: Object.freeze({
          ok: false,
          code: "network_error",
          detail: "unsupported_note_version",
        }),
      };
    }
    if (raw.nameFirst !== expectedFirstName) {
      return {
        ok: false,
        result: Object.freeze({
          ok: false,
          code: "divergence",
          detail: "expected_first_name_mismatch",
        }),
      };
    }
    if (raw.noteId !== `${raw.nameFirst}:${raw.nameLast}` || seenIds.has(raw.noteId)) {
      return {
        ok: false,
        result: Object.freeze({
          ok: false,
          code: "divergence",
          detail: "malformed_or_duplicate_note_id",
        }),
      };
    }
    seenIds.add(raw.noteId);
    out.push(
      Object.freeze({
        noteId: raw.noteId,
        version: 1 as const,
        originPage: raw.originPage,
        nameFirst: raw.nameFirst,
        nameLast: raw.nameLast,
        assetsNicks: raw.assetsNicks,
        noteData: Object.freeze(
          raw.noteData.map((d) => Object.freeze({ key: d.key, blobB64: d.blobB64 }))
        ),
        protoNoteB64: raw.protoNoteB64,
        lockKind,
      })
    );
  }
  return { ok: true, notes: Object.freeze(out) };
}

export interface PerFirstNameHydratedResult {
  readonly firstName: string;
  readonly height: bigint;
  readonly blockId: string;
  readonly notes: readonly SpendableNote[];
}

export type AtomicBatchSnapshotOutcome =
  | { readonly kind: "ok"; readonly result: Extract<QuorumNotesResult, { readonly ok: true }> }
  | { readonly kind: "divergence"; readonly result: Extract<QuorumNotesResult, { readonly ok: false }> }
  | { readonly kind: "height_skew"; readonly result: Extract<QuorumNotesResult, { readonly ok: false }> };

/**
 * Pure cross-`firstName` atomic snapshot pin reducer (`TC-03`).
 * - Same `height`, different `blockId` -> immediate `"divergence"` (never retry)
 * - Differing `height` -> `"height_skew"` (caller may retry bounded batch)
 * - Identical `(height, blockId)` across all `firstNames` -> frozen `QuorumNotesResult`
 */
export function reduceAtomicBatchSnapshot(
  perFirstName: readonly PerFirstNameHydratedResult[]
): AtomicBatchSnapshotOutcome {
  const first = perFirstName[0];
  if (first === undefined) {
    return {
      kind: "divergence",
      result: Object.freeze({
        ok: false,
        code: "divergence",
        detail: "empty_batch_snapshot",
      }),
    };
  }
  const pinnedHeight = first.height;
  const pinnedBlockId = first.blockId;
  const notesMap = new Map<string, readonly SpendableNote[]>();

  for (const item of perFirstName) {
    if (item.height === pinnedHeight && item.blockId !== pinnedBlockId) {
      return {
        kind: "divergence",
        result: Object.freeze({
          ok: false,
          code: "divergence",
          detail: "batch_snapshot_block_id_conflict",
        }),
      };
    }
    if (item.height !== pinnedHeight) {
      return {
        kind: "height_skew",
        result: Object.freeze({
          ok: false,
          code: "height_skew",
          detail: "batch_snapshot_height_skew",
        }),
      };
    }
    notesMap.set(item.firstName, item.notes);
  }

  return {
    kind: "ok",
    result: Object.freeze({
      ok: true,
      height: pinnedHeight,
      blockId: pinnedBlockId,
      notesByFirstName: notesMap,
    }),
  };
}

/**
 * Pure mold from `wallet_rpc.js` `broadcastTransaction` result -> locked `BroadcastResult` (`TC-03`).
 */
export function mapBroadcastToResult(
  rawRes: WalletRpcBroadcastResultLike,
  rpcOrigins: readonly string[],
  requiredK: number
): BroadcastResult {
  if (!rawRes.ok) {
    const { code } = extractNocketError(rawRes.error);
    return Object.freeze({
      acceptedCount: 0,
      requiredK,
      perUpstream: Object.freeze(
        rpcOrigins.map((origin) => Object.freeze({ origin, ok: false as const, error: code }))
      ),
    });
  }
  return Object.freeze({
    acceptedCount: rawRes.acceptedCount,
    requiredK: rawRes.requiredK,
    perUpstream: Object.freeze(
      rawRes.perUpstream.map((item) => {
        if (item.ok) {
          return Object.freeze({ origin: item.origin, ok: true as const });
        }
        const errorText =
          item.reason === "operator_error" && item.operatorCode !== null
            ? `${item.reason}:${item.operatorCode}`
            : (item.reason ?? "transport");
        return Object.freeze({ origin: item.origin, ok: false as const, error: errorText });
      })
    ),
  });
}

/**
 * Pure mold from `wallet_rpc.js` `checkTransactionAccepted` result -> locked `TxAcceptedResult`.
 */
export function mapTxAcceptedToResult(rawRes: WalletRpcTxAcceptedResultLike): TxAcceptedResult {
  if (!rawRes.ok) {
    return mapWalletRpcErrorToTxAcceptedResult(rawRes.error);
  }
  return Object.freeze({ ok: true, accepted: rawRes.accepted });
}
