/**
 * Single-owner wallet transport constants, `WalletSettings` translation mold,
 * identity equality keys, timeout budgets, and non-reducer integrity tamper set
 * (`TC-01`, `TC-04`, `TC-05`, `SEC-05`, `SEC-06`, `SEC-07`, `SEC-08`, `SEC-12`).
 */

import {
  validateSettings,
  type DecoyCount,
  type WalletSettings,
} from "../kernel/settings";
import type { BroadcastResult } from "../kernel/transport";
import { MAINNET_DECOY_POOL } from "./decoy-pool";

/**
 * Operator mirror policy constant matching `https://snapshots.nockanalytics.com/filters/v1/head.json`.
 * Not exported by `nocket-wasm@3cad86c` / `nocket-web@3cad86c` (Attestation 2).
 */
export const MAINNET_FILTER_EXPECTED_FIRST_HEIGHT = 40_960n;

export const DEFAULT_DECOY_JITTER_MS = 250;
export const DEFAULT_SYNC_POLL_MS = 30_000;
export const DEFAULT_WALLET_RPC_TIMEOUT_MS = 10_000;
export const DEFAULT_BALANCE_PAGE_LIMIT = 200;
export const MAX_BATCH_SNAPSHOT_RETRIES = 2;
export const BATCH_SNAPSHOT_RETRY_BACKOFF_MS = 500;
export const MAX_FETCH_FIRST_NAMES = 64;
export const MAX_RPC_UPSTREAMS = 32;
export const MAX_OFFSCREEN_BATCH_TIMEOUT_MS = 180_000;
export const SW_RPC_TIMEOUT_OVERHEAD_MS = 5_000;
export const DEFAULT_CONTROL_RPC_TIMEOUT_MS = 30_000;
export const DEFAULT_LEADER_READY_TIMEOUT_MS = 15_000;
export const DEFAULT_RESET_COMPLETION_TIMEOUT_MS = 15_000;
export const DEFAULT_UI_CONTROL_RPC_TIMEOUT_MS =
  DEFAULT_CONTROL_RPC_TIMEOUT_MS + SW_RPC_TIMEOUT_OVERHEAD_MS;
export const DEFAULT_UI_BROADCAST_RPC_TIMEOUT_MS =
  DEFAULT_CONTROL_RPC_TIMEOUT_MS + DEFAULT_LEADER_READY_TIMEOUT_MS + 2 * SW_RPC_TIMEOUT_OVERHEAD_MS;
export const DEFAULT_UI_TX_ACCEPTED_RPC_TIMEOUT_MS =
  DEFAULT_CONTROL_RPC_TIMEOUT_MS + DEFAULT_LEADER_READY_TIMEOUT_MS + 2 * SW_RPC_TIMEOUT_OVERHEAD_MS;
export const MIN_POLL_INTERVAL_MS = 5_000;
export const MAX_POLL_INTERVAL_MS = 300_000;

/**
 * Closed allowlist of Nockchain `WalletSendTransaction` upstream error tokens that positively
 * prove the transaction was NOT admitted to the node's mempool (grounded in `nocket-wasm`
 * `RPC_ERROR_CODES`). Any post-dispatch `acceptedCount === 0` error outside this set MUST be
 * treated as indeterminate (`BroadcastIndeterminateError`) to prevent double-spend rollbacks.
 */
export const DEFINITIVE_BROADCAST_REJECTION_ERRORS: ReadonlySet<string> = new Set<string>([
  "operator_error:invalid_request",
  "operator_error:invalid_wire",
  "operator_error:permission_denied",
  "operator_error:nack_app_error",
  "operator_error:poke_failed",
]);

/**
 * Closed allowlist of pre-dispatch broadcast rejection codes where zero bytes left the device.
 */
export const PRE_DISPATCH_BROADCAST_REJECTION_CODES: ReadonlySet<string> = new Set<string>([
  "invalid_raw_tx",
  "not_configured",
  "transport_not_configured",
]);

/**
 * Fail-closed predicate returning `true` iff `result` represents a positively proven
 * zero-acceptance broadcast safe for `executeSend()` to roll back (`SEC-01`, `SEC-09`, `TC-03`).
 */
export function isDefinitiveZeroAcceptBroadcast(result: BroadcastResult): boolean {
  if (result.acceptedCount !== 0 || result.perUpstream.length === 0) {
    return false;
  }
  return result.perUpstream.every(
    (item) =>
      !item.ok &&
      typeof item.error === "string" &&
      (DEFINITIVE_BROADCAST_REJECTION_ERRORS.has(item.error) ||
        PRE_DISPATCH_BROADCAST_REJECTION_CODES.has(item.error))
  );
}

/**
 * Single frozen registry of non-reducer cryptographic/filter/manifest integrity tamper codes
 * emitted by `nocket-web@3cad86c` (`TC-01`, `SEC-07`, `SEC-12`).
 * Composed exclusively with `limits.tamperReducerErrorCodes` and typed `err.kind` checks.
 * `"divergence"` is explicitly omitted so `crossCheckWatchLedger` maps it to `"rpc_divergence"`.
 */
export const EXTRA_INTEGRITY_TAMPER_CODES: ReadonlySet<string> = new Set<string>([
  "tamper_detected",
  "manifest_tip_mismatch",
  "pack_integrity_mismatch",
  "filter_integrity_mismatch",
  "filter_header_mismatch",
  "header_commitment_mismatch",
  "header_metadata_mismatch",
  "header_verify_error",
  "block_conflict",
  "block_id_mismatch",
  "filter_block_id_mismatch",
  "first_height_changed",
  "filter_anchor_first_height_mismatch",
  "scan_continuity_mismatch",
  "tip_mismatch",
]);

export type LockKind = "simple" | "coinbase";

export interface BuiltTransportConfig {
  readonly networkId: "mainnet";
  readonly mirrorOrigin: string;
  readonly rpcOrigins: readonly string[];
  readonly requiredK: number;
  readonly decoyCount: DecoyCount;
  readonly expectedFirstHeight: bigint | null;
  readonly pollMs: number;
}

export type TransportConfigBuildResult =
  | { readonly ok: true; readonly config: BuiltTransportConfig }
  | { readonly ok: false; readonly code: string; readonly detail: string };

export interface WalletRpcIdentityInput {
  readonly networkId: "mainnet";
  readonly rpcOrigins: readonly string[];
  readonly requiredK: number;
  readonly decoyCount: DecoyCount;
  readonly sessionSaltB64: string;
}

export interface VerifierIdentityInput {
  readonly networkId: "mainnet";
  readonly mirrorOrigin: string;
  readonly rpcOrigins: readonly string[];
  readonly requiredK: number;
  readonly expectedFirstHeight: string | null;
  readonly checkpointB64: string | null;
  readonly pollMs: number;
}

function codeUnitCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Translate a `WalletSettings` candidate via single-owner `validateSettings`, failing closed
 * on unsupported networks (`SEC-06`) and canonically sorting enabled `rpcOrigins` (`SEC-05`).
 * Does NOT duplicate `nocket-web` `parseMirrorOrigin` (`TC-05`).
 */
export function buildTransportConfigFromSettings(
  settings: WalletSettings,
  options?: {
    readonly pollMs?: number;
    readonly expectedFirstHeight?: bigint | null;
  }
): TransportConfigBuildResult {
  const validated = validateSettings(settings);
  if (!validated.ok) {
    return { ok: false, code: validated.code, detail: validated.detail };
  }
  const normalized = validated.settings;
  if (normalized.networkId !== "mainnet") {
    return {
      ok: false,
      code: "unsupported_network",
      detail: "nocket-web currently supports mainnet only",
    };
  }
  const enabledOrigins = normalized.rpcEndpoints
    .filter((ep) => ep.enabled)
    .map((ep) => ep.origin)
    .sort(codeUnitCompare);

  if (enabledOrigins.length === 0 || enabledOrigins.length > MAX_RPC_UPSTREAMS) {
    return {
      ok: false,
      code: "invalid_rpc_count",
      detail: `Enabled RPC count must be in [1, ${MAX_RPC_UPSTREAMS}]`,
    };
  }

  const pollMs = options?.pollMs ?? DEFAULT_SYNC_POLL_MS;
  if (
    typeof pollMs !== "number" ||
    !Number.isSafeInteger(pollMs) ||
    pollMs < MIN_POLL_INTERVAL_MS ||
    pollMs > MAX_POLL_INTERVAL_MS
  ) {
    return {
      ok: false,
      code: "invalid_poll_ms",
      detail: `pollMs must be an integer in [${MIN_POLL_INTERVAL_MS}, ${MAX_POLL_INTERVAL_MS}]`,
    };
  }

  const expectedFirstHeight =
    options?.expectedFirstHeight !== undefined
      ? options.expectedFirstHeight
      : MAINNET_FILTER_EXPECTED_FIRST_HEIGHT;
  if (expectedFirstHeight !== null && expectedFirstHeight < 0n) {
    return {
      ok: false,
      code: "invalid_expected_first_height",
      detail: "expectedFirstHeight must be non-negative or null",
    };
  }

  return {
    ok: true,
    config: Object.freeze({
      networkId: "mainnet",
      mirrorOrigin: normalized.mirrorOrigin,
      rpcOrigins: Object.freeze(enabledOrigins),
      requiredK: normalized.requiredK,
      decoyCount: normalized.decoyCount,
      expectedFirstHeight,
      pollMs,
    }),
  };
}

/**
 * Build the closed `nocket-web` `wallet_rpc.js` privacy union from `DecoyCount` (`SEC-06`).
 */
export function buildWalletRpcPrivacyConfig(
  decoyCount: DecoyCount
):
  | { readonly mode: "off" }
  | {
      readonly mode: "static_pool";
      readonly decoys: number;
      readonly jitterMs: number;
      readonly decoyPool: readonly string[];
    } {
  if (decoyCount === 0) {
    return Object.freeze({ mode: "off" as const });
  }
  return Object.freeze({
    mode: "static_pool" as const,
    decoys: decoyCount,
    jitterMs: DEFAULT_DECOY_JITTER_MS,
    decoyPool: MAINNET_DECOY_POOL,
  });
}

/**
 * Compute deterministic timeout budget for an offscreen multi-`firstName` balance batch (`SEC-08`).
 */
export function computeBatchFetchTimeoutMs(
  decoyCount: DecoyCount,
  firstNameCount: number,
  perRpcTimeoutMs: number = DEFAULT_WALLET_RPC_TIMEOUT_MS
): number {
  const safeCount = Math.max(1, Math.min(firstNameCount, MAX_FETCH_FIRST_NAMES));
  const raw = (decoyCount + 1) * perRpcTimeoutMs * safeCount;
  return Math.min(raw, MAX_OFFSCREEN_BATCH_TIMEOUT_MS);
}

/**
 * Equality key governing `walletRpcClient` lifecycle (`TC-04`, `SEC-05`).
 */
export function computeWalletRpcIdentityKey(input: WalletRpcIdentityInput): string {
  return JSON.stringify([
    input.networkId,
    input.rpcOrigins,
    input.requiredK,
    input.decoyCount,
    input.sessionSaltB64,
  ]);
}

/**
 * Equality key governing `nocketClient` verifier/filter lifecycle (`TC-04`, `SEC-05`).
 */
export function computeVerifierIdentityKey(input: VerifierIdentityInput): string {
  return JSON.stringify([
    input.networkId,
    input.mirrorOrigin,
    input.rpcOrigins,
    input.requiredK,
    input.expectedFirstHeight,
    input.checkpointB64,
    input.pollMs,
  ]);
}
