import { describe, expect, it } from "vitest";
import { DEFAULT_WALLET_SETTINGS, computeNetworkProvenance } from "./settings";
import type { QuorumNotesResult, SpendableNote, SyncSnapshot, WatchBalanceEntry } from "./transport";
import {
  computeAccountBalances,
  createEmptyAccountUtxoState,
  crossCheckWatchLedger,
  extractVerifiedTipHeight,
  isNoteMature,
  moldWatchBalanceEntry,
  quorumUnspentNicksForFirstName,
  reduceUtxo,
  type AccountUtxoState,
  type UtxoEvent,
} from "./utxo";

const PROVENANCE_A = computeNetworkProvenance(DEFAULT_WALLET_SETTINGS);
const PROVENANCE_B = computeNetworkProvenance({
  ...DEFAULT_WALLET_SETTINGS,
  networkId: "testnet",
});

const FN_SIMPLE = "SimpleFirstNameDigest111111111111111111111111";
const FN_COINBASE = "CoinbaseFirstNameDigest2222222222222222222222";
const WATCHED = [FN_SIMPLE, FN_COINBASE] as const;

function makeNote(params: {
  nameFirst: string;
  nameLast: string;
  originPage: bigint;
  assetsNicks: bigint;
  lockKind: "simple" | "coinbase";
}): SpendableNote {
  return {
    noteId: `${params.nameFirst}:${params.nameLast}`,
    version: 1,
    originPage: params.originPage,
    nameFirst: params.nameFirst,
    nameLast: params.nameLast,
    assetsNicks: params.assetsNicks,
    noteData: [],
    protoNoteB64: "CgEB",
    lockKind: params.lockKind,
  };
}

function makeQuorum(
  height: bigint,
  blockId: string,
  notes: readonly SpendableNote[]
): Extract<QuorumNotesResult, { readonly ok: true }> {
  const byFirst = new Map<string, SpendableNote[]>();
  for (const n of notes) {
    const bucket = byFirst.get(n.nameFirst) ?? [];
    bucket.push(n);
    byFirst.set(n.nameFirst, bucket);
  }
  return {
    ok: true,
    height,
    blockId,
    notesByFirstName: byFirst,
  };
}

function mustReduce(state: AccountUtxoState, event: UtxoEvent): AccountUtxoState {
  const res = reduceUtxo(state, event);
  if (!res.ok) {
    throw new Error(`Expected reduceUtxo(${event.type}) ok, got ${res.code}: ${res.detail}`);
  }
  return res.state;
}

function makeVerifiedSnapshot(params: {
  tipHeight: bigint;
  tipBlockId: string;
  filterTipHeight: bigint | null;
  watchBalances: ReadonlyArray<readonly [string, WatchBalanceEntry]>;
  state?: SyncSnapshot["state"];
  error?: SyncSnapshot["error"];
}): SyncSnapshot {
  return {
    state: params.state ?? "verified",
    tipHeight: params.tipHeight,
    tipBlockId: params.tipBlockId,
    checkpointHeight: 100n,
    checkpointId: "chk-100",
    filterTipHeight: params.filterTipHeight,
    watchBalancesByFirstName: new Map(params.watchBalances),
    error: params.error ?? null,
  };
}

describe("UTXO kernel reducer and peeks (T3)", () => {
  it("coinbase_maturity_exact_boundary: classifies and gates sends at origin + timelock - 1 vs origin + timelock", () => {
    const simpleNote = makeNote({
      nameFirst: FN_SIMPLE,
      nameLast: "s1",
      originPage: 500n,
      assetsNicks: 50_000n,
      lockKind: "simple",
    });
    const cbNote = makeNote({
      nameFirst: FN_COINBASE,
      nameLast: "cb1",
      originPage: 500n,
      assetsNicks: 100_000n,
      lockKind: "coinbase",
    });

    const initial = createEmptyAccountUtxoState("acct-0", PROVENANCE_A);
    const state = mustReduce(initial, {
      type: "reconcile",
      quorum: makeQuorum(599n, "blk-599", [simpleNote, cbNote]),
      expectedProvenance: PROVENANCE_A,
      watchedFirstNames: WATCHED,
      nowMs: 1_000,
    });

    // At tip = 599 = origin (500) + timelock (100) - 1: coinbase is immature
    expect(isNoteMature(simpleNote, 599n, 100n)).toBe(true);
    expect(isNoteMature(cbNote, 599n, 100n)).toBe(false);
    expect(isNoteMature(cbNote, null, 100n)).toBe(false);
    expect(isNoteMature(cbNote, 600n, 0n)).toBe(false);

    const balAt599 = computeAccountBalances(state, 599n, 100n);
    expect(balAt599.availableNicks).toBe(50_000n);
    expect(balAt599.maturingNicks).toBe(100_000n);
    expect(balAt599.pendingNicks).toBe(0n);
    expect(balAt599.totalUnspentNicks).toBe(150_000n);
    expect(balAt599.availableNotes.map((n) => n.noteId)).toEqual([simpleNote.noteId]);
    expect(balAt599.maturingNotes.map((n) => n.noteId)).toEqual([cbNote.noteId]);

    const immatureReserve = reduceUtxo(state, {
      type: "reserve",
      txId: "tx-cb-early",
      noteIds: [cbNote.noteId],
      recipientPkh: "RecipientPkh111",
      amountNicks: 90_000n,
      feeNicks: 10_000n,
      changeNicks: 0n,
      verifiedTipHeight: 599n,
      coinbaseTimelockBlocks: 100n,
      expectedProvenance: PROVENANCE_A,
      nowMs: 1_100,
    });
    expect(immatureReserve.ok).toBe(false);
    if (!immatureReserve.ok) expect(immatureReserve.code).toBe("note_immature");

    // At tip = 600 = origin (500) + timelock (100): coinbase is mature
    expect(isNoteMature(cbNote, 600n, 100n)).toBe(true);
    const balAt600 = computeAccountBalances(state, 600n, 100n);
    expect(balAt600.availableNicks).toBe(150_000n);
    expect(balAt600.maturingNicks).toBe(0n);
    expect(balAt600.pendingNicks).toBe(0n);
    expect(balAt600.totalUnspentNicks).toBe(150_000n);

    const matureReserve = reduceUtxo(state, {
      type: "reserve",
      txId: "tx-cb-mature",
      noteIds: [cbNote.noteId],
      recipientPkh: "RecipientPkh111",
      amountNicks: 90_000n,
      feeNicks: 10_000n,
      changeNicks: 0n,
      verifiedTipHeight: 600n,
      coinbaseTimelockBlocks: 100n,
      expectedProvenance: PROVENANCE_A,
      nowMs: 1_200,
    });
    expect(matureReserve.ok).toBe(true);
    if (matureReserve.ok) {
      const balAfter = computeAccountBalances(matureReserve.state, 600n, 100n);
      expect(balAfter.availableNicks).toBe(50_000n);
      expect(balAfter.pendingNicks).toBe(100_000n);
      expect(balAfter.totalUnspentNicks).toBe(150_000n);
    }
  });

  it("double_reserve_prevented: refuses overlapping reserve, conservation mismatch, and unknown txIds", () => {
    const n1 = makeNote({
      nameFirst: FN_SIMPLE,
      nameLast: "n1",
      originPage: 10n,
      assetsNicks: 80_000n,
      lockKind: "simple",
    });
    const base = mustReduce(createEmptyAccountUtxoState("acct-0", PROVENANCE_A), {
      type: "reconcile",
      quorum: makeQuorum(20n, "blk-20", [n1]),
      expectedProvenance: PROVENANCE_A,
      watchedFirstNames: WATCHED,
      nowMs: 100,
    });

    // Conservation mismatch fails closed
    const badSum = reduceUtxo(base, {
      type: "reserve",
      txId: "tx-bad-sum",
      noteIds: [n1.noteId],
      recipientPkh: "RecipientPkh111",
      amountNicks: 70_000n,
      feeNicks: 5_000n,
      changeNicks: 4_999n, // 79_999 != 80_000
      verifiedTipHeight: 20n,
      coinbaseTimelockBlocks: 100n,
      expectedProvenance: PROVENANCE_A,
      nowMs: 110,
    });
    expect(badSum.ok).toBe(false);
    if (!badSum.ok) expect(badSum.code).toBe("value_conservation_mismatch");

    // First reserve succeeds
    const reserved = mustReduce(base, {
      type: "reserve",
      txId: "tx-1",
      noteIds: [n1.noteId],
      recipientPkh: "RecipientPkh111",
      amountNicks: 50_000n,
      feeNicks: 10_000n,
      changeNicks: 20_000n,
      verifiedTipHeight: 20n,
      coinbaseTimelockBlocks: 100n,
      expectedProvenance: PROVENANCE_A,
      nowMs: 120,
    });

    // Second reserve on same note fails note_not_available
    const overlap = reduceUtxo(reserved, {
      type: "reserve",
      txId: "tx-2",
      noteIds: [n1.noteId],
      recipientPkh: "RecipientPkh222",
      amountNicks: 50_000n,
      feeNicks: 10_000n,
      changeNicks: 20_000n,
      verifiedTipHeight: 20n,
      coinbaseTimelockBlocks: 100n,
      expectedProvenance: PROVENANCE_A,
      nowMs: 130,
    });
    expect(overlap.ok).toBe(false);
    if (!overlap.ok) expect(overlap.code).toBe("note_not_available");
    expect(reserved.reservations.size).toBe(1);
    expect(reserved.notes.get(n1.noteId)?.reservedByTxId).toBe("tx-1");

    // Unknown reservation txId fails closed on mark_broadcasted, rollback, confirm_spent
    const badBroadcast = reduceUtxo(reserved, { type: "mark_broadcasted", txId: "tx-missing" });
    expect(badBroadcast.ok).toBe(false);
    if (!badBroadcast.ok) expect(badBroadcast.code).toBe("unknown_reservation");

    const badRollback = reduceUtxo(reserved, {
      type: "rollback",
      txId: "tx-missing",
      reason: "test",
      nowMs: 140,
    });
    expect(badRollback.ok).toBe(false);
    if (!badRollback.ok) expect(badRollback.code).toBe("unknown_reservation");

    const badConfirm = reduceUtxo(reserved, {
      type: "confirm_spent",
      txId: "tx-missing",
      confirmedHeight: 21n,
      nowMs: 140,
    });
    expect(badConfirm.ok).toBe(false);
    if (!badConfirm.ok) expect(badConfirm.code).toBe("unknown_reservation");
  });

  it("rollback_isolation: releases only the rolled-back txId notes and leaves sibling reservations in_flight", () => {
    const n1 = makeNote({
      nameFirst: FN_SIMPLE,
      nameLast: "a1",
      originPage: 10n,
      assetsNicks: 40_000n,
      lockKind: "simple",
    });
    const n2 = makeNote({
      nameFirst: FN_SIMPLE,
      nameLast: "a2",
      originPage: 11n,
      assetsNicks: 60_000n,
      lockKind: "simple",
    });

    let state = mustReduce(createEmptyAccountUtxoState("acct-0", PROVENANCE_A), {
      type: "reconcile",
      quorum: makeQuorum(20n, "blk-20", [n1, n2]),
      expectedProvenance: PROVENANCE_A,
      watchedFirstNames: WATCHED,
      nowMs: 100,
    });

    state = mustReduce(state, {
      type: "reserve",
      txId: "tx-1",
      noteIds: [n1.noteId],
      recipientPkh: "Recip1",
      amountNicks: 35_000n,
      feeNicks: 5_000n,
      changeNicks: 0n,
      verifiedTipHeight: 20n,
      coinbaseTimelockBlocks: 100n,
      expectedProvenance: PROVENANCE_A,
      nowMs: 110,
    });
    state = mustReduce(state, {
      type: "reserve",
      txId: "tx-2",
      noteIds: [n2.noteId],
      recipientPkh: "Recip2",
      amountNicks: 55_000n,
      feeNicks: 5_000n,
      changeNicks: 0n,
      verifiedTipHeight: 20n,
      coinbaseTimelockBlocks: 100n,
      expectedProvenance: PROVENANCE_A,
      nowMs: 120,
    });

    const rolled = mustReduce(state, {
      type: "rollback",
      txId: "tx-1",
      reason: "broadcast_rejected",
      nowMs: 130,
    });

    expect(rolled.notes.get(n1.noteId)?.lifecycle).toBe("available");
    expect(rolled.notes.get(n1.noteId)?.reservedByTxId).toBeNull();
    expect(rolled.notes.get(n2.noteId)?.lifecycle).toBe("in_flight");
    expect(rolled.notes.get(n2.noteId)?.reservedByTxId).toBe("tx-2");
    expect(rolled.reservations.has("tx-1")).toBe(false);
    expect(rolled.reservations.has("tx-2")).toBe(true);

    const tx1Act = rolled.activities.find((a) => a.id === "tx-1");
    expect(tx1Act?.status).toBe("failed");
    expect(tx1Act?.failureReason).toEqual({ kind: "rollback", detail: "broadcast_rejected" });

    const tx2Act = rolled.activities.find((a) => a.id === "tx-2");
    expect(tx2Act?.status).toBe("pending");

    // Deterministic retry of a rolled-back txId succeeds and replaces the prior failed rollback entry
    // without creating duplicate activity IDs.
    const retried = mustReduce(rolled, {
      type: "reserve",
      txId: "tx-1",
      noteIds: [n1.noteId],
      recipientPkh: "Recip1",
      amountNicks: 35_000n,
      feeNicks: 5_000n,
      changeNicks: 0n,
      verifiedTipHeight: 20n,
      coinbaseTimelockBlocks: 100n,
      expectedProvenance: PROVENANCE_A,
      nowMs: 140,
    });
    expect(retried.activities.filter((a) => a.id === "tx-1")).toHaveLength(1);
    expect(retried.activities.find((a) => a.id === "tx-1")?.status).toBe("pending");

    // Rolling back a broadcasted reservation MUST fail closed (kernel-owned double-spend guard).
    const broadcasted = mustReduce(retried, { type: "mark_broadcasted", txId: "tx-1" });
    const illegalRollback = reduceUtxo(broadcasted, {
      type: "rollback",
      txId: "tx-1",
      reason: "should_refuse",
      nowMs: 150,
    });
    expect(illegalRollback).toMatchObject({
      ok: false,
      code: "reservation_already_broadcasted",
    });

    // Reusing a confirmed txId still fails closed with duplicate_tx_id.
    const confirmed = mustReduce(broadcasted, {
      type: "confirm_spent",
      txId: "tx-1",
      confirmedHeight: 21n,
      nowMs: 160,
    });
    const reuseConfirmed = reduceUtxo(confirmed, {
      type: "reserve",
      txId: "tx-1",
      noteIds: [n2.noteId],
      recipientPkh: "Recip1",
      amountNicks: 55_000n,
      feeNicks: 5_000n,
      changeNicks: 0n,
      verifiedTipHeight: 21n,
      coinbaseTimelockBlocks: 100n,
      expectedProvenance: PROVENANCE_A,
      nowMs: 170,
    });
    expect(reuseConfirmed).toMatchObject({ ok: false, code: "duplicate_tx_id" });
  });

  it("no_amount_change_heuristic: records every newly appearing quorum note as incoming even when amounts equal changeNicks", () => {
    const inputNote = makeNote({
      nameFirst: FN_SIMPLE,
      nameLast: "in1",
      originPage: 10n,
      assetsNicks: 100_000n,
      lockKind: "simple",
    });
    const changeNote = makeNote({
      nameFirst: FN_SIMPLE,
      nameLast: "chg1",
      originPage: 25n,
      assetsNicks: 20_000n,
      lockKind: "simple",
    });
    const externalDepositSameAmount = makeNote({
      nameFirst: FN_SIMPLE,
      nameLast: "ext1",
      originPage: 25n,
      assetsNicks: 20_000n,
      lockKind: "simple",
    });

    let state = mustReduce(createEmptyAccountUtxoState("acct-0", PROVENANCE_A), {
      type: "reconcile",
      quorum: makeQuorum(20n, "blk-20", [inputNote]),
      expectedProvenance: PROVENANCE_A,
      watchedFirstNames: WATCHED,
      nowMs: 100,
    });
    state = mustReduce(state, {
      type: "reserve",
      txId: "tx-send",
      noteIds: [inputNote.noteId],
      recipientPkh: "Recip1",
      amountNicks: 70_000n,
      feeNicks: 10_000n,
      changeNicks: 20_000n,
      verifiedTipHeight: 20n,
      coinbaseTimelockBlocks: 100n,
      expectedProvenance: PROVENANCE_A,
      nowMs: 110,
    });
    state = mustReduce(state, { type: "mark_broadcasted", txId: "tx-send" });

    state = mustReduce(state, {
      type: "reconcile",
      quorum: makeQuorum(25n, "blk-25", [changeNote, externalDepositSameAmount]),
      verifiedTip: { height: 25n, blockId: "blk-25" },
      txAcceptedByTxId: new Map([["tx-send", true]]),
      expectedProvenance: PROVENANCE_A,
      watchedFirstNames: WATCHED,
      nowMs: 200,
    });

    const newIncoming = state.activities.filter(
      (a) =>
        a.direction === "incoming" &&
        (a.id === `in:${changeNote.noteId}` || a.id === `in:${externalDepositSameAmount.noteId}`)
    );
    expect(newIncoming).toHaveLength(2);
    expect(newIncoming.every((a) => a.amountNicks === 20_000n && a.status === "confirmed")).toBe(
      true
    );
    const outgoing = state.activities.find((a) => a.id === "tx-send");
    expect(outgoing?.status).toBe("confirmed");
    expect(outgoing?.height).toBe(25n);
  });

  it("reorg_and_conflict_recovery: handles lower-height, same-height, overtaking-fork reappearance, unbroadcasted spend, orphan, and partial external spend", () => {
    const n10 = makeNote({
      nameFirst: FN_SIMPLE,
      nameLast: "h10",
      originPage: 10n,
      assetsNicks: 50_000n,
      lockKind: "simple",
    });
    const n12 = makeNote({
      nameFirst: FN_SIMPLE,
      nameLast: "h12",
      originPage: 12n,
      assetsNicks: 30_000n,
      lockKind: "simple",
    });

    // 1. Lower-height reorg orphans notes with originPage > height and fails reservation with input_orphaned_by_reorg
    let state = mustReduce(createEmptyAccountUtxoState("acct-0", PROVENANCE_A), {
      type: "reconcile",
      quorum: makeQuorum(12n, "blk-12a", [n10, n12]),
      expectedProvenance: PROVENANCE_A,
      watchedFirstNames: WATCHED,
      nowMs: 100,
    });
    state = mustReduce(state, {
      type: "reserve",
      txId: "tx-uses-n10-n12",
      noteIds: [n10.noteId, n12.noteId],
      recipientPkh: "Recip1",
      amountNicks: 70_000n,
      feeNicks: 10_000n,
      changeNicks: 0n,
      verifiedTipHeight: 12n,
      coinbaseTimelockBlocks: 100n,
      expectedProvenance: PROVENANCE_A,
      nowMs: 110,
    });
    state = mustReduce(state, { type: "mark_broadcasted", txId: "tx-uses-n10-n12" });

    // Reorg back to height 11 (PoW-verified) -> n12 (origin 12 > 11) is orphaned, n10 survives & must be released to available
    state = mustReduce(state, {
      type: "reconcile",
      quorum: makeQuorum(11n, "blk-11b", [n10]),
      verifiedTip: { height: 11n, blockId: "blk-11b" },
      expectedProvenance: PROVENANCE_A,
      watchedFirstNames: WATCHED,
      nowMs: 120,
    });
    expect(state.notes.has(n12.noteId)).toBe(false);
    expect(state.notes.get(n10.noteId)?.lifecycle).toBe("available");
    expect(state.notes.get(n10.noteId)?.reservedByTxId).toBeNull();
    expect(state.reservations.size).toBe(0);
    expect(state.activities.find((a) => a.id === `in:${n12.noteId}`)).toBeUndefined();
    const orphanedTx = state.activities.find((a) => a.id === "tx-uses-n10-n12");
    expect(orphanedTx?.status).toBe("failed");
    expect(orphanedTx?.failureReason).toEqual({ kind: "input_orphaned_by_reorg" });

    // 2. Same-height different blockId reorg orphans notes with originPage >= height
    const n11a = makeNote({
      nameFirst: FN_SIMPLE,
      nameLast: "h11a",
      originPage: 11n,
      assetsNicks: 25_000n,
      lockKind: "simple",
    });
    state = mustReduce(state, {
      type: "reconcile",
      quorum: makeQuorum(11n, "blk-11b", [n10, n11a]),
      expectedProvenance: PROVENANCE_A,
      watchedFirstNames: WATCHED,
      nowMs: 130,
    });
    state = mustReduce(state, {
      type: "reconcile",
      quorum: makeQuorum(11n, "blk-11c", [n10]),
      expectedProvenance: PROVENANCE_A,
      watchedFirstNames: WATCHED,
      nowMs: 140,
    });
    expect(state.notes.has(n11a.noteId)).toBe(false);

    // 3. Higher-height overtaking fork where a confirmed spent input reappears -> note re-opens & tx fails reorged_out
    state = mustReduce(state, {
      type: "reserve",
      txId: "tx-spend-n10",
      noteIds: [n10.noteId],
      recipientPkh: "Recip2",
      amountNicks: 45_000n,
      feeNicks: 5_000n,
      changeNicks: 0n,
      verifiedTipHeight: 11n,
      coinbaseTimelockBlocks: 100n,
      expectedProvenance: PROVENANCE_A,
      nowMs: 150,
    });
    state = mustReduce(state, { type: "mark_broadcasted", txId: "tx-spend-n10" });
    state = mustReduce(state, {
      type: "confirm_spent",
      txId: "tx-spend-n10",
      confirmedHeight: 12n,
      nowMs: 160,
    });
    expect(state.notes.get(n10.noteId)?.lifecycle).toBe("spent");

    // Fork overtakes at higher height 14 with n10 still unspent
    state = mustReduce(state, {
      type: "reconcile",
      quorum: makeQuorum(14n, "blk-14-fork", [n10]),
      expectedProvenance: PROVENANCE_A,
      watchedFirstNames: WATCHED,
      nowMs: 170,
    });
    expect(state.notes.get(n10.noteId)?.lifecycle).toBe("available");
    expect(state.notes.get(n10.noteId)?.spentAtHeight).toBeNull();
    const reorgedTx = state.activities.find((a) => a.id === "tx-spend-n10");
    expect(reorgedTx?.status).toBe("failed");
    expect(reorgedTx?.failureReason).toEqual({ kind: "reorged_out" });

    // Reusing a non-rollback failed txId (reorged_out) MUST still fail closed with duplicate_tx_id
    const reuseReorgedTxId = reduceUtxo(state, {
      type: "reserve",
      txId: "tx-spend-n10",
      noteIds: [n10.noteId],
      recipientPkh: "Recip2",
      amountNicks: 45_000n,
      feeNicks: 5_000n,
      changeNicks: 0n,
      verifiedTipHeight: 14n,
      coinbaseTimelockBlocks: 100n,
      expectedProvenance: PROVENANCE_A,
      nowMs: 175,
    });
    expect(reuseReorgedTxId).toMatchObject({ ok: false, code: "duplicate_tx_id" });

    // 4. Unbroadcasted ("reserved") tx whose inputs vanish -> input_spent_externally (NEVER confirmed)
    state = mustReduce(state, {
      type: "reserve",
      txId: "tx-never-broadcasted",
      noteIds: [n10.noteId],
      recipientPkh: "Recip3",
      amountNicks: 45_000n,
      feeNicks: 5_000n,
      changeNicks: 0n,
      verifiedTipHeight: 14n,
      coinbaseTimelockBlocks: 100n,
      expectedProvenance: PROVENANCE_A,
      nowMs: 180,
    });
    state = mustReduce(state, {
      type: "reconcile",
      quorum: makeQuorum(15n, "blk-15", []),
      verifiedTip: { height: 15n, blockId: "blk-15" },
      txAcceptedByTxId: new Map([["tx-never-broadcasted", false]]),
      expectedProvenance: PROVENANCE_A,
      watchedFirstNames: WATCHED,
      nowMs: 190,
    });
    const extTx = state.activities.find((a) => a.id === "tx-never-broadcasted");
    expect(extTx?.status).toBe("failed");
    expect(extTx?.failureReason).toEqual({ kind: "input_spent_externally" });
    expect(state.reservations.size).toBe(0);

    // 5. Partial omission on reserved (broadcast_uncertain) reservation MUST NOT unlock surviving input even if txAccepted=false
    const p1 = makeNote({
      nameFirst: FN_SIMPLE,
      nameLast: "p1",
      originPage: 16n,
      assetsNicks: 10_000n,
      lockKind: "simple",
    });
    const p2 = makeNote({
      nameFirst: FN_SIMPLE,
      nameLast: "p2",
      originPage: 16n,
      assetsNicks: 20_000n,
      lockKind: "simple",
    });
    state = mustReduce(state, {
      type: "reconcile",
      quorum: makeQuorum(16n, "blk-16", [p1, p2]),
      verifiedTip: { height: 16n, blockId: "blk-16" },
      expectedProvenance: PROVENANCE_A,
      watchedFirstNames: WATCHED,
      nowMs: 200,
    });
    state = mustReduce(state, {
      type: "reserve",
      txId: "tx-partial",
      noteIds: [p1.noteId, p2.noteId],
      recipientPkh: "Recip4",
      amountNicks: 25_000n,
      feeNicks: 5_000n,
      changeNicks: 0n,
      verifiedTipHeight: 16n,
      coinbaseTimelockBlocks: 100n,
      expectedProvenance: PROVENANCE_A,
      nowMs: 210,
    });
    state = mustReduce(state, {
      type: "reconcile",
      quorum: makeQuorum(17n, "blk-17", [p2]),
      verifiedTip: { height: 17n, blockId: "blk-17" },
      txAcceptedByTxId: new Map([["tx-partial", false]]),
      expectedProvenance: PROVENANCE_A,
      watchedFirstNames: WATCHED,
      nowMs: 220,
    });
    expect(state.reservations.has("tx-partial")).toBe(true);
    expect(state.notes.get(p1.noteId)?.lifecycle).toBe("in_flight");
    expect(state.notes.get(p2.noteId)?.lifecycle).toBe("in_flight");
    expect(state.notes.get(p2.noteId)?.reservedByTxId).toBe("tx-partial");
    const partialTx = state.activities.find((a) => a.id === "tx-partial");
    expect(partialTx?.status).toBe("pending");

    // 6. Unverified lower-height snapshot on reserved (broadcast_uncertain) reservation also preserves inputs in_flight
    const afterUnverifiedLower = mustReduce(state, {
      type: "reconcile",
      quorum: makeQuorum(15n, "blk-15-spoof", []),
      expectedProvenance: PROVENANCE_A,
      watchedFirstNames: WATCHED,
      nowMs: 230,
    });
    expect(afterUnverifiedLower.reservations.has("tx-partial")).toBe(true);
    expect(afterUnverifiedLower.notes.get(p1.noteId)?.lifecycle).toBe("in_flight");
    expect(afterUnverifiedLower.notes.get(p2.noteId)?.lifecycle).toBe("in_flight");
  });

  it("provenance_invalidation: rejects stale provenance reserves and wipes stale cache on provenance switch", () => {
    const n1 = makeNote({
      nameFirst: FN_SIMPLE,
      nameLast: "p1",
      originPage: 10n,
      assetsNicks: 50_000n,
      lockKind: "simple",
    });
    const stateA = mustReduce(createEmptyAccountUtxoState("acct-0", PROVENANCE_A), {
      type: "reconcile",
      quorum: makeQuorum(10n, "blk-10", [n1]),
      expectedProvenance: PROVENANCE_A,
      watchedFirstNames: WATCHED,
      nowMs: 100,
    });

    const staleReserve = reduceUtxo(stateA, {
      type: "reserve",
      txId: "tx-stale",
      noteIds: [n1.noteId],
      recipientPkh: "Recip1",
      amountNicks: 45_000n,
      feeNicks: 5_000n,
      changeNicks: 0n,
      verifiedTipHeight: 10n,
      coinbaseTimelockBlocks: 100n,
      expectedProvenance: PROVENANCE_B,
      nowMs: 110,
    });
    expect(staleReserve.ok).toBe(false);
    if (!staleReserve.ok) expect(staleReserve.code).toBe("stale_provenance");

    const wiped = mustReduce(stateA, {
      type: "invalidate_provenance",
      expectedProvenance: PROVENANCE_B,
    });
    expect(wiped.provenance).toBe(PROVENANCE_B);
    expect(wiped.notes.size).toBe(0);
    expect(wiped.lastReconciledHeight).toBeNull();
  });

  it("watchledger_crosscheck_matrix: enforces per-firstName integrity, rejects equal-and-opposite errors, and counts available + in_flight excluding spent", () => {
    const availSimple = makeNote({
      nameFirst: FN_SIMPLE,
      nameLast: "avail",
      originPage: 50n,
      assetsNicks: 30_000n,
      lockKind: "simple",
    });
    const inflightSimple = makeNote({
      nameFirst: FN_SIMPLE,
      nameLast: "inflight",
      originPage: 50n,
      assetsNicks: 20_000n,
      lockKind: "simple",
    });
    const spentSimple = makeNote({
      nameFirst: FN_SIMPLE,
      nameLast: "spent",
      originPage: 40n,
      assetsNicks: 99_000n,
      lockKind: "simple",
    });
    const cbNote = makeNote({
      nameFirst: FN_COINBASE,
      nameLast: "cb",
      originPage: 50n,
      assetsNicks: 40_000n,
      lockKind: "coinbase",
    });

    // Reconcile initial set with spentSimple, spend it, then reconcile at height 60 with avail + inflight + cb
    let state = mustReduce(createEmptyAccountUtxoState("acct-0", PROVENANCE_A), {
      type: "reconcile",
      quorum: makeQuorum(50n, "blk-50", [availSimple, inflightSimple, spentSimple, cbNote]),
      expectedProvenance: PROVENANCE_A,
      watchedFirstNames: WATCHED,
      nowMs: 100,
    });
    state = mustReduce(state, {
      type: "reserve",
      txId: "tx-spend-99k",
      noteIds: [spentSimple.noteId],
      recipientPkh: "Recip1",
      amountNicks: 90_000n,
      feeNicks: 9_000n,
      changeNicks: 0n,
      verifiedTipHeight: 50n,
      coinbaseTimelockBlocks: 100n,
      expectedProvenance: PROVENANCE_A,
      nowMs: 110,
    });
    state = mustReduce(state, {
      type: "confirm_spent",
      txId: "tx-spend-99k",
      confirmedHeight: 55n,
      nowMs: 120,
    });
    state = mustReduce(state, {
      type: "reserve",
      txId: "tx-inflight-20k",
      noteIds: [inflightSimple.noteId],
      recipientPkh: "Recip2",
      amountNicks: 15_000n,
      feeNicks: 5_000n,
      changeNicks: 0n,
      verifiedTipHeight: 55n,
      coinbaseTimelockBlocks: 100n,
      expectedProvenance: PROVENANCE_A,
      nowMs: 130,
    });
    state = mustReduce(state, {
      type: "reconcile",
      quorum: makeQuorum(60n, "blk-60", [availSimple, inflightSimple, cbNote]),
      expectedProvenance: PROVENANCE_A,
      watchedFirstNames: WATCHED,
      nowMs: 140,
    });

    // Quorum sum for FN_SIMPLE = available (30_000) + in_flight (20_000) = 50_000 (spent 99_000 excluded)
    expect(quorumUnspentNicksForFirstName(state, FN_SIMPLE)).toBe(50_000n);
    expect(quorumUnspentNicksForFirstName(state, FN_COINBASE)).toBe(40_000n);

    // Exact match passes
    const validSnap = makeVerifiedSnapshot({
      tipHeight: 60n,
      tipBlockId: "blk-60",
      filterTipHeight: 60n,
      watchBalances: [
        [FN_SIMPLE, { status: "exact", balanceNicks: 50_000n }],
        [FN_COINBASE, { status: "exact", balanceNicks: 40_000n }],
      ],
    });
    expect(crossCheckWatchLedger(state, validSnap, WATCHED, PROVENANCE_A)).toEqual({ ok: true });

    // Equal-and-opposite errors across two firstNames MUST FAIL (total sum is still 90_000n!)
    const cancelledSnap = makeVerifiedSnapshot({
      tipHeight: 60n,
      tipBlockId: "blk-60",
      filterTipHeight: 60n,
      watchBalances: [
        [FN_SIMPLE, { status: "exact", balanceNicks: 51_000n }], // +1_000n
        [FN_COINBASE, { status: "exact", balanceNicks: 39_000n }], // -1_000n
      ],
    });
    const cancelRes = crossCheckWatchLedger(state, cancelledSnap, WATCHED, PROVENANCE_A);
    expect(cancelRes.ok).toBe(false);
    if (!cancelRes.ok) expect(cancelRes.code).toBe("balance_mismatch");

    // Bounded entries: inside [min, max] passes; below min or above max fails; max=null passes when >= min
    const boundedOk = makeVerifiedSnapshot({
      tipHeight: 60n,
      tipBlockId: "blk-60",
      filterTipHeight: 60n,
      watchBalances: [
        [FN_SIMPLE, { status: "bounded", balanceNicks: 50_000n, minNicks: 45_000n, maxNicks: 55_000n }],
        [FN_COINBASE, { status: "bounded", balanceNicks: 40_000n, minNicks: 40_000n, maxNicks: null }],
      ],
    });
    expect(crossCheckWatchLedger(state, boundedOk, WATCHED, PROVENANCE_A)).toEqual({ ok: true });

    const boundedHigh = makeVerifiedSnapshot({
      tipHeight: 60n,
      tipBlockId: "blk-60",
      filterTipHeight: 60n,
      watchBalances: [
        [FN_SIMPLE, { status: "bounded", balanceNicks: 40_000n, minNicks: 30_000n, maxNicks: 49_999n }],
        [FN_COINBASE, { status: "exact", balanceNicks: 40_000n }],
      ],
    });
    expect(crossCheckWatchLedger(state, boundedHigh, WATCHED, PROVENANCE_A)).toMatchObject({
      ok: false,
      code: "balance_mismatch",
    });

    // Underflow fails balance_mismatch
    const underflowSnap = makeVerifiedSnapshot({
      tipHeight: 60n,
      tipBlockId: "blk-60",
      filterTipHeight: 60n,
      watchBalances: [
        [FN_SIMPLE, { status: "underflow", balanceNicks: 50_000n }],
        [FN_COINBASE, { status: "exact", balanceNicks: 40_000n }],
      ],
    });
    expect(crossCheckWatchLedger(state, underflowSnap, WATCHED, PROVENANCE_A)).toMatchObject({
      ok: false,
      code: "balance_mismatch",
    });

    // Tamper state and error.isTamper
    expect(
      crossCheckWatchLedger(
        state,
        makeVerifiedSnapshot({
          state: "tamper_detected",
          tipHeight: 60n,
          tipBlockId: "blk-60",
          filterTipHeight: 60n,
          watchBalances: [],
          error: { code: "bad_pow", detail: "bad", isTamper: true },
        }),
        WATCHED,
        PROVENANCE_A
      )
    ).toMatchObject({ ok: false, code: "tamper_detected" });

    expect(
      crossCheckWatchLedger(
        state,
        makeVerifiedSnapshot({
          state: "error",
          tipHeight: 60n,
          tipBlockId: "blk-60",
          filterTipHeight: 60n,
          watchBalances: [],
          error: { code: "bad_filter_header", detail: "tampered filter", isTamper: true },
        }),
        WATCHED,
        PROVENANCE_A
      )
    ).toMatchObject({ ok: false, code: "tamper_detected" });

    expect(
      crossCheckWatchLedger(
        state,
        makeVerifiedSnapshot({
          state: "error",
          tipHeight: 60n,
          tipBlockId: "blk-60",
          filterTipHeight: 60n,
          watchBalances: [],
          error: { code: "divergence", detail: "rpc split", isTamper: false },
        }),
        WATCHED,
        PROVENANCE_A
      )
    ).toMatchObject({ ok: false, code: "rpc_divergence" });

    // Blank entry in watchedFirstNames fails closed (no silent skip)
    expect(crossCheckWatchLedger(state, validSnap, [FN_SIMPLE, "   "], PROVENANCE_A)).toMatchObject(
      { ok: false, code: "empty_watchlist" }
    );

    // Malformed quorum / note in reconcile fails closed
    const badQuorumRes = reduceUtxo(state, {
      type: "reconcile",
      quorum: makeQuorum(-1n, "blk-neg", []),
      expectedProvenance: PROVENANCE_A,
      watchedFirstNames: WATCHED,
      nowMs: 200,
    });
    expect(badQuorumRes).toMatchObject({ ok: false, code: "malformed_quorum" });

    // extractVerifiedTipHeight enforces every conjunct fail-closed (including tipBlockId !== null and tipHeight >= 0n)
    expect(extractVerifiedTipHeight(validSnap)).toBe(60n);
    expect(extractVerifiedTipHeight({ ...validSnap, state: "syncing" })).toBeNull();
    expect(
      extractVerifiedTipHeight({
        ...validSnap,
        error: { code: "err", detail: "err", isTamper: false },
      })
    ).toBeNull();
    expect(extractVerifiedTipHeight({ ...validSnap, tipHeight: null })).toBeNull();
    expect(extractVerifiedTipHeight({ ...validSnap, tipBlockId: null })).toBeNull();
    expect(extractVerifiedTipHeight({ ...validSnap, tipHeight: -1n })).toBeNull();

    const badNoteRes = reduceUtxo(state, {
      type: "reconcile",
      quorum: {
        ok: true,
        height: 61n,
        blockId: "blk-61",
        notesByFirstName: new Map([
          [
            FN_SIMPLE,
            [
              {
                ...availSimple,
                noteId: "wrong-canonical-id",
              },
            ],
          ],
        ]),
      },
      expectedProvenance: PROVENANCE_A,
      watchedFirstNames: WATCHED,
      nowMs: 200,
    });
    expect(badNoteRes).toMatchObject({ ok: false, code: "malformed_note" });

    // Tip height / block / filter height mismatches
    expect(
      crossCheckWatchLedger(
        state,
        makeVerifiedSnapshot({
          tipHeight: 61n,
          tipBlockId: "blk-60",
          filterTipHeight: 60n,
          watchBalances: [...validSnap.watchBalancesByFirstName.entries()],
        }),
        WATCHED,
        PROVENANCE_A
      )
    ).toMatchObject({ ok: false, code: "tip_height_mismatch" });

    expect(
      crossCheckWatchLedger(
        state,
        makeVerifiedSnapshot({
          tipHeight: 60n,
          tipBlockId: "blk-60-other",
          filterTipHeight: 60n,
          watchBalances: [...validSnap.watchBalancesByFirstName.entries()],
        }),
        WATCHED,
        PROVENANCE_A
      )
    ).toMatchObject({ ok: false, code: "tip_block_mismatch" });

    expect(
      crossCheckWatchLedger(
        state,
        makeVerifiedSnapshot({
          tipHeight: 60n,
          tipBlockId: "blk-60",
          filterTipHeight: 59n,
          watchBalances: [...validSnap.watchBalancesByFirstName.entries()],
        }),
        WATCHED,
        PROVENANCE_A
      )
    ).toMatchObject({ ok: false, code: "filter_height_mismatch" });

    // Empty watchlist & unwatched note present
    expect(crossCheckWatchLedger(state, validSnap, [], PROVENANCE_A)).toMatchObject({
      ok: false,
      code: "empty_watchlist",
    });
    expect(crossCheckWatchLedger(state, validSnap, [FN_SIMPLE], PROVENANCE_A)).toMatchObject({
      ok: false,
      code: "unwatched_note_present",
    });

    // Missing watch balance fails even when quorum balance is 0n
    const emptyState = mustReduce(createEmptyAccountUtxoState("acct-0", PROVENANCE_A), {
      type: "reconcile",
      quorum: makeQuorum(60n, "blk-60", []),
      expectedProvenance: PROVENANCE_A,
      watchedFirstNames: WATCHED,
      nowMs: 150,
    });
    const missingEntrySnap = makeVerifiedSnapshot({
      tipHeight: 60n,
      tipBlockId: "blk-60",
      filterTipHeight: 60n,
      watchBalances: [[FN_SIMPLE, { status: "exact", balanceNicks: 0n }]],
    });
    expect(crossCheckWatchLedger(emptyState, missingEntrySnap, WATCHED, PROVENANCE_A)).toMatchObject(
      {
        ok: false,
        code: "missing_watch_balance",
      }
    );

    // Malformed watch entry (e.g. exact with minNicks, or bounded with max < min, or bounded without minNicks)
    expect(moldWatchBalanceEntry({ status: "exact", balanceNicks: -1n })).toBeNull();
    expect(
      moldWatchBalanceEntry({ status: "exact", balanceNicks: 10n, minNicks: 10n })
    ).toBeNull();
    expect(moldWatchBalanceEntry({ status: "bounded", balanceNicks: 10n })).toBeNull();
    expect(
      moldWatchBalanceEntry({
        status: "bounded",
        balanceNicks: 10n,
        minNicks: 20n,
        maxNicks: 10n,
      })
    ).toBeNull();
    const malformedSnap = makeVerifiedSnapshot({
      tipHeight: 60n,
      tipBlockId: "blk-60",
      filterTipHeight: 60n,
      watchBalances: [
        [FN_SIMPLE, { status: "bounded", balanceNicks: 50_000n }], // missing minNicks
        [FN_COINBASE, { status: "exact", balanceNicks: 40_000n }],
      ],
    });
    expect(crossCheckWatchLedger(state, malformedSnap, WATCHED, PROVENANCE_A)).toMatchObject({
      ok: false,
      code: "malformed_watch_entry",
    });
  });

  it("unverified_lower_height_and_partial_omission_preserve_broadcasted: never unlocks broadcasted inputs on unverified lower height or partial omission", () => {
    const n1 = makeNote({
      nameFirst: FN_SIMPLE,
      nameLast: "u1",
      originPage: 10n,
      assetsNicks: 60_000n,
      lockKind: "simple",
    });
    const n2 = makeNote({
      nameFirst: FN_SIMPLE,
      nameLast: "u2",
      originPage: 12n,
      assetsNicks: 40_000n,
      lockKind: "simple",
    });

    let state = mustReduce(createEmptyAccountUtxoState("acct-0", PROVENANCE_A), {
      type: "reconcile",
      quorum: makeQuorum(12n, "blk-12", [n1, n2]),
      verifiedTip: { height: 12n, blockId: "blk-12" },
      expectedProvenance: PROVENANCE_A,
      watchedFirstNames: WATCHED,
      nowMs: 100,
    });
    state = mustReduce(state, {
      type: "reserve",
      txId: "tx-bcast",
      noteIds: [n1.noteId, n2.noteId],
      recipientPkh: "Recip1",
      amountNicks: 90_000n,
      feeNicks: 10_000n,
      changeNicks: 0n,
      verifiedTipHeight: 12n,
      coinbaseTimelockBlocks: 100n,
      expectedProvenance: PROVENANCE_A,
      nowMs: 110,
    });
    state = mustReduce(state, { type: "mark_broadcasted", txId: "tx-bcast" });

    // 1. Unverified lower-height snapshot (verifiedTip omitted) MUST preserve broadcasted reservation & both inputs in_flight
    const afterUnverifiedLower = mustReduce(state, {
      type: "reconcile",
      quorum: makeQuorum(11n, "blk-11-spoof", [n1]),
      expectedProvenance: PROVENANCE_A,
      watchedFirstNames: WATCHED,
      nowMs: 120,
    });
    expect(afterUnverifiedLower.reservations.has("tx-bcast")).toBe(true);
    expect(afterUnverifiedLower.notes.get(n1.noteId)?.lifecycle).toBe("in_flight");
    expect(afterUnverifiedLower.notes.get(n2.noteId)?.lifecycle).toBe("in_flight");

    // 2. Partial omission (n1 still present, n2 missing) MUST NOT unlock n1 or drop broadcasted reservation
    const afterPartialOmission = mustReduce(state, {
      type: "reconcile",
      quorum: makeQuorum(13n, "blk-13", [n1]),
      verifiedTip: { height: 13n, blockId: "blk-13" },
      txAcceptedByTxId: new Map([["tx-bcast", false]]),
      expectedProvenance: PROVENANCE_A,
      watchedFirstNames: WATCHED,
      nowMs: 130,
    });
    expect(afterPartialOmission.reservations.has("tx-bcast")).toBe(true);
    expect(afterPartialOmission.notes.get(n1.noteId)?.lifecycle).toBe("in_flight");
    expect(afterPartialOmission.notes.get(n2.noteId)?.lifecycle).toBe("in_flight");
  });

  it("higher_height_reorg_and_broadcast_uncertain_finality: resolves vanished inputs strictly via txAcceptedByTxId", () => {
    const n1 = makeNote({
      nameFirst: FN_SIMPLE,
      nameLast: "f1",
      originPage: 10n,
      assetsNicks: 100_000n,
      lockKind: "simple",
    });

    const base = mustReduce(createEmptyAccountUtxoState("acct-0", PROVENANCE_A), {
      type: "reconcile",
      quorum: makeQuorum(20n, "blk-20", [n1]),
      verifiedTip: { height: 20n, blockId: "blk-20" },
      expectedProvenance: PROVENANCE_A,
      watchedFirstNames: WATCHED,
      nowMs: 100,
    });
    const reserved = mustReduce(base, {
      type: "reserve",
      txId: "tx-uncertain",
      noteIds: [n1.noteId],
      recipientPkh: "Recip1",
      amountNicks: 80_000n,
      feeNicks: 20_000n,
      changeNicks: 0n,
      verifiedTipHeight: 20n,
      coinbaseTimelockBlocks: 100n,
      expectedProvenance: PROVENANCE_A,
      nowMs: 110,
    });
    const broadcasted = mustReduce(reserved, { type: "mark_broadcasted", txId: "tx-uncertain" });

    // A. Higher-height reorg / conflicting spend: broadcasted inputs vanish + accepted === false -> FAILED (never confirmed!)
    const reorgFailed = mustReduce(broadcasted, {
      type: "reconcile",
      quorum: makeQuorum(22n, "blk-22-fork", []),
      verifiedTip: { height: 22n, blockId: "blk-22-fork" },
      txAcceptedByTxId: new Map([["tx-uncertain", false]]),
      expectedProvenance: PROVENANCE_A,
      watchedFirstNames: WATCHED,
      nowMs: 200,
    });
    expect(reorgFailed.reservations.size).toBe(0);
    expect(reorgFailed.activities.find((a) => a.id === "tx-uncertain")?.status).toBe("failed");

    // B. broadcast_uncertain (status === "reserved") mines on-chain: inputs vanish + accepted === true -> CONFIRMED!
    const uncertainMined = mustReduce(reserved, {
      type: "reconcile",
      quorum: makeQuorum(22n, "blk-22", []),
      verifiedTip: { height: 22n, blockId: "blk-22" },
      txAcceptedByTxId: new Map([["tx-uncertain", true]]),
      expectedProvenance: PROVENANCE_A,
      watchedFirstNames: WATCHED,
      nowMs: 200,
    });
    expect(uncertainMined.reservations.size).toBe(0);
    expect(uncertainMined.activities.find((a) => a.id === "tx-uncertain")?.status).toBe("confirmed");

    // C. Unresolved txAcceptedByTxId (missing entry) -> preserves BOTH reserved & broadcasted in_flight
    const stillPending = mustReduce(broadcasted, {
      type: "reconcile",
      quorum: makeQuorum(22n, "blk-22", []),
      verifiedTip: { height: 22n, blockId: "blk-22" },
      expectedProvenance: PROVENANCE_A,
      watchedFirstNames: WATCHED,
      nowMs: 200,
    });
    expect(stillPending.reservations.has("tx-uncertain")).toBe(true);
    expect(stillPending.notes.get(n1.noteId)?.lifecycle).toBe("in_flight");
  });

  it("advance_zero_hit: advances verified monotonic tip with zero RPCs when WatchLedger matches and refuses with active reservations or drift", () => {
    const n1 = makeNote({
      nameFirst: FN_SIMPLE,
      nameLast: "z1",
      originPage: 10n,
      assetsNicks: 50_000n,
      lockKind: "simple",
    });
    const state = mustReduce(createEmptyAccountUtxoState("acct-0", PROVENANCE_A), {
      type: "reconcile",
      quorum: makeQuorum(20n, "blk-20", [n1]),
      verifiedTip: { height: 20n, blockId: "blk-20" },
      expectedProvenance: PROVENANCE_A,
      watchedFirstNames: WATCHED,
      nowMs: 100,
    });

    const snap21 = makeVerifiedSnapshot({
      tipHeight: 21n,
      tipBlockId: "blk-21",
      filterTipHeight: 21n,
      watchBalances: [
        [FN_SIMPLE, { status: "exact", balanceNicks: 50_000n }],
        [FN_COINBASE, { status: "exact", balanceNicks: 0n }],
      ],
    });
    const advanced = mustReduce(state, {
      type: "advance_zero_hit",
      syncSnapshot: snap21,
      watchedFirstNames: WATCHED,
      expectedProvenance: PROVENANCE_A,
    });
    expect(advanced.lastReconciledHeight).toBe(21n);
    expect(advanced.lastReconciledBlockId).toBe("blk-21");

    // Refuses if WatchLedger balance changed (hit occurred!)
    const hitSnap = makeVerifiedSnapshot({
      tipHeight: 22n,
      tipBlockId: "blk-22",
      filterTipHeight: 22n,
      watchBalances: [
        [FN_SIMPLE, { status: "exact", balanceNicks: 75_000n }],
        [FN_COINBASE, { status: "exact", balanceNicks: 0n }],
      ],
    });
    const rejected = reduceUtxo(advanced, {
      type: "advance_zero_hit",
      syncSnapshot: hitSnap,
      watchedFirstNames: WATCHED,
      expectedProvenance: PROVENANCE_A,
    });
    expect(rejected.ok).toBe(false);
  });
});
