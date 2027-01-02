/**
 * Pure UTXO, balance, coinbase-maturity, atomic reservation, reorg reconciliation,
 * and WatchLedger cross-check reducer.
 *
 * Strict `(state, event) -> result` kernel with separated pure peeks. Zero DOM,
 * zero Chrome APIs, zero network I/O, zero WASM, zero wall-clock reads, zero
 * JS `number` math for nicks or block heights.
 */

import type {
  QuorumNotesResult,
  SpendableNote,
  SyncSnapshot,
  WatchBalanceEntry,
} from "./transport";

export const MAX_ACTIVITY_ENTRIES = 500;

export interface TrackedNote {
  readonly note: SpendableNote;
  readonly lifecycle: "available" | "in_flight" | "spent";
  readonly reservedByTxId: string | null;
  readonly discoveredAtMs: number;
  readonly spentAtHeight: bigint | null;
}

export interface ReservationRecord {
  readonly txId: string;
  readonly inputNoteIds: readonly string[];
  readonly recipientPkh: string;
  readonly amountNicks: bigint;
  readonly feeNicks: bigint;
  readonly changeNicks: bigint;
  readonly createdAtMs: number;
  readonly status: "reserved" | "broadcasted";
}

export type ActivityFailureReason =
  | { readonly kind: "reorged_out" | "input_orphaned_by_reorg" | "input_spent_externally" }
  | { readonly kind: "rollback"; readonly detail: string };

export interface ActivityEntry {
  readonly id: string;
  readonly direction: "incoming" | "outgoing";
  readonly status: "pending" | "confirmed" | "failed";
  readonly amountNicks: bigint;
  readonly feeNicks: bigint | null;
  readonly counterpartyPkh: string | null;
  readonly height: bigint | null;
  readonly timestampMs: number;
  readonly noteIds: readonly string[];
  readonly lockKind: "simple" | "coinbase" | null;
  readonly failureReason: ActivityFailureReason | null;
}

export interface AccountUtxoState {
  readonly accountId: string;
  readonly provenance: string;
  readonly notes: ReadonlyMap<string, TrackedNote>;
  readonly reservations: ReadonlyMap<string, ReservationRecord>;
  readonly activities: readonly ActivityEntry[];
  readonly lastReconciledHeight: bigint | null;
  readonly lastReconciledBlockId: string | null;
}

export interface AccountBalanceSummary {
  readonly availableNicks: bigint;
  readonly maturingNicks: bigint;
  readonly pendingNicks: bigint;
  readonly totalUnspentNicks: bigint;
  readonly availableNotes: readonly SpendableNote[];
  readonly maturingNotes: readonly SpendableNote[];
  readonly inFlightNotes: readonly SpendableNote[];
}

export type MoldedWatchBalance =
  | { readonly status: "exact"; readonly balanceNicks: bigint }
  | { readonly status: "bounded"; readonly minNicks: bigint; readonly maxNicks: bigint | null }
  | { readonly status: "underflow"; readonly balanceNicks: bigint };

export type IntegrityErrorCode =
  | "tamper_detected"
  | "rpc_divergence"
  | "not_verified"
  | "stale_provenance"
  | "not_reconciled"
  | "tip_height_mismatch"
  | "tip_block_mismatch"
  | "filter_height_mismatch"
  | "empty_watchlist"
  | "unwatched_note_present"
  | "missing_watch_balance"
  | "malformed_watch_entry"
  | "balance_mismatch";

export type IntegrityCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: IntegrityErrorCode; readonly detail: string };

export type UtxoErrorCode =
  | "stale_provenance"
  | "duplicate_tx_id"
  | "unknown_reservation"
  | "reservation_already_broadcasted"
  | "invalid_input_set"
  | "invalid_amounts"
  | "invalid_recipient"
  | "invalid_timestamp"
  | "invalid_height"
  | "unknown_note"
  | "note_not_available"
  | "note_immature"
  | "value_conservation_mismatch"
  | "malformed_quorum"
  | "malformed_note";

export type UtxoEvent =
  | { readonly type: "invalidate_provenance"; readonly expectedProvenance: string }
  | {
      readonly type: "reserve";
      readonly txId: string;
      readonly noteIds: readonly string[];
      readonly recipientPkh: string;
      readonly amountNicks: bigint;
      readonly feeNicks: bigint;
      readonly changeNicks: bigint;
      readonly verifiedTipHeight: bigint | null;
      readonly coinbaseTimelockBlocks: bigint;
      readonly expectedProvenance: string;
      readonly nowMs: number;
    }
  | { readonly type: "mark_broadcasted"; readonly txId: string }
  | {
      readonly type: "rollback";
      readonly txId: string;
      readonly reason: string;
      readonly nowMs: number;
    }
  | {
      readonly type: "confirm_spent";
      readonly txId: string;
      readonly confirmedHeight: bigint;
      readonly nowMs: number;
    }
  | {
      readonly type: "reconcile";
      readonly quorum: Extract<QuorumNotesResult, { readonly ok: true }>;
      readonly expectedProvenance: string;
      readonly watchedFirstNames: readonly string[];
      readonly nowMs: number;
      /** Optional PoW-verified tip binding: when supplied, quorum height & blockId MUST match. */
      readonly verifiedTip?: { readonly height: bigint; readonly blockId: string };
      /**
       * Optional quorum `checkTransactionAccepted(txId)` outcomes for active reservations
       * whose inputs disappeared from `quorum`. Required before marking any reservation
       * confirmed or externally spent/reorged (fail closed `in_flight` if absent).
       */
      readonly txAcceptedByTxId?: ReadonlyMap<string, boolean>;
    }
  | {
      readonly type: "advance_zero_hit";
      readonly syncSnapshot: SyncSnapshot;
      readonly expectedProvenance: string;
      readonly watchedFirstNames: readonly string[];
    };

export type UtxoReduceResult =
  | { readonly ok: true; readonly state: AccountUtxoState }
  | { readonly ok: false; readonly code: UtxoErrorCode; readonly detail: string };

// ---------------------------------------------------------------------------
// on-init
// ---------------------------------------------------------------------------

export function createEmptyAccountUtxoState(
  accountId: string,
  provenance: string
): AccountUtxoState {
  return Object.freeze({
    accountId,
    provenance,
    notes: new Map<string, TrackedNote>(),
    reservations: new Map<string, ReservationRecord>(),
    activities: Object.freeze([]),
    lastReconciledHeight: null,
    lastReconciledBlockId: null,
  });
}

// ---------------------------------------------------------------------------
// Pure Peeks
// ---------------------------------------------------------------------------

/**
 * Extract the PoW-verified chain tip height from a `SyncSnapshot` fail-closed.
 * Returns `null` unless the snapshot is verified, error-free, has a non-null block ID,
 * and carries a non-negative `tipHeight`.
 */
export function extractVerifiedTipHeight(snapshot: SyncSnapshot): bigint | null {
  if (
    snapshot.state !== "verified" ||
    snapshot.error !== null ||
    snapshot.tipHeight === null ||
    snapshot.tipBlockId === null ||
    snapshot.tipHeight < 0n
  ) {
    return null;
  }
  return snapshot.tipHeight;
}

/**
 * Determine whether a note is mature and eligible for spending at `verifiedTipHeight`.
 *
 * Matches Nockchain v1 consensus `check:tim`: a coinbase note created at `originPage`
 * with relative timelock `coinbaseTimelockBlocks` is spendable iff
 * `verifiedTipHeight >= originPage + coinbaseTimelockBlocks`.
 */
export function isNoteMature(
  note: SpendableNote,
  verifiedTipHeight: bigint | null,
  coinbaseTimelockBlocks: bigint
): boolean {
  if (coinbaseTimelockBlocks <= 0n || note.originPage < 0n) {
    return false;
  }
  if (verifiedTipHeight !== null && verifiedTipHeight < 0n) {
    return false;
  }
  if (note.lockKind === "simple") {
    return true;
  }
  if (note.lockKind === "coinbase") {
    return (
      verifiedTipHeight !== null && verifiedTipHeight >= note.originPage + coinbaseTimelockBlocks
    );
  }
  return false;
}

/**
 * Compute exact BigInt Available, Maturing (coinbase), Pending (in-flight), and Total Unspent
 * balances for an account.
 */
export function computeAccountBalances(
  state: AccountUtxoState,
  verifiedTipHeight: bigint | null,
  coinbaseTimelockBlocks: bigint
): AccountBalanceSummary {
  let availableNicks = 0n;
  let maturingNicks = 0n;
  let pendingNicks = 0n;
  const availableNotes: SpendableNote[] = [];
  const maturingNotes: SpendableNote[] = [];
  const inFlightNotes: SpendableNote[] = [];

  for (const tracked of state.notes.values()) {
    if (tracked.lifecycle === "spent") {
      continue;
    }
    if (tracked.lifecycle === "in_flight") {
      pendingNicks += tracked.note.assetsNicks;
      inFlightNotes.push(tracked.note);
      continue;
    }
    if (isNoteMature(tracked.note, verifiedTipHeight, coinbaseTimelockBlocks)) {
      availableNicks += tracked.note.assetsNicks;
      availableNotes.push(tracked.note);
    } else {
      maturingNicks += tracked.note.assetsNicks;
      maturingNotes.push(tracked.note);
    }
  }

  return Object.freeze({
    availableNicks,
    maturingNicks,
    pendingNicks,
    totalUnspentNicks: availableNicks + maturingNicks + pendingNicks,
    availableNotes: Object.freeze(availableNotes),
    maturingNotes: Object.freeze(maturingNotes),
    inFlightNotes: Object.freeze(inFlightNotes),
  });
}

/**
 * Strictly mold a cross-lane `WatchBalanceEntry` into a closed union with zero `??` fallbacks.
 */
export function moldWatchBalanceEntry(raw: WatchBalanceEntry): MoldedWatchBalance | null {
  if (raw.status === "exact") {
    if (raw.minNicks !== undefined || raw.maxNicks !== undefined || raw.balanceNicks < 0n) {
      return null;
    }
    return Object.freeze({ status: "exact", balanceNicks: raw.balanceNicks });
  }
  if (raw.status === "bounded") {
    if (raw.minNicks === undefined || raw.minNicks < 0n) {
      return null;
    }
    const maxNicks = raw.maxNicks === undefined ? null : raw.maxNicks;
    if (maxNicks !== null && maxNicks < raw.minNicks) {
      return null;
    }
    return Object.freeze({ status: "bounded", minNicks: raw.minNicks, maxNicks });
  }
  if (raw.status === "underflow") {
    if (raw.minNicks !== undefined || raw.maxNicks !== undefined) {
      return null;
    }
    return Object.freeze({ status: "underflow", balanceNicks: raw.balanceNicks });
  }
  return null;
}

/**
 * Exact sum of `assetsNicks` over all non-spent (`available` + `in_flight`) notes in `state`
 * belonging to `firstName`. Excludes `spent` notes.
 */
export function quorumUnspentNicksForFirstName(state: AccountUtxoState, firstName: string): bigint {
  let sum = 0n;
  for (const tracked of state.notes.values()) {
    if (tracked.lifecycle !== "spent" && tracked.note.nameFirst === firstName) {
      sum += tracked.note.assetsNicks;
    }
  }
  return sum;
}

/**
 * Two-layer balance integrity gate: cross-checks local WatchLedger balances per watched
 * `firstName` against reconciled quorum UTXO state and PoW-verified header alignment.
 * Fails closed on tamper, divergence, height/block mismatch, unindexed watchlist entries,
 * underflow, or any balance discrepancy.
 */
export function crossCheckWatchLedger(
  state: AccountUtxoState,
  syncSnapshot: SyncSnapshot,
  watchedFirstNames: readonly string[],
  expectedProvenance: string
): IntegrityCheckResult {
  if (syncSnapshot.state === "tamper_detected" || syncSnapshot.error?.isTamper === true) {
    return {
      ok: false,
      code: "tamper_detected",
      detail: syncSnapshot.error?.detail ?? "Local verifier detected tampered chain data",
    };
  }
  if (syncSnapshot.error?.code === "divergence") {
    return {
      ok: false,
      code: "rpc_divergence",
      detail: syncSnapshot.error.detail,
    };
  }
  if (
    syncSnapshot.state !== "verified" ||
    syncSnapshot.error !== null ||
    syncSnapshot.tipHeight === null ||
    syncSnapshot.tipBlockId === null
  ) {
    return {
      ok: false,
      code: "not_verified",
      detail: "Chain tip is not PoW-verified",
    };
  }
  if (state.provenance !== expectedProvenance) {
    return {
      ok: false,
      code: "stale_provenance",
      detail: "Cached UTXO state belongs to a different network or RPC configuration",
    };
  }
  if (state.lastReconciledHeight === null || state.lastReconciledBlockId === null) {
    return {
      ok: false,
      code: "not_reconciled",
      detail: "Account UTXO state has not been reconciled against quorum RPCs",
    };
  }
  if (syncSnapshot.tipHeight !== state.lastReconciledHeight) {
    return {
      ok: false,
      code: "tip_height_mismatch",
      detail: `Verified tip height ${syncSnapshot.tipHeight} does not match reconciled UTXO height ${state.lastReconciledHeight}`,
    };
  }
  if (syncSnapshot.tipBlockId !== state.lastReconciledBlockId) {
    return {
      ok: false,
      code: "tip_block_mismatch",
      detail: "Verified tip block ID does not match reconciled UTXO snapshot block ID",
    };
  }
  if (
    syncSnapshot.filterTipHeight === null ||
    syncSnapshot.filterTipHeight !== state.lastReconciledHeight
  ) {
    return {
      ok: false,
      code: "filter_height_mismatch",
      detail: "Filter scan tip height does not match reconciled UTXO height",
    };
  }

  const uniqueWatched = new Set<string>();
  for (const fn of watchedFirstNames) {
    const trimmed = fn.trim();
    if (trimmed.length === 0) {
      return {
        ok: false,
        code: "empty_watchlist",
        detail: "Watched first-name list must not contain empty entries",
      };
    }
    uniqueWatched.add(trimmed);
  }
  if (uniqueWatched.size === 0) {
    return {
      ok: false,
      code: "empty_watchlist",
      detail: "Watched first-name list must not be empty",
    };
  }

  for (const tracked of state.notes.values()) {
    if (tracked.lifecycle !== "spent" && !uniqueWatched.has(tracked.note.nameFirst)) {
      return {
        ok: false,
        code: "unwatched_note_present",
        detail: `Unspent note ${tracked.note.noteId} belongs to an unwatched first-name`,
      };
    }
  }

  for (const fn of uniqueWatched) {
    const rawEntry = syncSnapshot.watchBalancesByFirstName.get(fn);
    if (rawEntry === undefined) {
      return {
        ok: false,
        code: "missing_watch_balance",
        detail: `WatchLedger has no balance entry for watched first-name ${fn}`,
      };
    }
    const molded = moldWatchBalanceEntry(rawEntry);
    if (molded === null) {
      return {
        ok: false,
        code: "malformed_watch_entry",
        detail: `WatchLedger entry for ${fn} failed structural mold validation`,
      };
    }
    const quorumForFn = quorumUnspentNicksForFirstName(state, fn);

    if (molded.status === "underflow") {
      return {
        ok: false,
        code: "balance_mismatch",
        detail: `WatchLedger reported underflow (missing history) for ${fn}`,
      };
    }
    if (molded.status === "exact") {
      if (molded.balanceNicks !== quorumForFn) {
        return {
          ok: false,
          code: "balance_mismatch",
          detail: `WatchLedger exact balance (${molded.balanceNicks}) != quorum UTXO sum (${quorumForFn}) for ${fn}`,
        };
      }
      continue;
    }
    if (quorumForFn < molded.minNicks) {
      return {
        ok: false,
        code: "balance_mismatch",
        detail: `Quorum UTXO sum (${quorumForFn}) is below WatchLedger bounded min (${molded.minNicks}) for ${fn}`,
      };
    }
    if (molded.maxNicks !== null && quorumForFn > molded.maxNicks) {
      return {
        ok: false,
        code: "balance_mismatch",
        detail: `Quorum UTXO sum (${quorumForFn}) exceeds WatchLedger bounded max (${molded.maxNicks}) for ${fn}`,
      };
    }
  }

  return { ok: true };
}

// ---------------------------------------------------------------------------
// Pure Reducer
// ---------------------------------------------------------------------------

function refuse(code: UtxoErrorCode, detail: string): UtxoReduceResult {
  return { ok: false, code, detail };
}

function capActivities(entries: ActivityEntry[]): readonly ActivityEntry[] {
  return Object.freeze(entries.slice(0, MAX_ACTIVITY_ENTRIES));
}

function validateSpendableNote(note: SpendableNote, expectedMapKey: string): string | null {
  if (note.version !== 1) {
    return `Unsupported note version: ${String(note.version)}`;
  }
  if (note.nameFirst.length === 0 || note.nameLast.length === 0) {
    return "Note nameFirst and nameLast must be non-empty";
  }
  if (note.nameFirst !== expectedMapKey) {
    return `Note nameFirst (${note.nameFirst}) does not match map key (${expectedMapKey})`;
  }
  if (note.noteId !== `${note.nameFirst}:${note.nameLast}`) {
    return `Note noteId (${note.noteId}) does not match canonical nameFirst:nameLast`;
  }
  if (note.originPage < 0n) {
    return "Note originPage must be non-negative";
  }
  if (note.assetsNicks < 0n) {
    return "Note assetsNicks must be non-negative";
  }
  if (note.protoNoteB64.length === 0) {
    return "Note protoNoteB64 must be non-empty";
  }
  if (note.lockKind !== "simple" && note.lockKind !== "coinbase") {
    return "Note lockKind must be 'simple' or 'coinbase'";
  }
  return null;
}

function isRollbackFailedOutgoingActivity(entry: ActivityEntry, txId: string): boolean {
  return (
    entry.id === txId &&
    entry.direction === "outgoing" &&
    entry.status === "failed" &&
    entry.failureReason?.kind === "rollback"
  );
}

function handleReserve(
  state: AccountUtxoState,
  event: Extract<UtxoEvent, { readonly type: "reserve" }>
): UtxoReduceResult {
  if (state.provenance !== event.expectedProvenance) {
    return refuse("stale_provenance", "Cannot reserve notes from stale network provenance");
  }
  if (!Number.isFinite(event.nowMs)) {
    return refuse("invalid_timestamp", "nowMs must be a finite number");
  }
  if (event.recipientPkh.trim().length === 0) {
    return refuse("invalid_recipient", "recipientPkh must be non-empty");
  }
  const txId = event.txId.trim();
  const hasNonRollbackActivityWithTxId = state.activities.some(
    (entry) => entry.id === txId && !isRollbackFailedOutgoingActivity(entry, txId)
  );
  if (txId.length === 0 || state.reservations.has(txId) || hasNonRollbackActivityWithTxId) {
    return refuse("duplicate_tx_id", `Transaction ID '${txId}' is empty or already used`);
  }
  if (event.noteIds.length === 0) {
    return refuse("invalid_input_set", "Reservation must select at least one note");
  }
  if (event.amountNicks <= 0n || event.feeNicks < 0n || event.changeNicks < 0n) {
    return refuse("invalid_amounts", "Reservation amounts must be positive send and non-negative fee/change");
  }

  const seenIds = new Set<string>();
  const selectedTracked: TrackedNote[] = [];
  let selectedTotal = 0n;

  for (const noteId of event.noteIds) {
    if (seenIds.has(noteId)) {
      return refuse("invalid_input_set", `Duplicate input noteId: ${noteId}`);
    }
    seenIds.add(noteId);

    const tracked = state.notes.get(noteId);
    if (tracked === undefined) {
      return refuse("unknown_note", `Unknown input noteId: ${noteId}`);
    }
    if (tracked.lifecycle !== "available") {
      return refuse(
        "note_not_available",
        `Cannot reserve note ${noteId}: lifecycle is ${tracked.lifecycle}`
      );
    }
    if (!isNoteMature(tracked.note, event.verifiedTipHeight, event.coinbaseTimelockBlocks)) {
      return refuse("note_immature", `Cannot reserve immature coinbase note ${noteId}`);
    }
    selectedTracked.push(tracked);
    selectedTotal += tracked.note.assetsNicks;
  }

  const expectedOut = event.amountNicks + event.feeNicks + event.changeNicks;
  if (selectedTotal !== expectedOut) {
    return refuse(
      "value_conservation_mismatch",
      `Selected inputs (${selectedTotal}) != amount + fee + change (${expectedOut})`
    );
  }

  const nextNotes = new Map(state.notes);
  for (const tracked of selectedTracked) {
    nextNotes.set(
      tracked.note.noteId,
      Object.freeze({
        ...tracked,
        lifecycle: "in_flight" as const,
        reservedByTxId: txId,
      })
    );
  }

  const reservation: ReservationRecord = Object.freeze({
    txId,
    inputNoteIds: Object.freeze([...event.noteIds]),
    recipientPkh: event.recipientPkh.trim(),
    amountNicks: event.amountNicks,
    feeNicks: event.feeNicks,
    changeNicks: event.changeNicks,
    createdAtMs: event.nowMs,
    status: "reserved",
  });

  const nextReservations = new Map(state.reservations);
  nextReservations.set(txId, reservation);

  const activity: ActivityEntry = Object.freeze({
    id: txId,
    direction: "outgoing",
    status: "pending",
    amountNicks: event.amountNicks,
    feeNicks: event.feeNicks,
    counterpartyPkh: event.recipientPkh.trim(),
    height: null,
    timestampMs: event.nowMs,
    noteIds: Object.freeze([...event.noteIds]),
    lockKind: null,
    failureReason: null,
  });

  const priorActivitiesWithoutReplacedRollback = state.activities.filter(
    (entry) => !isRollbackFailedOutgoingActivity(entry, txId)
  );

  return {
    ok: true,
    state: Object.freeze({
      ...state,
      notes: nextNotes,
      reservations: nextReservations,
      activities: capActivities([activity, ...priorActivitiesWithoutReplacedRollback]),
    }),
  };
}

function handleMarkBroadcasted(
  state: AccountUtxoState,
  event: Extract<UtxoEvent, { readonly type: "mark_broadcasted" }>
): UtxoReduceResult {
  const txId = event.txId.trim();
  const existing = state.reservations.get(txId);
  if (existing === undefined) {
    return refuse("unknown_reservation", `No active reservation found for txId ${txId}`);
  }
  const nextReservations = new Map(state.reservations);
  nextReservations.set(
    txId,
    Object.freeze({
      ...existing,
      status: "broadcasted" as const,
    })
  );
  return {
    ok: true,
    state: Object.freeze({
      ...state,
      reservations: nextReservations,
    }),
  };
}

function handleRollback(
  state: AccountUtxoState,
  event: Extract<UtxoEvent, { readonly type: "rollback" }>
): UtxoReduceResult {
  if (!Number.isFinite(event.nowMs)) {
    return refuse("invalid_timestamp", "nowMs must be a finite number");
  }
  const txId = event.txId.trim();
  const existing = state.reservations.get(txId);
  if (existing === undefined) {
    return refuse("unknown_reservation", `No active reservation found for txId ${txId}`);
  }
  if (existing.status === "broadcasted") {
    return refuse(
      "reservation_already_broadcasted",
      `Cannot roll back broadcasted reservation for txId ${txId}`
    );
  }

  const nextNotes = new Map(state.notes);
  for (const noteId of existing.inputNoteIds) {
    const tracked = nextNotes.get(noteId);
    if (
      tracked !== undefined &&
      tracked.lifecycle === "in_flight" &&
      tracked.reservedByTxId === txId
    ) {
      nextNotes.set(
        noteId,
        Object.freeze({
          ...tracked,
          lifecycle: "available" as const,
          reservedByTxId: null,
        })
      );
    }
  }

  const nextReservations = new Map(state.reservations);
  nextReservations.delete(txId);

  const failureReason: ActivityFailureReason = Object.freeze({
    kind: "rollback",
    detail: event.reason,
  });
  const nextActivities = state.activities.map((entry) =>
    entry.id === txId && entry.direction === "outgoing" && entry.status === "pending"
      ? Object.freeze({
          ...entry,
          status: "failed" as const,
          timestampMs: event.nowMs,
          failureReason,
        })
      : entry
  );

  return {
    ok: true,
    state: Object.freeze({
      ...state,
      notes: nextNotes,
      reservations: nextReservations,
      activities: capActivities(nextActivities),
    }),
  };
}

function handleConfirmSpent(
  state: AccountUtxoState,
  event: Extract<UtxoEvent, { readonly type: "confirm_spent" }>
): UtxoReduceResult {
  if (!Number.isFinite(event.nowMs)) {
    return refuse("invalid_timestamp", "nowMs must be a finite number");
  }
  if (event.confirmedHeight < 0n) {
    return refuse("invalid_height", "confirmedHeight must be non-negative");
  }
  const txId = event.txId.trim();
  const existing = state.reservations.get(txId);
  if (existing === undefined) {
    return refuse("unknown_reservation", `No active reservation found for txId ${txId}`);
  }

  const nextNotes = new Map(state.notes);
  for (const noteId of existing.inputNoteIds) {
    const tracked = nextNotes.get(noteId);
    if (tracked !== undefined && tracked.reservedByTxId === txId) {
      nextNotes.set(
        noteId,
        Object.freeze({
          ...tracked,
          lifecycle: "spent" as const,
          reservedByTxId: null,
          spentAtHeight: event.confirmedHeight,
        })
      );
    }
  }

  const nextReservations = new Map(state.reservations);
  nextReservations.delete(txId);

  const nextActivities = state.activities.map((entry) =>
    entry.id === txId && entry.direction === "outgoing" && entry.status === "pending"
      ? Object.freeze({
          ...entry,
          status: "confirmed" as const,
          height: event.confirmedHeight,
          timestampMs: event.nowMs,
          failureReason: null,
        })
      : entry
  );

  return {
    ok: true,
    state: Object.freeze({
      ...state,
      notes: nextNotes,
      reservations: nextReservations,
      activities: capActivities(nextActivities),
    }),
  };
}

function handleReconcile(
  state: AccountUtxoState,
  event: Extract<UtxoEvent, { readonly type: "reconcile" }>
): UtxoReduceResult {
  if (!Number.isFinite(event.nowMs)) {
    return refuse("invalid_timestamp", "nowMs must be a finite number");
  }
  const { quorum } = event;
  if (quorum.height < 0n || quorum.blockId.trim().length === 0) {
    return refuse("malformed_quorum", "Quorum snapshot requires non-negative height and non-empty blockId");
  }
  if (
    event.verifiedTip !== undefined &&
    (quorum.height !== event.verifiedTip.height || quorum.blockId !== event.verifiedTip.blockId)
  ) {
    return refuse("malformed_quorum", "Quorum snapshot does not match PoW-verified tip");
  }

  const watchedSet = new Set<string>();
  for (const fn of event.watchedFirstNames) {
    const trimmed = fn.trim();
    if (trimmed.length === 0) {
      return refuse("malformed_quorum", "watchedFirstNames must not contain empty entries");
    }
    watchedSet.add(trimmed);
  }
  if (watchedSet.size === 0) {
    return refuse("malformed_quorum", "watchedFirstNames must not be empty");
  }

  const quorumMap = new Map<string, SpendableNote>();
  const allSeenNoteIds = new Set<string>();
  for (const [mapKey, noteList] of quorum.notesByFirstName.entries()) {
    for (const note of noteList) {
      const err = validateSpendableNote(note, mapKey);
      if (err !== null) {
        return refuse("malformed_note", err);
      }
      if (allSeenNoteIds.has(note.noteId)) {
        return refuse("malformed_note", `Duplicate noteId in quorum snapshot: ${note.noteId}`);
      }
      allSeenNoteIds.add(note.noteId);
      if (watchedSet.has(note.nameFirst)) {
        quorumMap.set(note.noteId, note);
      }
    }
  }

  const base =
    state.provenance === event.expectedProvenance
      ? state
      : createEmptyAccountUtxoState(state.accountId, event.expectedProvenance);

  const isLowerHeightReorg =
    base.lastReconciledHeight !== null && quorum.height < base.lastReconciledHeight;
  const isSameHeightReorg =
    base.lastReconciledHeight !== null &&
    quorum.height === base.lastReconciledHeight &&
    base.lastReconciledBlockId !== null &&
    quorum.blockId !== base.lastReconciledBlockId;
  const isReorg = isLowerHeightReorg || isSameHeightReorg;

  const nextNotes = new Map<string, TrackedNote>();
  const reappearedSpentIds = new Set<string>();
  const orphanedIds = new Set<string>();
  const newlyAddedIncoming: ActivityEntry[] = [];

  for (const [noteId, freshNote] of quorumMap.entries()) {
    const existing = base.notes.get(noteId);
    if (existing === undefined) {
      nextNotes.set(
        noteId,
        Object.freeze({
          note: freshNote,
          lifecycle: "available" as const,
          reservedByTxId: null,
          discoveredAtMs: event.nowMs,
          spentAtHeight: null,
        })
      );
      newlyAddedIncoming.push(
        Object.freeze({
          id: `in:${noteId}`,
          direction: "incoming" as const,
          status: "confirmed" as const,
          amountNicks: freshNote.assetsNicks,
          feeNicks: null,
          counterpartyPkh: null,
          height: freshNote.originPage,
          timestampMs: event.nowMs,
          noteIds: Object.freeze([noteId]),
          lockKind: freshNote.lockKind,
          failureReason: null,
        })
      );
      continue;
    }

    if (existing.lifecycle === "spent") {
      reappearedSpentIds.add(noteId);
      nextNotes.set(
        noteId,
        Object.freeze({
          note: freshNote,
          lifecycle: "available" as const,
          reservedByTxId: null,
          discoveredAtMs: existing.discoveredAtMs,
          spentAtHeight: null,
        })
      );
      continue;
    }

    if (
      existing.lifecycle === "in_flight" &&
      existing.reservedByTxId !== null &&
      base.reservations.has(existing.reservedByTxId)
    ) {
      nextNotes.set(
        noteId,
        Object.freeze({
          ...existing,
          note: freshNote,
        })
      );
      continue;
    }

    nextNotes.set(
      noteId,
      Object.freeze({
        ...existing,
        note: freshNote,
        lifecycle: "available" as const,
        reservedByTxId: null,
        spentAtHeight: null,
      })
    );
  }

  for (const [noteId, existing] of base.notes.entries()) {
    if (quorumMap.has(noteId)) {
      continue;
    }
    const isOrphanedByReorg =
      isReorg &&
      ((isLowerHeightReorg && existing.note.originPage > quorum.height) ||
        (isSameHeightReorg && existing.note.originPage >= quorum.height));

    if (isOrphanedByReorg) {
      orphanedIds.add(noteId);
      continue;
    }

    if (existing.lifecycle === "spent") {
      nextNotes.set(noteId, existing);
    } else {
      nextNotes.set(
        noteId,
        Object.freeze({
          ...existing,
          lifecycle: "spent" as const,
          reservedByTxId: null,
          spentAtHeight: quorum.height,
        })
      );
    }
  }

  // Reconcile active reservations strictly in security-safe priority order.
  const nextReservations = new Map<string, ReservationRecord>();
  const reservationOutcomes = new Map<
    string,
    { readonly status: "confirmed"; readonly height: bigint } | { readonly status: "failed"; readonly failureReason: ActivityFailureReason }
  >();

  // Helper to restore every input note of a preserved `in_flight` reservation so the
  // bidirectional `TrackedNote <-> ReservationRecord` invariant always holds.
  const preserveReservationInputsInFlight = (res: ReservationRecord): void => {
    for (const id of res.inputNoteIds) {
      const prior = base.notes.get(id);
      if (prior !== undefined) {
        const fresh = quorumMap.get(id);
        nextNotes.set(
          id,
          Object.freeze({
            ...prior,
            note: fresh ?? prior.note,
            lifecycle: "in_flight" as const,
            reservedByTxId: res.txId,
            spentAtHeight: null,
          })
        );
      }
    }
    nextReservations.set(res.txId, res);
  };

  for (const [txId, res] of base.reservations.entries()) {
    // Never drop or unlock any active reservation (`broadcasted` or `reserved`/`broadcast_uncertain`)
    // on an unverified lower-height snapshot.
    if (isLowerHeightReorg && event.verifiedTip === undefined) {
      preserveReservationInputsInFlight(res);
      continue;
    }

    const anyOrphaned = res.inputNoteIds.some((id) => orphanedIds.has(id));
    if (anyOrphaned) {
      for (const id of res.inputNoteIds) {
        const tracked = nextNotes.get(id);
        if (tracked !== undefined && tracked.lifecycle === "in_flight" && tracked.reservedByTxId === txId) {
          nextNotes.set(
            id,
            Object.freeze({
              ...tracked,
              lifecycle: "available" as const,
              reservedByTxId: null,
            })
          );
        }
      }
      reservationOutcomes.set(txId, {
        status: "failed",
        failureReason: Object.freeze({ kind: "input_orphaned_by_reorg" as const }),
      });
      continue;
    }

    const absentCount = res.inputNoteIds.filter((id) => !quorumMap.has(id)).length;
    const txAccepted = event.txAcceptedByTxId?.get(txId);

    if (absentCount === res.inputNoteIds.length) {
      // Resolve vanished inputs strictly via quorum `checkTransactionAccepted(txId)`:
      // - `true`  -> confirmed on-chain (covers both `broadcasted` and `reserved`/`broadcast_uncertain`)
      // - `false` -> not accepted on-chain (higher-height reorg or conflicting external spend)
      // - `undefined` -> unresolved; fail closed and keep reservation `in_flight`
      if (txAccepted === true) {
        reservationOutcomes.set(txId, { status: "confirmed", height: quorum.height });
        continue;
      }
      if (txAccepted === false) {
        reservationOutcomes.set(txId, {
          status: "failed",
          failureReason: Object.freeze({ kind: "input_spent_externally" as const }),
        });
        continue;
      }
      preserveReservationInputsInFlight(res);
      continue;
    }

    if (absentCount > 0) {
      // Partial omission: NEVER delete any active reservation (`broadcasted` or `reserved` /
      // `broadcast_uncertain`) or unlock its surviving inputs solely on a partial-omission RPC
      // snapshot (an adversarial RPC could omit one input while the tx is still in the mempool
      // and induce a double-spend).
      preserveReservationInputsInFlight(res);
      continue;
    }

    nextReservations.set(txId, res);
  }

  // Reconcile activity entries: drop orphaned incoming entries, apply reservation outcomes,
  // and mark any confirmed outgoing activity whose inputs reappeared as `reorged_out`.
  const updatedExistingActivities: ActivityEntry[] = [];
  for (const entry of base.activities) {
    if (
      entry.direction === "incoming" &&
      entry.noteIds.length === 1 &&
      entry.noteIds[0] !== undefined &&
      orphanedIds.has(entry.noteIds[0])
    ) {
      continue;
    }

    const outcome = entry.direction === "outgoing" ? reservationOutcomes.get(entry.id) : undefined;
    if (outcome !== undefined && entry.status === "pending") {
      if (outcome.status === "confirmed") {
        updatedExistingActivities.push(
          Object.freeze({
            ...entry,
            status: "confirmed" as const,
            height: outcome.height,
            timestampMs: event.nowMs,
            failureReason: null,
          })
        );
      } else {
        updatedExistingActivities.push(
          Object.freeze({
            ...entry,
            status: "failed" as const,
            timestampMs: event.nowMs,
            failureReason: outcome.failureReason,
          })
        );
      }
      continue;
    }

    if (
      entry.direction === "outgoing" &&
      entry.status === "confirmed" &&
      reappearedSpentIds.size > 0 &&
      entry.noteIds.some((id) => reappearedSpentIds.has(id))
    ) {
      updatedExistingActivities.push(
        Object.freeze({
          ...entry,
          status: "failed" as const,
          timestampMs: event.nowMs,
          failureReason: Object.freeze({ kind: "reorged_out" as const }),
        })
      );
      continue;
    }

    updatedExistingActivities.push(entry);
  }

  return {
    ok: true,
    state: Object.freeze({
      ...base,
      notes: nextNotes,
      reservations: nextReservations,
      activities: capActivities([...newlyAddedIncoming, ...updatedExistingActivities]),
      lastReconciledHeight: quorum.height,
      lastReconciledBlockId: quorum.blockId,
    }),
  };
}

function handleAdvanceZeroHit(
  state: AccountUtxoState,
  event: Extract<UtxoEvent, { readonly type: "advance_zero_hit" }>
): UtxoReduceResult {
  const { syncSnapshot, expectedProvenance, watchedFirstNames } = event;
  if (
    syncSnapshot.state !== "verified" ||
    syncSnapshot.error !== null ||
    syncSnapshot.tipHeight === null ||
    syncSnapshot.tipBlockId === null ||
    syncSnapshot.filterTipHeight !== syncSnapshot.tipHeight
  ) {
    return refuse("malformed_quorum", "Zero-hit tip advance requires verified PoW & filter tip parity");
  }
  if (state.provenance !== expectedProvenance) {
    return refuse("stale_provenance", "Cached UTXO state provenance does not match settings");
  }
  if (state.lastReconciledHeight === null || state.lastReconciledBlockId === null) {
    return refuse("malformed_quorum", "Cannot zero-hit advance before initial quorum reconciliation");
  }
  if (syncSnapshot.tipHeight <= state.lastReconciledHeight) {
    return refuse("invalid_height", "Zero-hit tip advance requires strictly higher tip height");
  }
  if (state.reservations.size > 0) {
    return refuse("malformed_quorum", "Cannot zero-hit advance while reservations are active");
  }

  const candidate: AccountUtxoState = Object.freeze({
    ...state,
    lastReconciledHeight: syncSnapshot.tipHeight,
    lastReconciledBlockId: syncSnapshot.tipBlockId,
  });
  const check = crossCheckWatchLedger(candidate, syncSnapshot, watchedFirstNames, expectedProvenance);
  if (!check.ok) {
    return refuse("malformed_quorum", `Zero-hit tip advance refused: ${check.code}`);
  }
  return { ok: true, state: candidate };
}

/**
 * Total pure UTXO kernel reducer: `(AccountUtxoState, UtxoEvent) -> UtxoReduceResult`.
 * Never mutates `state`; returns `{ ok: false, code, detail }` on any invariant violation.
 */
export function reduceUtxo(state: AccountUtxoState, event: UtxoEvent): UtxoReduceResult {
  switch (event.type) {
    case "invalidate_provenance":
      if (state.provenance === event.expectedProvenance) {
        return { ok: true, state };
      }
      return {
        ok: true,
        state: createEmptyAccountUtxoState(state.accountId, event.expectedProvenance),
      };
    case "reserve":
      return handleReserve(state, event);
    case "mark_broadcasted":
      return handleMarkBroadcasted(state, event);
    case "rollback":
      return handleRollback(state, event);
    case "confirm_spent":
      return handleConfirmSpent(state, event);
    case "reconcile":
      return handleReconcile(state, event);
    case "advance_zero_hit":
      return handleAdvanceZeroHit(state, event);
  }
}
