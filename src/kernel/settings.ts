/**
 * Pure multi-RPC, privacy, and network-provenance settings molds.
 *
 * Single owner of `coinbaseTimelockBlocks` and `autoLockMinutes`.
 */

export type NetworkId = "mainnet" | "testnet";
export type DecoyCount = 0 | 4 | 8;

export interface RpcEndpointConfig {
  readonly origin: string;
  readonly label: string;
  readonly enabled: boolean;
}

export interface WalletSettings {
  readonly networkId: NetworkId;
  readonly rpcEndpoints: readonly RpcEndpointConfig[];
  readonly requiredK: number;
  readonly mirrorOrigin: string;
  readonly decoyCount: DecoyCount;
  readonly coinbaseTimelockBlocks: bigint;
  readonly autoLockMinutes: number;
  readonly fiatPriceEnabled: boolean;
}

export type SettingsErrorCode =
  | "invalid_network"
  | "invalid_origin"
  | "duplicate_rpc_origin"
  | "no_enabled_rpcs"
  | "invalid_quorum_k"
  | "invalid_decoy_count"
  | "invalid_coinbase_timelock"
  | "invalid_auto_lock_minutes"
  | "invalid_fiat_flag"
  | "invalid_rpc_label";

export type SettingsValidationResult =
  | { readonly ok: true; readonly settings: WalletSettings }
  | { readonly ok: false; readonly code: SettingsErrorCode; readonly detail: string };

export const MIN_COINBASE_TIMELOCK_BLOCKS = 1n;
export const MAX_COINBASE_TIMELOCK_BLOCKS = 1_000_000n;
export const MIN_AUTO_LOCK_MINUTES = 1;
export const MAX_AUTO_LOCK_MINUTES = 1_440;

export function isValidCoinbaseTimelockBlocks(value: unknown): value is bigint {
  return (
    typeof value === "bigint" &&
    value >= MIN_COINBASE_TIMELOCK_BLOCKS &&
    value <= MAX_COINBASE_TIMELOCK_BLOCKS
  );
}

export function isValidAutoLockMinutes(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= MIN_AUTO_LOCK_MINUTES &&
    value <= MAX_AUTO_LOCK_MINUTES
  );
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]"]);
const VALID_DECOY_COUNTS = new Set<number>([0, 4, 8]);
const TWO_PART_PUBLIC_SUFFIXES = new Set([
  "co.uk",
  "org.uk",
  "ac.uk",
  "gov.uk",
  "com.au",
  "net.au",
  "org.au",
  "co.nz",
  "co.jp",
  "or.jp",
  "ne.jp",
  "com.br",
  "com.cn",
  "com.sg",
  "com.hk",
  "co.kr",
  "co.in",
  "co.za",
]);

export const DEFAULT_WALLET_SETTINGS: WalletSettings = Object.freeze({
  networkId: "mainnet",
  rpcEndpoints: Object.freeze([
    Object.freeze({
      origin: "https://grpc.nockanalytics.com",
      label: "Nock Analytics",
      enabled: true,
    }),
    Object.freeze({
      origin: "https://rpc.nockchain.net",
      label: "Nockchain Public",
      enabled: false,
    }),
  ]),
  requiredK: 1,
  mirrorOrigin: "https://snapshots.nockanalytics.com",
  decoyCount: 4,
  coinbaseTimelockBlocks: 100n,
  autoLockMinutes: 15,
  fiatPriceEnabled: false,
});

export function codeUnitCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Strict URL origin mold: allows only HTTPS or loopback HTTP origins with zero credentials,
 * query strings, fragments, or non-root paths.
 */
export function normalizeOrigin(raw: string): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    /\s/.test(trimmed) ||
    trimmed.includes("@") ||
    trimmed.includes("?") ||
    trimmed.includes("#")
  ) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return null;
  }
  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    return null;
  }
  if (parsed.pathname !== "/") {
    return null;
  }
  // Reject dot-segment paths like `https://example.com/a/..` that URL normalizes to `/`.
  const schemeSepIdx = trimmed.indexOf("://");
  if (schemeSepIdx === -1) {
    return null;
  }
  const firstSlashAfterHost = trimmed.indexOf("/", schemeSepIdx + 3);
  if (firstSlashAfterHost !== -1 && firstSlashAfterHost !== trimmed.length - 1) {
    return null;
  }

  const isHttps = parsed.protocol === "https:";
  const isLoopbackHttp = parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname);
  if (!isHttps && !isLoopbackHttp) {
    return null;
  }

  return parsed.origin;
}

/**
 * Validate and normalize a full `WalletSettings` object fail-closed.
 */
export function validateSettings(candidate: WalletSettings): SettingsValidationResult {
  if (candidate.networkId !== "mainnet" && candidate.networkId !== "testnet") {
    return {
      ok: false,
      code: "invalid_network",
      detail: "networkId must be 'mainnet' or 'testnet'",
    };
  }

  const mirrorOrigin = normalizeOrigin(candidate.mirrorOrigin);
  if (mirrorOrigin === null) {
    return {
      ok: false,
      code: "invalid_origin",
      detail: "mirrorOrigin must be a valid HTTPS or loopback HTTP origin",
    };
  }

  if (!Array.isArray(candidate.rpcEndpoints)) {
    return {
      ok: false,
      code: "no_enabled_rpcs",
      detail: "rpcEndpoints must be an array",
    };
  }

  const seenOrigins = new Set<string>();
  const normalizedEndpoints: RpcEndpointConfig[] = [];
  let enabledCount = 0;

  for (const ep of candidate.rpcEndpoints) {
    const origin = normalizeOrigin(ep.origin);
    if (origin === null) {
      return {
        ok: false,
        code: "invalid_origin",
        detail: "RPC endpoint origin must be a valid HTTPS or loopback HTTP origin",
      };
    }
    if (seenOrigins.has(origin)) {
      return {
        ok: false,
        code: "duplicate_rpc_origin",
        detail: `Duplicate RPC endpoint origin: ${origin}`,
      };
    }
    if (typeof ep.label !== "string") {
      return {
        ok: false,
        code: "invalid_rpc_label",
        detail: "RPC endpoint label must be a string",
      };
    }
    const label = ep.label.trim();
    if (label.length === 0 || label.length > 64) {
      return {
        ok: false,
        code: "invalid_rpc_label",
        detail: "RPC endpoint label must be 1..=64 non-whitespace characters",
      };
    }
    if (typeof ep.enabled !== "boolean") {
      return {
        ok: false,
        code: "invalid_origin",
        detail: "RPC endpoint enabled flag must be a boolean",
      };
    }
    seenOrigins.add(origin);
    if (ep.enabled) {
      enabledCount += 1;
    }
    normalizedEndpoints.push(Object.freeze({ origin, label, enabled: ep.enabled }));
  }

  if (enabledCount === 0) {
    return {
      ok: false,
      code: "no_enabled_rpcs",
      detail: "At least one RPC endpoint must be enabled",
    };
  }

  if (
    !Number.isSafeInteger(candidate.requiredK) ||
    candidate.requiredK < 1 ||
    candidate.requiredK > enabledCount
  ) {
    return {
      ok: false,
      code: "invalid_quorum_k",
      detail: `requiredK must be an integer between 1 and enabled RPC count (${enabledCount})`,
    };
  }

  if (!VALID_DECOY_COUNTS.has(candidate.decoyCount)) {
    return {
      ok: false,
      code: "invalid_decoy_count",
      detail: "decoyCount must be 0, 4, or 8",
    };
  }

  if (!isValidCoinbaseTimelockBlocks(candidate.coinbaseTimelockBlocks)) {
    return {
      ok: false,
      code: "invalid_coinbase_timelock",
      detail: `coinbaseTimelockBlocks must be a bigint in [${MIN_COINBASE_TIMELOCK_BLOCKS}, ${MAX_COINBASE_TIMELOCK_BLOCKS}]`,
    };
  }

  if (!isValidAutoLockMinutes(candidate.autoLockMinutes)) {
    return {
      ok: false,
      code: "invalid_auto_lock_minutes",
      detail: `autoLockMinutes must be an integer in [${MIN_AUTO_LOCK_MINUTES}, ${MAX_AUTO_LOCK_MINUTES}]`,
    };
  }

  if (typeof candidate.fiatPriceEnabled !== "boolean") {
    return {
      ok: false,
      code: "invalid_fiat_flag",
      detail: "fiatPriceEnabled must be a boolean",
    };
  }

  return {
    ok: true,
    settings: Object.freeze({
      networkId: candidate.networkId,
      rpcEndpoints: Object.freeze(normalizedEndpoints),
      requiredK: candidate.requiredK,
      mirrorOrigin,
      decoyCount: candidate.decoyCount,
      coinbaseTimelockBlocks: candidate.coinbaseTimelockBlocks,
      autoLockMinutes: candidate.autoLockMinutes,
      fiatPriceEnabled: candidate.fiatPriceEnabled,
    }),
  };
}

/**
 * Compute deterministic chain-provenance string for UTXO cache scoping.
 *
 * Commits strictly to chain-affecting fields (`networkId`, `mirrorOrigin`, `requiredK`,
 * `coinbaseTimelockBlocks`, sorted enabled RPC origins) and is invariant to local UX/privacy
 * preferences (`decoyCount`, `autoLockMinutes`, `fiatPriceEnabled`).
 */
export function computeNetworkProvenance(settings: WalletSettings): string {
  const validated = validateSettings(settings);
  if (!validated.ok) {
    throw new Error(`Cannot compute provenance for invalid settings (${validated.code}): ${validated.detail}`);
  }
  const normalized = validated.settings;
  const sortedEnabledOrigins = normalized.rpcEndpoints
    .filter((ep) => ep.enabled)
    .map((ep) => ep.origin)
    .sort(codeUnitCompare);

  return `v1|net=${normalized.networkId}|mirror=${normalized.mirrorOrigin}|k=${normalized.requiredK}|cb=${normalized.coinbaseTimelockBlocks.toString()}|rpcs=${sortedEnabledOrigins.join(",")}`;
}

/**
 * Extract the registrable domain (eTLD+1) from a normalized origin URL, or the literal
 * host for IP/single-label addresses. Pure string/URL inspection (zero I/O).
 */
export function extractRegistrableDomain(origin: string): string | null {
  let host: string;
  try {
    host = new URL(origin).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return null;
  }
  if (host.length === 0) {
    return null;
  }
  if (host.startsWith("[") || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    return host;
  }
  const labels = host.split(".").filter((part) => part.length > 0);
  if (labels.length <= 2) {
    return labels.join(".");
  }
  const lastTwo = `${labels[labels.length - 2]}.${labels[labels.length - 1]}`;
  if (TWO_PART_PUBLIC_SUFFIXES.has(lastTwo) && labels.length >= 3) {
    return `${labels[labels.length - 3]}.${lastTwo}`;
  }
  return lastTwo;
}

/**
 * Returns `true` when every enabled RPC endpoint shares the same operator registrable
 * domain (eTLD+1) as `mirrorOrigin` — meaning a single operator controls both the
 * mirror/checkpoint source and every active RPC view (regardless of `requiredK`).
 */
export function hasSharedOperatorSingleRpc(settings: WalletSettings): boolean {
  const mirrorDomain = extractRegistrableDomain(settings.mirrorOrigin);
  if (mirrorDomain === null) {
    return false;
  }
  const enabled = settings.rpcEndpoints.filter((ep) => ep.enabled);
  if (enabled.length === 0) {
    return false;
  }
  return enabled.every((ep) => extractRegistrableDomain(ep.origin) === mirrorDomain);
}
