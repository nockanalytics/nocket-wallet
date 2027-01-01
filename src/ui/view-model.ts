/**
 * Pure UI presentation helpers, exhaustive copy tables, unbiased mnemonic challenge picker,
 * and untrusted remote diagnostic sanitizer.
 *
 * Single owner of all user-facing copy (zero prose strings in `src/ui/store.ts`).
 * Does NOT duplicate the `selectCanSend` send-allowed predicate (owned exclusively by `store.ts`).
 */

import {
  hasSharedOperatorSingleRpc,
  type DecoyCount,
  type WalletSettings,
} from "../kernel/settings";
import type { SyncSnapshot } from "../kernel/transport";
import {
  extractVerifiedTipHeight,
  type ActivityEntry,
  type IntegrityCheckResult,
  type IntegrityErrorCode,
} from "../kernel/utxo";
import type { TxErrorCode } from "../tx/conditions";
import type {
  EstimateErrorCode,
  FatalStorageCode,
  QuorumError,
  ReviewInvalidationCode,
  UiActionErrorCode,
} from "./store";

export const DECOY_COUNT_OPTIONS = [0, 4, 8] as const satisfies readonly DecoyCount[];

export type StatusTone = "green" | "amber" | "red" | "neutral";

export type IntegrityBannerKind =
  | "tamper_halted"
  | "divergence_halted"
  | "balance_mismatch_halted"
  | "syncing"
  | "error"
  | "verified"
  | "idle";

export interface IntegrityBannerModel {
  readonly kind: IntegrityBannerKind;
  readonly severity: StatusTone;
  readonly title: string;
  readonly body: string;
  readonly showResetAction: boolean;
}

export interface PrivacyStripModel {
  readonly filterScanLabel: string;
  readonly decoyLabel: string;
  readonly tipLabel: string;
  readonly anchorLabel: string;
  readonly rpcHealthLabel: string;
  readonly rpcTone: StatusTone;
  readonly sharedOperatorWarning: string | null;
}

const BANNER_COPY: Record<IntegrityBannerKind, IntegrityBannerModel> = {
  tamper_halted: Object.freeze({
    kind: "tamper_halted",
    severity: "red",
    title: "Verification Halted — Tampered Data Detected",
    body: "The local verifier rejected inconsistent proof-of-work or filter data. Sends are disabled until you reset and re-verify from a trusted anchor.",
    showResetAction: true,
  }),
  divergence_halted: Object.freeze({
    kind: "divergence_halted",
    severity: "red",
    title: "Sends Halted — RPC Quorum Divergence",
    body: "Configured RPC nodes disagreed on chain state or UTXOs. Sends are disabled fail-closed until your quorum agrees.",
    showResetAction: true,
  }),
  balance_mismatch_halted: Object.freeze({
    kind: "balance_mismatch_halted",
    severity: "red",
    title: "Sends Halted — Balance Mismatch",
    body: "Local compact-filter accounting does not match the RPC UTXO set. Sends are disabled until state is re-verified.",
    showResetAction: true,
  }),
  syncing: Object.freeze({
    kind: "syncing",
    severity: "amber",
    title: "Verifying Chain State",
    body: "Local proof-of-work verification and quorum reconciliation are in progress. Sends unlock once verified.",
    showResetAction: false,
  }),
  error: Object.freeze({
    kind: "error",
    severity: "red",
    title: "Verifier Error — Sends Disabled",
    body: "The local verifier reported an error or incomplete watch state. Check your RPC settings or reset local verifier state.",
    showResetAction: true,
  }),
  verified: Object.freeze({
    kind: "verified",
    severity: "green",
    title: "Verified Locally",
    body: "Proof-of-work headers, compact filters, and RPC quorum agree.",
    showResetAction: false,
  }),
  idle: Object.freeze({
    kind: "idle",
    severity: "neutral",
    title: "Verifier Idle",
    body: "Waiting for local verifier transport to connect and verify headers.",
    showResetAction: false,
  }),
};

const INTEGRITY_CODE_TO_BANNER: Record<IntegrityErrorCode, IntegrityBannerKind> = {
  tamper_detected: "tamper_halted",
  rpc_divergence: "divergence_halted",
  balance_mismatch: "balance_mismatch_halted",
  not_verified: "syncing",
  stale_provenance: "syncing",
  not_reconciled: "syncing",
  tip_height_mismatch: "syncing",
  tip_block_mismatch: "syncing",
  filter_height_mismatch: "syncing",
  empty_watchlist: "syncing",
  unwatched_note_present: "error",
  missing_watch_balance: "error",
  malformed_watch_entry: "error",
};

const SYNC_STATE_TO_BANNER: Record<SyncSnapshot["state"], IntegrityBannerKind> = {
  tamper_detected: "tamper_halted",
  error: "error",
  syncing: "syncing",
  idle: "idle",
  verified: "syncing",
};

export function classifyIntegrityBanner(
  syncSnapshot: SyncSnapshot,
  integrity: IntegrityCheckResult | null,
  lastQuorumError: QuorumError | null
): IntegrityBannerModel {
  if (
    syncSnapshot.state === "tamper_detected" ||
    syncSnapshot.error?.isTamper === true ||
    (integrity !== null && !integrity.ok && integrity.code === "tamper_detected")
  ) {
    return BANNER_COPY.tamper_halted;
  }

  if (
    syncSnapshot.error?.code === "divergence" ||
    (integrity !== null && !integrity.ok && integrity.code === "rpc_divergence") ||
    lastQuorumError?.code === "divergence"
  ) {
    return BANNER_COPY.divergence_halted;
  }

  if (integrity !== null && !integrity.ok && integrity.code === "balance_mismatch") {
    return BANNER_COPY.balance_mismatch_halted;
  }

  if (syncSnapshot.state === "error" || syncSnapshot.error !== null) {
    return BANNER_COPY.error;
  }

  if (syncSnapshot.state === "idle") {
    return BANNER_COPY.idle;
  }

  if (integrity === null) {
    return BANNER_COPY[SYNC_STATE_TO_BANNER[syncSnapshot.state]];
  }

  if (!integrity.ok) {
    return BANNER_COPY[INTEGRITY_CODE_TO_BANNER[integrity.code]];
  }

  if (syncSnapshot.state === "verified") {
    return BANNER_COPY.verified;
  }

  return BANNER_COPY[SYNC_STATE_TO_BANNER[syncSnapshot.state]];
}

export const SHARED_OPERATOR_SINGLE_RPC_WARNING =
  "Single-operator trust: the filter mirror and all enabled RPC endpoint(s) share the same operator domain. Enable an independent RPC operator for quorum verification.";

export const HIGH_FEE_WARNING_COPY =
  "Warning: this network fee is unusually high (exceeds max(10× minimum fee, 1 NOCK) or exceeds the send amount). Confirm that you intend to pay this fee.";

export function derivePrivacyStripModel(
  syncSnapshot: SyncSnapshot,
  settings: WalletSettings,
  lastQuorumError: QuorumError | null
): PrivacyStripModel {
  const enabledCount = settings.rpcEndpoints.filter((ep) => ep.enabled).length;
  const verifiedTip = extractVerifiedTipHeight(syncSnapshot);

  const tipLabel =
    verifiedTip !== null
      ? `PoW verified tip #${verifiedTip.toString()}`
      : syncSnapshot.state === "tamper_detected" || syncSnapshot.error?.isTamper === true
        ? "PoW verification halted"
        : syncSnapshot.state === "syncing"
          ? "Syncing PoW headers…"
          : "Tip unverified";

  const anchorLabel =
    syncSnapshot.checkpointHeight !== null
      ? `Bootstrap anchor #${syncSnapshot.checkpointHeight.toString()} · Mirror-pinned`
      : "Bootstrap anchor pending";

  const rpcHealthLabel =
    settings.requiredK === 1
      ? `1/${enabledCount} · single RPC (no quorum)`
      : `${enabledCount} RPC${enabledCount === 1 ? "" : "s"} · ${settings.requiredK}/${enabledCount} quorum`;

  let rpcTone: StatusTone = "neutral";
  if (
    syncSnapshot.state === "tamper_detected" ||
    syncSnapshot.state === "error" ||
    syncSnapshot.error !== null ||
    lastQuorumError !== null
  ) {
    rpcTone = "red";
  } else if (settings.requiredK === 1) {
    rpcTone = "amber";
  } else if (syncSnapshot.state === "verified") {
    rpcTone = "green";
  } else if (syncSnapshot.state === "syncing") {
    rpcTone = "amber";
  }

  const sharedOperator = hasSharedOperatorSingleRpc(settings);
  const filterScanLabel =
    settings.decoyCount > 0
      ? "Local filters · decoy-covered RPC sync"
      : "Local filters · direct RPC sync (0 decoys)";

  return Object.freeze({
    filterScanLabel,
    decoyLabel: `Decoys: ${settings.decoyCount}`,
    tipLabel,
    anchorLabel,
    rpcHealthLabel,
    rpcTone,
    sharedOperatorWarning: sharedOperator ? SHARED_OPERATOR_SINGLE_RPC_WARNING : null,
  });
}

// ---------------------------------------------------------------------------
// Exhaustive Static Copy Tables (Zero Secret / Stack-Trace Leakage)
// ---------------------------------------------------------------------------

export const ONBOARDING_BACKUP_WARNING =
  "Write these 24 words down offline in exact order. Anyone with this phrase can spend your NOCK. Nocket never sends or stores your phrase unencrypted.";

export const BROADCAST_ROLLBACK_NOTICE =
  "Broadcast rejected by all RPCs. Your reserved notes were automatically returned to Available balance.";

export const BROADCAST_UNCERTAIN_NOTICE =
  "Broadcast outcome is uncertain or below quorum. Your notes remain Pending to prevent double-spends until confirmed on-chain.";

export function formatResetPendingWarning(pendingCount: number): string {
  return `Warning: ${pendingCount} pending transaction(s) are unconfirmed. Resetting local cache before confirmation risks double-spending.`;
}

const REVIEW_INVALIDATION_COPY: Record<ReviewInvalidationCode, string> = {
  balance_or_network_changed:
    "Balance or network state changed while reviewing. Please re-review before signing.",
};

export function formatReviewInvalidation(code: ReviewInvalidationCode): string {
  return REVIEW_INVALIDATION_COPY[code];
}

const TX_ERROR_MESSAGES: Record<TxErrorCode, string> = {
  invalid_recipient: "Recipient must be a valid Nockchain v1 PKH digest.",
  invalid_amount: "Enter a positive NOCK amount.",
  invalid_fee: "Custom fee must be a valid non-negative NOCK or nick amount.",
  fee_below_minimum: "Fee is below the required transaction minimum.",
  unsupported_tx_engine_height: "Verified chain height is below v1 transaction activation.",
  unknown_lock_root: "One or more notes use an unsupported lock condition and cannot be spent.",
  insufficient_funds: "Insufficient mature Available balance to cover amount and fee.",
  malformed_note: "A cached note is malformed and cannot be spent.",
  intent_mismatch: "Account state changed before signing. Please re-review the transaction.",
  tx_too_large: "Transaction exceeds maximum size or input count limits.",
  wasm_build_failed: "Local WASM transaction builder failed to construct this transaction.",
  integrity_blocked: "Sends are blocked until local verification and quorum checks pass.",
  reservation_failed: "Could not reserve inputs cleanly. Refresh balance and try again.",
  broadcast_failed: BROADCAST_ROLLBACK_NOTICE,
  broadcast_uncertain: BROADCAST_UNCERTAIN_NOTICE,
  partial_broadcast_quorum_not_met: BROADCAST_UNCERTAIN_NOTICE,
  persistence_failed: "Failed to persist reservation before broadcast. Nothing was sent.",
  vault_error: "Vault is locked or signing failed. Unlock and try again.",
};

export function formatTxErrorMessage(code: TxErrorCode): string {
  return TX_ERROR_MESSAGES[code];
}

const ESTIMATE_ERROR_MESSAGES: Record<EstimateErrorCode, string> = {
  ...TX_ERROR_MESSAGES,
  empty_input: "Enter an amount in NOCK.",
  invalid_format: "Use digits and at most one decimal point (e.g. 1.25).",
  negative_not_allowed: "Amount cannot be negative.",
  too_many_decimals: "NOCK supports at most 16 decimal places.",
  non_exact_fraction: "Amount is not an exact multiple of 1 nick (1/65,536 NOCK).",
  invalid_max_decimals: "Invalid decimal precision.",
};

export function formatEstimateError(code: EstimateErrorCode): string {
  return ESTIMATE_ERROR_MESSAGES[code];
}

const UI_ACTION_ERROR_MESSAGES: Record<UiActionErrorCode, string> = {
  ...TX_ERROR_MESSAGES,
  vault_already_exists: "An encrypted wallet already exists on this browser profile.",
  vault_not_found: "No encrypted wallet was found.",
  vault_locked: "Wallet is locked. Enter your password to continue.",
  weak_password: "Password must be at least 12 characters (with at least 8 non-space characters).",
  invalid_mnemonic: "Recovery phrase is not a valid BIP-39 mnemonic.",
  invalid_password_or_corrupt_vault: "Incorrect password or corrupt vault.",
  invalid_digest: "Invalid Nockchain v1 digest.",
  invalid_account: "Invalid account label or index.",
  invalid_settings: "Settings failed validation.",
  storage_unavailable: "Browser extension storage is unavailable.",
  wasm_error: "Local WASM cryptographic operation failed.",
  invalid_network: "Select mainnet or testnet.",
  invalid_origin: "Origin must be a valid HTTPS or loopback HTTP origin without path or query.",
  duplicate_rpc_origin: "Duplicate RPC endpoint origin is not allowed.",
  no_enabled_rpcs: "At least one RPC endpoint must remain enabled.",
  invalid_quorum_k: "Quorum k must be between 1 and the number of enabled RPC endpoints.",
  invalid_decoy_count: "Decoy cover count must be 0, 4, or 8.",
  invalid_coinbase_timelock: "Coinbase maturity blocks must be within valid consensus bounds.",
  invalid_auto_lock_minutes: "Auto-lock timeout must be between 1 and 1,440 minutes.",
  invalid_fiat_flag: "Invalid fiat price configuration.",
  invalid_rpc_label: "RPC label must be 1 to 64 characters.",
  divergence: "RPC nodes disagreed on chain state.",
  height_skew: "RPC nodes are skewed across different block heights.",
  quorum_not_met: "Too few RPC nodes responded to meet your quorum.",
  network_error: "Could not reach configured RPC endpoints.",
  send_in_flight: "Wait for the current transaction submission to finish first.",
  sync_in_progress: "Wait for the active balance sync to finish before signing.",
  mnemonic_verify_mismatch: "One or more verification words did not match your recovery phrase.",
  password_confirm_mismatch: "Passwords do not match.",
};

export function formatUiActionError(code: UiActionErrorCode): string {
  return UI_ACTION_ERROR_MESSAGES[code];
}

export interface FatalStorageCopy {
  readonly title: string;
  readonly body: string;
  readonly canResetSettings: boolean;
  readonly canResetCache: boolean;
}

const FATAL_STORAGE_COPY: Record<FatalStorageCode, FatalStorageCopy> = {
  corrupt_vault: Object.freeze({
    title: "Encrypted Vault Corrupt",
    body: "The stored encrypted vault envelope failed integrity validation. Nocket will never automatically wipe your vault; restore from your offline 24-word backup on a clean profile if needed.",
    canResetSettings: false,
    canResetCache: false,
  }),
  corrupt_settings: Object.freeze({
    title: "Stored Settings Corrupt",
    body: "Saved RPC and privacy settings failed validation and were not silently replaced. Your encrypted vault is intact; reset settings to defaults to continue.",
    canResetSettings: true,
    canResetCache: false,
  }),
  corrupt_utxo_state: Object.freeze({
    title: "Local UTXO Cache Corrupt",
    body: "Cached UTXO or pending reservation data failed integrity validation. Your encrypted vault is intact; reset local cache and re-verify from your quorum to continue.",
    canResetSettings: false,
    canResetCache: true,
  }),
  storage_unavailable: Object.freeze({
    title: "Extension Storage Unavailable",
    body: "Browser local storage is not accessible in this context. Reload the extension and try again.",
    canResetSettings: false,
    canResetCache: false,
  }),
};

export function formatFatalStorageCopy(code: FatalStorageCode): FatalStorageCopy {
  return FATAL_STORAGE_COPY[code];
}

const ACTIVITY_STATUS_LABELS: Record<ActivityEntry["status"], string> = {
  pending: "Pending",
  confirmed: "Confirmed",
  failed: "Failed",
};

export function formatActivityStatusLabel(entry: ActivityEntry): string {
  if (entry.status === "failed" && entry.failureReason !== null) {
    switch (entry.failureReason.kind) {
      case "rollback":
        return "Rolled back";
      case "reorged_out":
        return "Reorged out";
      case "input_orphaned_by_reorg":
        return "Orphaned";
      case "input_spent_externally":
        return "Spent externally";
    }
  }
  return ACTIVITY_STATUS_LABELS[entry.status];
}

// ---------------------------------------------------------------------------
// Sanitization, Challenge Sampling & Formatting Helpers
// ---------------------------------------------------------------------------

// eslint-disable-next-line no-control-regex
const UNSAFE_DIAGNOSTIC_RE = /[\u0000-\u001F\u007F\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const MAX_DIAGNOSTIC_LEN = 160;

export function sanitizeRemoteDiagnostic(raw: string | undefined): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const cleaned = raw.replace(UNSAFE_DIAGNOSTIC_RE, "").trim();
  if (cleaned.length === 0) {
    return null;
  }
  return cleaned.length > MAX_DIAGNOSTIC_LEN
    ? `${cleaned.slice(0, MAX_DIAGNOSTIC_LEN - 1)}…`
    : cleaned;
}

const UINT32_RANGE = 0x1_0000_0000;

function defaultUint32Rng(): number {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  const value = buf[0];
  if (value === undefined) {
    throw new Error("Failed to read random uint32");
  }
  return value;
}

/**
 * Unbiased rejection-sampled selection of 3 distinct sorted 1-based word positions in `1..wordCount`.
 */
export function selectMnemonicChallengeIndices(
  wordCount: number,
  rng: () => number = defaultUint32Rng
): readonly [number, number, number] {
  if (!Number.isSafeInteger(wordCount) || wordCount < 3 || wordCount > UINT32_RANGE) {
    throw new RangeError("wordCount must be a safe integer >= 3");
  }
  const limit = UINT32_RANGE - (UINT32_RANGE % wordCount);
  const picked = new Set<number>();
  let guard = 0;
  while (picked.size < 3) {
    guard += 1;
    if (guard > 10_000) {
      throw new Error("RNG failed to yield 3 distinct challenge indices");
    }
    const draw = rng() >>> 0;
    if (draw >= limit) {
      continue;
    }
    picked.add((draw % wordCount) + 1);
  }
  const sorted = Array.from(picked).sort((a, b) => a - b);
  const a = sorted[0];
  const b = sorted[1];
  const c = sorted[2];
  if (a === undefined || b === undefined || c === undefined) {
    throw new Error("Failed to select 3 challenge indices");
  }
  return Object.freeze([a, b, c] as const);
}

export function truncateDigest(digest: string, head = 8, tail = 6): string {
  if (digest.length <= head + tail + 3) {
    return digest;
  }
  return `${digest.slice(0, head)}…${digest.slice(-tail)}`;
}
