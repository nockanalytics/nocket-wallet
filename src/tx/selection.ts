/**
 * Pure domain deterministic UTXO ordering and mature-note candidate validation.
 * Zero WASM / DOM / Chrome / network imports.
 */

import { GOLDILOCKS_PRIME } from "../kernel/nicks";
import { codeUnitCompare } from "../kernel/settings";
import type { SpendableNote } from "../kernel/transport";
import { computeAccountBalances, type AccountUtxoState } from "../kernel/utxo";
import type { TxResult } from "./conditions";

/**
 * Total deterministic order over spendable candidates:
 * 1. `assetsNicks` descending (largest UTXOs first to minimize input count & witness fees)
 * 2. `originPage` ascending (older notes first on tie)
 * 3. `noteId` code-unit ascending (canonical tie-breaker)
 */
export function sortSpendableCandidates(
  notes: readonly SpendableNote[]
): readonly SpendableNote[] {
  return Object.freeze(
    [...notes].sort((a, b) => {
      if (a.assetsNicks !== b.assetsNicks) {
        return a.assetsNicks > b.assetsNicks ? -1 : 1;
      }
      if (a.originPage !== b.originPage) {
        return a.originPage < b.originPage ? -1 : 1;
      }
      return codeUnitCompare(a.noteId, b.noteId);
    })
  );
}

/**
 * Extract and deterministically sort mature `available` notes from `AccountUtxoState`,
 * delegating maturity & lifecycle filtering strictly to `computeAccountBalances`.
 */
export function getAvailableMatureNotes(
  utxoState: AccountUtxoState,
  verifiedTipHeight: bigint,
  coinbaseTimelockBlocks: bigint
): readonly SpendableNote[] {
  const { availableNotes } = computeAccountBalances(
    utxoState,
    verifiedTipHeight,
    coinbaseTimelockBlocks
  );
  return sortSpendableCandidates(availableNotes);
}

/**
 * Validate candidate notes are non-empty, unique by `noteId`, and have positive in-field `assetsNicks`.
 */
export function validateUniquePositiveCandidates(
  notes: readonly SpendableNote[]
): TxResult<readonly SpendableNote[]> {
  if (notes.length === 0) {
    return {
      ok: false,
      code: "insufficient_funds",
      detail: "No mature available notes exist to fund this transaction",
    };
  }
  const seen = new Set<string>();
  for (const note of notes) {
    if (seen.has(note.noteId)) {
      return {
        ok: false,
        code: "malformed_note",
        detail: `Duplicate candidate noteId: ${note.noteId}`,
      };
    }
    seen.add(note.noteId);
    if (
      typeof note.assetsNicks !== "bigint" ||
      note.assetsNicks <= 0n ||
      note.assetsNicks >= GOLDILOCKS_PRIME
    ) {
      return {
        ok: false,
        code: "malformed_note",
        detail: `Note ${note.noteId} has out-of-range assetsNicks`,
      };
    }
  }
  return { ok: true, value: sortSpendableCandidates(notes) };
}
