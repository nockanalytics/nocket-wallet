import { useEffect, useMemo, useState } from "react";
import {
  NicksError,
  formatNicks,
  formatNicksToNock,
  parseNockToNicksExact,
  parseNockToNicksFloor,
  type ParsedFloorNicks,
} from "../../kernel/nicks";
import { isHighFee } from "../../tx/builder";
import { parseCanonicalDigest, type IrisWasmApi } from "../../vault/wasm";
import { IntegrityBanner } from "../components/IntegrityBanner";
import { parseStrictDecimalBigInt } from "../storage";
import {
  isSameEstimatedDraftRequest,
  selectActiveAccount,
  selectBalances,
  selectCanSend,
  selectIntegrity,
  type EstimatedDraftRequest,
  type ReadyWalletState,
  type WalletEvent,
} from "../store";
import {
  BROADCAST_ROLLBACK_NOTICE,
  BROADCAST_UNCERTAIN_NOTICE,
  HIGH_FEE_WARNING_COPY,
  classifyIntegrityBanner,
  formatEstimateError,
  formatReviewInvalidation,
  formatTxErrorMessage,
  formatUiActionError,
  sanitizeRemoteDiagnostic,
} from "../view-model";

export interface SendScreenProps {
  readonly state: ReadyWalletState;
  readonly wasmApi: IrisWasmApi;
  readonly dispatch: (event: WalletEvent) => void;
}

type FeeInputUnit = "nock" | "nicks";

interface ParsedDraftInputs {
  readonly recipientValid: boolean;
  readonly recipientTrimmed: string;
  readonly amountNicks: bigint | null;
  readonly amountError: string | null;
  readonly floorHint: ParsedFloorNicks | null;
  readonly feeOverrideNicks: bigint | null;
  readonly feeError: string | null;
}

function parseDraftInputs(
  wasmApi: IrisWasmApi,
  recipientRaw: string,
  amountRaw: string,
  sendMax: boolean,
  customFeeEnabled: boolean,
  feeRaw: string,
  feeUnit: FeeInputUnit
): ParsedDraftInputs {
  const recipientTrimmed = recipientRaw.trim();
  let recipientValid = false;
  if (recipientTrimmed.length > 0) {
    try {
      parseCanonicalDigest(wasmApi, recipientTrimmed);
      recipientValid = true;
    } catch {
      recipientValid = false;
    }
  }

  let amountNicks: bigint | null = null;
  let amountError: string | null = null;
  let floorHint: ParsedFloorNicks | null = null;

  if (!sendMax) {
    const trimmedAmt = amountRaw.trim();
    if (trimmedAmt.length > 0) {
      try {
        const parsed = parseNockToNicksExact(trimmedAmt);
        if (parsed <= 0n) {
          amountError = formatEstimateError("invalid_amount");
        } else {
          amountNicks = parsed;
        }
      } catch (err) {
        if (err instanceof NicksError) {
          amountError = formatEstimateError(err.code);
          if (err.code === "non_exact_fraction") {
            try {
              const floored = parseNockToNicksFloor(trimmedAmt);
              if (floored.nicks > 0n) {
                floorHint = floored;
              }
            } catch {
              floorHint = null;
            }
          }
        } else {
          amountError = formatEstimateError("invalid_amount");
        }
      }
    }
  }

  let feeOverrideNicks: bigint | null = null;
  let feeError: string | null = null;
  if (customFeeEnabled) {
    const trimmedFee = feeRaw.trim();
    if (trimmedFee.length > 0) {
      if (feeUnit === "nicks") {
        const parsed = parseStrictDecimalBigInt(trimmedFee);
        if (parsed === null) {
          feeError = formatEstimateError("invalid_fee");
        } else {
          feeOverrideNicks = parsed;
        }
      } else {
        try {
          feeOverrideNicks = parseNockToNicksExact(trimmedFee);
        } catch (err) {
          feeError =
            err instanceof NicksError
              ? formatEstimateError(err.code)
              : formatEstimateError("invalid_fee");
        }
      }
    }
  }

  return {
    recipientValid,
    recipientTrimmed,
    amountNicks,
    amountError,
    floorHint,
    feeOverrideNicks,
    feeError,
  };
}

export function SendScreen({ state, wasmApi, dispatch }: SendScreenProps) {
  const activeAccount = selectActiveAccount(state);
  const balances = selectBalances(state);
  const integrity = selectIntegrity(state);
  const canSend = selectCanSend(state);
  const banner = classifyIntegrityBanner(state.syncSnapshot, integrity, state.lastQuorumError);

  const [recipientInput, setRecipientInput] = useState("");
  const [amountInput, setAmountInput] = useState("");
  const [sendMax, setSendMax] = useState(false);
  const [customFeeEnabled, setCustomFeeEnabled] = useState(false);
  const [feeInput, setFeeInput] = useState("");
  const [feeUnit, setFeeUnit] = useState<FeeInputUnit>("nicks");
  const [highFeeAcknowledged, setHighFeeAcknowledged] = useState(false);
  const [copiedTxId, setCopiedTxId] = useState(false);

  const reviewedSnapshot =
    state.sendSession.step === "review" ? state.sendSession.reviewed : null;
  const reviewRequiresHighFeeAck =
    reviewedSnapshot !== null &&
    isHighFee(
      reviewedSnapshot.plan.feeNicks,
      reviewedSnapshot.plan.minimumFeeNicks,
      reviewedSnapshot.plan.amountNicks
    );

  // Reset high-fee confirmation whenever the reviewed snapshot changes or leaves review.
  useEffect(() => {
    setHighFeeAcknowledged(false);
  }, [reviewedSnapshot]);

  const parsed = useMemo(
    () =>
      parseDraftInputs(
        wasmApi,
        recipientInput,
        amountInput,
        sendMax,
        customFeeEnabled,
        feeInput,
        feeUnit
      ),
    [wasmApi, recipientInput, amountInput, sendMax, customFeeEnabled, feeInput, feeUnit]
  );

  const draftReadyForEstimate =
    state.sendSession.step === "draft" &&
    canSend &&
    parsed.recipientValid &&
    parsed.feeError === null &&
    (sendMax || (parsed.amountNicks !== null && parsed.amountError === null));

  const currentDraftRequest: EstimatedDraftRequest = useMemo(
    () => ({
      recipientPkh: parsed.recipientTrimmed,
      amountNicks: parsed.amountNicks,
      sendMax,
      feeOverrideNicks: parsed.feeOverrideNicks,
    }),
    [parsed.recipientTrimmed, parsed.amountNicks, sendMax, parsed.feeOverrideNicks]
  );

  const estimateMatchesDraft =
    state.sendSession.step === "draft" &&
    draftReadyForEstimate &&
    state.sendSession.estimate !== null &&
    isSameEstimatedDraftRequest(state.sendSession.estimatedRequest, currentDraftRequest);

  const clearInvalidationNotice = (): void => {
    if (state.sendSession.step === "draft" && state.sendSession.reviewInvalidation !== null) {
      dispatch({ type: "clear_review_invalidation" });
    }
  };

  useEffect(() => {
    if (state.sendSession.step !== "draft") {
      return;
    }
    if (!draftReadyForEstimate) {
      if (
        state.sendSession.estimate !== null ||
        state.sendSession.estimateError !== null ||
        state.sendSession.isEstimating
      ) {
        dispatch({ type: "estimate_cleared" });
      }
      return;
    }
    dispatch({
      type: "estimate_requested",
      recipientPkh: parsed.recipientTrimmed,
      amountNicks: parsed.amountNicks,
      sendMax,
      feeOverrideNicks: parsed.feeOverrideNicks,
    });
  }, [
    draftReadyForEstimate,
    parsed.recipientTrimmed,
    parsed.amountNicks,
    parsed.feeOverrideNicks,
    sendMax,
    state.utxoState,
    state.syncSnapshot.tipHeight,
    state.settings,
    activeAccount.pkh,
  ]);

  const enabledRpcCount = state.settings.rpcEndpoints.filter((ep) => ep.enabled).length;

  return (
    <section aria-label="Send NOCK" data-testid="send-screen" className="space-y-3">
      <header className="flex items-center justify-between">
        <button
          type="button"
          disabled={state.sendInFlight}
          onClick={() => dispatch({ type: "navigate", route: "home" })}
          className="rounded-md border border-neutral-700 px-2 py-1 text-xs text-neutral-300 hover:bg-neutral-900 disabled:opacity-50"
        >
          Back
        </button>
        <h1 className="text-sm font-semibold text-neutral-100">
          {state.sendSession.step === "review"
            ? "Review Send"
            : state.sendSession.step === "result"
              ? "Broadcast Status"
              : `Send (${activeAccount.label})`}
        </h1>
        <span className="w-10" />
      </header>

      <IntegrityBanner
        banner={banner}
        disableReset={state.sendInFlight}
        pendingReservations={state.utxoState.reservations.size}
        onResetVerifier={() => dispatch({ type: "reset_verifier_requested" })}
      />

      {state.actionErrorCode !== null ? (
        <div
          role="alert"
          className="rounded-lg border border-red-800 bg-red-950/70 p-2.5 text-xs text-red-200"
        >
          {formatUiActionError(state.actionErrorCode)}
        </div>
      ) : null}

      {state.sendSession.step === "draft" ? (
        <div className="space-y-3">
          {state.sendSession.reviewInvalidation !== null ? (
            <div
              role="alert"
              data-testid="review-invalidation-notice"
              className="rounded-lg border border-amber-700 bg-amber-950/70 p-2.5 text-xs text-amber-100"
            >
              {formatReviewInvalidation(state.sendSession.reviewInvalidation)}
            </div>
          ) : null}

          <div className="rounded-lg border border-neutral-800 bg-neutral-900/70 p-2.5 text-xs">
            <div className="text-neutral-400">Available Mature Balance</div>
            <div className="mt-0.5 font-mono font-medium text-neutral-100">
              {formatNicksToNock(balances.availableNicks)} NOCK
            </div>
            <div className="font-mono text-[11px] text-neutral-400">
              {formatNicks(balances.availableNicks)} nicks
            </div>
          </div>

          <label className="block space-y-1 text-xs">
            <span className="text-neutral-300">Recipient v1 PKH</span>
            <input
              type="text"
              value={recipientInput}
              onChange={(ev) => {
                clearInvalidationNotice();
                setRecipientInput(ev.target.value);
              }}
              autoComplete="off"
              spellCheck={false}
              autoCorrect="off"
              autoCapitalize="none"
              placeholder="Base58 v1 PKH digest"
              data-testid="send-recipient-input"
              className="w-full rounded-lg border border-neutral-700 bg-neutral-900 px-2.5 py-2 font-mono text-xs text-neutral-100 focus:border-emerald-500 focus:outline-none"
            />
            {recipientInput.trim().length > 0 && !parsed.recipientValid ? (
              <p className="text-[11px] text-red-400">{formatEstimateError("invalid_recipient")}</p>
            ) : null}
          </label>

          <div className="space-y-1 text-xs">
            <div className="flex items-center justify-between">
              <label htmlFor="send-amount-input" className="text-neutral-300">
                Amount (NOCK)
              </label>
              <button
                type="button"
                data-testid="send-max-button"
                disabled={!canSend || balances.availableNicks === 0n}
                onClick={() => {
                  clearInvalidationNotice();
                  setSendMax(true);
                  setAmountInput("");
                }}
                className="rounded bg-neutral-800 px-2 py-0.5 text-[11px] font-medium text-emerald-300 hover:bg-neutral-700 disabled:opacity-50"
              >
                Max
              </button>
            </div>
            <input
              id="send-amount-input"
              type="text"
              inputMode="decimal"
              value={
                sendMax
                  ? state.sendSession.isEstimating || !estimateMatchesDraft
                    ? "Calculating max…"
                    : state.sendSession.estimate !== null
                      ? formatNicksToNock(state.sendSession.estimate.amountNicks)
                      : ""
                  : amountInput
              }
              onChange={(ev) => {
                clearInvalidationNotice();
                setSendMax(false);
                setAmountInput(ev.target.value);
              }}
              placeholder="0.0"
              data-testid="send-amount-input"
              className="w-full rounded-lg border border-neutral-700 bg-neutral-900 px-2.5 py-2 font-mono text-xs text-neutral-100 focus:border-emerald-500 focus:outline-none"
            />
            {parsed.amountError !== null ? (
              <div className="space-y-1">
                <p data-testid="send-amount-error" className="text-[11px] text-red-400">
                  {parsed.amountError}
                </p>
                {parsed.floorHint !== null ? (
                  <button
                    type="button"
                    data-testid="send-floor-helper-button"
                    onClick={() => {
                      if (parsed.floorHint !== null) {
                        setSendMax(false);
                        setAmountInput(parsed.floorHint.exactNock);
                      }
                    }}
                    className="rounded border border-amber-700/70 bg-amber-950/60 px-2 py-1 text-[11px] text-amber-200 hover:bg-amber-900/60"
                  >
                    Use exact {parsed.floorHint.exactNock} NOCK (
                    {formatNicks(parsed.floorHint.nicks)} nicks)
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>

          <div className="rounded-lg border border-neutral-800 bg-neutral-900/60 p-2.5 text-xs">
            <label className="flex items-center gap-2 text-neutral-300">
              <input
                type="checkbox"
                checked={customFeeEnabled}
                onChange={(ev) => {
                  setCustomFeeEnabled(ev.target.checked);
                  if (!ev.target.checked) {
                    setFeeInput("");
                  }
                }}
              />
              <span>Custom fee override</span>
            </label>
            {customFeeEnabled ? (
              <div className="mt-2 space-y-1.5">
                <div className="flex gap-1.5">
                  <input
                    type="text"
                    inputMode="decimal"
                    value={feeInput}
                    onChange={(ev) => {
                      clearInvalidationNotice();
                      setFeeInput(ev.target.value);
                    }}
                    placeholder={feeUnit === "nicks" ? "Exact integer nicks" : "Exact NOCK"}
                    data-testid="send-fee-input"
                    className="flex-1 rounded-lg border border-neutral-700 bg-neutral-950 px-2 py-1.5 font-mono text-xs text-neutral-100"
                  />
                  <select
                    aria-label="Custom fee unit"
                    data-testid="send-fee-unit-select"
                    value={feeUnit}
                    onChange={(ev) => {
                      clearInvalidationNotice();
                      setFeeUnit(ev.target.value as FeeInputUnit);
                      // Clear raw fee input on unit switch so a nicks integer never becomes NOCK (65,536x burn).
                      setFeeInput("");
                    }}
                    className="rounded-lg border border-neutral-700 bg-neutral-950 px-2 py-1.5 text-xs text-neutral-200"
                  >
                    <option value="nicks">nicks</option>
                    <option value="nock">NOCK</option>
                  </select>
                </div>
                {parsed.feeError !== null ? (
                  <p className="text-[11px] text-red-400">{parsed.feeError}</p>
                ) : null}
              </div>
            ) : null}
          </div>

          {state.sendSession.estimateError !== null ? (
            <div
              role="alert"
              data-testid="send-estimate-error"
              className="rounded-lg border border-red-800 bg-red-950/70 p-2.5 text-xs text-red-200"
            >
              {formatEstimateError(state.sendSession.estimateError)}
            </div>
          ) : null}

          {estimateMatchesDraft && state.sendSession.estimate !== null ? (
            <div
              data-testid="send-estimate-preview"
              className="space-y-1.5 rounded-lg border border-neutral-800 bg-neutral-900 p-3 text-xs"
            >
              <div className="flex justify-between gap-2">
                <span className="text-neutral-400">Amount</span>
                <span className="text-right font-mono text-neutral-100">
                  {formatNicksToNock(state.sendSession.estimate.amountNicks)} NOCK
                  <span className="block text-[10px] text-neutral-400">
                    {formatNicks(state.sendSession.estimate.amountNicks)} nicks
                  </span>
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-neutral-400">Network Fee</span>
                <span className="text-right font-mono text-neutral-100">
                  {formatNicksToNock(state.sendSession.estimate.feeNicks)} NOCK
                  <span className="block text-[10px] text-neutral-400">
                    {formatNicks(state.sendSession.estimate.feeNicks)} nicks (min{" "}
                    {formatNicks(state.sendSession.estimate.minimumFeeNicks)})
                  </span>
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-neutral-400">Change Returned</span>
                <span className="text-right font-mono text-neutral-100">
                  {formatNicksToNock(state.sendSession.estimate.changeNicks)} NOCK
                  <span className="block text-[10px] text-neutral-400">
                    {formatNicks(state.sendSession.estimate.changeNicks)} nicks
                  </span>
                </span>
              </div>
              <div className="flex justify-between gap-2 border-t border-neutral-800 pt-1.5 text-[11px] text-neutral-400">
                <span>Selected Inputs</span>
                <span className="font-mono">{state.sendSession.estimate.inputNoteIds.length}</span>
              </div>
            </div>
          ) : null}

          <button
            type="button"
            data-testid="review-send-button"
            disabled={
              !canSend ||
              state.isSyncingNotes ||
              state.sendSession.isEstimating ||
              !estimateMatchesDraft
            }
            onClick={() =>
              dispatch({
                type: "enter_review",
                recipientPkh: parsed.recipientTrimmed,
                sendMax,
                feeOverrideNicks: parsed.feeOverrideNicks,
              })
            }
            className="w-full rounded-lg bg-emerald-600 px-3 py-2.5 text-xs font-medium text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:bg-neutral-800 disabled:text-neutral-500"
          >
            {state.sendSession.isEstimating ? "Estimating…" : "Review Send"}
          </button>
        </div>
      ) : null}

      {state.sendSession.step === "review" ? (
        <div data-testid="send-review-step" className="space-y-3">
          <div className="space-y-2 rounded-xl border border-neutral-800 bg-neutral-900 p-3.5 text-xs">
            <div>
              <div className="text-[11px] text-neutral-400">Recipient v1 PKH</div>
              <div className="mt-0.5 break-all font-mono text-neutral-100">
                {state.sendSession.reviewed.recipientPkh}
              </div>
            </div>

            <div className="flex justify-between gap-2 border-t border-neutral-800 pt-2">
              <span className="text-neutral-400">Amount</span>
              <span className="text-right font-mono text-neutral-100">
                {formatNicksToNock(state.sendSession.reviewed.plan.amountNicks)} NOCK
                <span className="block text-[10px] text-neutral-400">
                  {formatNicks(state.sendSession.reviewed.plan.amountNicks)} nicks
                </span>
              </span>
            </div>

            <div className="flex justify-between gap-2">
              <span className="text-neutral-400">Network Fee</span>
              <span className="text-right font-mono text-neutral-100">
                {formatNicksToNock(state.sendSession.reviewed.plan.feeNicks)} NOCK
                <span className="block text-[10px] text-neutral-400">
                  {formatNicks(state.sendSession.reviewed.plan.feeNicks)} nicks
                </span>
              </span>
            </div>

            <div className="flex justify-between gap-2">
              <span className="text-neutral-400">Change Returned</span>
              <span className="text-right font-mono text-neutral-100">
                {formatNicksToNock(state.sendSession.reviewed.plan.changeNicks)} NOCK
                <span className="block text-[10px] text-neutral-400">
                  {formatNicks(state.sendSession.reviewed.plan.changeNicks)} nicks
                </span>
              </span>
            </div>

            <div className="flex justify-between gap-2 border-t border-neutral-800 pt-2 text-[11px] text-neutral-400">
              <span>Inputs / Quorum</span>
              <span className="font-mono">
                {state.sendSession.reviewed.plan.inputNoteIds.length} note(s) ·{" "}
                {state.settings.requiredK}/{enabledRpcCount} RPCs
              </span>
            </div>
          </div>

          {reviewRequiresHighFeeAck ? (
            <div
              role="alert"
              data-testid="high-fee-warning"
              className="space-y-2 rounded-lg border border-amber-700 bg-amber-950/70 p-2.5 text-xs text-amber-100"
            >
              <p className="leading-relaxed">{HIGH_FEE_WARNING_COPY}</p>
              <label className="flex items-start gap-2 font-medium text-amber-200">
                <input
                  type="checkbox"
                  data-testid="confirm-high-fee-checkbox"
                  checked={highFeeAcknowledged}
                  onChange={(ev) => setHighFeeAcknowledged(ev.target.checked)}
                  className="mt-0.5"
                />
                <span>I understand and want to pay this unusually high fee.</span>
              </label>
            </div>
          ) : null}

          <div className="flex gap-2">
            <button
              type="button"
              disabled={state.sendSession.isSubmitting || state.sendInFlight}
              onClick={() => dispatch({ type: "edit_draft" })}
              className="rounded-lg border border-neutral-700 px-3 py-2 text-xs font-medium text-neutral-300 hover:bg-neutral-900 disabled:opacity-50"
            >
              Edit
            </button>
            <button
              type="button"
              data-testid="confirm-sign-send-button"
              disabled={
                !canSend ||
                state.sendSession.isSubmitting ||
                state.sendInFlight ||
                state.isSyncingNotes ||
                (reviewRequiresHighFeeAck && !highFeeAcknowledged)
              }
              onClick={() => dispatch({ type: "confirm_send" })}
              className="flex-1 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-medium text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:bg-neutral-800 disabled:text-neutral-500"
            >
              {state.sendSession.isSubmitting ? "Signing & Broadcasting…" : "Confirm & Sign"}
            </button>
          </div>
        </div>
      ) : null}

      {state.sendSession.step === "result" ? (
        <div data-testid="send-result-step" className="space-y-3">
          {state.sendSession.result.ok ? (
            <div className="rounded-lg border border-emerald-800 bg-emerald-950/60 p-3 text-xs text-emerald-100">
              <div className="font-semibold text-emerald-200">Transaction Broadcasted</div>
              <p className="mt-1 text-emerald-100/90">
                Accepted by {state.sendSession.result.broadcast.acceptedCount}/
                {state.sendSession.result.broadcast.requiredK} required RPC upstreams.
              </p>
            </div>
          ) : (
            <div
              role="alert"
              data-testid="send-result-error"
              className={`rounded-lg border p-3 text-xs ${
                state.sendSession.result.code === "broadcast_failed"
                  ? "border-red-800 bg-red-950/60 text-red-100"
                  : "border-amber-700 bg-amber-950/60 text-amber-100"
              }`}
            >
              <div className="font-semibold">
                {state.sendSession.result.code === "broadcast_failed"
                  ? "Broadcast Failed — Notes Rolled Back"
                  : state.sendSession.result.code === "broadcast_uncertain" ||
                      state.sendSession.result.code === "partial_broadcast_quorum_not_met"
                    ? "Broadcast Uncertain — Notes Kept Pending"
                    : "Send Refused"}
              </div>
              <p className="mt-1">
                {state.sendSession.result.code === "broadcast_failed"
                  ? BROADCAST_ROLLBACK_NOTICE
                  : state.sendSession.result.code === "broadcast_uncertain" ||
                      state.sendSession.result.code === "partial_broadcast_quorum_not_met"
                    ? BROADCAST_UNCERTAIN_NOTICE
                    : formatTxErrorMessage(state.sendSession.result.code)}
              </p>
            </div>
          )}

          {state.sendSession.result.txId !== undefined ? (
            <div className="rounded-lg border border-neutral-800 bg-neutral-900 p-3 text-xs">
              <div className="flex items-center justify-between">
                <span className="text-[11px] uppercase tracking-wide text-neutral-400">
                  Transaction ID
                </span>
                <button
                  type="button"
                  onClick={() => {
                    const txId =
                      state.sendSession.step === "result" ? state.sendSession.result.txId : undefined;
                    if (
                      txId !== undefined &&
                      typeof navigator !== "undefined" &&
                      navigator.clipboard !== undefined
                    ) {
                      void navigator.clipboard.writeText(txId);
                      setCopiedTxId(true);
                    }
                  }}
                  className="text-emerald-400 hover:text-emerald-300"
                >
                  {copiedTxId ? "Copied" : "Copy"}
                </button>
              </div>
              <div
                data-testid="send-result-txid"
                className="mt-1 break-all font-mono text-[11px] text-neutral-100"
              >
                {state.sendSession.result.txId}
              </div>
            </div>
          ) : null}

          {state.sendSession.result.broadcast !== undefined ? (
            <div
              data-testid="per-rpc-broadcast-list"
              className="rounded-lg border border-neutral-800 bg-neutral-900 p-3 text-xs"
            >
              <div className="text-[11px] font-medium uppercase tracking-wide text-neutral-400">
                Per-RPC Broadcast Results
              </div>
              <ul className="mt-2 space-y-1.5">
                {state.sendSession.result.broadcast.perUpstream.map((item) => {
                  const diag = sanitizeRemoteDiagnostic(item.error);
                  return (
                    <li
                      key={item.origin}
                      className="rounded border border-neutral-800 bg-neutral-950 p-2"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate font-mono text-[11px] text-neutral-200">
                          {item.origin}
                        </span>
                        <span
                          className={`text-[10px] font-semibold ${
                            item.ok ? "text-emerald-300" : "text-red-300"
                          }`}
                        >
                          {item.ok ? "Accepted" : "Rejected"}
                        </span>
                      </div>
                      {diag !== null ? (
                        <p className="mt-1 break-words text-[10px] text-neutral-400">{diag}</p>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}

          {state.sendSession.result.txId !== undefined ? (
            <div className="rounded-lg border border-neutral-800 bg-neutral-900 p-3 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="text-neutral-300">
                  Confirmation:{" "}
                  <strong data-testid="tx-confirmation-status">
                    {state.sendSession.txAccepted.status === "accepted"
                      ? "Confirmed"
                      : state.sendSession.txAccepted.status === "checking"
                        ? "Checking…"
                        : state.sendSession.txAccepted.status === "pending"
                          ? "Pending in mempool"
                          : state.sendSession.txAccepted.status === "error"
                            ? formatUiActionError(state.sendSession.txAccepted.code)
                            : "Unchecked"}
                  </strong>
                </span>
                <button
                  type="button"
                  data-testid="check-tx-accepted-button"
                  disabled={state.sendSession.txAccepted.status === "checking"}
                  onClick={() => {
                    if (
                      state.sendSession.step === "result" &&
                      state.sendSession.result.txId !== undefined
                    ) {
                      dispatch({
                        type: "check_tx_accepted",
                        txId: state.sendSession.result.txId,
                      });
                    }
                  }}
                  className="rounded border border-neutral-700 bg-neutral-800 px-2 py-1 text-[11px] text-neutral-100 hover:bg-neutral-700 disabled:opacity-50"
                >
                  Check Confirmation
                </button>
              </div>
            </div>
          ) : null}

          <button
            type="button"
            onClick={() => dispatch({ type: "navigate", route: "home" })}
            className="w-full rounded-lg border border-neutral-700 bg-neutral-900 px-3 py-2 text-xs font-medium text-neutral-100 hover:bg-neutral-800"
          >
            Done
          </button>
        </div>
      ) : null}
    </section>
  );
}
