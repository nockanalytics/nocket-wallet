/**
 * End-to-end atomic send orchestrator (`executeSend`).
 *
 * Enforces every safety invariant in strict order inside per-account FIFO mutex:
 * 1. Settings & timestamp validation + canonical network provenance
 * 2. Two-layer WatchLedger integrity gate (`crossCheckWatchLedger`) + `extractVerifiedTipHeight`
 * 3. Mature-note selection + unsigned preflight (refuses unknown lock roots BEFORE signing)
 * 4. Scoped signing via `vault.withAccountSigningKey` + preflight-vs-signed intent equality
 * 5. Atomic `reduceUtxo("reserve")` + durable persist BEFORE broadcasting a single byte
 * 6. Quorum broadcast with strict `BroadcastResult` validation:
 *    - `acceptedCount === 0` (structurally valid): roll back reservation & persist
 *    - `acceptedCount > 0`: NEVER roll back; mark `broadcasted` & persist (kernel also refuses rollback)
 *    - Broadcast throw or malformed result: keep `in_flight` safely (`broadcast_uncertain`)
 */

import { computeNetworkProvenance, validateSettings, type WalletSettings } from "../kernel/settings";
import type { BroadcastResult, PrivateChainTransport } from "../kernel/transport";
import {
  crossCheckWatchLedger,
  extractVerifiedTipHeight,
  reduceUtxo,
  type AccountUtxoState,
} from "../kernel/utxo";
import { isDefinitiveZeroAcceptBroadcast } from "../transport/config";
import {
  buildAndSignSend,
  estimateSend,
  type SignedSendTransaction,
  type UnsignedSendPlan,
} from "../tx/builder";
import type { TxErrorCode, TxResult } from "../tx/conditions";
import type { RawTxWireLimits } from "../tx/proto";
import { getAvailableMatureNotes } from "../tx/selection";
import { VaultError } from "./errors";
import type { DerivedAccount, WalletVault } from "./vault";
import { deriveAccountFirstNames, type IrisWasmApi } from "./wasm";

export interface UtxoStateStore {
  getState(accountPkh: string): Promise<AccountUtxoState>;
  setState(accountPkh: string, state: AccountUtxoState): Promise<void>;
}

export interface ExecuteSendParams {
  readonly vault: WalletVault;
  readonly wasmApi: IrisWasmApi;
  readonly transport: PrivateChainTransport;
  readonly utxoStore: UtxoStateStore;
  readonly settings: WalletSettings;
  readonly accountIndex: number;
  readonly recipientPkh: string;
  readonly amountNicks?: bigint;
  readonly sendMax?: boolean;
  readonly feeOverrideNicks?: bigint;
  readonly nowMs: number;
  readonly txLimits?: RawTxWireLimits;
  /** Optional WYSIWYS reviewed plan; when supplied, preflight & signed plan MUST match exactly. */
  readonly expectedPlan?: UnsignedSendPlan;
}

export type ExecuteSendResult =
  | {
      readonly ok: true;
      readonly txId: string;
      readonly inputNoteIds: readonly string[];
      readonly amountNicks: bigint;
      readonly feeNicks: bigint;
      readonly changeNicks: bigint;
      readonly broadcast: BroadcastResult;
      readonly utxoState: AccountUtxoState;
    }
  | {
      readonly ok: false;
      readonly code: TxErrorCode;
      readonly detail: string;
      readonly txId?: string;
      readonly broadcast?: BroadcastResult;
      readonly utxoState?: AccountUtxoState;
    };

function isValidBroadcastResult(
  result: unknown,
  minRequiredK: number
): result is BroadcastResult {
  if (typeof result !== "object" || result === null || Array.isArray(result)) {
    return false;
  }
  const r = result as Record<string, unknown>;
  const acceptedCount = r["acceptedCount"];
  const requiredK = r["requiredK"];
  const perUpstream = r["perUpstream"];

  if (
    typeof acceptedCount !== "number" ||
    !Number.isSafeInteger(acceptedCount) ||
    acceptedCount < 0
  ) {
    return false;
  }
  if (
    typeof requiredK !== "number" ||
    !Number.isSafeInteger(requiredK) ||
    requiredK < minRequiredK
  ) {
    return false;
  }
  if (!Array.isArray(perUpstream) || perUpstream.length === 0) {
    return false;
  }

  let okCount = 0;
  const seenOrigins = new Set<string>();
  for (const item of perUpstream) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return false;
    }
    const u = item as Record<string, unknown>;
    const rawOrigin = u["origin"];
    if (typeof rawOrigin !== "string" || typeof u["ok"] !== "boolean") {
      return false;
    }
    const trimmedOrigin = rawOrigin.trim();
    if (trimmedOrigin.length === 0 || seenOrigins.has(trimmedOrigin)) {
      return false;
    }
    seenOrigins.add(trimmedOrigin);
    if (u["ok"]) {
      okCount += 1;
    }
  }
  return acceptedCount === okCount;
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

export async function executeSend(params: ExecuteSendParams): Promise<ExecuteSendResult> {
  if (typeof params.nowMs !== "number" || !Number.isFinite(params.nowMs)) {
    return { ok: false, code: "reservation_failed", detail: "nowMs must be a finite number" };
  }

  const settingsRes = validateSettings(params.settings);
  if (!settingsRes.ok) {
    return {
      ok: false,
      code: "integrity_blocked",
      detail: `invalid_settings: ${settingsRes.detail}`,
    };
  }
  const settings = settingsRes.settings;
  const expectedProvenance = computeNetworkProvenance(settings);

  let account: DerivedAccount | undefined;
  try {
    account = params.vault.getAccounts().find((acc) => acc.index === params.accountIndex);
  } catch (err) {
    const detail = err instanceof VaultError ? err.message : "Vault is locked or unavailable";
    return { ok: false, code: "vault_error", detail };
  }
  if (account === undefined) {
    return { ok: false, code: "vault_error", detail: "Requested account index does not exist" };
  }

  let watchedFirstNames: readonly [string, string];
  try {
    const derived = deriveAccountFirstNames(
      params.wasmApi,
      account.pkh,
      settings.coinbaseTimelockBlocks
    );
    watchedFirstNames = [derived.simpleFirstName, derived.coinbaseFirstName];
  } catch {
    return {
      ok: false,
      code: "vault_error",
      detail: "Failed to derive account first-name watchlist for settings timelock",
    };
  }

  const activeAccount = account;

  return params.vault.withAccountLock(activeAccount.pkh, async (): Promise<ExecuteSendResult> => {
    let currentState: AccountUtxoState;
    try {
      currentState = await params.utxoStore.getState(activeAccount.pkh);
    } catch (err) {
      if (err instanceof VaultError && err.code === "vault_locked") {
        return {
          ok: false,
          code: "vault_error",
          detail: "Vault locked while reading account UTXO state",
        };
      }
      return {
        ok: false,
        code: "persistence_failed",
        detail: "Failed to read account UTXO state",
      };
    }

    if (currentState.accountId !== activeAccount.pkh) {
      return {
        ok: false,
        code: "integrity_blocked",
        detail: "account_id_mismatch: Stored UTXO state does not belong to selected account",
        utxoState: currentState,
      };
    }

    const syncSnapshot = params.transport.getSyncSnapshot();

    // Two-layer balance & PoW verification gate (hard halt).
    const integrity = crossCheckWatchLedger(
      currentState,
      syncSnapshot,
      watchedFirstNames,
      expectedProvenance
    );
    if (!integrity.ok) {
      return {
        ok: false,
        code: "integrity_blocked",
        detail: `${integrity.code}: ${integrity.detail}`,
        utxoState: currentState,
      };
    }

    const verifiedTipHeight = extractVerifiedTipHeight(syncSnapshot);
    if (verifiedTipHeight === null) {
      return {
        ok: false,
        code: "integrity_blocked",
        detail: "verified_tip_unavailable: PoW-verified tip height is unavailable or negative",
        utxoState: currentState,
      };
    }

    const availableMatureNotes = getAvailableMatureNotes(
      currentState,
      verifiedTipHeight,
      settings.coinbaseTimelockBlocks
    );

    const draftRequest = {
      senderPkh: activeAccount.pkh,
      recipientPkh: params.recipientPkh,
      amountNicks: params.amountNicks,
      sendMax: params.sendMax,
      feeOverrideNicks: params.feeOverrideNicks,
      availableMatureNotes,
      networkId: settings.networkId,
      verifiedTipHeight,
      coinbaseTimelockBlocks: settings.coinbaseTimelockBlocks,
      txLimits: params.txLimits,
    };

    // Preflight unsigned build BEFORE accessing signing keys or reserving inputs.
    const preflight = await estimateSend(params.wasmApi, draftRequest);
    if (!preflight.ok) {
      return {
        ok: false,
        code: preflight.code,
        detail: preflight.detail,
        utxoState: currentState,
      };
    }

    const plan = preflight.value;
    if (
      params.expectedPlan !== undefined &&
      (!sameStringArray(plan.inputNoteIds, params.expectedPlan.inputNoteIds) ||
        plan.selectedTotalNicks !== params.expectedPlan.selectedTotalNicks ||
        plan.amountNicks !== params.expectedPlan.amountNicks ||
        plan.feeNicks !== params.expectedPlan.feeNicks ||
        plan.changeNicks !== params.expectedPlan.changeNicks)
    ) {
      return {
        ok: false,
        code: "intent_mismatch",
        detail: "Preflight send plan diverged from user-reviewed transaction snapshot",
        utxoState: currentState,
      };
    }

    // Sign inside scoped signing-key callback (frees WASM keys & zeroes privateKeyBytes in finally).
    let signedRes: TxResult<SignedSendTransaction>;
    try {
      signedRes = await params.vault.withAccountSigningKey(
        activeAccount.index,
        async (material) => buildAndSignSend(params.wasmApi, draftRequest, material.privateKeyBytes)
      );
    } catch (err) {
      const detail = err instanceof VaultError ? err.message : "Failed to access account signing key";
      return {
        ok: false,
        code: "vault_error",
        detail,
        utxoState: currentState,
      };
    }

    if (!signedRes.ok) {
      return {
        ok: false,
        code: signedRes.code,
        detail: signedRes.detail,
        utxoState: currentState,
      };
    }
    const signed = signedRes.value;

    // Re-verify vault remained unlocked through signing and refresh auto-lock deadline
    // before reserving and broadcasting.
    try {
      params.vault.touchActivity();
    } catch {
      return {
        ok: false,
        code: "vault_error",
        detail: "Vault locked before transaction broadcast",
        utxoState: currentState,
      };
    }

    // Verify signed transaction preserves exact preflighted intent (txId changes post-sign by design).
    if (
      !sameStringArray(signed.inputNoteIds, plan.inputNoteIds) ||
      signed.selectedTotalNicks !== plan.selectedTotalNicks ||
      signed.amountNicks !== plan.amountNicks ||
      signed.feeNicks !== plan.feeNicks ||
      signed.changeNicks !== plan.changeNicks
    ) {
      return {
        ok: false,
        code: "intent_mismatch",
        detail: "Signed transaction diverged from preflighted unsigned send plan",
        utxoState: currentState,
      };
    }

    // Atomically reserve exact inputs and persist BEFORE broadcasting a single byte.
    const reserved = reduceUtxo(currentState, {
      type: "reserve",
      txId: signed.txId,
      noteIds: signed.inputNoteIds,
      recipientPkh: params.recipientPkh,
      amountNicks: signed.amountNicks,
      feeNicks: signed.feeNicks,
      changeNicks: signed.changeNicks,
      verifiedTipHeight,
      coinbaseTimelockBlocks: settings.coinbaseTimelockBlocks,
      expectedProvenance,
      nowMs: params.nowMs,
    });
    if (!reserved.ok) {
      return {
        ok: false,
        code: "reservation_failed",
        detail: `${reserved.code}: ${reserved.detail}`,
        utxoState: currentState,
      };
    }

    try {
      await params.utxoStore.setState(activeAccount.pkh, reserved.state);
    } catch (err) {
      if (err instanceof VaultError && err.code === "vault_locked") {
        return {
          ok: false,
          code: "vault_error",
          detail: "Vault locked before persisting UTXO reservation",
          utxoState: currentState,
        };
      }
      return {
        ok: false,
        code: "persistence_failed",
        detail: "Failed to persist UTXO reservation before broadcast",
        utxoState: currentState,
      };
    }

    // Broadcast signed protobuf wire bytes across quorum RPCs.
    let broadcast: BroadcastResult;
    try {
      broadcast = await params.transport.broadcastTransaction(signed.rawTxProtoBytes);
    } catch {
      return {
        ok: false,
        code: "broadcast_uncertain",
        detail: "Broadcast threw before returning quorum status; inputs kept in_flight until reconciliation",
        txId: signed.txId,
        utxoState: reserved.state,
      };
    }

    if (!isValidBroadcastResult(broadcast, settings.requiredK)) {
      return {
        ok: false,
        code: "broadcast_uncertain",
        detail: "Malformed broadcast quorum response; inputs kept in_flight until reconciliation",
        txId: signed.txId,
        utxoState: reserved.state,
      };
    }

    // Zero upstreams accepted -> ONLY safe to roll back when EVERY upstream returned a
    // definitive pre-mempool rejection code; otherwise keep inputs in_flight (`broadcast_uncertain`).
    if (broadcast.acceptedCount === 0) {
      if (!isDefinitiveZeroAcceptBroadcast(broadcast)) {
        return {
          ok: false,
          code: "broadcast_uncertain",
          detail:
            "Zero upstreams accepted with non-definitive error(s); inputs kept in_flight until reconciliation",
          txId: signed.txId,
          broadcast,
          utxoState: reserved.state,
        };
      }
      const rolled = reduceUtxo(reserved.state, {
        type: "rollback",
        txId: signed.txId,
        reason: "zero_upstreams_accepted",
        nowMs: params.nowMs,
      });
      if (!rolled.ok) {
        return {
          ok: false,
          code: "broadcast_failed",
          detail: `No upstream accepted transaction and rollback refused: ${rolled.code}`,
          txId: signed.txId,
          broadcast,
          utxoState: reserved.state,
        };
      }
      try {
        await params.utxoStore.setState(activeAccount.pkh, rolled.state);
      } catch (err) {
        if (err instanceof VaultError && err.code === "vault_locked") {
          return {
            ok: false,
            code: "vault_error",
            detail: "Broadcast rejected (0 accepted) but vault locked before persisting rollback; inputs remain in_flight",
            txId: signed.txId,
            broadcast,
            utxoState: reserved.state,
          };
        }
        return {
          ok: false,
          code: "persistence_failed",
          detail: "Broadcast rejected (0 accepted) but rollback persistence failed; inputs remain in_flight",
          txId: signed.txId,
          broadcast,
          utxoState: reserved.state,
        };
      }
      return {
        ok: false,
        code: "broadcast_failed",
        detail: "No RPC upstream accepted the transaction",
        txId: signed.txId,
        broadcast,
        utxoState: rolled.state,
      };
    }

    // >= 1 upstream accepted -> tx is live in mempool; NEVER roll back!
    const marked = reduceUtxo(reserved.state, {
      type: "mark_broadcasted",
      txId: signed.txId,
    });
    if (!marked.ok) {
      return {
        ok: false,
        code: "persistence_failed",
        detail: `Transaction accepted by upstream(s) but mark_broadcasted failed: ${marked.code}`,
        txId: signed.txId,
        broadcast,
        utxoState: reserved.state,
      };
    }

    try {
      await params.utxoStore.setState(activeAccount.pkh, marked.state);
    } catch (err) {
      if (err instanceof VaultError && err.code === "vault_locked") {
        return {
          ok: false,
          code: "vault_error",
          detail: "Transaction accepted by upstream(s) but vault locked before persisting broadcasted state",
          txId: signed.txId,
          broadcast,
          utxoState: reserved.state,
        };
      }
      return {
        ok: false,
        code: "persistence_failed",
        detail: "Transaction accepted by upstream(s) but failed to persist broadcasted state",
        txId: signed.txId,
        broadcast,
        utxoState: reserved.state,
      };
    }

    if (broadcast.acceptedCount >= broadcast.requiredK) {
      return {
        ok: true,
        txId: signed.txId,
        inputNoteIds: signed.inputNoteIds,
        amountNicks: signed.amountNicks,
        feeNicks: signed.feeNicks,
        changeNicks: signed.changeNicks,
        broadcast,
        utxoState: marked.state,
      };
    }

    return {
      ok: false,
      code: "partial_broadcast_quorum_not_met",
      detail: `Accepted by ${broadcast.acceptedCount}/${broadcast.requiredK} upstreams; inputs kept in_flight`,
      txId: signed.txId,
      broadcast,
      utxoState: marked.state,
    };
  });
}
