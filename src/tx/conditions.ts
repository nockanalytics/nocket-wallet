/**
 * Canonical Nockchain v1 spend-condition builders, fail-closed `discoverSpendConditionForNote`,
 * and shared transaction result union types.
 */

import type * as sdkWasm from "@nockbox/iris-sdk/wasm";
import { isValidCoinbaseTimelockBlocks } from "../kernel/settings";
import type { SpendableNote } from "../kernel/transport";
import {
  MAX_SAFE_BLOCK_HEIGHT,
  parseCanonicalDigest,
  toWasmBlockHeight,
  type IrisWasmApi,
} from "../vault/wasm";

export type TxErrorCode =
  | "invalid_recipient"
  | "invalid_amount"
  | "invalid_fee"
  | "fee_below_minimum"
  | "unsupported_tx_engine_height"
  | "unknown_lock_root"
  | "insufficient_funds"
  | "malformed_note"
  | "intent_mismatch"
  | "tx_too_large"
  | "wasm_build_failed"
  | "integrity_blocked"
  | "reservation_failed"
  | "broadcast_failed"
  | "broadcast_uncertain"
  | "partial_broadcast_quorum_not_met"
  | "persistence_failed"
  | "vault_error";

export type TxResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: TxErrorCode; readonly detail: string };

export function txOk<T>(value: T): TxResult<T> {
  return { ok: true, value };
}

export function txErr<T = never>(code: TxErrorCode, detail: string): TxResult<T> {
  return { ok: false, code, detail };
}

/**
 * Simple PKH v1 spend condition: `[(pkh, m=1, hashes=[pkh])]`.
 */
export function createSimplePkhCondition(
  api: IrisWasmApi,
  pkhBase58: string
): TxResult<sdkWasm.SpendCondition> {
  try {
    const pkhDigest = parseCanonicalDigest(api, pkhBase58);
    return txOk(api.spendConditionNewPkh(api.pkhSingle(pkhDigest)));
  } catch {
    return txErr("unknown_lock_root", "Invalid PKH digest for simple spend condition");
  }
}

/**
 * PKH + relative coinbase timelock spend condition: `[(pkh), (tim, rel.min=timelockBlocks)]`.
 */
export function createCoinbasePkhCondition(
  api: IrisWasmApi,
  pkhBase58: string,
  coinbaseTimelockBlocks: bigint
): TxResult<sdkWasm.SpendCondition> {
  if (!isValidCoinbaseTimelockBlocks(coinbaseTimelockBlocks)) {
    return txErr("unknown_lock_root", "coinbaseTimelockBlocks out of valid range");
  }
  const base = createSimplePkhCondition(api, pkhBase58);
  if (!base.ok) {
    return base;
  }
  try {
    const timPrimitive: sdkWasm.LockPrimitive = {
      tag: "tim",
      rel: { min: toWasmBlockHeight(coinbaseTimelockBlocks), max: null },
      abs: { min: null, max: null },
    };
    return txOk([...base.value, timPrimitive]);
  } catch {
    return txErr("unknown_lock_root", "Failed to construct relative timelock spend condition");
  }
}

/**
 * PKH + absolute timelock spend condition: `[(pkh), (tim, abs.min=minHeight)]`.
 */
export function createAbsoluteTimelockPkhCondition(
  api: IrisWasmApi,
  pkhBase58: string,
  minHeight: bigint
): TxResult<sdkWasm.SpendCondition> {
  if (typeof minHeight !== "bigint" || minHeight < 0n || minHeight > MAX_SAFE_BLOCK_HEIGHT) {
    return txErr("unknown_lock_root", "Absolute timelock height out of valid range");
  }
  const base = createSimplePkhCondition(api, pkhBase58);
  if (!base.ok) {
    return base;
  }
  try {
    const timPrimitive: sdkWasm.LockPrimitive = {
      tag: "tim",
      rel: { min: null, max: null },
      abs: { min: toWasmBlockHeight(minHeight), max: null },
    };
    return txOk([...base.value, timPrimitive]);
  } catch {
    return txErr("unknown_lock_root", "Failed to construct absolute timelock spend condition");
  }
}

/**
 * Discover and cryptographically verify the spend condition for a note by matching
 * `spendConditionFirstName(candidate) === note.nameFirst`, strictly enforcing `note.lockKind`.
 *
 * Fails closed (`unknown_lock_root`) on any mismatch, negative `originPage`, or unknown lock root.
 */
export function discoverSpendConditionForNote(
  api: IrisWasmApi,
  senderPkh: string,
  note: Pick<SpendableNote, "nameFirst" | "originPage" | "lockKind">,
  coinbaseTimelockBlocks: bigint
): TxResult<sdkWasm.SpendCondition> {
  if (!isValidCoinbaseTimelockBlocks(coinbaseTimelockBlocks)) {
    return txErr("unknown_lock_root", "Invalid coinbase timelock setting");
  }
  if (
    typeof note.originPage !== "bigint" ||
    note.originPage < 0n ||
    note.originPage > MAX_SAFE_BLOCK_HEIGHT
  ) {
    return txErr("malformed_note", "Note originPage must be a non-negative safe bigint");
  }

  let canonicalFirstName: sdkWasm.Digest;
  try {
    parseCanonicalDigest(api, senderPkh);
    canonicalFirstName = parseCanonicalDigest(api, note.nameFirst);
  } catch {
    return txErr("unknown_lock_root", "Invalid sender PKH or note first-name digest");
  }

  const candidates: sdkWasm.SpendCondition[] = [];

  if (note.lockKind === "simple") {
    const simple = createSimplePkhCondition(api, senderPkh);
    if (simple.ok) {
      candidates.push(simple.value);
    }
  } else if (note.lockKind === "coinbase") {
    const relCb = createCoinbasePkhCondition(api, senderPkh, coinbaseTimelockBlocks);
    if (relCb.ok) {
      candidates.push(relCb.value);
    }
    const absMin = note.originPage + coinbaseTimelockBlocks;
    if (absMin <= MAX_SAFE_BLOCK_HEIGHT) {
      const absCb = createAbsoluteTimelockPkhCondition(api, senderPkh, absMin);
      if (absCb.ok) {
        candidates.push(absCb.value);
      }
    }
  } else {
    return txErr("unknown_lock_root", "Unsupported note lockKind");
  }

  for (const candidate of candidates) {
    try {
      const derived = api.spendConditionFirstName(candidate);
      if (derived === canonicalFirstName) {
        return txOk(candidate);
      }
    } catch {
      return txErr("wasm_build_failed", "WASM failed while hashing candidate spend condition");
    }
  }

  return txErr(
    "unknown_lock_root",
    "Note lock root does not match any supported v1 spend condition for this account"
  );
}
