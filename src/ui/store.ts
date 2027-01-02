/**
 * Pure UI session state machine: `(state, event) -> { state, cards }`.
 *
 * Strictly zero I/O, zero WASM, zero timers, zero DOM, zero English prose copy, and
 * zero imports from `src/ui/view-model.ts`. Every side effect is returned as a tagged
 * `WalletCard` interpreted by `src/ui/runtime.ts`.
 */

import type { NicksErrorCode } from "../kernel/nicks";
import {
  computeNetworkProvenance,
  type SettingsErrorCode,
  type WalletSettings,
} from "../kernel/settings";
import type { QuorumNotesResult, SyncSnapshot } from "../kernel/transport";
import {
  computeAccountBalances,
  createEmptyAccountUtxoState,
  crossCheckWatchLedger,
  extractVerifiedTipHeight,
  reduceUtxo,
  type AccountBalanceSummary,
  type AccountUtxoState,
  type IntegrityCheckResult,
} from "../kernel/utxo";
import type { UnsignedSendPlan } from "../tx/builder";
import type { TxErrorCode } from "../tx/conditions";
import type { VaultErrorCode } from "../vault/errors";
import type { ExecuteSendResult } from "../vault/send";
import type { DerivedAccount } from "../vault/vault";

export type QuorumErrorCode = Extract<QuorumNotesResult, { readonly ok: false }>["code"];

export interface QuorumError {
  readonly code: QuorumErrorCode;
}

export type ReviewInvalidationCode = "balance_or_network_changed";
export type EstimateErrorCode = TxErrorCode | NicksErrorCode | "invalid_recipient";
export type UiActionErrorCode =
  | VaultErrorCode
  | TxErrorCode
  | SettingsErrorCode
  | QuorumErrorCode
  | "send_in_flight"
  | "sync_in_progress"
  | "mnemonic_verify_mismatch"
  | "password_confirm_mismatch";
export type FatalStorageCode =
  | "corrupt_vault"
  | "corrupt_settings"
  | "corrupt_utxo_state"
  | "storage_unavailable";

export type WalletRoute = "home" | "receive" | "send" | "settings";

export type OnboardingDraft =
  | { readonly step: "choose" }
  | {
      readonly step: "backup";
      readonly mnemonic: string;
      readonly challengeIndices: readonly [number, number, number];
      readonly idleEpoch: number;
    }
  | {
      readonly step: "verify";
      readonly mnemonic: string;
      readonly challengeIndices: readonly [number, number, number];
      readonly idleEpoch: number;
    }
  | {
      readonly step: "set_password";
      readonly mnemonic: string;
      readonly idleEpoch: number;
    }
  | {
      readonly step: "import";
      readonly idleEpoch: number;
    };

export interface EstimatedDraftRequest {
  readonly recipientPkh: string;
  readonly amountNicks: bigint | null;
  readonly sendMax: boolean;
  readonly feeOverrideNicks: bigint | null;
}

export interface ReviewedSendSnapshot {
  readonly accountIndex: number;
  readonly accountPkh: string;
  readonly provenance: string;
  readonly reconciledHeight: bigint;
  readonly reconciledBlockId: string;
  readonly availableNoteIds: readonly string[];
  readonly recipientPkh: string;
  readonly sendMax: boolean;
  readonly feeOverrideNicks: bigint | null;
  readonly plan: UnsignedSendPlan;
}

export type TxAcceptedUiState =
  | { readonly status: "idle" }
  | { readonly status: "checking" }
  | { readonly status: "accepted" }
  | { readonly status: "pending" }
  | { readonly status: "error"; readonly code: QuorumErrorCode };

export type SendSession =
  | {
      readonly step: "draft";
      readonly draftEpoch: number;
      readonly reviewInvalidation: ReviewInvalidationCode | null;
      readonly isEstimating: boolean;
      readonly estimatedRequest: EstimatedDraftRequest | null;
      readonly estimate: UnsignedSendPlan | null;
      readonly estimateError: EstimateErrorCode | null;
    }
  | {
      readonly step: "review";
      readonly reviewed: ReviewedSendSnapshot;
      readonly isSubmitting: boolean;
    }
  | {
      readonly step: "result";
      readonly result: ExecuteSendResult;
      readonly txAccepted: TxAcceptedUiState;
    };

export type WalletUiState =
  | { readonly phase: "booting"; readonly sessionEpoch: number }
  | {
      readonly phase: "onboarding";
      readonly sessionEpoch: number;
      readonly settings: WalletSettings;
      readonly syncSnapshot: SyncSnapshot;
      readonly onboarding: OnboardingDraft;
      readonly nextIdleEpoch: number;
      readonly isBusy: boolean;
      readonly errorCode: UiActionErrorCode | null;
    }
  | {
      readonly phase: "locked";
      readonly sessionEpoch: number;
      readonly settings: WalletSettings;
      readonly syncSnapshot: SyncSnapshot;
      readonly isBusy: boolean;
      readonly errorCode: UiActionErrorCode | null;
    }
  | {
      readonly phase: "ready";
      readonly sessionEpoch: number;
      readonly syncEpoch: number;
      readonly accountSwitchEpoch: number;
      readonly settingsRevision: number;
      readonly settings: WalletSettings;
      readonly syncSnapshot: SyncSnapshot;
      readonly accounts: readonly DerivedAccount[];
      readonly activeAccountIndex: number;
      readonly utxoState: AccountUtxoState;
      readonly activeRoute: WalletRoute;
      readonly isSyncingNotes: boolean;
      readonly sendInFlight: boolean;
      readonly lastQuorumError: QuorumError | null;
      readonly sendSession: SendSession;
      readonly actionErrorCode: UiActionErrorCode | null;
    }
  | {
      readonly phase: "fatal_storage_error";
      readonly sessionEpoch: number;
      readonly fatalCode: FatalStorageCode;
    };

export type ReadyWalletState = Extract<WalletUiState, { readonly phase: "ready" }>;

export type WalletEvent =
  | { readonly type: "boot_requested" }
  | {
      readonly type: "boot_completed";
      readonly hasVault: boolean;
      readonly settings: WalletSettings;
      readonly syncSnapshot: SyncSnapshot;
    }
  | { readonly type: "fatal_storage_detected"; readonly fatalCode: FatalStorageCode }
  | { readonly type: "reset_corrupt_settings_requested" }
  | { readonly type: "reset_corrupt_utxo_requested" }
  | { readonly type: "start_create" }
  | {
      readonly type: "mnemonic_generated";
      readonly sessionEpoch: number;
      readonly idleEpoch: number;
      readonly mnemonic: string;
      readonly challengeIndices: readonly [number, number, number];
    }
  | { readonly type: "backup_confirmed" }
  | { readonly type: "verify_words_submitted"; readonly answers: readonly [string, string, string] }
  | { readonly type: "start_import" }
  | { readonly type: "cancel_onboarding" }
  | { readonly type: "onboarding_idle_timeout"; readonly idleEpoch: number }
  | {
      readonly type: "submit_onboarding_password";
      readonly password: string;
      readonly confirmPassword: string;
      /** Provided exclusively by local component state on the `"import"` step (never persisted on `WalletUiState`). */
      readonly mnemonic?: string;
    }
  | { readonly type: "onboarding_failed"; readonly sessionEpoch: number; readonly code: UiActionErrorCode }
  | { readonly type: "submit_unlock"; readonly password: string }
  | { readonly type: "unlock_failed"; readonly sessionEpoch: number; readonly code: UiActionErrorCode }
  | {
      readonly type: "vault_unlocked";
      readonly sessionEpoch: number;
      readonly accounts: readonly DerivedAccount[];
      readonly activeAccountIndex: number;
      readonly utxoState: AccountUtxoState;
    }
  | { readonly type: "lock_requested" }
  | { readonly type: "vault_locked" }
  | { readonly type: "external_vault_changed"; readonly hasVault: boolean }
  | {
      readonly type: "external_settings_reloaded";
      readonly settings: WalletSettings;
      readonly accounts?: readonly DerivedAccount[];
      readonly utxoState?: AccountUtxoState;
    }
  | {
      readonly type: "external_utxo_reloaded";
      readonly accountPkh: string;
      readonly utxoState: AccountUtxoState;
    }
  | { readonly type: "navigate"; readonly route: WalletRoute }
  | { readonly type: "select_account"; readonly accountIndex: number }
  | {
      readonly type: "account_utxo_loaded";
      readonly sessionEpoch: number;
      readonly switchEpoch: number;
      readonly accountIndex: number;
      readonly accountPkh: string;
      readonly utxoState: AccountUtxoState;
    }
  | { readonly type: "add_account_requested"; readonly label?: string }
  | {
      readonly type: "account_added";
      readonly sessionEpoch: number;
      readonly accounts: readonly DerivedAccount[];
      readonly activeAccountIndex: number;
      readonly utxoState: AccountUtxoState;
    }
  | { readonly type: "action_failed"; readonly sessionEpoch: number; readonly code: UiActionErrorCode }
  | { readonly type: "sync_snapshot_received"; readonly snapshot: SyncSnapshot }
  | { readonly type: "sync_notes_requested" }
  | {
      readonly type: "quorum_sync_completed";
      readonly sessionEpoch: number;
      readonly syncEpoch: number;
      readonly accountPkh: string;
      readonly provenance: string;
      readonly result:
        | { readonly ok: true; readonly utxoState: AccountUtxoState }
        | { readonly ok: false; readonly code: QuorumErrorCode };
    }
  | {
      readonly type: "estimate_requested";
      readonly recipientPkh: string;
      readonly amountNicks: bigint | null;
      readonly sendMax: boolean;
      readonly feeOverrideNicks: bigint | null;
    }
  | { readonly type: "estimate_cleared" }
  | { readonly type: "clear_review_invalidation" }
  | {
      readonly type: "estimate_completed";
      readonly sessionEpoch: number;
      readonly draftEpoch: number;
      readonly request: EstimatedDraftRequest;
      readonly result:
        | { readonly ok: true; readonly plan: UnsignedSendPlan }
        | { readonly ok: false; readonly code: EstimateErrorCode };
    }
  | {
      readonly type: "enter_review";
      readonly recipientPkh: string;
      readonly sendMax: boolean;
      readonly feeOverrideNicks: bigint | null;
    }
  | { readonly type: "edit_draft" }
  | { readonly type: "confirm_send" }
  | {
      readonly type: "send_completed";
      readonly sessionEpoch: number;
      readonly accountPkh: string;
      readonly result: ExecuteSendResult;
    }
  | { readonly type: "check_tx_accepted"; readonly txId: string }
  | {
      readonly type: "tx_accepted_completed";
      readonly sessionEpoch: number;
      readonly txId: string;
      readonly result:
        | { readonly ok: true; readonly accepted: boolean }
        | { readonly ok: false; readonly code: QuorumErrorCode };
    }
  | { readonly type: "save_settings_requested"; readonly settings: WalletSettings }
  | {
      readonly type: "settings_saved";
      readonly sessionEpoch: number;
      readonly settings: WalletSettings;
      readonly accounts: readonly DerivedAccount[];
      readonly utxoState: AccountUtxoState;
    }
  | { readonly type: "reset_verifier_requested" }
  | { readonly type: "verifier_reset_completed"; readonly sessionEpoch: number };

export type WalletCard =
  | { readonly type: "boot" }
  | { readonly type: "reset_corrupt_settings" }
  | { readonly type: "reset_corrupt_utxo" }
  | { readonly type: "generate_mnemonic"; readonly sessionEpoch: number; readonly idleEpoch: number }
  | { readonly type: "arm_onboarding_idle_timer"; readonly idleEpoch: number }
  | { readonly type: "clear_onboarding_idle_timer" }
  | {
      readonly type: "import_vault";
      readonly sessionEpoch: number;
      readonly mnemonic: string;
      readonly password: string;
    }
  | { readonly type: "unlock_vault"; readonly sessionEpoch: number; readonly password: string }
  | { readonly type: "lock_vault" }
  | {
      readonly type: "load_account_utxo";
      readonly sessionEpoch: number;
      readonly switchEpoch: number;
      readonly accountIndex: number;
      readonly accountPkh: string;
    }
  | { readonly type: "add_account"; readonly sessionEpoch: number; readonly label?: string }
  | {
      readonly type: "sync_active_account";
      readonly sessionEpoch: number;
      readonly syncEpoch: number;
      readonly accountIndex: number;
      readonly accountPkh: string;
      readonly provenance: string;
    }
  | {
      readonly type: "persist_zero_hit_tip";
      readonly sessionEpoch: number;
      readonly accountPkh: string;
      readonly syncSnapshot: SyncSnapshot;
      readonly expectedProvenance: string;
      readonly watchedFirstNames: readonly [string, string];
    }
  | {
      readonly type: "estimate_send";
      readonly sessionEpoch: number;
      readonly draftEpoch: number;
      readonly accountPkh: string;
      readonly request: EstimatedDraftRequest;
      readonly settings: WalletSettings;
      readonly syncSnapshot: SyncSnapshot;
      readonly utxoState: AccountUtxoState;
    }
  | {
      readonly type: "execute_send";
      readonly sessionEpoch: number;
      readonly reviewed: ReviewedSendSnapshot;
      readonly settings: WalletSettings;
    }
  | {
      readonly type: "check_tx_accepted";
      readonly sessionEpoch: number;
      readonly txId: string;
    }
  | {
      readonly type: "apply_and_persist_settings";
      readonly sessionEpoch: number;
      readonly settings: WalletSettings;
      readonly activeAccountPkh: string;
    }
  | {
      readonly type: "reset_verifier";
      readonly sessionEpoch: number;
      readonly activeAccountPkh: string;
    };

export interface ReduceResult {
  readonly state: WalletUiState;
  readonly cards: readonly WalletCard[];
}

const NO_CARDS: readonly WalletCard[] = Object.freeze([]);

function createInitialSendDraft(
  draftEpoch: number,
  reviewInvalidation: ReviewInvalidationCode | null = null
): Extract<SendSession, { readonly step: "draft" }> {
  return Object.freeze({
    step: "draft",
    draftEpoch,
    reviewInvalidation,
    isEstimating: false,
    estimatedRequest: null,
    estimate: null,
    estimateError: null,
  });
}

function nextDraftEpochFrom(session: SendSession): number {
  return session.step === "draft" ? session.draftEpoch + 1 : 1;
}

export function isSameEstimatedDraftRequest(
  a: EstimatedDraftRequest | null,
  b: EstimatedDraftRequest
): boolean {
  return (
    a !== null &&
    a.recipientPkh === b.recipientPkh &&
    a.amountNicks === b.amountNicks &&
    a.sendMax === b.sendMax &&
    a.feeOverrideNicks === b.feeOverrideNicks
  );
}

// ---------------------------------------------------------------------------
// Pure Selector Peeks (Zero Derived Mirrors On State)
// ---------------------------------------------------------------------------

export function selectActiveAccount(state: ReadyWalletState): DerivedAccount {
  const found = state.accounts.find((a) => a.index === state.activeAccountIndex);
  if (found === undefined) {
    throw new Error(
      `ReadyWalletState invariant violated: activeAccountIndex ${state.activeAccountIndex} not found`
    );
  }
  return found;
}

export function selectProvenance(settings: WalletSettings): string {
  return computeNetworkProvenance(settings);
}

export function selectBalances(state: ReadyWalletState): AccountBalanceSummary {
  const tipHeight = extractVerifiedTipHeight(state.syncSnapshot);
  return computeAccountBalances(state.utxoState, tipHeight, state.settings.coinbaseTimelockBlocks);
}

export function selectIntegrity(state: ReadyWalletState): IntegrityCheckResult {
  const account = selectActiveAccount(state);
  return crossCheckWatchLedger(
    state.utxoState,
    state.syncSnapshot,
    [account.simpleFirstName, account.coinbaseFirstName],
    selectProvenance(state.settings)
  );
}

/**
 * Sole owner of the fail-closed send-allowed predicate across UI and reducer.
 */
export function selectCanSend(state: ReadyWalletState): boolean {
  if (state.syncSnapshot.state !== "verified" || state.syncSnapshot.error !== null) {
    return false;
  }
  if (state.lastQuorumError?.code === "divergence") {
    return false;
  }
  return selectIntegrity(state).ok;
}

export function initWalletUiState(): WalletUiState {
  return Object.freeze({ phase: "booting", sessionEpoch: 0 });
}

function invalidateReviewIfNeeded(
  prev: ReadyWalletState,
  next: ReadyWalletState,
  stateMutated: boolean
): ReadyWalletState {
  if (
    next.sendSession.step !== "review" ||
    next.sendInFlight ||
    next.sendSession.isSubmitting
  ) {
    return next;
  }
  const shouldInvalidate =
    stateMutated ||
    prev.activeAccountIndex !== next.activeAccountIndex ||
    prev.utxoState !== next.utxoState ||
    selectProvenance(prev.settings) !== selectProvenance(next.settings) ||
    !selectCanSend(next);

  if (!shouldInvalidate) {
    return next;
  }

  return Object.freeze({
    ...next,
    sendSession: createInitialSendDraft(
      nextDraftEpochFrom(next.sendSession),
      "balance_or_network_changed"
    ),
  });
}

function watchBalanceChangedForAccount(
  prevSnap: SyncSnapshot,
  nextSnap: SyncSnapshot,
  account: DerivedAccount
): boolean {
  for (const fn of [account.simpleFirstName, account.coinbaseFirstName]) {
    const a = prevSnap.watchBalancesByFirstName.get(fn);
    const b = nextSnap.watchBalancesByFirstName.get(fn);
    if (a === undefined && b === undefined) {
      continue;
    }
    if (a === undefined || b === undefined) {
      return true;
    }
    if (
      a.status !== b.status ||
      a.balanceNicks !== b.balanceNicks ||
      a.minNicks !== b.minNicks ||
      a.maxNicks !== b.maxNicks
    ) {
      return true;
    }
  }
  return false;
}

type AutoReconcileDecision =
  | { readonly kind: "reconcile" }
  | { readonly kind: "zero_hit_advance"; readonly advancedState: AccountUtxoState }
  | { readonly kind: "none" };

/**
 * Decide whether a new verified `SyncSnapshot` requires an RPC UTXO fetch (`PRIV-01`).
 * Never polls `fetchQuorumNotesByFirstName` on zero-hit blocks when the account is already
 * hydrated, has zero active reservations, and local WatchLedger balances are unchanged and
 * consistent with cached UTXOs.
 */
function classifyAutoReconcile(
  prevSnapshot: SyncSnapshot,
  state: ReadyWalletState
): AutoReconcileDecision {
  if (state.sendInFlight || state.isSyncingNotes) {
    return { kind: "none" };
  }
  if (state.syncSnapshot.state !== "verified" || state.syncSnapshot.error !== null) {
    return { kind: "none" };
  }
  const tipHeight = state.syncSnapshot.tipHeight;
  const tipBlockId = state.syncSnapshot.tipBlockId;
  if (tipHeight === null || tipBlockId === null) {
    return { kind: "none" };
  }

  const expectedProvenance = selectProvenance(state.settings);
  // 1. Initial account hydration or provenance change -> must fetch from quorum RPC.
  if (
    state.utxoState.lastReconciledHeight === null ||
    state.utxoState.lastReconciledBlockId === null ||
    state.utxoState.provenance !== expectedProvenance
  ) {
    return { kind: "reconcile" };
  }

  const tipChanged =
    state.utxoState.lastReconciledHeight !== tipHeight ||
    state.utxoState.lastReconciledBlockId !== tipBlockId;

  // 2. Same-height or lower-height reorg -> must reconcile against quorum RPC.
  if (tipHeight <= state.utxoState.lastReconciledHeight && tipChanged) {
    return { kind: "reconcile" };
  }

  // 3. Post-send reconciliation -> settle active reservations when tip advances.
  if (state.utxoState.reservations.size > 0 && tipChanged) {
    return { kind: "reconcile" };
  }

  // 4. Local filter-hit block -> WatchLedger balance entry changed for a watched first_name.
  const active = selectActiveAccount(state);
  if (watchBalanceChangedForAccount(prevSnapshot, state.syncSnapshot, active)) {
    return { kind: "reconcile" };
  }

  // 5. Monotonic zero-hit tip advance -> advance tip locally with 0 RPC queries if filters caught up.
  if (
    tipHeight > state.utxoState.lastReconciledHeight &&
    state.syncSnapshot.filterTipHeight === tipHeight
  ) {
    const candidate = reduceUtxo(state.utxoState, {
      type: "advance_zero_hit",
      syncSnapshot: state.syncSnapshot,
      expectedProvenance,
      watchedFirstNames: [active.simpleFirstName, active.coinbaseFirstName],
    });
    if (candidate.ok) {
      return { kind: "zero_hit_advance", advancedState: candidate.state };
    }
    // WatchLedger disagreed with cached UTXOs (e.g. hit occurred across reconnect) -> reconcile!
    return { kind: "reconcile" };
  }

  return { kind: "none" };
}

// ---------------------------------------------------------------------------
// Pure Reducer
// ---------------------------------------------------------------------------

export function reduceWalletUi(state: WalletUiState, event: WalletEvent): ReduceResult {
  switch (event.type) {
    case "boot_requested": {
      const next: WalletUiState = Object.freeze({
        phase: "booting",
        sessionEpoch: state.sessionEpoch + 1,
      });
      return { state: next, cards: Object.freeze([{ type: "boot" }]) };
    }

    case "boot_completed": {
      if (state.phase !== "booting") {
        return { state, cards: NO_CARDS };
      }
      const nextEpoch = state.sessionEpoch + 1;
      if (event.hasVault) {
        return {
          state: Object.freeze({
            phase: "locked",
            sessionEpoch: nextEpoch,
            settings: event.settings,
            syncSnapshot: event.syncSnapshot,
            isBusy: false,
            errorCode: null,
          }),
          cards: NO_CARDS,
        };
      }
      return {
        state: Object.freeze({
          phase: "onboarding",
          sessionEpoch: nextEpoch,
          settings: event.settings,
          syncSnapshot: event.syncSnapshot,
          onboarding: Object.freeze({ step: "choose" }),
          nextIdleEpoch: 1,
          isBusy: false,
          errorCode: null,
        }),
        cards: NO_CARDS,
      };
    }

    case "fatal_storage_detected": {
      const cards: WalletCard[] = [{ type: "lock_vault" }];
      if (state.phase === "onboarding") {
        cards.push({ type: "clear_onboarding_idle_timer" });
      }
      return {
        state: Object.freeze({
          phase: "fatal_storage_error",
          sessionEpoch: state.sessionEpoch + 1,
          fatalCode: event.fatalCode,
        }),
        cards: Object.freeze(cards),
      };
    }

    case "reset_corrupt_settings_requested": {
      if (state.phase !== "fatal_storage_error" || state.fatalCode !== "corrupt_settings") {
        return { state, cards: NO_CARDS };
      }
      return {
        state: Object.freeze({ phase: "booting", sessionEpoch: state.sessionEpoch + 1 }),
        cards: Object.freeze([{ type: "reset_corrupt_settings" }]),
      };
    }

    case "reset_corrupt_utxo_requested": {
      if (state.phase !== "fatal_storage_error" || state.fatalCode !== "corrupt_utxo_state") {
        return { state, cards: NO_CARDS };
      }
      return {
        state: Object.freeze({ phase: "booting", sessionEpoch: state.sessionEpoch + 1 }),
        cards: Object.freeze([{ type: "reset_corrupt_utxo" }]),
      };
    }

    case "start_create": {
      if (state.phase !== "onboarding" || state.isBusy) {
        return { state, cards: NO_CARDS };
      }
      const idleEpoch = state.nextIdleEpoch;
      return {
        state: Object.freeze({
          ...state,
          nextIdleEpoch: idleEpoch + 1,
          errorCode: null,
        }),
        cards: Object.freeze([
          { type: "generate_mnemonic", sessionEpoch: state.sessionEpoch, idleEpoch },
        ]),
      };
    }

    case "mnemonic_generated": {
      if (state.phase !== "onboarding" || event.sessionEpoch !== state.sessionEpoch) {
        return { state, cards: NO_CARDS };
      }
      return {
        state: Object.freeze({
          ...state,
          onboarding: Object.freeze({
            step: "backup",
            mnemonic: event.mnemonic,
            challengeIndices: event.challengeIndices,
            idleEpoch: event.idleEpoch,
          }),
          errorCode: null,
        }),
        cards: Object.freeze([{ type: "arm_onboarding_idle_timer", idleEpoch: event.idleEpoch }]),
      };
    }

    case "backup_confirmed": {
      if (state.phase !== "onboarding" || state.onboarding.step !== "backup") {
        return { state, cards: NO_CARDS };
      }
      return {
        state: Object.freeze({
          ...state,
          onboarding: Object.freeze({
            step: "verify",
            mnemonic: state.onboarding.mnemonic,
            challengeIndices: state.onboarding.challengeIndices,
            idleEpoch: state.onboarding.idleEpoch,
          }),
          errorCode: null,
        }),
        cards: NO_CARDS,
      };
    }

    case "verify_words_submitted": {
      if (state.phase !== "onboarding" || state.onboarding.step !== "verify") {
        return { state, cards: NO_CARDS };
      }
      const words = state.onboarding.mnemonic.split(" ");
      const [i0, i1, i2] = state.onboarding.challengeIndices;
      const expected0 = words[i0 - 1];
      const expected1 = words[i1 - 1];
      const expected2 = words[i2 - 1];
      const ok =
        expected0 !== undefined &&
        expected1 !== undefined &&
        expected2 !== undefined &&
        event.answers[0].trim().toLowerCase() === expected0 &&
        event.answers[1].trim().toLowerCase() === expected1 &&
        event.answers[2].trim().toLowerCase() === expected2;
      if (!ok) {
        return {
          state: Object.freeze({ ...state, errorCode: "mnemonic_verify_mismatch" }),
          cards: NO_CARDS,
        };
      }
      return {
        state: Object.freeze({
          ...state,
          onboarding: Object.freeze({
            step: "set_password",
            mnemonic: state.onboarding.mnemonic,
            idleEpoch: state.onboarding.idleEpoch,
          }),
          errorCode: null,
        }),
        cards: NO_CARDS,
      };
    }

    case "start_import": {
      if (state.phase !== "onboarding" || state.isBusy) {
        return { state, cards: NO_CARDS };
      }
      const idleEpoch = state.nextIdleEpoch;
      return {
        state: Object.freeze({
          ...state,
          nextIdleEpoch: idleEpoch + 1,
          onboarding: Object.freeze({
            step: "import",
            idleEpoch,
          }),
          errorCode: null,
        }),
        cards: Object.freeze([{ type: "arm_onboarding_idle_timer", idleEpoch }]),
      };
    }

    case "cancel_onboarding": {
      if (state.phase !== "onboarding" || state.onboarding.step === "choose") {
        return { state, cards: NO_CARDS };
      }
      return {
        state: Object.freeze({
          ...state,
          sessionEpoch: state.sessionEpoch + 1,
          onboarding: Object.freeze({ step: "choose" }),
          isBusy: false,
          errorCode: null,
        }),
        cards: Object.freeze([{ type: "clear_onboarding_idle_timer" }]),
      };
    }

    case "onboarding_idle_timeout": {
      if (
        state.phase !== "onboarding" ||
        state.isBusy ||
        state.onboarding.step === "choose" ||
        state.onboarding.idleEpoch !== event.idleEpoch
      ) {
        return { state, cards: NO_CARDS };
      }
      return {
        state: Object.freeze({
          ...state,
          sessionEpoch: state.sessionEpoch + 1,
          onboarding: Object.freeze({ step: "choose" }),
          isBusy: false,
          errorCode: null,
        }),
        cards: Object.freeze([{ type: "clear_onboarding_idle_timer" }]),
      };
    }

    case "submit_onboarding_password": {
      if (
        state.phase !== "onboarding" ||
        state.isBusy ||
        (state.onboarding.step !== "set_password" && state.onboarding.step !== "import")
      ) {
        return { state, cards: NO_CARDS };
      }
      if (event.password !== event.confirmPassword) {
        return {
          state: Object.freeze({ ...state, errorCode: "password_confirm_mismatch" }),
          cards: NO_CARDS,
        };
      }
      const mnemonic =
        state.onboarding.step === "import" ? (event.mnemonic ?? "") : state.onboarding.mnemonic;
      return {
        state: Object.freeze({
          ...state,
          isBusy: true,
          errorCode: null,
        }),
        cards: Object.freeze([
          { type: "clear_onboarding_idle_timer" },
          {
            type: "import_vault",
            sessionEpoch: state.sessionEpoch,
            mnemonic,
            password: event.password,
          },
        ]),
      };
    }

    case "onboarding_failed": {
      if (state.phase !== "onboarding" || event.sessionEpoch !== state.sessionEpoch) {
        return { state, cards: NO_CARDS };
      }
      const cards: WalletCard[] =
        state.onboarding.step !== "choose"
          ? [{ type: "arm_onboarding_idle_timer", idleEpoch: state.onboarding.idleEpoch }]
          : [];
      return {
        state: Object.freeze({
          ...state,
          isBusy: false,
          errorCode: event.code,
        }),
        cards: Object.freeze(cards),
      };
    }

    case "submit_unlock": {
      if (state.phase !== "locked" || state.isBusy) {
        return { state, cards: NO_CARDS };
      }
      return {
        state: Object.freeze({ ...state, isBusy: true, errorCode: null }),
        cards: Object.freeze([
          { type: "unlock_vault", sessionEpoch: state.sessionEpoch, password: event.password },
        ]),
      };
    }

    case "unlock_failed": {
      if (state.phase !== "locked" || event.sessionEpoch !== state.sessionEpoch) {
        return { state, cards: NO_CARDS };
      }
      return {
        state: Object.freeze({ ...state, isBusy: false, errorCode: event.code }),
        cards: NO_CARDS,
      };
    }

    case "vault_unlocked": {
      if (
        (state.phase !== "locked" && state.phase !== "onboarding") ||
        event.sessionEpoch !== state.sessionEpoch ||
        event.accounts.length === 0 ||
        !event.accounts.some((a) => a.index === event.activeAccountIndex)
      ) {
        return { state, cards: NO_CARDS };
      }
      const nextEpoch = state.sessionEpoch + 1;
      const initialSyncEpoch = 1;
      const ready: ReadyWalletState = Object.freeze({
        phase: "ready",
        sessionEpoch: nextEpoch,
        syncEpoch: initialSyncEpoch,
        accountSwitchEpoch: 0,
        settingsRevision: 0,
        settings: state.settings,
        syncSnapshot: state.syncSnapshot,
        accounts: event.accounts,
        activeAccountIndex: event.activeAccountIndex,
        utxoState: event.utxoState,
        activeRoute: "home",
        isSyncingNotes: true,
        sendInFlight: false,
        lastQuorumError: null,
        sendSession: createInitialSendDraft(1),
        actionErrorCode: null,
      });
      const active = selectActiveAccount(ready);
      const cards: WalletCard[] = [];
      if (state.phase === "onboarding") {
        cards.push({ type: "clear_onboarding_idle_timer" });
      }
      cards.push({
        type: "sync_active_account",
        sessionEpoch: nextEpoch,
        syncEpoch: initialSyncEpoch,
        accountIndex: active.index,
        accountPkh: active.pkh,
        provenance: selectProvenance(ready.settings),
      });
      return { state: ready, cards: Object.freeze(cards) };
    }

    case "lock_requested": {
      if (state.phase !== "ready") {
        return { state, cards: NO_CARDS };
      }
      return {
        state: Object.freeze({
          phase: "locked",
          sessionEpoch: state.sessionEpoch + 1,
          settings: state.settings,
          syncSnapshot: state.syncSnapshot,
          isBusy: false,
          errorCode: null,
        }),
        cards: Object.freeze([{ type: "lock_vault" }]),
      };
    }

    case "vault_locked": {
      if (state.phase !== "ready") {
        return { state, cards: NO_CARDS };
      }
      return {
        state: Object.freeze({
          phase: "locked",
          sessionEpoch: state.sessionEpoch + 1,
          settings: state.settings,
          syncSnapshot: state.syncSnapshot,
          isBusy: false,
          errorCode: null,
        }),
        cards: NO_CARDS,
      };
    }

    case "external_vault_changed": {
      if (state.phase === "ready") {
        return {
          state: Object.freeze({
            phase: "locked",
            sessionEpoch: state.sessionEpoch + 1,
            settings: state.settings,
            syncSnapshot: state.syncSnapshot,
            isBusy: false,
            errorCode: null,
          }),
          cards: Object.freeze([{ type: "lock_vault" }]),
        };
      }
      if (state.phase === "onboarding" && event.hasVault) {
        return {
          state: Object.freeze({
            phase: "locked",
            sessionEpoch: state.sessionEpoch + 1,
            settings: state.settings,
            syncSnapshot: state.syncSnapshot,
            isBusy: false,
            errorCode: null,
          }),
          cards: Object.freeze([{ type: "clear_onboarding_idle_timer" }]),
        };
      }
      return { state, cards: NO_CARDS };
    }

    case "external_settings_reloaded": {
      if (state.phase === "booting" || state.phase === "fatal_storage_error") {
        return { state, cards: NO_CARDS };
      }
      if (state.phase === "onboarding" || state.phase === "locked") {
        return {
          state: Object.freeze({ ...state, settings: event.settings }),
          cards: NO_CARDS,
        };
      }
      const prevProvenance = selectProvenance(state.settings);
      const nextProvenance = selectProvenance(event.settings);
      const provenanceChanged = prevProvenance !== nextProvenance;
      let nextReady: ReadyWalletState = Object.freeze({
        ...state,
        settings: event.settings,
        accounts: event.accounts ?? state.accounts,
        utxoState: event.utxoState ?? state.utxoState,
        lastQuorumError: provenanceChanged ? null : state.lastQuorumError,
      });
      nextReady = invalidateReviewIfNeeded(state, nextReady, true);
      if (provenanceChanged && !nextReady.sendInFlight) {
        const nextSyncEpoch = nextReady.syncEpoch + 1;
        const active = selectActiveAccount(nextReady);
        return {
          state: Object.freeze({
            ...nextReady,
            syncEpoch: nextSyncEpoch,
            isSyncingNotes: true,
          }),
          cards: Object.freeze([
            {
              type: "sync_active_account",
              sessionEpoch: nextReady.sessionEpoch,
              syncEpoch: nextSyncEpoch,
              accountIndex: active.index,
              accountPkh: active.pkh,
              provenance: nextProvenance,
            },
          ]),
        };
      }
      return { state: nextReady, cards: NO_CARDS };
    }

    case "external_utxo_reloaded": {
      if (state.phase !== "ready") {
        return { state, cards: NO_CARDS };
      }
      const active = selectActiveAccount(state);
      if (active.pkh !== event.accountPkh) {
        return { state, cards: NO_CARDS };
      }
      const nextReady: ReadyWalletState = Object.freeze({
        ...state,
        utxoState: event.utxoState,
      });
      return {
        state: invalidateReviewIfNeeded(state, nextReady, true),
        cards: NO_CARDS,
      };
    }

    case "navigate": {
      if (state.phase !== "ready") {
        return { state, cards: NO_CARDS };
      }
      const nextSession =
        event.route === "send" && state.activeRoute !== "send"
          ? createInitialSendDraft(nextDraftEpochFrom(state.sendSession))
          : state.sendSession;
      return {
        state: Object.freeze({
          ...state,
          activeRoute: event.route,
          sendSession: nextSession,
          actionErrorCode: null,
        }),
        cards: NO_CARDS,
      };
    }

    case "select_account": {
      if (state.phase !== "ready") {
        return { state, cards: NO_CARDS };
      }
      if (state.sendInFlight) {
        return {
          state: Object.freeze({ ...state, actionErrorCode: "send_in_flight" }),
          cards: NO_CARDS,
        };
      }
      const target = state.accounts.find((a) => a.index === event.accountIndex);
      if (target === undefined || target.index === state.activeAccountIndex) {
        return { state, cards: NO_CARDS };
      }
      const nextSwitchEpoch = state.accountSwitchEpoch + 1;
      return {
        state: Object.freeze({
          ...state,
          accountSwitchEpoch: nextSwitchEpoch,
          actionErrorCode: null,
        }),
        cards: Object.freeze([
          {
            type: "load_account_utxo",
            sessionEpoch: state.sessionEpoch,
            switchEpoch: nextSwitchEpoch,
            accountIndex: target.index,
            accountPkh: target.pkh,
          },
        ]),
      };
    }

    case "account_utxo_loaded": {
      if (
        state.phase !== "ready" ||
        event.sessionEpoch !== state.sessionEpoch ||
        event.switchEpoch !== state.accountSwitchEpoch ||
        state.sendInFlight ||
        !state.accounts.some((a) => a.index === event.accountIndex && a.pkh === event.accountPkh)
      ) {
        return { state, cards: NO_CARDS };
      }
      const nextSyncEpoch = state.syncEpoch + 1;
      const nextReady: ReadyWalletState = Object.freeze({
        ...state,
        syncEpoch: nextSyncEpoch,
        activeAccountIndex: event.accountIndex,
        utxoState: event.utxoState,
        isSyncingNotes: true,
        lastQuorumError: null,
        sendSession: createInitialSendDraft(nextDraftEpochFrom(state.sendSession)),
        actionErrorCode: null,
      });
      return {
        state: nextReady,
        cards: Object.freeze([
          {
            type: "sync_active_account",
            sessionEpoch: state.sessionEpoch,
            syncEpoch: nextSyncEpoch,
            accountIndex: event.accountIndex,
            accountPkh: event.accountPkh,
            provenance: selectProvenance(nextReady.settings),
          },
        ]),
      };
    }

    case "add_account_requested": {
      if (state.phase !== "ready") {
        return { state, cards: NO_CARDS };
      }
      if (state.sendInFlight) {
        return {
          state: Object.freeze({ ...state, actionErrorCode: "send_in_flight" }),
          cards: NO_CARDS,
        };
      }
      return {
        state: Object.freeze({ ...state, actionErrorCode: null }),
        cards: Object.freeze([
          { type: "add_account", sessionEpoch: state.sessionEpoch, label: event.label },
        ]),
      };
    }

    case "account_added": {
      if (
        state.phase !== "ready" ||
        event.sessionEpoch !== state.sessionEpoch ||
        !event.accounts.some((a) => a.index === event.activeAccountIndex)
      ) {
        return { state, cards: NO_CARDS };
      }
      if (state.sendInFlight) {
        return {
          state: Object.freeze({ ...state, accounts: event.accounts }),
          cards: NO_CARDS,
        };
      }
      const nextSyncEpoch = state.syncEpoch + 1;
      const nextReady: ReadyWalletState = Object.freeze({
        ...state,
        syncEpoch: nextSyncEpoch,
        accountSwitchEpoch: state.accountSwitchEpoch + 1,
        accounts: event.accounts,
        activeAccountIndex: event.activeAccountIndex,
        utxoState: event.utxoState,
        isSyncingNotes: true,
        lastQuorumError: null,
        sendSession: createInitialSendDraft(nextDraftEpochFrom(state.sendSession)),
        actionErrorCode: null,
      });
      const active = selectActiveAccount(nextReady);
      return {
        state: nextReady,
        cards: Object.freeze([
          {
            type: "sync_active_account",
            sessionEpoch: state.sessionEpoch,
            syncEpoch: nextSyncEpoch,
            accountIndex: active.index,
            accountPkh: active.pkh,
            provenance: selectProvenance(nextReady.settings),
          },
        ]),
      };
    }

    case "action_failed": {
      if (state.phase !== "ready" || event.sessionEpoch !== state.sessionEpoch) {
        return { state, cards: NO_CARDS };
      }
      return {
        state: Object.freeze({ ...state, actionErrorCode: event.code }),
        cards: NO_CARDS,
      };
    }

    case "sync_snapshot_received": {
      if (state.phase === "booting" || state.phase === "fatal_storage_error") {
        return { state, cards: NO_CARDS };
      }
      if (state.phase === "onboarding" || state.phase === "locked") {
        return {
          state: Object.freeze({ ...state, syncSnapshot: event.snapshot }),
          cards: NO_CARDS,
        };
      }
      let nextReady: ReadyWalletState = Object.freeze({
        ...state,
        syncSnapshot: event.snapshot,
      });
      const decision = classifyAutoReconcile(state.syncSnapshot, nextReady);
      if (decision.kind === "zero_hit_advance") {
        const active = selectActiveAccount(nextReady);
        const expectedProvenance = selectProvenance(nextReady.settings);
        nextReady = Object.freeze({
          ...nextReady,
          utxoState: decision.advancedState,
        });
        nextReady = invalidateReviewIfNeeded(state, nextReady, false);
        return {
          state: nextReady,
          cards: Object.freeze([
            {
              type: "persist_zero_hit_tip",
              sessionEpoch: nextReady.sessionEpoch,
              accountPkh: active.pkh,
              syncSnapshot: event.snapshot,
              expectedProvenance,
              watchedFirstNames: Object.freeze([
                active.simpleFirstName,
                active.coinbaseFirstName,
              ] as const),
            },
          ]),
        };
      }
      nextReady = invalidateReviewIfNeeded(state, nextReady, false);
      if (decision.kind === "reconcile") {
        const nextSyncEpoch = nextReady.syncEpoch + 1;
        const active = selectActiveAccount(nextReady);
        return {
          state: Object.freeze({
            ...nextReady,
            syncEpoch: nextSyncEpoch,
            isSyncingNotes: true,
          }),
          cards: Object.freeze([
            {
              type: "sync_active_account",
              sessionEpoch: nextReady.sessionEpoch,
              syncEpoch: nextSyncEpoch,
              accountIndex: active.index,
              accountPkh: active.pkh,
              provenance: selectProvenance(nextReady.settings),
            },
          ]),
        };
      }
      return { state: nextReady, cards: NO_CARDS };
    }

    case "sync_notes_requested": {
      if (state.phase !== "ready") {
        return { state, cards: NO_CARDS };
      }
      if (state.sendInFlight) {
        return {
          state: Object.freeze({ ...state, actionErrorCode: "send_in_flight" }),
          cards: NO_CARDS,
        };
      }
      if (state.isSyncingNotes) {
        return { state, cards: NO_CARDS };
      }
      const nextSyncEpoch = state.syncEpoch + 1;
      const active = selectActiveAccount(state);
      return {
        state: Object.freeze({
          ...state,
          syncEpoch: nextSyncEpoch,
          isSyncingNotes: true,
          actionErrorCode: null,
        }),
        cards: Object.freeze([
          {
            type: "sync_active_account",
            sessionEpoch: state.sessionEpoch,
            syncEpoch: nextSyncEpoch,
            accountIndex: active.index,
            accountPkh: active.pkh,
            provenance: selectProvenance(state.settings),
          },
        ]),
      };
    }

    case "quorum_sync_completed": {
      if (
        state.phase !== "ready" ||
        event.sessionEpoch !== state.sessionEpoch ||
        event.syncEpoch !== state.syncEpoch
      ) {
        return { state, cards: NO_CARDS };
      }
      const active = selectActiveAccount(state);
      const currentProvenance = selectProvenance(state.settings);
      if (event.accountPkh !== active.pkh || event.provenance !== currentProvenance) {
        return {
          state: Object.freeze({ ...state, isSyncingNotes: false }),
          cards: NO_CARDS,
        };
      }
      if (!event.result.ok) {
        const nextReady: ReadyWalletState = Object.freeze({
          ...state,
          isSyncingNotes: false,
          lastQuorumError: Object.freeze({ code: event.result.code }),
        });
        return {
          state: invalidateReviewIfNeeded(state, nextReady, false),
          cards: NO_CARDS,
        };
      }
      const nextReady: ReadyWalletState = Object.freeze({
        ...state,
        isSyncingNotes: false,
        utxoState: event.result.utxoState,
        lastQuorumError: null,
      });
      return {
        state: invalidateReviewIfNeeded(state, nextReady, true),
        cards: NO_CARDS,
      };
    }

    case "clear_review_invalidation": {
      if (
        state.phase !== "ready" ||
        state.sendSession.step !== "draft" ||
        state.sendSession.reviewInvalidation === null
      ) {
        return { state, cards: NO_CARDS };
      }
      return {
        state: Object.freeze({
          ...state,
          sendSession: Object.freeze({
            ...state.sendSession,
            reviewInvalidation: null,
          }),
        }),
        cards: NO_CARDS,
      };
    }

    case "estimate_cleared": {
      if (state.phase !== "ready" || state.sendSession.step !== "draft") {
        return { state, cards: NO_CARDS };
      }
      return {
        state: Object.freeze({
          ...state,
          sendSession: createInitialSendDraft(
            state.sendSession.draftEpoch + 1,
            state.sendSession.reviewInvalidation
          ),
        }),
        cards: NO_CARDS,
      };
    }

    case "estimate_requested": {
      if (state.phase !== "ready" || state.sendSession.step !== "draft") {
        return { state, cards: NO_CARDS };
      }
      const nextDraftEpoch = state.sendSession.draftEpoch + 1;
      const active = selectActiveAccount(state);
      const request: EstimatedDraftRequest = Object.freeze({
        recipientPkh: event.recipientPkh,
        amountNicks: event.amountNicks,
        sendMax: event.sendMax,
        feeOverrideNicks: event.feeOverrideNicks,
      });
      return {
        state: Object.freeze({
          ...state,
          sendSession: Object.freeze({
            step: "draft",
            draftEpoch: nextDraftEpoch,
            reviewInvalidation: state.sendSession.reviewInvalidation,
            isEstimating: true,
            estimatedRequest: null,
            estimate: null,
            estimateError: null,
          }),
        }),
        cards: Object.freeze([
          {
            type: "estimate_send",
            sessionEpoch: state.sessionEpoch,
            draftEpoch: nextDraftEpoch,
            accountPkh: active.pkh,
            request,
            settings: state.settings,
            syncSnapshot: state.syncSnapshot,
            utxoState: state.utxoState,
          },
        ]),
      };
    }

    case "estimate_completed": {
      if (
        state.phase !== "ready" ||
        event.sessionEpoch !== state.sessionEpoch ||
        state.sendSession.step !== "draft" ||
        state.sendSession.draftEpoch !== event.draftEpoch
      ) {
        return { state, cards: NO_CARDS };
      }
      return {
        state: Object.freeze({
          ...state,
          sendSession: Object.freeze({
            step: "draft",
            draftEpoch: state.sendSession.draftEpoch,
            reviewInvalidation: state.sendSession.reviewInvalidation,
            isEstimating: false,
            estimatedRequest: event.result.ok ? event.request : null,
            estimate: event.result.ok ? event.result.plan : null,
            estimateError: event.result.ok ? null : event.result.code,
          }),
        }),
        cards: NO_CARDS,
      };
    }

    case "enter_review": {
      if (
        state.phase !== "ready" ||
        state.sendSession.step !== "draft" ||
        state.sendSession.estimate === null ||
        state.sendSession.estimatedRequest === null ||
        state.sendSession.isEstimating ||
        !selectCanSend(state) ||
        state.utxoState.lastReconciledHeight === null ||
        state.utxoState.lastReconciledBlockId === null
      ) {
        return { state, cards: NO_CARDS };
      }
      const req = state.sendSession.estimatedRequest;
      if (
        req.recipientPkh !== event.recipientPkh ||
        req.sendMax !== event.sendMax ||
        req.feeOverrideNicks !== event.feeOverrideNicks
      ) {
        return { state, cards: NO_CARDS };
      }
      const active = selectActiveAccount(state);
      const balances = selectBalances(state);
      const reviewed: ReviewedSendSnapshot = Object.freeze({
        accountIndex: active.index,
        accountPkh: active.pkh,
        provenance: selectProvenance(state.settings),
        reconciledHeight: state.utxoState.lastReconciledHeight,
        reconciledBlockId: state.utxoState.lastReconciledBlockId,
        availableNoteIds: Object.freeze(balances.availableNotes.map((n) => n.noteId)),
        recipientPkh: req.recipientPkh,
        sendMax: req.sendMax,
        feeOverrideNicks: req.feeOverrideNicks,
        plan: state.sendSession.estimate,
      });
      return {
        state: Object.freeze({
          ...state,
          sendSession: Object.freeze({
            step: "review",
            reviewed,
            isSubmitting: false,
          }),
          actionErrorCode: null,
        }),
        cards: NO_CARDS,
      };
    }

    case "edit_draft": {
      if (state.phase !== "ready" || state.sendInFlight) {
        return { state, cards: NO_CARDS };
      }
      return {
        state: Object.freeze({
          ...state,
          sendSession: createInitialSendDraft(nextDraftEpochFrom(state.sendSession), null),
          actionErrorCode: null,
        }),
        cards: NO_CARDS,
      };
    }

    case "confirm_send": {
      if (
        state.phase !== "ready" ||
        state.sendInFlight ||
        state.isSyncingNotes ||
        state.sendSession.step !== "review" ||
        state.sendSession.isSubmitting ||
        !selectCanSend(state)
      ) {
        return { state, cards: NO_CARDS };
      }
      const active = selectActiveAccount(state);
      const reviewed = state.sendSession.reviewed;
      if (
        reviewed.accountPkh !== active.pkh ||
        reviewed.provenance !== selectProvenance(state.settings) ||
        state.utxoState.lastReconciledHeight !== reviewed.reconciledHeight ||
        state.utxoState.lastReconciledBlockId !== reviewed.reconciledBlockId
      ) {
        return {
          state: Object.freeze({
            ...state,
            sendSession: createInitialSendDraft(
              nextDraftEpochFrom(state.sendSession),
              "balance_or_network_changed"
            ),
          }),
          cards: NO_CARDS,
        };
      }
      return {
        state: Object.freeze({
          ...state,
          sendInFlight: true,
          sendSession: Object.freeze({
            ...state.sendSession,
            isSubmitting: true,
          }),
          actionErrorCode: null,
        }),
        cards: Object.freeze([
          {
            type: "execute_send",
            sessionEpoch: state.sessionEpoch,
            reviewed,
            settings: state.settings,
          },
        ]),
      };
    }

    case "send_completed": {
      if (state.phase !== "ready" || event.sessionEpoch !== state.sessionEpoch) {
        return { state, cards: NO_CARDS };
      }
      const active = selectActiveAccount(state);
      const nextUtxoState =
        event.accountPkh === active.pkh && event.result.utxoState !== undefined
          ? event.result.utxoState
          : state.utxoState;
      return {
        state: Object.freeze({
          ...state,
          sendInFlight: false,
          utxoState: nextUtxoState,
          sendSession: Object.freeze({
            step: "result",
            result: event.result,
            txAccepted: Object.freeze({ status: "idle" }),
          }),
          actionErrorCode: null,
        }),
        cards: NO_CARDS,
      };
    }

    case "check_tx_accepted": {
      if (
        state.phase !== "ready" ||
        state.sendSession.step !== "result" ||
        state.sendSession.txAccepted.status === "checking"
      ) {
        return { state, cards: NO_CARDS };
      }
      return {
        state: Object.freeze({
          ...state,
          sendSession: Object.freeze({
            ...state.sendSession,
            txAccepted: Object.freeze({ status: "checking" }),
          }),
        }),
        cards: Object.freeze([
          { type: "check_tx_accepted", sessionEpoch: state.sessionEpoch, txId: event.txId },
        ]),
      };
    }

    case "tx_accepted_completed": {
      if (
        state.phase !== "ready" ||
        event.sessionEpoch !== state.sessionEpoch ||
        state.sendSession.step !== "result" ||
        state.sendSession.result.txId !== event.txId
      ) {
        return { state, cards: NO_CARDS };
      }
      if (!event.result.ok) {
        const nextQuorumErr: QuorumError | null =
          event.result.code === "divergence"
            ? Object.freeze({ code: "divergence" })
            : state.lastQuorumError;
        return {
          state: Object.freeze({
            ...state,
            lastQuorumError: nextQuorumErr,
            sendSession: Object.freeze({
              ...state.sendSession,
              txAccepted: Object.freeze({ status: "error", code: event.result.code }),
            }),
          }),
          cards: NO_CARDS,
        };
      }
      const nextSession: SendSession = Object.freeze({
        ...state.sendSession,
        txAccepted: Object.freeze({
          status: event.result.accepted ? "accepted" : "pending",
        }),
      });
      if (event.result.accepted && !state.sendInFlight && !state.isSyncingNotes) {
        const nextSyncEpoch = state.syncEpoch + 1;
        const active = selectActiveAccount(state);
        return {
          state: Object.freeze({
            ...state,
            syncEpoch: nextSyncEpoch,
            isSyncingNotes: true,
            sendSession: nextSession,
          }),
          cards: Object.freeze([
            {
              type: "sync_active_account",
              sessionEpoch: state.sessionEpoch,
              syncEpoch: nextSyncEpoch,
              accountIndex: active.index,
              accountPkh: active.pkh,
              provenance: selectProvenance(state.settings),
            },
          ]),
        };
      }
      return {
        state: Object.freeze({ ...state, sendSession: nextSession }),
        cards: NO_CARDS,
      };
    }

    case "save_settings_requested": {
      if (state.phase !== "ready") {
        return { state, cards: NO_CARDS };
      }
      if (state.sendInFlight) {
        return {
          state: Object.freeze({ ...state, actionErrorCode: "send_in_flight" }),
          cards: NO_CARDS,
        };
      }
      const active = selectActiveAccount(state);
      return {
        state: Object.freeze({ ...state, actionErrorCode: null }),
        cards: Object.freeze([
          {
            type: "apply_and_persist_settings",
            sessionEpoch: state.sessionEpoch,
            settings: event.settings,
            activeAccountPkh: active.pkh,
          },
        ]),
      };
    }

    case "settings_saved": {
      if (state.phase !== "ready" || event.sessionEpoch !== state.sessionEpoch) {
        return { state, cards: NO_CARDS };
      }
      const prevProvenance = selectProvenance(state.settings);
      const nextProvenance = selectProvenance(event.settings);
      const provenanceChanged = prevProvenance !== nextProvenance;
      let nextReady: ReadyWalletState = Object.freeze({
        ...state,
        settingsRevision: state.settingsRevision + 1,
        settings: event.settings,
        accounts: event.accounts,
        utxoState: event.utxoState,
        lastQuorumError: provenanceChanged ? null : state.lastQuorumError,
        actionErrorCode: null,
      });
      nextReady = invalidateReviewIfNeeded(state, nextReady, provenanceChanged);
      if (provenanceChanged && !nextReady.sendInFlight) {
        const nextSyncEpoch = nextReady.syncEpoch + 1;
        const active = selectActiveAccount(nextReady);
        return {
          state: Object.freeze({
            ...nextReady,
            syncEpoch: nextSyncEpoch,
            isSyncingNotes: true,
          }),
          cards: Object.freeze([
            {
              type: "sync_active_account",
              sessionEpoch: nextReady.sessionEpoch,
              syncEpoch: nextSyncEpoch,
              accountIndex: active.index,
              accountPkh: active.pkh,
              provenance: nextProvenance,
            },
          ]),
        };
      }
      return { state: nextReady, cards: NO_CARDS };
    }

    case "reset_verifier_requested": {
      if (state.phase !== "ready") {
        return { state, cards: NO_CARDS };
      }
      if (state.sendInFlight) {
        return {
          state: Object.freeze({ ...state, actionErrorCode: "send_in_flight" }),
          cards: NO_CARDS,
        };
      }
      const active = selectActiveAccount(state);
      return {
        state: Object.freeze({ ...state, actionErrorCode: null }),
        cards: Object.freeze([
          {
            type: "reset_verifier",
            sessionEpoch: state.sessionEpoch,
            activeAccountPkh: active.pkh,
          },
        ]),
      };
    }

    case "verifier_reset_completed": {
      if (state.phase !== "ready" || event.sessionEpoch !== state.sessionEpoch) {
        return { state, cards: NO_CARDS };
      }
      const active = selectActiveAccount(state);
      return {
        state: Object.freeze({
          ...state,
          syncEpoch: state.syncEpoch + 1,
          utxoState: createEmptyAccountUtxoState(active.pkh, ""),
          isSyncingNotes: false,
          lastQuorumError: null,
          sendSession: createInitialSendDraft(nextDraftEpochFrom(state.sendSession)),
          actionErrorCode: null,
        }),
        cards: NO_CARDS,
      };
    }
  }
}
