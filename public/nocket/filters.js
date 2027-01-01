// Pure `filters/v1` molds, typed OPFS cache keys, bounded fetchers, gRPC-Web transport,
// and thin fetch/frame/poke scan coordinator over `nocket-wasm`'s `NocketFilterScanner`.
//
// Browser-only `filters/v1` HTTP manifest & transport constants (matching `docs/filters-v1.md §3`;
// all protocol/filter/RPC bounds come strictly from `moldKernelLimits(kernelLimitsJson())`).
import {
  assertExactOwnKeys,
  composeTimeoutSignal,
  DEFAULT_RPC_TIMEOUT_MS,
  HEX_16_RE,
  HEX_64_RE,
  isPlainObject,
  MANIFEST_NETWORK,
  PackMoldError,
  parseBase58Digest,
  parseCanonicalU64String,
  parseMirrorOrigin,
  parsePositiveSafeInt,
  parseSafeNonNegInt,
  postGrpcWebUnary,
  readBoundedResponse,
  sha256Hex,
  toVaneError,
} from "./packs.js";

export { DEFAULT_RPC_TIMEOUT_MS };
export const FILTER_HEAD_MANIFEST_PATH = "filters/v1/head.json";
export const MAX_FILTER_HEAD_JSON_BYTES = 16_384;
export const MAX_FILTER_INDEX_JSON_BYTES = 262_144;
export const MAX_INDEX_EPOCHS = 1_024;
export const DEFAULT_FILTER_FETCH_TIMEOUT_MS = 30_000;
// Allows 132-char legacy base58 Schnorr pubkeys through JS transport bounds so WASM's
// `unsupported_legacy_pubkey` check rejects them with the exact kernel error code.
export const MAX_WATCH_INPUT_LEN = 133;

/**
 * Single-owner structural guard for untrusted watchlist string inputs before WASM validation.
 */
export function isValidWatchInput(raw) {
  return (
    typeof raw === "string" &&
    raw.length > 0 &&
    raw === raw.trim() &&
    raw.length <= MAX_WATCH_INPUT_LEN
  );
}

const MAX_U128 = (1n << 128n) - 1n;
const CANONICAL_DEC_RE = /^(?:0|[1-9][0-9]*)$/;

const FILTER_HEAD_ROOT_KEYS = new Set([
  "schema_version",
  "network",
  "epoch_size",
  "first_height",
  "updated_at_unix_s",
  "tip_height",
  "tip_block_id",
  "tip_filter_header",
  "index",
  "tail",
]);
const FILTER_HEAD_INDEX_KEYS = new Set([
  "path",
  "epoch_count",
  "first_height",
  "last_height",
  "end_filter_header",
  "byte_len",
  "sha256",
]);
const FILTER_BATCH_DESC_KEYS = new Set([
  "path",
  "first_height",
  "last_height",
  "prev_filter_header",
  "end_filter_header",
  "byte_len",
  "sha256",
]);
const FILTER_INDEX_ROOT_KEYS = new Set(["schema_version", "network", "epoch_size", "epochs"]);
const FILTER_CONFIG_ALLOWED_KEYS = new Set([
  "filterMirrorOrigin",
  "rpcOrigins",
  "requiredK",
  "expectedFirstHeight",
  "watchlist",
]);
const SCAN_RESULT_KEYS = new Set([
  "first_height",
  "last_height",
  "filter_count",
  "end_filter_header",
  "tip_block_id",
  "hit_heights",
  "hit_block_ids",
  "header_bound_count",
  "already_scanned",
]);
const HIT_BLOCK_START_KEYS = new Set(["height", "block_id", "tx_ids"]);
const HIT_BLOCK_COMMIT_KEYS = new Set([
  "height",
  "block_id",
  "header_verified",
  "touched_count",
  "applied_block_count",
]);
const IDENTITY_BALANCE_KEYS = new Set([
  "first_name",
  "total_received",
  "exact_spent",
  "ambiguous_count",
  "ambiguous_max_sum",
  "ambiguous_spends",
  "incomplete_coinbase_count",
  "incomplete_coinbase_heights",
  "status",
]);
const AMBIGUOUS_SPEND_KEYS = new Set(["tx_id", "height", "max_nicks"]);
const SCANNER_STATUS_KEYS = new Set([
  "first_height",
  "tip_height",
  "tip_block_id",
  "tip_filter_header",
  "header_bound_count",
  "applied_block_count",
  "watchlist",
  "balances",
]);
const FILTER_EDGE_STATUS_KEYS = new Set([
  "state",
  "storage",
  "cachedEpochs",
  "downloadedEpochs",
  "restoredFromOpfs",
  "error",
]);
const VALID_FILTER_STATES = new Set(["idle", "scanning", "synced", "error"]);
const VALID_STORAGE_MODES = new Set(["opfs", "memory"]);

function parseHex64(raw, errorCode, label) {
  if (typeof raw !== "string" || !HEX_64_RE.test(raw)) {
    throw new PackMoldError(errorCode, `${label} must be 64 lowercase hex chars`);
  }
  return raw;
}

function parseCanonicalU128String(raw, errorCode, label) {
  if (typeof raw !== "string" || !CANONICAL_DEC_RE.test(raw)) {
    throw new PackMoldError(errorCode, `${label} is not a canonical unsigned decimal`);
  }
  const val = BigInt(raw);
  if (val < 0n || val > MAX_U128) {
    throw new PackMoldError(errorCode, `${label} exceeds u128`);
  }
  return val;
}

/**
 * Total 3-variant `FilterPath` mold matching `docs/filters-v1.md §4` verbatim.
 * @param {string} raw
 * @param {{ filterEpochSize: number }} limits
 */
export function parseFilterPath(raw, limits) {
  if (typeof raw !== "string") {
    throw new PackMoldError("invalid_filter_path", "filter path must be a string");
  }
  const epochSize = BigInt(limits.filterEpochSize);

  if (raw.startsWith("filters/v1/epochs/") && raw.endsWith(".ngf1")) {
    const stem = raw.slice("filters/v1/epochs/".length, -".ngf1".length);
    const parts = stem.split("-");
    if (parts.length !== 3) {
      throw new PackMoldError("invalid_filter_path", "epoch filter path must have 3 dash fields");
    }
    const firstHeight = parseCanonicalU64String(parts[0], "invalid_filter_path", "epoch.firstHeight");
    const lastHeight = parseCanonicalU64String(parts[1], "invalid_filter_path", "epoch.lastHeight");
    if (firstHeight % epochSize !== 0n || lastHeight !== firstHeight + epochSize - 1n) {
      throw new PackMoldError("invalid_filter_path", "epoch filter path heights are not aligned");
    }
    if (!HEX_16_RE.test(parts[2])) {
      throw new PackMoldError("invalid_filter_path", "epoch sha256 prefix must be 16 lowercase hex chars");
    }
    return Object.freeze({
      kind: "epoch",
      firstHeight,
      lastHeight,
      sha256Prefix: parts[2],
      path: raw,
    });
  }

  if (raw.startsWith("filters/v1/tails/") && raw.endsWith(".ngf1")) {
    const stem = raw.slice("filters/v1/tails/".length, -".ngf1".length);
    const parts = stem.split("-");
    if (parts.length !== 3) {
      throw new PackMoldError("invalid_filter_path", "tail filter path must have 3 dash fields");
    }
    const firstHeight = parseCanonicalU64String(parts[0], "invalid_filter_path", "tail.firstHeight");
    const lastHeight = parseCanonicalU64String(parts[1], "invalid_filter_path", "tail.lastHeight");
    if (
      firstHeight % epochSize !== 0n ||
      firstHeight > lastHeight ||
      lastHeight - firstHeight + 1n > epochSize
    ) {
      throw new PackMoldError("invalid_filter_path", "tail filter path heights are out of alignment");
    }
    if (!HEX_16_RE.test(parts[2])) {
      throw new PackMoldError("invalid_filter_path", "tail sha256 prefix must be 16 lowercase hex chars");
    }
    return Object.freeze({
      kind: "tail",
      firstHeight,
      lastHeight,
      sha256Prefix: parts[2],
      path: raw,
    });
  }

  if (raw.startsWith("filters/v1/index/") && raw.endsWith(".json")) {
    const stem = raw.slice("filters/v1/index/".length, -".json".length);
    const parts = stem.split("-");
    if (parts.length !== 2) {
      throw new PackMoldError("invalid_filter_path", "index filter path must have 2 dash fields");
    }
    const lastEpochEnd = parseCanonicalU64String(parts[0], "invalid_filter_path", "index.lastEpochEnd");
    if (lastEpochEnd % epochSize !== epochSize - 1n) {
      throw new PackMoldError("invalid_filter_path", "index last_epoch_end is not epoch-aligned");
    }
    if (!HEX_16_RE.test(parts[1])) {
      throw new PackMoldError("invalid_filter_path", "index sha256 prefix must be 16 lowercase hex chars");
    }
    return Object.freeze({
      kind: "index",
      lastEpochEnd,
      sha256Prefix: parts[1],
      path: raw,
    });
  }

  throw new PackMoldError(
    "invalid_filter_path",
    "filter path must be a valid filters/v1/{epochs,tails,index} path"
  );
}

/**
 * Single typed OPFS cache key builder over a validated `FilterPath` (`epoch` or `index` only).
 */
export function filterCacheKey(parsedPath) {
  if (!parsedPath || typeof parsedPath !== "object") {
    throw new PackMoldError("invalid_filter_path", "cache key requires a parsed FilterPath");
  }
  if (parsedPath.kind === "epoch") {
    if (
      typeof parsedPath.firstHeight !== "bigint" ||
      typeof parsedPath.lastHeight !== "bigint" ||
      typeof parsedPath.sha256Prefix !== "string" ||
      !HEX_16_RE.test(parsedPath.sha256Prefix)
    ) {
      throw new PackMoldError("invalid_filter_path", "malformed epoch FilterPath");
    }
    return `epochs-${parsedPath.firstHeight.toString()}-${parsedPath.lastHeight.toString()}-${parsedPath.sha256Prefix}.ngf1`;
  }
  if (parsedPath.kind === "index") {
    if (
      typeof parsedPath.lastEpochEnd !== "bigint" ||
      typeof parsedPath.sha256Prefix !== "string" ||
      !HEX_16_RE.test(parsedPath.sha256Prefix)
    ) {
      throw new PackMoldError("invalid_filter_path", "malformed index FilterPath");
    }
    return `index-${parsedPath.lastEpochEnd.toString()}-${parsedPath.sha256Prefix}.json`;
  }
  throw new PackMoldError("invalid_filter_path", "only immutable epoch and index paths may be cached");
}

function parseBatchDescriptor(raw, expectedKind, limits, label) {
  assertExactOwnKeys(raw, FILTER_BATCH_DESC_KEYS, "invalid_filter_manifest", label);
  const parsedPath = parseFilterPath(raw.path, limits);
  if (parsedPath.kind !== expectedKind) {
    throw new PackMoldError(
      "invalid_filter_manifest",
      `${label}.path must be a ${expectedKind} filter path`
    );
  }
  const firstHeight = BigInt(
    parseSafeNonNegInt(raw.first_height, "invalid_filter_manifest", `${label}.first_height`)
  );
  const lastHeight = BigInt(
    parseSafeNonNegInt(raw.last_height, "invalid_filter_manifest", `${label}.last_height`)
  );
  if (firstHeight !== parsedPath.firstHeight || lastHeight !== parsedPath.lastHeight) {
    throw new PackMoldError(
      "invalid_filter_manifest",
      `${label} heights do not match ${label}.path`
    );
  }
  const prevFilterHeader = parseHex64(
    raw.prev_filter_header,
    "invalid_filter_manifest",
    `${label}.prev_filter_header`
  );
  const endFilterHeader = parseHex64(
    raw.end_filter_header,
    "invalid_filter_manifest",
    `${label}.end_filter_header`
  );
  const byteLen = parsePositiveSafeInt(
    raw.byte_len,
    "invalid_filter_manifest",
    `${label}.byte_len`
  );
  if (byteLen > limits.maxFilterBatchBytes) {
    throw new PackMoldError(
      "invalid_filter_manifest",
      `${label}.byte_len exceeds maxFilterBatchBytes`
    );
  }
  const sha256 = parseHex64(raw.sha256, "invalid_filter_manifest", `${label}.sha256`);
  if (!sha256.startsWith(parsedPath.sha256Prefix)) {
    throw new PackMoldError(
      "invalid_filter_manifest",
      `${label}.sha256 does not match path sha256 prefix`
    );
  }
  return Object.freeze({
    path: parsedPath.path,
    parsedPath,
    firstHeight,
    lastHeight,
    prevFilterHeader,
    endFilterHeader,
    byteLen,
    sha256,
  });
}

/**
 * Total mold over untrusted `filters/v1/head.json` bytes (`docs/filters-v1.md §3.1`).
 */
export function parseFilterHeadManifest(bytes, limits) {
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.byteLength === 0 ||
    bytes.byteLength > MAX_FILTER_HEAD_JSON_BYTES
  ) {
    throw new PackMoldError("invalid_filter_manifest", "filters head.json byte length out of bounds");
  }
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new PackMoldError("invalid_filter_manifest", "filters head.json is not valid UTF-8");
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new PackMoldError("invalid_filter_manifest", "filters head.json is not valid JSON");
  }
  assertExactOwnKeys(raw, FILTER_HEAD_ROOT_KEYS, "invalid_filter_manifest", "filters.head.json");
  if (raw.schema_version !== 1) {
    throw new PackMoldError("invalid_filter_manifest", "filters head.json schema_version must be 1");
  }
  if (raw.network !== MANIFEST_NETWORK) {
    throw new PackMoldError(
      "invalid_filter_manifest",
      `filters head.json network must be ${MANIFEST_NETWORK}`
    );
  }
  if (raw.epoch_size !== limits.filterEpochSize) {
    throw new PackMoldError("invalid_filter_manifest", "filters head.json epoch_size mismatch");
  }
  const epochSize = BigInt(limits.filterEpochSize);
  const firstHeight = BigInt(
    parseSafeNonNegInt(raw.first_height, "invalid_filter_manifest", "head.first_height")
  );
  if (firstHeight % epochSize !== 0n) {
    throw new PackMoldError("invalid_filter_manifest", "head.first_height must be epoch-aligned");
  }
  const updatedAtUnixS = parseSafeNonNegInt(
    raw.updated_at_unix_s,
    "invalid_filter_manifest",
    "head.updated_at_unix_s"
  );
  const tipHeight = BigInt(
    parseSafeNonNegInt(raw.tip_height, "invalid_filter_manifest", "head.tip_height")
  );
  if (tipHeight < firstHeight) {
    throw new PackMoldError("invalid_filter_manifest", "head.tip_height < head.first_height");
  }
  const tipBlockId = parseBase58Digest(
    raw.tip_block_id,
    limits.maxBase58Len,
    "invalid_filter_manifest",
    "head.tip_block_id"
  );
  const tipFilterHeader = parseHex64(
    raw.tip_filter_header,
    "invalid_filter_manifest",
    "head.tip_filter_header"
  );

  if (raw.index === null && raw.tail === null) {
    throw new PackMoldError(
      "invalid_filter_manifest",
      "filters head.json must contain index or tail"
    );
  }

  let index = null;
  if (raw.index !== null) {
    assertExactOwnKeys(raw.index, FILTER_HEAD_INDEX_KEYS, "invalid_filter_manifest", "head.index");
    const indexPath = parseFilterPath(raw.index.path, limits);
    if (indexPath.kind !== "index") {
      throw new PackMoldError("invalid_filter_manifest", "head.index.path must be an index path");
    }
    const epochCount = parsePositiveSafeInt(
      raw.index.epoch_count,
      "invalid_filter_manifest",
      "head.index.epoch_count"
    );
    if (epochCount > MAX_INDEX_EPOCHS) {
      throw new PackMoldError(
        "invalid_filter_manifest",
        "head.index.epoch_count exceeds MAX_INDEX_EPOCHS"
      );
    }
    const idxFirst = BigInt(
      parseSafeNonNegInt(raw.index.first_height, "invalid_filter_manifest", "head.index.first_height")
    );
    const idxLast = BigInt(
      parseSafeNonNegInt(raw.index.last_height, "invalid_filter_manifest", "head.index.last_height")
    );
    if (idxFirst !== firstHeight) {
      throw new PackMoldError("invalid_filter_manifest", "head.index.first_height != head.first_height");
    }
    if (idxLast !== idxFirst + BigInt(epochCount) * epochSize - 1n) {
      throw new PackMoldError(
        "invalid_filter_manifest",
        "head.index height span does not match epoch_count"
      );
    }
    if (idxLast !== indexPath.lastEpochEnd) {
      throw new PackMoldError(
        "invalid_filter_manifest",
        "head.index.last_height does not match index path"
      );
    }
    const endFilterHeader = parseHex64(
      raw.index.end_filter_header,
      "invalid_filter_manifest",
      "head.index.end_filter_header"
    );
    const byteLen = parsePositiveSafeInt(
      raw.index.byte_len,
      "invalid_filter_manifest",
      "head.index.byte_len"
    );
    if (byteLen > MAX_FILTER_INDEX_JSON_BYTES) {
      throw new PackMoldError(
        "invalid_filter_manifest",
        "head.index.byte_len exceeds MAX_FILTER_INDEX_JSON_BYTES"
      );
    }
    const sha256 = parseHex64(raw.index.sha256, "invalid_filter_manifest", "head.index.sha256");
    if (!sha256.startsWith(indexPath.sha256Prefix)) {
      throw new PackMoldError(
        "invalid_filter_manifest",
        "head.index.sha256 does not match index path prefix"
      );
    }
    index = Object.freeze({
      path: indexPath.path,
      parsedPath: indexPath,
      epochCount,
      firstHeight: idxFirst,
      lastHeight: idxLast,
      endFilterHeader,
      byteLen,
      sha256,
    });
  }

  let tail = null;
  if (raw.tail !== null) {
    tail = parseBatchDescriptor(raw.tail, "tail", limits, "head.tail");
  }

  // Manifest continuity invariants (`docs/filters-v1.md §3.1`).
  if (index !== null && tail === null) {
    if (index.lastHeight !== tipHeight || index.endFilterHeader !== tipFilterHeader) {
      throw new PackMoldError(
        "invalid_filter_manifest",
        "index-only head.json tip disagrees with index end"
      );
    }
  } else if (index === null && tail !== null) {
    if (
      tail.firstHeight !== firstHeight ||
      tail.lastHeight !== tipHeight ||
      tail.prevFilterHeader !== limits.filterGenesisPrevHex ||
      tail.endFilterHeader !== tipFilterHeader
    ) {
      throw new PackMoldError(
        "invalid_filter_manifest",
        "tail-only head.json fails genesis or tip continuity"
      );
    }
  } else if (index !== null && tail !== null) {
    if (
      tail.firstHeight !== index.lastHeight + 1n ||
      tail.prevFilterHeader !== index.endFilterHeader ||
      tail.lastHeight !== tipHeight ||
      tail.endFilterHeader !== tipFilterHeader
    ) {
      throw new PackMoldError(
        "invalid_filter_manifest",
        "index+tail head.json fails continuity or tip binding"
      );
    }
  }

  return Object.freeze({
    schemaVersion: 1,
    network: MANIFEST_NETWORK,
    epochSize: limits.filterEpochSize,
    firstHeight,
    updatedAtUnixS,
    tipHeight,
    tipBlockId,
    tipFilterHeader,
    index,
    tail,
  });
}

/**
 * Total mold over untrusted `filters/v1/index/*.json` bytes (`docs/filters-v1.md §3.2`).
 */
export function parseFilterIndexManifest(bytes, expectedIndexDesc, limits) {
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.byteLength === 0 ||
    bytes.byteLength > MAX_FILTER_INDEX_JSON_BYTES
  ) {
    throw new PackMoldError(
      "invalid_filter_manifest",
      "filters index.json byte length out of bounds"
    );
  }
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new PackMoldError("invalid_filter_manifest", "filters index.json is not valid UTF-8");
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new PackMoldError("invalid_filter_manifest", "filters index.json is not valid JSON");
  }
  assertExactOwnKeys(raw, FILTER_INDEX_ROOT_KEYS, "invalid_filter_manifest", "filters.index.json");
  if (raw.schema_version !== 1) {
    throw new PackMoldError(
      "invalid_filter_manifest",
      "filters index.json schema_version must be 1"
    );
  }
  if (raw.network !== MANIFEST_NETWORK) {
    throw new PackMoldError(
      "invalid_filter_manifest",
      `filters index.json network must be ${MANIFEST_NETWORK}`
    );
  }
  if (raw.epoch_size !== limits.filterEpochSize) {
    throw new PackMoldError("invalid_filter_manifest", "filters index.json epoch_size mismatch");
  }
  if (
    !Array.isArray(raw.epochs) ||
    raw.epochs.length === 0 ||
    raw.epochs.length > MAX_INDEX_EPOCHS
  ) {
    throw new PackMoldError(
      "invalid_filter_manifest",
      "filters index.json epochs must be a non-empty array <= MAX_INDEX_EPOCHS"
    );
  }

  const epochs = [];
  for (let i = 0; i < raw.epochs.length; i += 1) {
    const ep = parseBatchDescriptor(raw.epochs[i], "epoch", limits, `index.epochs[${i}]`);
    if (i === 0) {
      if (ep.prevFilterHeader !== limits.filterGenesisPrevHex) {
        throw new PackMoldError(
          "invalid_filter_manifest",
          "index.epochs[0].prev_filter_header must equal GENESIS_PREV"
        );
      }
    } else {
      const prev = epochs[i - 1];
      if (ep.firstHeight !== prev.lastHeight + 1n || ep.prevFilterHeader !== prev.endFilterHeader) {
        throw new PackMoldError(
          "invalid_filter_manifest",
          `index.epochs[${i}] breaks continuity with previous epoch`
        );
      }
    }
    epochs.push(ep);
  }

  if (expectedIndexDesc !== null && expectedIndexDesc !== undefined) {
    const first = epochs[0];
    const last = epochs[epochs.length - 1];
    if (
      epochs.length !== expectedIndexDesc.epochCount ||
      first.firstHeight !== expectedIndexDesc.firstHeight ||
      last.lastHeight !== expectedIndexDesc.lastHeight ||
      last.endFilterHeader !== expectedIndexDesc.endFilterHeader
    ) {
      throw new PackMoldError(
        "invalid_filter_manifest",
        "filters index.json disagrees with head.index descriptor"
      );
    }
  }

  return Object.freeze({
    schemaVersion: 1,
    network: MANIFEST_NETWORK,
    epochSize: limits.filterEpochSize,
    epochs: Object.freeze(epochs),
  });
}

/**
 * Validate opt-in private filter configuration and derive canonical `filterConfigKey` for
 * multi-tab leader isolation (`SEC-04`). Never interpolates raw watchlist entries into errors.
 */
export function parseFilterConfig(raw, defaultMirrorOrigin, limits = null) {
  if (!isPlainObject(raw)) {
    throw new PackMoldError("invalid_filter_config", "filters config must be a plain object");
  }
  for (const key of Object.keys(raw)) {
    if (!FILTER_CONFIG_ALLOWED_KEYS.has(key)) {
      throw new PackMoldError("invalid_filter_config", `unexpected filters config key: ${key}`);
    }
  }

  const filterMirrorOrigin =
    raw.filterMirrorOrigin === undefined
      ? parseMirrorOrigin(defaultMirrorOrigin)
      : parseMirrorOrigin(raw.filterMirrorOrigin);

  if (!Array.isArray(raw.rpcOrigins) || raw.rpcOrigins.length === 0) {
    throw new PackMoldError("invalid_filter_config", "filters.rpcOrigins must be a non-empty array");
  }
  if (limits !== null && raw.rpcOrigins.length > limits.maxUpstreams) {
    throw new PackMoldError("invalid_filter_config", "filters.rpcOrigins exceeds maxUpstreams");
  }
  const seenOrigins = new Set();
  const rpcOrigins = [];
  for (const entry of raw.rpcOrigins) {
    const origin = parseMirrorOrigin(entry);
    if (seenOrigins.has(origin)) {
      throw new PackMoldError("invalid_filter_config", "filters.rpcOrigins contains duplicate origin");
    }
    seenOrigins.add(origin);
    rpcOrigins.push(origin);
  }

  const requiredK = parsePositiveSafeInt(
    raw.requiredK,
    "invalid_filter_config",
    "filters.requiredK"
  );
  if (requiredK > rpcOrigins.length) {
    throw new PackMoldError(
      "invalid_filter_config",
      "filters.requiredK exceeds rpcOrigins length"
    );
  }

  let expectedFirstHeight = null;
  if (raw.expectedFirstHeight !== undefined && raw.expectedFirstHeight !== null) {
    if (typeof raw.expectedFirstHeight === "bigint") {
      if (raw.expectedFirstHeight < 0n || raw.expectedFirstHeight > 18446744073709551615n) {
        throw new PackMoldError(
          "invalid_filter_config",
          "filters.expectedFirstHeight out of u64 range"
        );
      }
      expectedFirstHeight = raw.expectedFirstHeight;
    } else {
      expectedFirstHeight = BigInt(
        parseSafeNonNegInt(
          raw.expectedFirstHeight,
          "invalid_filter_config",
          "filters.expectedFirstHeight"
        )
      );
    }
    if (limits !== null && expectedFirstHeight % BigInt(limits.filterEpochSize) !== 0n) {
      throw new PackMoldError(
        "invalid_filter_config",
        "filters.expectedFirstHeight must be epoch-aligned"
      );
    }
  }

  let watchlist;
  if (raw.watchlist !== undefined) {
    if (!Array.isArray(raw.watchlist)) {
      throw new PackMoldError("invalid_filter_config", "filters.watchlist must be an array");
    }
    if (limits !== null && raw.watchlist.length > limits.maxWatchlistLen) {
      throw new PackMoldError("invalid_filter_config", "filters.watchlist exceeds maxWatchlistLen");
    }
    const items = [];
    for (const item of raw.watchlist) {
      if (!isValidWatchInput(item)) {
        throw new PackMoldError(
          "invalid_filter_config",
          "filters.watchlist contains invalid entry"
        );
      }
      items.push(item);
    }
    watchlist = Object.freeze(items);
  }

  const sortedRpcOrigins = [...rpcOrigins].sort();
  const filterConfigKey = JSON.stringify({
    m: filterMirrorOrigin,
    r: sortedRpcOrigins,
    k: requiredK,
    f: expectedFirstHeight === null ? null : expectedFirstHeight.toString(),
  });

  return Object.freeze({
    filterMirrorOrigin,
    rpcOrigins: Object.freeze(rpcOrigins),
    requiredK,
    expectedFirstHeight,
    watchlist,
    filterConfigKey,
  });
}

async function fetchMirrorFilterBytes(fetchImpl, url, maxBytes, signal, timeoutMs) {
  const guard = composeTimeoutSignal(signal, timeoutMs);
  try {
    let response;
    try {
      response = await fetchImpl(url, {
        method: "GET",
        mode: "cors",
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        referrerPolicy: "no-referrer",
        signal: guard.signal,
      });
    } catch (err) {
      if (guard.isTimedOut()) {
        throw new PackMoldError("timeout", "filter mirror request timed out");
      }
      if (signal && signal.aborted) {
        throw new PackMoldError("aborted", "filter mirror request aborted");
      }
      throw new PackMoldError("network_error", err instanceof Error ? err.message : String(err));
    }
    try {
      return await readBoundedResponse(response, maxBytes, guard.signal);
    } catch (err) {
      if (guard.isTimedOut()) {
        throw new PackMoldError("timeout", "filter mirror response timed out");
      }
      throw err;
    }
  } finally {
    guard.cleanup();
  }
}

/**
 * Fetch and mold `filters/v1/head.json` (`redirect: "error"`, `<= 16 KiB` decompressed).
 */
export async function runFetchFilterHead(
  fetchImpl,
  filterMirrorOrigin,
  limits,
  { signal = undefined, timeoutMs = DEFAULT_FILTER_FETCH_TIMEOUT_MS } = {}
) {
  const bytes = await fetchMirrorFilterBytes(
    fetchImpl,
    `${filterMirrorOrigin}/${FILTER_HEAD_MANIFEST_PATH}`,
    MAX_FILTER_HEAD_JSON_BYTES,
    signal,
    timeoutMs
  );
  return parseFilterHeadManifest(bytes, limits);
}

/**
 * Fetch (or restore from immutable OPFS cache) a content-addressed filter object
 * (`epochs/*.ngf1`, `index/*.json`, or `tails/*.ngf1`) with exact `byteLen` and `SHA-256` checks.
 *
 * Pass `opfsCache` ONLY for immutable `epochs/*.ngf1` and `index/*.json` (never for rolling tails).
 */
export async function runFetchFilterObject(
  fetchImpl,
  filterMirrorOrigin,
  desc,
  maxBytes,
  opfsCache = null,
  { signal = undefined, timeoutMs = DEFAULT_FILTER_FETCH_TIMEOUT_MS } = {}
) {
  if (opfsCache !== null) {
    try {
      const cached = await opfsCache.loadObject(desc.parsedPath, maxBytes);
      if (cached !== null) {
        if (cached.byteLength === desc.byteLen && (await sha256Hex(cached)) === desc.sha256) {
          return Object.freeze({ bytes: cached, fromCache: true });
        }
        await opfsCache.deleteObject(desc.parsedPath);
      }
    } catch {
      try {
        await opfsCache.deleteObject(desc.parsedPath);
      } catch {
        // Best-effort eviction of corrupt cache entry.
      }
    }
  }

  const bytes = await fetchMirrorFilterBytes(
    fetchImpl,
    `${filterMirrorOrigin}/${desc.path}`,
    maxBytes,
    signal,
    timeoutMs
  );
  if (bytes.byteLength !== desc.byteLen) {
    throw new PackMoldError(
      "filter_integrity_mismatch",
      `filter object byte_len mismatch: got ${bytes.byteLength}, expected ${desc.byteLen}`
    );
  }
  const actualSha = await sha256Hex(bytes);
  if (actualSha !== desc.sha256) {
    throw new PackMoldError(
      "filter_integrity_mismatch",
      `filter object sha256 mismatch: got ${actualSha}, expected ${desc.sha256}`
    );
  }
  if (opfsCache !== null) {
    try {
      await opfsCache.saveObject(desc.parsedPath, bytes, maxBytes);
    } catch {
      // Best-effort OPFS cache persistence (e.g. quota exceeded); verified bytes still return.
    }
  }
  return Object.freeze({ bytes, fromCache: false });
}

/**
 * `PRIV-01` gRPC-Web filter unary RPC gate: permits strictly `GetBlockDetails` and
 * `GetTransactionDetails` (refuses `WalletGetBalance` fail-closed).
 */
export async function callGrpcWebUnary(
  fetchImpl,
  rpcOrigin,
  grpcPath,
  framedReqBytes,
  limits,
  { signal = undefined, timeoutMs = DEFAULT_RPC_TIMEOUT_MS } = {}
) {
  const allowedPaths = new Set([
    limits.rpcPathGetBlockDetails,
    limits.rpcPathGetTransactionDetails,
  ]);
  return postGrpcWebUnary(fetchImpl, rpcOrigin, grpcPath, framedReqBytes, limits, allowedPaths, {
    signal,
    timeoutMs,
  });
}

/**
 * Mold a raw JSON error thrown by `NocketFilterScanner` into a closed `NocketError`.
 */
export function moldScannerError(err, limits) {
  if (typeof err === "string") {
    try {
      const parsed = JSON.parse(err);
      if (isPlainObject(parsed) && Object.keys(parsed).length === 1 && typeof parsed.code === "string") {
        if (limits.scannerErrorCodes.has(parsed.code)) {
          return Object.freeze({ kind: "kernel_scanner", code: parsed.code });
        }
        return Object.freeze({ kind: "unrecognized_kernel_code", rawCode: parsed.code });
      }
    } catch {
      // Fall through to generic vane error.
    }
  }
  return toVaneError(err, "scanner_error");
}

function parseJsonString(rawJson, label) {
  if (typeof rawJson !== "string") {
    throw new PackMoldError("invalid_wasm_json", `${label} must be a string`);
  }
  try {
    return JSON.parse(rawJson);
  } catch {
    throw new PackMoldError("invalid_wasm_json", `${label} is invalid JSON`);
  }
}

/**
 * Total mold over `NocketFilterScanner.scanFilterBatch()` JSON.
 */
export function moldFilterScanResult(rawJson, limits) {
  const parsed = parseJsonString(rawJson, "scanFilterBatch");
  assertExactOwnKeys(parsed, SCAN_RESULT_KEYS, "invalid_wasm_json", "scanResult");
  const firstHeight = parseCanonicalU64String(parsed.first_height, "invalid_wasm_json", "first_height");
  const lastHeight = parseCanonicalU64String(parsed.last_height, "invalid_wasm_json", "last_height");
  if (firstHeight > lastHeight) {
    throw new PackMoldError("invalid_wasm_json", "scanResult first_height > last_height");
  }
  const filterCount = parsePositiveSafeInt(parsed.filter_count, "invalid_wasm_json", "filter_count");
  const endFilterHeader = parseHex64(
    parsed.end_filter_header,
    "invalid_wasm_json",
    "end_filter_header"
  );
  const tipBlockId = parseBase58Digest(
    parsed.tip_block_id,
    limits.maxBase58Len,
    "invalid_wasm_json",
    "tip_block_id"
  );
  if (
    !Array.isArray(parsed.hit_heights) ||
    !Array.isArray(parsed.hit_block_ids) ||
    parsed.hit_heights.length !== parsed.hit_block_ids.length
  ) {
    throw new PackMoldError("invalid_wasm_json", "scanResult hit arrays length mismatch");
  }
  const hits = [];
  for (let i = 0; i < parsed.hit_heights.length; i += 1) {
    const height = parseCanonicalU64String(
      parsed.hit_heights[i],
      "invalid_wasm_json",
      `hit_heights[${i}]`
    );
    const blockId = parseBase58Digest(
      parsed.hit_block_ids[i],
      limits.maxBase58Len,
      "invalid_wasm_json",
      `hit_block_ids[${i}]`
    );
    hits.push(Object.freeze({ height, blockId }));
  }
  const headerBoundCount = parseSafeNonNegInt(
    parsed.header_bound_count,
    "invalid_wasm_json",
    "header_bound_count"
  );
  if (typeof parsed.already_scanned !== "boolean") {
    throw new PackMoldError("invalid_wasm_json", "already_scanned must be boolean");
  }
  return Object.freeze({
    firstHeight,
    lastHeight,
    filterCount,
    endFilterHeader,
    tipBlockId,
    hits: Object.freeze(hits),
    headerBoundCount,
    alreadyScanned: parsed.already_scanned,
  });
}

/**
 * Total mold over `NocketFilterScanner.finalizeBlockDetails()` JSON.
 */
export function moldHitBlockStart(rawJson, limits) {
  const parsed = parseJsonString(rawJson, "finalizeBlockDetails");
  assertExactOwnKeys(parsed, HIT_BLOCK_START_KEYS, "invalid_wasm_json", "hitBlockStart");
  const height = parseCanonicalU64String(parsed.height, "invalid_wasm_json", "height");
  const blockId = parseBase58Digest(
    parsed.block_id,
    limits.maxBase58Len,
    "invalid_wasm_json",
    "block_id"
  );
  if (!Array.isArray(parsed.tx_ids) || parsed.tx_ids.length > limits.maxTxsPerBlock) {
    throw new PackMoldError("invalid_wasm_json", "tx_ids must be an array <= maxTxsPerBlock");
  }
  const txIds = parsed.tx_ids.map((id, i) =>
    parseBase58Digest(id, limits.maxBase58Len, "invalid_wasm_json", `tx_ids[${i}]`)
  );
  return Object.freeze({ height, blockId, txIds: Object.freeze(txIds) });
}

/**
 * Total mold over `NocketFilterScanner.commitHitBlock()` JSON.
 */
export function moldHitBlockCommit(rawJson, limits) {
  const parsed = parseJsonString(rawJson, "commitHitBlock");
  assertExactOwnKeys(parsed, HIT_BLOCK_COMMIT_KEYS, "invalid_wasm_json", "hitBlockCommit");
  const height = parseCanonicalU64String(parsed.height, "invalid_wasm_json", "height");
  const blockId = parseBase58Digest(
    parsed.block_id,
    limits.maxBase58Len,
    "invalid_wasm_json",
    "block_id"
  );
  if (typeof parsed.header_verified !== "boolean") {
    throw new PackMoldError("invalid_wasm_json", "header_verified must be boolean");
  }
  const touchedCount = parseSafeNonNegInt(parsed.touched_count, "invalid_wasm_json", "touched_count");
  const appliedBlockCount = parseSafeNonNegInt(
    parsed.applied_block_count,
    "invalid_wasm_json",
    "applied_block_count"
  );
  return Object.freeze({
    height,
    blockId,
    headerVerified: parsed.header_verified,
    touchedCount,
    appliedBlockCount,
  });
}

function moldBalanceEntry(raw, limits, label) {
  assertExactOwnKeys(raw, IDENTITY_BALANCE_KEYS, "invalid_wasm_json", label);
  const firstName = parseBase58Digest(
    raw.first_name,
    limits.maxBase58Len,
    "invalid_wasm_json",
    `${label}.first_name`
  );
  const totalReceived = parseCanonicalU128String(
    raw.total_received,
    "invalid_wasm_json",
    `${label}.total_received`
  );
  const exactSpent = parseCanonicalU128String(
    raw.exact_spent,
    "invalid_wasm_json",
    `${label}.exact_spent`
  );
  const ambiguousCount = parseCanonicalU64String(
    raw.ambiguous_count,
    "invalid_wasm_json",
    `${label}.ambiguous_count`
  );
  const ambiguousMaxSum = parseCanonicalU128String(
    raw.ambiguous_max_sum,
    "invalid_wasm_json",
    `${label}.ambiguous_max_sum`
  );
  if (!Array.isArray(raw.ambiguous_spends)) {
    throw new PackMoldError("invalid_wasm_json", `${label}.ambiguous_spends must be an array`);
  }
  const ambiguousSpends = raw.ambiguous_spends.map((s, i) => {
    assertExactOwnKeys(s, AMBIGUOUS_SPEND_KEYS, "invalid_wasm_json", `${label}.ambiguous_spends[${i}]`);
    return Object.freeze({
      txId: parseBase58Digest(
        s.tx_id,
        limits.maxBase58Len,
        "invalid_wasm_json",
        `${label}.ambiguous_spends[${i}].tx_id`
      ),
      height: parseCanonicalU64String(
        s.height,
        "invalid_wasm_json",
        `${label}.ambiguous_spends[${i}].height`
      ),
      maxNicks: parseCanonicalU64String(
        s.max_nicks,
        "invalid_wasm_json",
        `${label}.ambiguous_spends[${i}].max_nicks`
      ),
    });
  });
  const incompleteCoinbaseCount = parseCanonicalU64String(
    raw.incomplete_coinbase_count,
    "invalid_wasm_json",
    `${label}.incomplete_coinbase_count`
  );
  if (!Array.isArray(raw.incomplete_coinbase_heights)) {
    throw new PackMoldError(
      "invalid_wasm_json",
      `${label}.incomplete_coinbase_heights must be an array`
    );
  }
  const incompleteCoinbaseHeights = raw.incomplete_coinbase_heights.map((h, i) =>
    parseCanonicalU64String(
      h,
      "invalid_wasm_json",
      `${label}.incomplete_coinbase_heights[${i}]`
    )
  );

  if (!isPlainObject(raw.status)) {
    throw new PackMoldError("invalid_wasm_json", `${label}.status must be a plain object`);
  }
  let status;
  if (raw.status.tag === "exact") {
    assertExactOwnKeys(
      raw.status,
      new Set(["tag", "balance_nicks"]),
      "invalid_wasm_json",
      `${label}.status`
    );
    status = Object.freeze({
      tag: "exact",
      balanceNicks: parseCanonicalU128String(
        raw.status.balance_nicks,
        "invalid_wasm_json",
        `${label}.status.balance_nicks`
      ),
    });
  } else if (raw.status.tag === "bounded") {
    assertExactOwnKeys(
      raw.status,
      new Set(["tag", "min_nicks", "max_nicks"]),
      "invalid_wasm_json",
      `${label}.status`
    );
    const minNicks = parseCanonicalU128String(
      raw.status.min_nicks,
      "invalid_wasm_json",
      `${label}.status.min_nicks`
    );
    const maxNicks =
      raw.status.max_nicks === null
        ? null
        : parseCanonicalU128String(
            raw.status.max_nicks,
            "invalid_wasm_json",
            `${label}.status.max_nicks`
          );
    status = Object.freeze({ tag: "bounded", minNicks, maxNicks });
  } else if (raw.status.tag === "underflow") {
    assertExactOwnKeys(
      raw.status,
      new Set(["tag", "total_received", "exact_spent"]),
      "invalid_wasm_json",
      `${label}.status`
    );
    status = Object.freeze({
      tag: "underflow",
      totalReceived: parseCanonicalU128String(
        raw.status.total_received,
        "invalid_wasm_json",
        `${label}.status.total_received`
      ),
      exactSpent: parseCanonicalU128String(
        raw.status.exact_spent,
        "invalid_wasm_json",
        `${label}.status.exact_spent`
      ),
    });
  } else {
    throw new PackMoldError("invalid_wasm_json", `${label}.status has unknown tag`);
  }

  return Object.freeze({
    firstName,
    totalReceived,
    exactSpent,
    ambiguousCount,
    ambiguousMaxSum,
    ambiguousSpends: Object.freeze(ambiguousSpends),
    incompleteCoinbaseCount,
    incompleteCoinbaseHeights: Object.freeze(incompleteCoinbaseHeights),
    status,
  });
}

/**
 * Total mold over `NocketFilterScanner.balancesJson()`.
 */
export function moldIdentityBalances(rawJson, limits) {
  const parsed = parseJsonString(rawJson, "balancesJson");
  if (!Array.isArray(parsed)) {
    throw new PackMoldError("invalid_wasm_json", "balancesJson must be an array");
  }
  return Object.freeze(parsed.map((item, i) => moldBalanceEntry(item, limits, `balances[${i}]`)));
}

/**
 * Total mold over `NocketFilterScanner.statusJson()` (8 exact keys; explicit nullability for
 * unfinalized fresh scanners with zero `?? 0n` / `?? ""` fallbacks — `TC-20`).
 */
export function moldScannerStatus(rawJson, limits) {
  const parsed = parseJsonString(rawJson, "statusJson");
  assertExactOwnKeys(parsed, SCANNER_STATUS_KEYS, "invalid_wasm_json", "scannerStatus");

  const firstHeight =
    parsed.first_height === null
      ? null
      : parseCanonicalU64String(parsed.first_height, "invalid_wasm_json", "status.first_height");

  const tipAllNull =
    parsed.tip_height === null &&
    parsed.tip_block_id === null &&
    parsed.tip_filter_header === null;
  const tipNoneNull =
    parsed.tip_height !== null &&
    parsed.tip_block_id !== null &&
    parsed.tip_filter_header !== null;
  if (!tipAllNull && !tipNoneNull) {
    throw new PackMoldError(
      "invalid_wasm_json",
      "scannerStatus tip_* fields must be either all null or all non-null"
    );
  }

  const tipHeight = tipAllNull
    ? null
    : parseCanonicalU64String(parsed.tip_height, "invalid_wasm_json", "status.tip_height");
  const tipBlockId = tipAllNull
    ? null
    : parseBase58Digest(
        parsed.tip_block_id,
        limits.maxBase58Len,
        "invalid_wasm_json",
        "status.tip_block_id"
      );
  const tipFilterHeader = tipAllNull
    ? null
    : parseHex64(parsed.tip_filter_header, "invalid_wasm_json", "status.tip_filter_header");

  const headerBoundCount = parseSafeNonNegInt(
    parsed.header_bound_count,
    "invalid_wasm_json",
    "status.header_bound_count"
  );
  const appliedBlockCount = parseSafeNonNegInt(
    parsed.applied_block_count,
    "invalid_wasm_json",
    "status.applied_block_count"
  );

  if (!Array.isArray(parsed.watchlist) || parsed.watchlist.length > limits.maxWatchlistLen) {
    throw new PackMoldError("invalid_wasm_json", "status.watchlist invalid");
  }
  const watchlist = parsed.watchlist.map((id, i) =>
    parseBase58Digest(id, limits.maxBase58Len, "invalid_wasm_json", `status.watchlist[${i}]`)
  );
  if (!Array.isArray(parsed.balances)) {
    throw new PackMoldError("invalid_wasm_json", "status.balances must be an array");
  }
  const balances = parsed.balances.map((item, i) =>
    moldBalanceEntry(item, limits, `status.balances[${i}]`)
  );

  return Object.freeze({
    firstHeight,
    tipHeight,
    tipBlockId,
    tipFilterHeader,
    headerBoundCount,
    appliedBlockCount,
    watchlist: Object.freeze(watchlist),
    balances: Object.freeze(balances),
  });
}

/**
 * Compose the single closed 14-key `FilterSyncStatus` record from kernel peek + 6 explicit edge keys.
 */
export function composeFilterStatus(kernelStatus, edgeFields) {
  if (!isPlainObject(kernelStatus)) {
    throw new PackMoldError("invalid_wasm_json", "kernelStatus must be a plain object");
  }
  assertExactOwnKeys(edgeFields, FILTER_EDGE_STATUS_KEYS, "invalid_wasm_json", "filterEdgeStatus");
  if (!VALID_FILTER_STATES.has(edgeFields.state)) {
    throw new PackMoldError("invalid_wasm_json", `invalid filter status state: ${String(edgeFields.state)}`);
  }
  if (!VALID_STORAGE_MODES.has(edgeFields.storage)) {
    throw new PackMoldError("invalid_wasm_json", `invalid filter storage mode: ${String(edgeFields.storage)}`);
  }
  const cachedEpochs = parseSafeNonNegInt(edgeFields.cachedEpochs, "invalid_wasm_json", "cachedEpochs");
  const downloadedEpochs = parseSafeNonNegInt(
    edgeFields.downloadedEpochs,
    "invalid_wasm_json",
    "downloadedEpochs"
  );
  if (typeof edgeFields.restoredFromOpfs !== "boolean") {
    throw new PackMoldError("invalid_wasm_json", "restoredFromOpfs must be boolean");
  }
  if (edgeFields.error !== null && !isPlainObject(edgeFields.error)) {
    throw new PackMoldError("invalid_wasm_json", "filter status error must be null or an error object");
  }
  return Object.freeze({
    state: edgeFields.state,
    storage: edgeFields.storage,
    cachedEpochs,
    downloadedEpochs,
    restoredFromOpfs: edgeFields.restoredFromOpfs,
    error: edgeFields.error,
    firstHeight: kernelStatus.firstHeight,
    tipHeight: kernelStatus.tipHeight,
    tipBlockId: kernelStatus.tipBlockId,
    tipFilterHeader: kernelStatus.tipFilterHeader,
    headerBoundCount: kernelStatus.headerBoundCount,
    appliedBlockCount: kernelStatus.appliedBlockCount,
    watchlist: kernelStatus.watchlist,
    balances: kernelStatus.balances,
  });
}

function requireVerifier(getVerifier) {
  const verifier = typeof getVerifier === "function" ? getVerifier() : null;
  if (verifier === null || verifier === undefined) {
    throw new PackMoldError(
      "verifier_unavailable",
      "PoW verifier handle is required for private filter scanning"
    );
  }
  return verifier;
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) {
    throw new PackMoldError("aborted", "filter scan aborted");
  }
}

async function resolveHitBlock({
  scanner,
  getVerifier,
  encodeBlockReq,
  encodeTxReq,
  filterConfig,
  limits,
  fetchImpl,
  hit,
  signal,
  rpcTimeoutMs,
}) {
  throwIfAborted(signal);
  scanner.beginHitBlock(
    hit.height,
    hit.blockId,
    filterConfig.requiredK,
    filterConfig.rpcOrigins.length
  );
  try {
    const blockReqBytes = encodeBlockReq(hit.height);
    const blockCalls = filterConfig.rpcOrigins.map(async (origin, upstreamId) => {
      try {
        const res = await callGrpcWebUnary(
          fetchImpl,
          origin,
          limits.rpcPathGetBlockDetails,
          blockReqBytes,
          limits,
          { signal, timeoutMs: rpcTimeoutMs }
        );
        return { ok: true, upstreamId, res };
      } catch (err) {
        if (
          (signal && signal.aborted) ||
          (err instanceof PackMoldError &&
            (err.code === "disallowed_rpc_path" || err.code === "invalid_rpc_request"))
        ) {
          throw err;
        }
        const isTimeout = err instanceof PackMoldError && err.code === "timeout";
        return { ok: false, upstreamId, isTimeout };
      }
    });
    const blockResults = await Promise.all(blockCalls);
    throwIfAborted(signal);
    for (const r of blockResults) {
      if (r.ok) {
        scanner.pushBlockDetailsFrame(r.upstreamId, r.res.bytes, r.res.httpGrpcStatusOk);
      } else {
        scanner.pushBlockDetailsFailure(r.upstreamId, r.isTimeout);
      }
    }

    const blockStart = moldHitBlockStart(scanner.finalizeBlockDetails(), limits);
    const chunkSize = limits.maxConcurrentTxRounds;
    for (let base = 0; base < blockStart.txIds.length; base += chunkSize) {
      throwIfAborted(signal);
      const end = Math.min(blockStart.txIds.length, base + chunkSize);
      const txChunkPromises = [];
      for (let txIdx = base; txIdx < end; txIdx += 1) {
        const txReqBytes = encodeTxReq(blockStart.txIds[txIdx]);
        const perUpstream = filterConfig.rpcOrigins.map(async (origin, upstreamId) => {
          try {
            const res = await callGrpcWebUnary(
              fetchImpl,
              origin,
              limits.rpcPathGetTransactionDetails,
              txReqBytes,
              limits,
              { signal, timeoutMs: rpcTimeoutMs }
            );
            return { ok: true, txIdx, upstreamId, res };
          } catch (err) {
            if (
              (signal && signal.aborted) ||
              (err instanceof PackMoldError &&
                (err.code === "disallowed_rpc_path" || err.code === "invalid_rpc_request"))
            ) {
              throw err;
            }
            const isTimeout = err instanceof PackMoldError && err.code === "timeout";
            return { ok: false, txIdx, upstreamId, isTimeout };
          }
        });
        txChunkPromises.push(Promise.all(perUpstream));
      }

      const chunkResults = await Promise.all(txChunkPromises);
      throwIfAborted(signal);
      for (let i = 0; i < chunkResults.length; i += 1) {
        const txIdx = base + i;
        for (const r of chunkResults[i]) {
          if (r.ok) {
            scanner.pushTxDetailsFrame(txIdx, r.upstreamId, r.res.bytes, r.res.httpGrpcStatusOk);
          } else {
            scanner.pushTxDetailsFailure(txIdx, r.upstreamId, r.isTimeout);
          }
        }
        scanner.finalizeTxDetails(txIdx);
      }
    }

    throwIfAborted(signal);
    const verifier = requireVerifier(getVerifier);
    return moldHitBlockCommit(scanner.commitHitBlock(verifier), limits);
  } finally {
    scanner.abortHitBlock();
  }
}

/**
 * Thin fetch/frame/poke private filter scan coordinator (`TC-02`, `TC-22`).
 * All reorg rollback, prefix-checkpoint verification, quorum cross-checking, and ledger
 * accounting run strictly inside `NocketFilterScanner` (WASM).
 */
export async function runPrivateFilterScan({
  scanner,
  getVerifier,
  encodeBlockReq,
  encodeTxReq,
  filterConfig,
  limits,
  fetchImpl,
  opfsCache = null,
  storage = "memory",
  restoredFromOpfs = false,
  signal = undefined,
  rpcTimeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  fetchTimeoutMs = DEFAULT_FILTER_FETCH_TIMEOUT_MS,
  onProgress = undefined,
}) {
  const initialKernel = moldScannerStatus(scanner.statusJson(), limits);
  if (initialKernel.watchlist.length === 0) {
    return composeFilterStatus(initialKernel, {
      state: "idle",
      storage,
      cachedEpochs: 0,
      downloadedEpochs: 0,
      restoredFromOpfs,
      error: null,
    });
  }

  throwIfAborted(signal);
  requireVerifier(getVerifier);
  const head = await runFetchFilterHead(fetchImpl, filterConfig.filterMirrorOrigin, limits, {
    signal,
    timeoutMs: fetchTimeoutMs,
  });

  if (
    filterConfig.expectedFirstHeight !== null &&
    head.firstHeight !== filterConfig.expectedFirstHeight
  ) {
    throw new PackMoldError(
      "first_height_changed",
      "mirror first_height disagrees with configured expectedFirstHeight"
    );
  }

  const batches = [];
  if (head.index !== null) {
    throwIfAborted(signal);
    const indexRes = await runFetchFilterObject(
      fetchImpl,
      filterConfig.filterMirrorOrigin,
      head.index,
      MAX_FILTER_INDEX_JSON_BYTES,
      opfsCache,
      { signal, timeoutMs: fetchTimeoutMs }
    );
    const indexManifest = parseFilterIndexManifest(indexRes.bytes, head.index, limits);
    for (const ep of indexManifest.epochs) {
      batches.push({ desc: ep, cacheable: true });
    }
  }
  if (head.tail !== null) {
    batches.push({ desc: head.tail, cacheable: false });
  }

  let cachedEpochs = 0;
  let downloadedEpochs = 0;

  for (const { desc, cacheable } of batches) {
    throwIfAborted(signal);
    const objRes = await runFetchFilterObject(
      fetchImpl,
      filterConfig.filterMirrorOrigin,
      desc,
      limits.maxFilterBatchBytes,
      cacheable ? opfsCache : null,
      { signal, timeoutMs: fetchTimeoutMs }
    );
    if (cacheable) {
      if (objRes.fromCache) {
        cachedEpochs += 1;
      } else {
        downloadedEpochs += 1;
      }
    }

    throwIfAborted(signal);
    try {
      const verifier = requireVerifier(getVerifier);
      const scanRes = moldFilterScanResult(
        scanner.scanFilterBatch(
          objRes.bytes,
          desc.prevFilterHeader,
          desc.endFilterHeader,
          desc.firstHeight,
          desc.lastHeight,
          verifier
        ),
        limits
      );

      if (!scanRes.alreadyScanned) {
        for (const hit of scanRes.hits) {
          await resolveHitBlock({
            scanner,
            getVerifier,
            encodeBlockReq,
            encodeTxReq,
            filterConfig,
            limits,
            fetchImpl,
            hit,
            signal,
            rpcTimeoutMs,
          });
        }
      }

      scanner.markBatchScanned(desc.firstHeight);
    } catch (err) {
      scanner.abortPendingBatch();
      throw err;
    }

    if (typeof onProgress === "function") {
      const progressKernel = moldScannerStatus(scanner.statusJson(), limits);
      onProgress(
        composeFilterStatus(progressKernel, {
          state: "scanning",
          storage,
          cachedEpochs,
          downloadedEpochs,
          restoredFromOpfs,
          error: null,
        })
      );
    }
  }

  throwIfAborted(signal);
  const finalVerifier = requireVerifier(getVerifier);
  scanner.finalizeScan(
    head.firstHeight,
    head.tipHeight,
    head.tipBlockId,
    head.tipFilterHeader,
    finalVerifier
  );

  const finalKernel = moldScannerStatus(scanner.statusJson(), limits);
  return composeFilterStatus(finalKernel, {
    state: "synced",
    storage,
    cachedEpochs,
    downloadedEpochs,
    restoredFromOpfs,
    error: null,
  });
}
