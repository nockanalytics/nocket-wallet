/**
 * Closed JSON-safe Chrome MV3 wire protocol between Background Service Worker and
 * Offscreen Document (`SEC-09`, `TC-10`).
 *
 * Chrome `runtime.sendMessage` uses JSON serialization (not structured clone), so all
 * `bigint`, `Uint8Array`, and `ReadonlyMap` nouns cross the wire as canonical strings /
 * entry tuples and are strictly molded on both sides with exact-own-key checks and
 * explicit bounds imported from `./config`.
 */

import { base64 } from "@scure/base";
import type { DecoyCount } from "../kernel/settings";
import type {
  BroadcastResult,
  QuorumNotesResult,
  SpendableNote,
  SyncSnapshot,
  TxAcceptedResult,
  WatchBalanceEntry,
} from "../kernel/transport";
import {
  MAX_FETCH_FIRST_NAMES,
  MAX_POLL_INTERVAL_MS,
  MAX_RPC_UPSTREAMS,
  MIN_POLL_INTERVAL_MS,
  type LockKind,
} from "./config";

export const OFFSCREEN_CHANNEL_TAG = "nocket_wallet_offscreen_v1" as const;

export const MAX_ORIGIN_LEN = 256;
export const MAX_BASE58_DIGEST_LEN = 55;
export const MAX_WATCHLIST_ENTRIES = 4_096;
export const MAX_ERROR_CODE_LEN = 128;
export const MAX_ERROR_DETAIL_LEN = 512;
export const MAX_RAW_TX_BYTES = 1_048_576;
export const MAX_CHECKPOINT_BYTES = 524_553;
export const MAX_PROTO_NOTE_BYTES = 1_048_576;
export const MAX_NOTE_DATA_BLOB_BYTES = 1_048_576;
export const MAX_NOTE_DATA_ENTRIES = 256;
export const MAX_NOTE_DATA_KEY_LEN = 256;
export const MAX_TOTAL_QUORUM_NOTES = 20_000;
export const SESSION_SALT_BYTES = 32;

const MAX_U64 = 18_446_744_073_709_551_615n;
const MAX_U128 = (1n << 128n) - 1n;
const MAX_U128_DEC_LEN = 39;

export class ProtocolMoldError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ProtocolMoldError";
    this.code = code;
  }
}

export class RpcTimeoutError extends Error {
  constructor(message = "rpc_timeout") {
    super(message);
    this.name = "RpcTimeoutError";
  }
}

export function withRpcTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutMessage = "rpc_timeout"
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = globalThis.setTimeout(() => {
      reject(new RpcTimeoutError(timeoutMessage));
    }, timeoutMs);
    promise.then(
      (val) => {
        globalThis.clearTimeout(timer);
        resolve(val);
      },
      (err: unknown) => {
        globalThis.clearTimeout(timer);
        reject(err);
      }
    );
  });
}

export type BroadcastIndeterminateReason =
  | "indeterminate_timeout"
  | "indeterminate_disconnect"
  | "indeterminate_upstream"
  | "indeterminate_malformed_response";

/**
 * Dedicated typed error thrown when a transaction broadcast may have reached one or more
 * upstreams and its delivery outcome is uncertain (`TC-03`, `SEC-01`, `SEC-02`).
 * Causes `executeSend()` to keep reserved UTXOs `in_flight` (`broadcast_uncertain`).
 */
export class BroadcastIndeterminateError extends Error {
  readonly reason: BroadcastIndeterminateReason;

  constructor(reason: BroadcastIndeterminateReason, message: string = reason) {
    super(message);
    this.name = "BroadcastIndeterminateError";
    this.reason = reason;
  }
}

export interface SerializedTransportConfig {
  readonly networkId: "mainnet";
  readonly mirrorOrigin: string;
  readonly rpcOrigins: readonly string[];
  readonly requiredK: number;
  readonly decoyCount: DecoyCount;
  readonly expectedFirstHeight: string | null;
  readonly checkpointB64: string | null;
  readonly pollMs: number;
  readonly sessionSaltB64: string;
  readonly lockKinds: readonly (readonly [string, LockKind])[];
  readonly watchlist: readonly string[];
}

export type SerializedWatchBalanceEntry =
  | { readonly status: "exact"; readonly balanceNicks: string }
  | {
      readonly status: "bounded";
      readonly balanceNicks: string;
      readonly minNicks: string;
      readonly maxNicks: string | null;
    }
  | { readonly status: "underflow"; readonly balanceNicks: string };

export interface SerializedSyncSnapshot {
  readonly state: SyncSnapshot["state"];
  readonly tipHeight: string | null;
  readonly tipBlockId: string | null;
  readonly checkpointHeight: string | null;
  readonly checkpointId: string | null;
  readonly filterTipHeight: string | null;
  readonly watchBalancesByFirstName: readonly (readonly [string, SerializedWatchBalanceEntry])[];
  readonly error: {
    readonly code: string;
    readonly detail: string;
    readonly isTamper: boolean;
  } | null;
}

export interface SerializedSpendableNote {
  readonly noteId: string;
  readonly version: 1;
  readonly originPage: string;
  readonly nameFirst: string;
  readonly nameLast: string;
  readonly assetsNicks: string;
  readonly noteData: readonly { readonly key: string; readonly blobB64: string }[];
  readonly protoNoteB64: string;
  readonly lockKind: LockKind;
}

export type SerializedQuorumNotesResult =
  | {
      readonly ok: true;
      readonly height: string;
      readonly blockId: string;
      readonly notesByFirstName: readonly (readonly [string, readonly SerializedSpendableNote[]])[];
    }
  | {
      readonly ok: false;
      readonly code: "divergence" | "height_skew" | "quorum_not_met" | "network_error";
      readonly detail: string;
    };

export type OffscreenRequest =
  | {
      readonly channel: typeof OFFSCREEN_CHANNEL_TAG;
      readonly type: "configure";
      readonly config: SerializedTransportConfig;
    }
  | { readonly channel: typeof OFFSCREEN_CHANNEL_TAG; readonly type: "get_snapshot" }
  | { readonly channel: typeof OFFSCREEN_CHANNEL_TAG; readonly type: "sync_now" }
  | {
      readonly channel: typeof OFFSCREEN_CHANNEL_TAG;
      readonly type: "set_watchlist";
      readonly firstNames: readonly string[];
    }
  | {
      readonly channel: typeof OFFSCREEN_CHANNEL_TAG;
      readonly type: "set_lock_kinds";
      readonly lockKinds: readonly (readonly [string, LockKind])[];
    }
  | {
      readonly channel: typeof OFFSCREEN_CHANNEL_TAG;
      readonly type: "fetch_quorum_notes";
      readonly firstNames: readonly string[];
    }
  | {
      readonly channel: typeof OFFSCREEN_CHANNEL_TAG;
      readonly type: "broadcast_tx";
      readonly rawTxProtoB64: string;
    }
  | {
      readonly channel: typeof OFFSCREEN_CHANNEL_TAG;
      readonly type: "check_tx_accepted";
      readonly txId: string;
    }
  | { readonly channel: typeof OFFSCREEN_CHANNEL_TAG; readonly type: "reset_local_state" };

export interface OffscreenErrorPayload {
  readonly code: string;
  readonly detail: string;
}

export type OffscreenSnapshotResponse =
  | { readonly ok: true; readonly snapshot: SerializedSyncSnapshot }
  | { readonly ok: false; readonly error: OffscreenErrorPayload };

export type OffscreenAckResponse =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: OffscreenErrorPayload };

export type OffscreenQuorumNotesResponse =
  | { readonly ok: true; readonly result: SerializedQuorumNotesResult }
  | { readonly ok: false; readonly error: OffscreenErrorPayload };

export type OffscreenBroadcastResponse =
  | { readonly ok: true; readonly result: BroadcastResult }
  | { readonly ok: false; readonly error: OffscreenErrorPayload };

export type OffscreenTxAcceptedResponse =
  | { readonly ok: true; readonly result: TxAcceptedResult }
  | { readonly ok: false; readonly error: OffscreenErrorPayload };

export type OffscreenResponse =
  | OffscreenSnapshotResponse
  | OffscreenAckResponse
  | OffscreenQuorumNotesResponse
  | OffscreenBroadcastResponse
  | OffscreenTxAcceptedResponse;

export interface OffscreenSyncSnapshotEvent {
  readonly channel: typeof OFFSCREEN_CHANNEL_TAG;
  readonly type: "sync_snapshot";
  readonly snapshot: SerializedSyncSnapshot;
}

const VALID_SYNC_STATES = new Set<string>([
  "idle",
  "syncing",
  "verified",
  "error",
  "tamper_detected",
]);
const VALID_DECOY_COUNTS = new Set<number>([0, 4, 8]);
const VALID_QUORUM_ERROR_CODES = new Set<string>([
  "divergence",
  "height_skew",
  "quorum_not_met",
  "network_error",
]);
const VALID_TX_ACCEPTED_ERROR_CODES = new Set<string>([
  "divergence",
  "quorum_not_met",
  "network_error",
]);

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function hasChannelTag(raw: unknown, channelTag: string): boolean {
  return isPlainObject(raw) && raw["channel"] === channelTag;
}

export function serializeLockKinds(
  lockKinds: ReadonlyMap<string, LockKind>
): readonly (readonly [string, LockKind])[] {
  return Object.freeze(
    [...lockKinds.entries()].map(([fn, kind]) => Object.freeze([fn, kind] as const))
  );
}

export function assertExactOwnKeys(
  raw: unknown,
  expectedKeys: readonly string[],
  label: string
): Record<string, unknown> {
  if (!isPlainObject(raw)) {
    throw new ProtocolMoldError("invalid_protocol_message", `${label} must be a plain object`);
  }
  const keys = Object.keys(raw);
  if (keys.length !== expectedKeys.length) {
    throw new ProtocolMoldError("invalid_protocol_message", `${label} has unexpected key count`);
  }
  for (const key of expectedKeys) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) {
      throw new ProtocolMoldError("invalid_protocol_message", `${label} missing required key`);
    }
  }
  return raw;
}

export function parseBoundedString(raw: unknown, minLen: number, maxLen: number, label: string): string {
  if (typeof raw !== "string" || raw.length < minLen || raw.length > maxLen) {
    throw new ProtocolMoldError("invalid_protocol_message", `${label} string out of bounds`);
  }
  return raw;
}

export function parseUntrimmedBoundedDigestString(raw: unknown, label: string): string {
  const s = parseBoundedString(raw, 1, MAX_BASE58_DIGEST_LEN, label);
  if (s.trim() !== s) {
    throw new ProtocolMoldError("invalid_protocol_message", `${label} must not contain whitespace`);
  }
  return s;
}

/**
 * Strict canonical RFC 4648 standard Base64 encoder.
 */
export function encodeStrictBase64(bytes: Uint8Array): string {
  return base64.encode(bytes);
}

/**
 * Strict canonical RFC 4648 standard Base64 decoder (`SEC-09`).
 * Rejects non-standard alphabet, whitespace, invalid padding, non-zero trailing padding bits
 * (via exact round-trip equality `base64.encode(bytes) === raw`), empty input when
 * `allowEmpty === false`, and byte length `> maxBytes`.
 */
export function decodeStrictBase64(
  raw: unknown,
  options: { readonly allowEmpty: boolean; readonly maxBytes: number }
): Uint8Array {
  if (typeof raw !== "string") {
    throw new ProtocolMoldError("invalid_base64", "base64 field must be a string");
  }
  if (raw.length === 0) {
    if (!options.allowEmpty) {
      throw new ProtocolMoldError("invalid_base64", "base64 field must be non-empty");
    }
    return new Uint8Array(0);
  }
  const maxB64Len = Math.ceil(options.maxBytes / 3) * 4;
  if (raw.length > maxB64Len || raw.length % 4 !== 0) {
    throw new ProtocolMoldError("invalid_base64", "base64 length invalid or oversized");
  }
  let decoded: Uint8Array;
  try {
    decoded = base64.decode(raw);
  } catch {
    throw new ProtocolMoldError("invalid_base64", "invalid base64 encoding");
  }
  if (decoded.byteLength > options.maxBytes) {
    throw new ProtocolMoldError("invalid_base64", "decoded base64 exceeds maxBytes");
  }
  // Exact round-trip enforces standard alphabet, exact `=` padding, and zero trailing padding bits.
  if (base64.encode(decoded) !== raw) {
    throw new ProtocolMoldError("invalid_base64", "non-canonical base64 spelling or padding bits");
  }
  return decoded;
}

/**
 * Canonical non-negative BigInt decimal string parser (`TC-10`, `SEC-09`).
 * Enforces length pre-check (`<= 39` digits) and exact `BigInt(raw).toString() === raw` round-trip.
 */
export function parseCanonicalBigInt(raw: unknown, maxValue: bigint, label: string): bigint {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_U128_DEC_LEN) {
    throw new ProtocolMoldError("invalid_protocol_message", `${label} must be a canonical decimal`);
  }
  // Fast ASCII digit check before BigInt() to reject signs, whitespace, hex (`0x`), underscores.
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 48 || code > 57) {
      throw new ProtocolMoldError("invalid_protocol_message", `${label} contains non-digit chars`);
    }
  }
  let parsed: bigint;
  try {
    parsed = BigInt(raw);
  } catch {
    throw new ProtocolMoldError("invalid_protocol_message", `${label} failed BigInt parse`);
  }
  if (parsed < 0n || parsed > maxValue || parsed.toString() !== raw) {
    throw new ProtocolMoldError("invalid_protocol_message", `${label} out of bounds or non-canonical`);
  }
  return parsed;
}

export function parseLockKindEntries(raw: unknown, label: string): readonly (readonly [string, LockKind])[] {
  if (!Array.isArray(raw) || raw.length > MAX_WATCHLIST_ENTRIES) {
    throw new ProtocolMoldError("invalid_protocol_message", `${label} array out of bounds`);
  }
  const seen = new Set<string>();
  const out: (readonly [string, LockKind])[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const pair: unknown = raw[i];
    if (!Array.isArray(pair) || pair.length !== 2) {
      throw new ProtocolMoldError("invalid_protocol_message", `${label} entry must be a 2-tuple`);
    }
    const fn = parseUntrimmedBoundedDigestString(pair[0], `${label}.key`);
    const kind = pair[1];
    if (kind !== "simple" && kind !== "coinbase") {
      throw new ProtocolMoldError("invalid_protocol_message", `${label}.value must be simple|coinbase`);
    }
    if (seen.has(fn)) {
      throw new ProtocolMoldError("invalid_protocol_message", `${label} contains duplicate key`);
    }
    seen.add(fn);
    out.push(Object.freeze([fn, kind] as const));
  }
  return Object.freeze(out);
}

export function parseUniqueStringList(
  raw: unknown,
  minLen: number,
  maxLen: number,
  maxItemLen: number,
  label: string
): readonly string[] {
  if (!Array.isArray(raw) || raw.length < minLen || raw.length > maxLen) {
    throw new ProtocolMoldError("invalid_protocol_message", `${label} array out of bounds`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = parseBoundedString(raw[i], 1, maxItemLen, `${label}[]`);
    if (item.trim() !== item) {
      throw new ProtocolMoldError("invalid_protocol_message", `${label}[] must be trimmed`);
    }
    if (seen.has(item)) {
      throw new ProtocolMoldError("invalid_protocol_message", `${label} contains duplicate entry`);
    }
    seen.add(item);
    out.push(item);
  }
  return Object.freeze(out);
}

function moldSerializedTransportConfig(raw: unknown): SerializedTransportConfig {
  const obj = assertExactOwnKeys(
    raw,
    [
      "networkId",
      "mirrorOrigin",
      "rpcOrigins",
      "requiredK",
      "decoyCount",
      "expectedFirstHeight",
      "checkpointB64",
      "pollMs",
      "sessionSaltB64",
      "lockKinds",
      "watchlist",
    ],
    "config"
  );
  if (obj["networkId"] !== "mainnet") {
    throw new ProtocolMoldError("invalid_protocol_message", "config.networkId must be mainnet");
  }
  const mirrorOrigin = parseBoundedString(obj["mirrorOrigin"], 1, MAX_ORIGIN_LEN, "config.mirrorOrigin");
  const rpcOrigins = parseUniqueStringList(
    obj["rpcOrigins"],
    1,
    MAX_RPC_UPSTREAMS,
    MAX_ORIGIN_LEN,
    "config.rpcOrigins"
  );
  const requiredK = obj["requiredK"];
  if (
    typeof requiredK !== "number" ||
    !Number.isSafeInteger(requiredK) ||
    requiredK < 1 ||
    requiredK > rpcOrigins.length
  ) {
    throw new ProtocolMoldError("invalid_protocol_message", "config.requiredK out of bounds");
  }
  const decoyCount = obj["decoyCount"];
  if (typeof decoyCount !== "number" || !VALID_DECOY_COUNTS.has(decoyCount)) {
    throw new ProtocolMoldError("invalid_protocol_message", "config.decoyCount invalid");
  }
  let expectedFirstHeight: string | null = null;
  if (obj["expectedFirstHeight"] !== null) {
    const h = parseCanonicalBigInt(obj["expectedFirstHeight"], MAX_U64, "config.expectedFirstHeight");
    expectedFirstHeight = h.toString();
  }
  let checkpointB64: string | null = null;
  if (obj["checkpointB64"] !== null) {
    decodeStrictBase64(obj["checkpointB64"], { allowEmpty: false, maxBytes: MAX_CHECKPOINT_BYTES });
    checkpointB64 = obj["checkpointB64"] as string;
  }
  const pollMs = obj["pollMs"];
  if (
    typeof pollMs !== "number" ||
    !Number.isSafeInteger(pollMs) ||
    pollMs < MIN_POLL_INTERVAL_MS ||
    pollMs > MAX_POLL_INTERVAL_MS
  ) {
    throw new ProtocolMoldError("invalid_protocol_message", "config.pollMs out of bounds");
  }
  const saltBytes = decodeStrictBase64(obj["sessionSaltB64"], {
    allowEmpty: false,
    maxBytes: SESSION_SALT_BYTES,
  });
  if (saltBytes.byteLength !== SESSION_SALT_BYTES) {
    throw new ProtocolMoldError("invalid_protocol_message", "config.sessionSaltB64 must be 32 bytes");
  }
  const lockKinds = parseLockKindEntries(obj["lockKinds"], "config.lockKinds");
  const watchlist = parseUniqueStringList(
    obj["watchlist"],
    0,
    MAX_WATCHLIST_ENTRIES,
    MAX_BASE58_DIGEST_LEN,
    "config.watchlist"
  );

  return Object.freeze({
    networkId: "mainnet",
    mirrorOrigin,
    rpcOrigins,
    requiredK,
    decoyCount: decoyCount as DecoyCount,
    expectedFirstHeight,
    checkpointB64,
    pollMs,
    sessionSaltB64: obj["sessionSaltB64"] as string,
    lockKinds,
    watchlist,
  });
}

// ---------------------------------------------------------------------------
// Snapshot Serialization & Molding
// ---------------------------------------------------------------------------

export function serializeSyncSnapshot(snapshot: SyncSnapshot): SerializedSyncSnapshot {
  const balances: (readonly [string, SerializedWatchBalanceEntry])[] = [];
  for (const [fn, entry] of snapshot.watchBalancesByFirstName.entries()) {
    if (entry.status === "exact") {
      balances.push(
        Object.freeze([
          fn,
          Object.freeze({ status: "exact" as const, balanceNicks: entry.balanceNicks.toString() }),
        ] as const)
      );
    } else if (entry.status === "underflow") {
      balances.push(
        Object.freeze([
          fn,
          Object.freeze({
            status: "underflow" as const,
            balanceNicks: entry.balanceNicks.toString(),
          }),
        ] as const)
      );
    } else if (entry.status === "bounded") {
      if (entry.minNicks === undefined || entry.minNicks < 0n) {
        throw new ProtocolMoldError(
          "invalid_protocol_message",
          "bounded watchBalance entry requires non-negative minNicks"
        );
      }
      const maxNicks = entry.maxNicks === undefined ? null : entry.maxNicks;
      if (maxNicks !== null && maxNicks < entry.minNicks) {
        throw new ProtocolMoldError(
          "invalid_protocol_message",
          "bounded watchBalance entry has maxNicks < minNicks"
        );
      }
      balances.push(
        Object.freeze([
          fn,
          Object.freeze({
            status: "bounded" as const,
            balanceNicks: entry.balanceNicks.toString(),
            minNicks: entry.minNicks.toString(),
            maxNicks: maxNicks === null ? null : maxNicks.toString(),
          }),
        ] as const)
      );
    } else {
      throw new ProtocolMoldError("invalid_protocol_message", "unknown watchBalance status");
    }
  }
  return Object.freeze({
    state: snapshot.state,
    tipHeight: snapshot.tipHeight === null ? null : snapshot.tipHeight.toString(),
    tipBlockId: snapshot.tipBlockId,
    checkpointHeight: snapshot.checkpointHeight === null ? null : snapshot.checkpointHeight.toString(),
    checkpointId: snapshot.checkpointId,
    filterTipHeight: snapshot.filterTipHeight === null ? null : snapshot.filterTipHeight.toString(),
    watchBalancesByFirstName: Object.freeze(balances),
    error:
      snapshot.error === null
        ? null
        : Object.freeze({
            code: snapshot.error.code,
            detail: snapshot.error.detail.slice(0, MAX_ERROR_DETAIL_LEN),
            isTamper: snapshot.error.isTamper,
          }),
  });
}

export function deserializeSyncSnapshot(raw: unknown): SyncSnapshot {
  const obj = assertExactOwnKeys(
    raw,
    [
      "state",
      "tipHeight",
      "tipBlockId",
      "checkpointHeight",
      "checkpointId",
      "filterTipHeight",
      "watchBalancesByFirstName",
      "error",
    ],
    "snapshot"
  );
  const state = obj["state"];
  if (typeof state !== "string" || !VALID_SYNC_STATES.has(state)) {
    throw new ProtocolMoldError("invalid_protocol_message", "snapshot.state invalid");
  }
  const tipHeight =
    obj["tipHeight"] === null
      ? null
      : parseCanonicalBigInt(obj["tipHeight"], MAX_U64, "snapshot.tipHeight");
  const tipBlockId =
    obj["tipBlockId"] === null
      ? null
      : parseUntrimmedBoundedDigestString(obj["tipBlockId"], "snapshot.tipBlockId");
  const checkpointHeight =
    obj["checkpointHeight"] === null
      ? null
      : parseCanonicalBigInt(obj["checkpointHeight"], MAX_U64, "snapshot.checkpointHeight");
  const checkpointId =
    obj["checkpointId"] === null
      ? null
      : parseBoundedString(obj["checkpointId"], 1, 128, "snapshot.checkpointId");
  const filterTipHeight =
    obj["filterTipHeight"] === null
      ? null
      : parseCanonicalBigInt(obj["filterTipHeight"], MAX_U64, "snapshot.filterTipHeight");

  const balancesRaw = obj["watchBalancesByFirstName"];
  if (!Array.isArray(balancesRaw) || balancesRaw.length > MAX_WATCHLIST_ENTRIES) {
    throw new ProtocolMoldError("invalid_protocol_message", "snapshot.watchBalancesByFirstName invalid");
  }
  const watchMap = new Map<string, WatchBalanceEntry>();
  for (let i = 0; i < balancesRaw.length; i += 1) {
    const pair: unknown = balancesRaw[i];
    if (!Array.isArray(pair) || pair.length !== 2) {
      throw new ProtocolMoldError("invalid_protocol_message", "watchBalance entry must be a 2-tuple");
    }
    const fn = parseUntrimmedBoundedDigestString(pair[0], "watchBalance.key");
    if (watchMap.has(fn)) {
      throw new ProtocolMoldError("invalid_protocol_message", "duplicate watchBalance firstName");
    }
    const val = pair[1];
    if (!isPlainObject(val)) {
      throw new ProtocolMoldError("invalid_protocol_message", "watchBalance value must be object");
    }
    const status = val["status"];
    if (status === "exact") {
      assertExactOwnKeys(val, ["status", "balanceNicks"], "watchBalance.exact");
      const balanceNicks = parseCanonicalBigInt(val["balanceNicks"], MAX_U128, "watchBalance.balanceNicks");
      watchMap.set(fn, Object.freeze({ status: "exact", balanceNicks }));
    } else if (status === "underflow") {
      assertExactOwnKeys(val, ["status", "balanceNicks"], "watchBalance.underflow");
      const balanceNicks = parseCanonicalBigInt(val["balanceNicks"], MAX_U128, "watchBalance.balanceNicks");
      watchMap.set(fn, Object.freeze({ status: "underflow", balanceNicks }));
    } else if (status === "bounded") {
      assertExactOwnKeys(
        val,
        ["status", "balanceNicks", "minNicks", "maxNicks"],
        "watchBalance.bounded"
      );
      const balanceNicks = parseCanonicalBigInt(val["balanceNicks"], MAX_U128, "watchBalance.balanceNicks");
      const minNicks = parseCanonicalBigInt(val["minNicks"], MAX_U128, "watchBalance.minNicks");
      const maxNicks =
        val["maxNicks"] === null
          ? null
          : parseCanonicalBigInt(val["maxNicks"], MAX_U128, "watchBalance.maxNicks");
      if (maxNicks !== null && maxNicks < minNicks) {
        throw new ProtocolMoldError("invalid_protocol_message", "watchBalance maxNicks < minNicks");
      }
      watchMap.set(fn, Object.freeze({ status: "bounded", balanceNicks, minNicks, maxNicks }));
    } else {
      throw new ProtocolMoldError("invalid_protocol_message", "watchBalance.status invalid");
    }
  }

  let error: SyncSnapshot["error"] = null;
  if (obj["error"] !== null) {
    const errObj = assertExactOwnKeys(obj["error"], ["code", "detail", "isTamper"], "snapshot.error");
    const code = parseBoundedString(errObj["code"], 1, MAX_ERROR_CODE_LEN, "snapshot.error.code");
    const detail = parseBoundedString(errObj["detail"], 1, MAX_ERROR_DETAIL_LEN, "snapshot.error.detail");
    if (typeof errObj["isTamper"] !== "boolean") {
      throw new ProtocolMoldError("invalid_protocol_message", "snapshot.error.isTamper must be boolean");
    }
    error = Object.freeze({ code, detail, isTamper: errObj["isTamper"] });
  }

  return Object.freeze({
    state: state as SyncSnapshot["state"],
    tipHeight,
    tipBlockId,
    checkpointHeight,
    checkpointId,
    filterTipHeight,
    watchBalancesByFirstName: watchMap,
    error,
  });
}

// ---------------------------------------------------------------------------
// QuorumNotesResult Serialization & Molding
// ---------------------------------------------------------------------------

export function serializeQuorumNotesResult(result: QuorumNotesResult): SerializedQuorumNotesResult {
  if (!result.ok) {
    return Object.freeze({
      ok: false,
      code: result.code,
      detail: result.detail.slice(0, MAX_ERROR_DETAIL_LEN),
    });
  }
  const entries: (readonly [string, readonly SerializedSpendableNote[]])[] = [];
  for (const [fn, notes] of result.notesByFirstName.entries()) {
    const serializedNotes = notes.map((note) =>
      Object.freeze({
        noteId: note.noteId,
        version: 1 as const,
        originPage: note.originPage.toString(),
        nameFirst: note.nameFirst,
        nameLast: note.nameLast,
        assetsNicks: note.assetsNicks.toString(),
        noteData: Object.freeze(
          note.noteData.map((d) => Object.freeze({ key: d.key, blobB64: d.blobB64 }))
        ),
        protoNoteB64: note.protoNoteB64,
        lockKind: note.lockKind,
      })
    );
    entries.push(Object.freeze([fn, Object.freeze(serializedNotes)] as const));
  }
  return Object.freeze({
    ok: true,
    height: result.height.toString(),
    blockId: result.blockId,
    notesByFirstName: Object.freeze(entries),
  });
}

export function deserializeQuorumNotesResult(raw: unknown): QuorumNotesResult {
  if (!isPlainObject(raw)) {
    throw new ProtocolMoldError("invalid_protocol_message", "quorumNotesResult must be plain object");
  }
  if (raw["ok"] === false) {
    const obj = assertExactOwnKeys(raw, ["ok", "code", "detail"], "quorumNotesResult.err");
    const code = obj["code"];
    if (typeof code !== "string" || !VALID_QUORUM_ERROR_CODES.has(code)) {
      throw new ProtocolMoldError("invalid_protocol_message", "quorumNotesResult.code invalid");
    }
    const detail = parseBoundedString(obj["detail"], 1, MAX_ERROR_DETAIL_LEN, "quorumNotesResult.detail");
    return Object.freeze({
      ok: false,
      code: code as Extract<QuorumNotesResult, { readonly ok: false }>["code"],
      detail,
    });
  }
  if (raw["ok"] !== true) {
    throw new ProtocolMoldError("invalid_protocol_message", "quorumNotesResult.ok must be boolean");
  }
  const obj = assertExactOwnKeys(raw, ["ok", "height", "blockId", "notesByFirstName"], "quorumNotesResult.ok");
  const height = parseCanonicalBigInt(obj["height"], MAX_U64, "quorumNotesResult.height");
  const blockId = parseUntrimmedBoundedDigestString(obj["blockId"], "quorumNotesResult.blockId");
  const entriesRaw = obj["notesByFirstName"];
  if (!Array.isArray(entriesRaw) || entriesRaw.length === 0 || entriesRaw.length > MAX_FETCH_FIRST_NAMES) {
    throw new ProtocolMoldError("invalid_protocol_message", "quorumNotesResult.notesByFirstName out of bounds");
  }

  const notesMap = new Map<string, readonly SpendableNote[]>();
  const seenNoteIds = new Set<string>();
  let totalNotes = 0;

  for (let i = 0; i < entriesRaw.length; i += 1) {
    const pair: unknown = entriesRaw[i];
    if (!Array.isArray(pair) || pair.length !== 2) {
      throw new ProtocolMoldError("invalid_protocol_message", "notesByFirstName entry must be 2-tuple");
    }
    const fn = parseUntrimmedBoundedDigestString(pair[0], "notesByFirstName.key");
    if (notesMap.has(fn)) {
      throw new ProtocolMoldError("invalid_protocol_message", "duplicate notesByFirstName key");
    }
    const noteListRaw = pair[1];
    if (!Array.isArray(noteListRaw)) {
      throw new ProtocolMoldError("invalid_protocol_message", "notesByFirstName value must be array");
    }
    const notes: SpendableNote[] = [];
    for (let j = 0; j < noteListRaw.length; j += 1) {
      totalNotes += 1;
      if (totalNotes > MAX_TOTAL_QUORUM_NOTES) {
        throw new ProtocolMoldError("invalid_protocol_message", "total quorum notes exceeded cap");
      }
      const nObj = assertExactOwnKeys(
        noteListRaw[j],
        [
          "noteId",
          "version",
          "originPage",
          "nameFirst",
          "nameLast",
          "assetsNicks",
          "noteData",
          "protoNoteB64",
          "lockKind",
        ],
        "spendableNote"
      );
      if (nObj["version"] !== 1) {
        throw new ProtocolMoldError("invalid_protocol_message", "spendableNote.version must be 1");
      }
      const nameFirst = parseUntrimmedBoundedDigestString(nObj["nameFirst"], "spendableNote.nameFirst");
      const nameLast = parseUntrimmedBoundedDigestString(nObj["nameLast"], "spendableNote.nameLast");
      const noteId = parseBoundedString(nObj["noteId"], 3, MAX_BASE58_DIGEST_LEN * 2 + 1, "spendableNote.noteId");
      if (nameFirst !== fn || noteId !== `${nameFirst}:${nameLast}`) {
        throw new ProtocolMoldError("invalid_protocol_message", "spendableNote identity mismatch");
      }
      if (seenNoteIds.has(noteId)) {
        throw new ProtocolMoldError("invalid_protocol_message", "duplicate spendableNote noteId");
      }
      seenNoteIds.add(noteId);

      const originPage = parseCanonicalBigInt(nObj["originPage"], MAX_U64, "spendableNote.originPage");
      const assetsNicks = parseCanonicalBigInt(nObj["assetsNicks"], MAX_U64, "spendableNote.assetsNicks");
      const noteDataRaw = nObj["noteData"];
      if (!Array.isArray(noteDataRaw) || noteDataRaw.length > MAX_NOTE_DATA_ENTRIES) {
        throw new ProtocolMoldError("invalid_protocol_message", "spendableNote.noteData out of bounds");
      }
      const noteData: { readonly key: string; readonly blobB64: string }[] = [];
      for (let k = 0; k < noteDataRaw.length; k += 1) {
        const dObj = assertExactOwnKeys(noteDataRaw[k], ["key", "blobB64"], "spendableNote.noteData[]");
        const key = parseBoundedString(dObj["key"], 0, MAX_NOTE_DATA_KEY_LEN, "noteData.key");
        decodeStrictBase64(dObj["blobB64"], { allowEmpty: true, maxBytes: MAX_NOTE_DATA_BLOB_BYTES });
        noteData.push(Object.freeze({ key, blobB64: dObj["blobB64"] as string }));
      }
      decodeStrictBase64(nObj["protoNoteB64"], { allowEmpty: false, maxBytes: MAX_PROTO_NOTE_BYTES });
      const lockKind = nObj["lockKind"];
      if (lockKind !== "simple" && lockKind !== "coinbase") {
        throw new ProtocolMoldError("invalid_protocol_message", "spendableNote.lockKind invalid");
      }
      notes.push(
        Object.freeze({
          noteId,
          version: 1 as const,
          originPage,
          nameFirst,
          nameLast,
          assetsNicks,
          noteData: Object.freeze(noteData),
          protoNoteB64: nObj["protoNoteB64"] as string,
          lockKind,
        })
      );
    }
    notesMap.set(fn, Object.freeze(notes));
  }

  return Object.freeze({
    ok: true,
    height,
    blockId,
    notesByFirstName: notesMap,
  });
}

// ---------------------------------------------------------------------------
// Request / Response / Event Molds
// ---------------------------------------------------------------------------

export function moldOffscreenRequest(raw: unknown): OffscreenRequest {
  if (!isPlainObject(raw) || raw["channel"] !== OFFSCREEN_CHANNEL_TAG) {
    throw new ProtocolMoldError("invalid_protocol_message", "invalid offscreen request envelope");
  }
  const type = raw["type"];
  switch (type) {
    case "configure": {
      assertExactOwnKeys(raw, ["channel", "type", "config"], "request.configure");
      return Object.freeze({
        channel: OFFSCREEN_CHANNEL_TAG,
        type: "configure",
        config: moldSerializedTransportConfig(raw["config"]),
      });
    }
    case "get_snapshot":
    case "sync_now":
    case "reset_local_state": {
      assertExactOwnKeys(raw, ["channel", "type"], `request.${type}`);
      return Object.freeze({ channel: OFFSCREEN_CHANNEL_TAG, type });
    }
    case "set_watchlist": {
      assertExactOwnKeys(raw, ["channel", "type", "firstNames"], "request.set_watchlist");
      return Object.freeze({
        channel: OFFSCREEN_CHANNEL_TAG,
        type: "set_watchlist",
        firstNames: parseUniqueStringList(
          raw["firstNames"],
          0,
          MAX_WATCHLIST_ENTRIES,
          MAX_BASE58_DIGEST_LEN,
          "request.firstNames"
        ),
      });
    }
    case "set_lock_kinds": {
      assertExactOwnKeys(raw, ["channel", "type", "lockKinds"], "request.set_lock_kinds");
      return Object.freeze({
        channel: OFFSCREEN_CHANNEL_TAG,
        type: "set_lock_kinds",
        lockKinds: parseLockKindEntries(raw["lockKinds"], "request.lockKinds"),
      });
    }
    case "fetch_quorum_notes": {
      assertExactOwnKeys(raw, ["channel", "type", "firstNames"], "request.fetch_quorum_notes");
      return Object.freeze({
        channel: OFFSCREEN_CHANNEL_TAG,
        type: "fetch_quorum_notes",
        firstNames: parseUniqueStringList(
          raw["firstNames"],
          1,
          MAX_FETCH_FIRST_NAMES,
          MAX_BASE58_DIGEST_LEN,
          "request.firstNames"
        ),
      });
    }
    case "broadcast_tx": {
      assertExactOwnKeys(raw, ["channel", "type", "rawTxProtoB64"], "request.broadcast_tx");
      decodeStrictBase64(raw["rawTxProtoB64"], { allowEmpty: false, maxBytes: MAX_RAW_TX_BYTES });
      return Object.freeze({
        channel: OFFSCREEN_CHANNEL_TAG,
        type: "broadcast_tx",
        rawTxProtoB64: raw["rawTxProtoB64"] as string,
      });
    }
    case "check_tx_accepted": {
      assertExactOwnKeys(raw, ["channel", "type", "txId"], "request.check_tx_accepted");
      return Object.freeze({
        channel: OFFSCREEN_CHANNEL_TAG,
        type: "check_tx_accepted",
        txId: parseUntrimmedBoundedDigestString(raw["txId"], "request.txId"),
      });
    }
    default:
      throw new ProtocolMoldError("invalid_protocol_message", "unknown offscreen request type");
  }
}

export function moldErrorResponse(raw: Record<string, unknown>): {
  readonly ok: false;
  readonly error: OffscreenErrorPayload;
} {
  assertExactOwnKeys(raw, ["ok", "error"], "response.err");
  const errObj = assertExactOwnKeys(raw["error"], ["code", "detail"], "response.error");
  return Object.freeze({
    ok: false,
    error: Object.freeze({
      code: parseBoundedString(errObj["code"], 1, MAX_ERROR_CODE_LEN, "response.error.code"),
      detail: parseBoundedString(errObj["detail"], 1, MAX_ERROR_DETAIL_LEN, "response.error.detail"),
    }),
  });
}

export function moldSnapshotResponse(
  raw: unknown
): { readonly ok: true; readonly snapshot: SyncSnapshot } | { readonly ok: false; readonly error: OffscreenErrorPayload } {
  if (!isPlainObject(raw)) {
    throw new ProtocolMoldError("invalid_protocol_message", "snapshot response must be plain object");
  }
  if (raw["ok"] === false) {
    return moldErrorResponse(raw);
  }
  if (raw["ok"] !== true) {
    throw new ProtocolMoldError("invalid_protocol_message", "snapshot response ok must be boolean");
  }
  assertExactOwnKeys(raw, ["ok", "snapshot"], "snapshotResponse.ok");
  return Object.freeze({ ok: true, snapshot: deserializeSyncSnapshot(raw["snapshot"]) });
}

export function moldAckResponse(raw: unknown): OffscreenAckResponse {
  if (!isPlainObject(raw)) {
    throw new ProtocolMoldError("invalid_protocol_message", "ack response must be plain object");
  }
  if (raw["ok"] === false) {
    return moldErrorResponse(raw);
  }
  if (raw["ok"] !== true) {
    throw new ProtocolMoldError("invalid_protocol_message", "ack response ok must be boolean");
  }
  assertExactOwnKeys(raw, ["ok"], "ackResponse.ok");
  return Object.freeze({ ok: true });
}

export function moldQuorumNotesResponse(
  raw: unknown
):
  | { readonly ok: true; readonly result: QuorumNotesResult }
  | { readonly ok: false; readonly error: OffscreenErrorPayload } {
  if (!isPlainObject(raw)) {
    throw new ProtocolMoldError("invalid_protocol_message", "quorumNotes response must be plain object");
  }
  if (raw["ok"] === false) {
    return moldErrorResponse(raw);
  }
  if (raw["ok"] !== true) {
    throw new ProtocolMoldError("invalid_protocol_message", "quorumNotes response ok must be boolean");
  }
  assertExactOwnKeys(raw, ["ok", "result"], "quorumNotesResponse.ok");
  return Object.freeze({ ok: true, result: deserializeQuorumNotesResult(raw["result"]) });
}

export function moldBroadcastResponse(raw: unknown): OffscreenBroadcastResponse {
  if (!isPlainObject(raw)) {
    throw new ProtocolMoldError("invalid_protocol_message", "broadcast response must be plain object");
  }
  if (raw["ok"] === false) {
    return moldErrorResponse(raw);
  }
  if (raw["ok"] !== true) {
    throw new ProtocolMoldError("invalid_protocol_message", "broadcast response ok must be boolean");
  }
  assertExactOwnKeys(raw, ["ok", "result"], "broadcastResponse.ok");
  const resObj = assertExactOwnKeys(
    raw["result"],
    ["acceptedCount", "requiredK", "perUpstream"],
    "broadcastResult"
  );
  const perUpstreamRaw = resObj["perUpstream"];
  if (
    !Array.isArray(perUpstreamRaw) ||
    perUpstreamRaw.length === 0 ||
    perUpstreamRaw.length > MAX_RPC_UPSTREAMS
  ) {
    throw new ProtocolMoldError("invalid_protocol_message", "broadcastResult.perUpstream out of bounds");
  }
  const requiredK = resObj["requiredK"];
  if (
    typeof requiredK !== "number" ||
    !Number.isSafeInteger(requiredK) ||
    requiredK < 1 ||
    requiredK > perUpstreamRaw.length
  ) {
    throw new ProtocolMoldError("invalid_protocol_message", "broadcastResult.requiredK invalid");
  }
  const acceptedCount = resObj["acceptedCount"];
  if (
    typeof acceptedCount !== "number" ||
    !Number.isSafeInteger(acceptedCount) ||
    acceptedCount < 0 ||
    acceptedCount > perUpstreamRaw.length
  ) {
    throw new ProtocolMoldError("invalid_protocol_message", "broadcastResult.acceptedCount invalid");
  }

  let okCount = 0;
  const perUpstream: BroadcastResult["perUpstream"][number][] = [];
  for (let i = 0; i < perUpstreamRaw.length; i += 1) {
    const item = perUpstreamRaw[i];
    if (!isPlainObject(item) || typeof item["ok"] !== "boolean") {
      throw new ProtocolMoldError("invalid_protocol_message", "broadcastResult.perUpstream[] invalid");
    }
    if (item["ok"] === true) {
      assertExactOwnKeys(item, ["origin", "ok"], "perUpstream.ok");
      const origin = parseBoundedString(item["origin"], 1, MAX_ORIGIN_LEN, "perUpstream.origin");
      okCount += 1;
      perUpstream.push(Object.freeze({ origin, ok: true }));
    } else {
      assertExactOwnKeys(item, ["origin", "ok", "error"], "perUpstream.err");
      const origin = parseBoundedString(item["origin"], 1, MAX_ORIGIN_LEN, "perUpstream.origin");
      const error = parseBoundedString(item["error"], 1, MAX_ERROR_DETAIL_LEN, "perUpstream.error");
      perUpstream.push(Object.freeze({ origin, ok: false, error }));
    }
  }
  if (okCount !== acceptedCount) {
    throw new ProtocolMoldError("invalid_protocol_message", "broadcastResult acceptedCount mismatch");
  }
  return Object.freeze({
    ok: true,
    result: Object.freeze({
      acceptedCount,
      requiredK,
      perUpstream: Object.freeze(perUpstream),
    }),
  });
}

export function moldTxAcceptedResponse(raw: unknown): OffscreenTxAcceptedResponse {
  if (!isPlainObject(raw)) {
    throw new ProtocolMoldError("invalid_protocol_message", "txAccepted response must be plain object");
  }
  if (raw["ok"] === false) {
    return moldErrorResponse(raw);
  }
  if (raw["ok"] !== true) {
    throw new ProtocolMoldError("invalid_protocol_message", "txAccepted response ok must be boolean");
  }
  assertExactOwnKeys(raw, ["ok", "result"], "txAcceptedResponse.ok");
  const resRaw = raw["result"];
  if (!isPlainObject(resRaw)) {
    throw new ProtocolMoldError("invalid_protocol_message", "txAcceptedResult must be plain object");
  }
  if (resRaw["ok"] === true) {
    assertExactOwnKeys(resRaw, ["ok", "accepted"], "txAcceptedResult.ok");
    if (typeof resRaw["accepted"] !== "boolean") {
      throw new ProtocolMoldError("invalid_protocol_message", "txAcceptedResult.accepted must be boolean");
    }
    return Object.freeze({
      ok: true,
      result: Object.freeze({ ok: true, accepted: resRaw["accepted"] }),
    });
  }
  if (resRaw["ok"] === false) {
    assertExactOwnKeys(resRaw, ["ok", "code", "detail"], "txAcceptedResult.err");
    const code = resRaw["code"];
    if (typeof code !== "string" || !VALID_TX_ACCEPTED_ERROR_CODES.has(code)) {
      throw new ProtocolMoldError("invalid_protocol_message", "txAcceptedResult.code invalid");
    }
    const detail = parseBoundedString(resRaw["detail"], 1, MAX_ERROR_DETAIL_LEN, "txAcceptedResult.detail");
    return Object.freeze({
      ok: true,
      result: Object.freeze({
        ok: false,
        code: code as Extract<TxAcceptedResult, { readonly ok: false }>["code"],
        detail,
      }),
    });
  }
  throw new ProtocolMoldError("invalid_protocol_message", "txAcceptedResult.ok must be boolean");
}

export function moldOffscreenSyncEvent(raw: unknown): SyncSnapshot | null {
  if (!isPlainObject(raw) || raw["channel"] !== OFFSCREEN_CHANNEL_TAG || raw["type"] !== "sync_snapshot") {
    return null;
  }
  assertExactOwnKeys(raw, ["channel", "type", "snapshot"], "event.sync_snapshot");
  return deserializeSyncSnapshot(raw["snapshot"]);
}
