/**
 * Unified `SpendBuilder`-based Nockchain v1 transaction estimator and signer.
 *
 * Uses ONE construction graph for normal sends, send-max sweeps, and self-transfers:
 * - Zero `TxBuilder.simpleSpend` (avoids upstream multi-note fee underestimate & self-send shortcut)
 * - Exact `BigInt` value conservation and `parseNicksString` fee parsing everywhere
 * - `Seed.parent_hash === api.noteV1Hash(wasmNote)` verified on every spend
 * - `rawTx.id === api.rawTxV1CalcId(rawTx)` verified post-sign
 * - Strict `TxResult` return unions (zero thrown exceptions as control flow)
 */

import type * as sdkWasm from "@nockbox/iris-sdk/wasm";
import { GOLDILOCKS_PRIME, NICKS_PER_NOCK, parseNicksString } from "../kernel/nicks";
import type { NetworkId } from "../kernel/settings";
import type { SpendableNote } from "../kernel/transport";
import {
  derivePublicKeyHash,
  parseCanonicalDigest,
  toWasmNicks,
  type IrisWasmApi,
} from "../vault/wasm";
import {
  createSimplePkhCondition,
  discoverSpendConditionForNote,
  txErr,
  txOk,
  type TxResult,
} from "./conditions";
import { resolveTxEngineSettings } from "./engine";
import {
  DEFAULT_MAX_RAW_TX_BYTES,
  DEFAULT_MAX_TX_IO,
  encodeRawTransactionProto,
  spendableNoteToWasmNote,
  type RawTxWireLimits,
} from "./proto";
import { validateUniquePositiveCandidates } from "./selection";

export interface SendDraftRequest {
  readonly senderPkh: string;
  readonly recipientPkh: string;
  readonly amountNicks?: bigint;
  readonly sendMax?: boolean;
  readonly feeOverrideNicks?: bigint;
  readonly availableMatureNotes: readonly SpendableNote[];
  readonly networkId: NetworkId;
  readonly verifiedTipHeight: bigint;
  readonly coinbaseTimelockBlocks: bigint;
  readonly txLimits?: RawTxWireLimits;
}

export interface UnsignedSendPlan {
  readonly inputNoteIds: readonly string[];
  readonly selectedTotalNicks: bigint;
  readonly amountNicks: bigint;
  readonly feeNicks: bigint;
  readonly minimumFeeNicks: bigint;
  readonly changeNicks: bigint;
}

export interface SignedSendTransaction extends UnsignedSendPlan {
  readonly txId: string;
  readonly rawTxProtoBytes: Uint8Array;
}

interface PreparedNote {
  readonly note: SpendableNote;
  readonly wasmNote: sdkWasm.NoteV1;
  readonly spendCondition: sdkWasm.SpendCondition;
  readonly parentHash: sdkWasm.Digest;
}

interface ValidatedDraftContext {
  readonly senderPkh: sdkWasm.Digest;
  readonly recipientPkh: sdkWasm.Digest;
  readonly senderLockRoot: sdkWasm.Digest;
  readonly recipientLockRoot: sdkWasm.Digest;
  readonly sendMax: boolean;
  readonly isSelfTransfer: boolean;
  readonly requestedAmountNicks: bigint;
  readonly feeOverrideNicks: bigint | undefined;
  readonly sortedNotes: readonly SpendableNote[];
  readonly txEngineSettings: Readonly<sdkWasm.TxEngineSettings>;
  readonly minEngineFeeNicks: bigint;
  readonly maxTxIo: number;
}

const MAX_FEE_CONVERGENCE_PASSES = 3;
const PRIVATE_KEY_BYTES = 32;
// Upper-bound wire size of one signed PkhSignatureEntry (5-belt hash + 12-belt CheetahPoint +
// 16-belt SchnorrSignature + protobuf framing) used to bound unsigned sendMax prefixes before signing.
const SIGNED_PKH_SIG_ENTRY_MAX_BYTES = 420;

/**
 * High-fee guardrail predicate: flags fees exceeding `max(10 * minimumFeeNicks, 1 NOCK)`
 * or exceeding the transfer amount itself so UI requires explicit user acknowledgement.
 */
export function isHighFee(
  feeNicks: bigint,
  minimumFeeNicks: bigint,
  amountNicks: bigint
): boolean {
  const tenXMin = 10n * minimumFeeNicks;
  const threshold = tenXMin > NICKS_PER_NOCK ? tenXMin : NICKS_PER_NOCK;
  return feeNicks > threshold || feeNicks > amountNicks;
}

function validateDraftContext(
  api: IrisWasmApi,
  req: SendDraftRequest
): TxResult<ValidatedDraftContext> {
  let senderPkh: sdkWasm.Digest;
  let recipientPkh: sdkWasm.Digest;
  try {
    senderPkh = parseCanonicalDigest(api, req.senderPkh);
  } catch {
    return txErr("vault_error", "Invalid sender PKH digest");
  }
  try {
    recipientPkh = parseCanonicalDigest(api, req.recipientPkh);
  } catch {
    return txErr("invalid_recipient", "Recipient address is not a valid Nockchain v1 PKH digest");
  }

  const sendMax = req.sendMax === true;
  if (sendMax) {
    if (req.amountNicks !== undefined) {
      return txErr("invalid_amount", "amountNicks must be omitted when sendMax is true");
    }
  } else {
    if (
      typeof req.amountNicks !== "bigint" ||
      req.amountNicks <= 0n ||
      req.amountNicks >= GOLDILOCKS_PRIME
    ) {
      return txErr("invalid_amount", "amountNicks must be a positive bigint within Goldilocks range");
    }
  }

  if (req.feeOverrideNicks !== undefined) {
    if (
      typeof req.feeOverrideNicks !== "bigint" ||
      req.feeOverrideNicks < 0n ||
      req.feeOverrideNicks >= GOLDILOCKS_PRIME
    ) {
      return txErr("invalid_fee", "feeOverrideNicks must be a non-negative bigint within Goldilocks range");
    }
  }

  const engineRes = resolveTxEngineSettings(req.networkId, req.verifiedTipHeight);
  if (!engineRes.ok) {
    return engineRes;
  }

  const candidatesRes = validateUniquePositiveCandidates(req.availableMatureNotes);
  if (!candidatesRes.ok) {
    return candidatesRes;
  }

  const senderSc = createSimplePkhCondition(api, senderPkh);
  if (!senderSc.ok) {
    return senderSc;
  }
  const recipientSc = createSimplePkhCondition(api, recipientPkh);
  if (!recipientSc.ok) {
    return recipientSc;
  }

  let senderLockRoot: sdkWasm.Digest;
  let recipientLockRoot: sdkWasm.Digest;
  try {
    senderLockRoot = api.spendConditionHash(senderSc.value);
    recipientLockRoot = api.spendConditionHash(recipientSc.value);
  } catch {
    return txErr("wasm_build_failed", "Failed to compute lock root hash");
  }

  const maxTxIo = req.txLimits?.maxTxIo ?? DEFAULT_MAX_TX_IO;
  if (!Number.isSafeInteger(maxTxIo) || maxTxIo <= 0) {
    return txErr("tx_too_large", "Invalid maxTxIo limit");
  }

  return txOk({
    senderPkh,
    recipientPkh,
    senderLockRoot,
    recipientLockRoot,
    sendMax,
    isSelfTransfer: senderPkh === recipientPkh,
    requestedAmountNicks: req.amountNicks ?? 0n,
    feeOverrideNicks: req.feeOverrideNicks,
    sortedNotes: candidatesRes.value,
    txEngineSettings: engineRes.value,
    minEngineFeeNicks: parseNicksString(engineRes.value.min_fee),
    maxTxIo,
  });
}

function prepareNote(
  api: IrisWasmApi,
  ctx: ValidatedDraftContext,
  note: SpendableNote,
  coinbaseTimelockBlocks: bigint,
  cache: Map<string, PreparedNote>
): TxResult<PreparedNote> {
  const cached = cache.get(note.noteId);
  if (cached !== undefined) {
    return txOk(cached);
  }

  const scRes = discoverSpendConditionForNote(api, ctx.senderPkh, note, coinbaseTimelockBlocks);
  if (!scRes.ok) {
    return scRes;
  }
  const wasmNoteRes = spendableNoteToWasmNote(api, note);
  if (!wasmNoteRes.ok) {
    return wasmNoteRes;
  }

  let parentHash: sdkWasm.Digest;
  try {
    parentHash = api.noteV1Hash(wasmNoteRes.value);
  } catch {
    return txErr("wasm_build_failed", "Failed to compute consensus NoteV1 hash");
  }

  const prepared: PreparedNote = {
    note,
    wasmNote: wasmNoteRes.value,
    spendCondition: scRes.value,
    parentHash,
  };
  cache.set(note.noteId, prepared);
  return txOk(prepared);
}

interface VerifiedBuildArtifact {
  readonly plan: UnsignedSendPlan;
  readonly rawTx: sdkWasm.RawTxV1;
  readonly pbRawTx: sdkWasm.PbCom2RawTransaction;
}

async function buildPrefixWithSpendBuilders(
  api: IrisWasmApi,
  ctx: ValidatedDraftContext,
  preparedPrefix: readonly PreparedNote[],
  signingKeyBytes: Uint8Array | null
): Promise<TxResult<VerifiedBuildArtifact>> {
  let totalPrefixNicks = 0n;
  const preparedById = new Map<string, PreparedNote>();
  for (const item of preparedPrefix) {
    totalPrefixNicks += item.note.assetsNicks;
    preparedById.set(item.note.noteId, item);
  }

  const refundLockRoot = ctx.sendMax ? ctx.recipientLockRoot : ctx.senderLockRoot;
  const emitExplicitRecipientSeeds = !ctx.sendMax && !ctx.isSelfTransfer;
  let remainingGift = emitExplicitRecipientSeeds ? ctx.requestedAmountNicks : 0n;

  let builder: ReturnType<IrisWasmApi["createTxBuilder"]>;
  try {
    builder = api.createTxBuilder(ctx.txEngineSettings);
  } catch {
    return txErr("wasm_build_failed", "Failed to initialize WASM TxBuilder");
  }
  try {
    for (const item of preparedPrefix) {
      const sb = api.createSpendBuilder(item.wasmNote, item.spendCondition, 0, refundLockRoot);
      try {
        if (emitExplicitRecipientSeeds && remainingGift > 0n) {
          const take = remainingGift < item.note.assetsNicks ? remainingGift : item.note.assetsNicks;
          sb.seed({
            output_source: null,
            lock_root: ctx.recipientLockRoot,
            note_data: api.noteDataEmpty(),
            gift: toWasmNicks(take),
            parent_hash: item.parentHash,
          });
          remainingGift -= take;
        }
        sb.computeRefund(false);
      } catch {
        sb.free();
        return txErr("wasm_build_failed", "Failed to construct spend seeds or refund");
      }

      const replaced = builder.spend(sb);
      if (replaced !== undefined) {
        replaced.free();
        return txErr("malformed_note", "Duplicate note name rejected by TxBuilder");
      }
    }

    if (emitExplicitRecipientSeeds && remainingGift !== 0n) {
      return txErr("insufficient_funds", "Selected inputs do not cover requested send amount");
    }

    // Fee resolution with BigInt capacity pre-checks before calling WASM refund mutators.
    let feeNicks: bigint;
    let minimumFeeNicks: bigint;

    if (ctx.feeOverrideNicks !== undefined) {
      const initialCalcFee = parseNicksString(builder.calcFee());
      if (ctx.feeOverrideNicks < initialCalcFee) {
        return txErr(
          "fee_below_minimum",
          `Explicit fee (${ctx.feeOverrideNicks}) is below minimum required fee (${initialCalcFee})`
        );
      }
      if (ctx.sendMax) {
        if (totalPrefixNicks <= ctx.feeOverrideNicks) {
          return txErr("insufficient_funds", "Selected inputs do not exceed explicit fee");
        }
      } else if (totalPrefixNicks < ctx.requestedAmountNicks + ctx.feeOverrideNicks) {
        return txErr("insufficient_funds", "Selected inputs do not cover amount plus explicit fee");
      }

      try {
        builder.setFeeAndBalanceRefund(toWasmNicks(ctx.feeOverrideNicks), false, false);
      } catch {
        return txErr("insufficient_funds", "Selected inputs cannot fund explicit fee");
      }

      feeNicks = parseNicksString(builder.curFee());
      minimumFeeNicks = parseNicksString(builder.calcFee());
      if (feeNicks < minimumFeeNicks) {
        return txErr(
          "fee_below_minimum",
          `Explicit fee (${feeNicks}) is below final minimum fee (${minimumFeeNicks})`
        );
      }
      if (feeNicks !== ctx.feeOverrideNicks) {
        return txErr("intent_mismatch", "Assigned transaction fee diverged from explicit fee override");
      }
    } else {
      feeNicks = 0n;
      minimumFeeNicks = 0n;
      let converged = false;
      for (let pass = 0; pass < MAX_FEE_CONVERGENCE_PASSES; pass += 1) {
        const neededFee = parseNicksString(builder.calcFee());
        if (ctx.sendMax) {
          if (totalPrefixNicks <= neededFee) {
            return txErr("insufficient_funds", "Selected inputs do not exceed calculated fee");
          }
        } else if (totalPrefixNicks < ctx.requestedAmountNicks + neededFee) {
          return txErr("insufficient_funds", "Selected inputs do not cover amount plus calculated fee");
        }
        try {
          builder.recalcAndSetFee(false);
        } catch {
          return txErr("insufficient_funds", "Selected inputs cannot cover converged fee");
        }
        feeNicks = parseNicksString(builder.curFee());
        minimumFeeNicks = parseNicksString(builder.calcFee());
        if (feeNicks >= minimumFeeNicks) {
          converged = true;
          break;
        }
      }
      if (!converged || feeNicks < minimumFeeNicks) {
        return txErr("fee_below_minimum", "Automatic fee calculation failed to converge above minimum fee");
      }
    }

    if (signingKeyBytes !== null) {
      if (signingKeyBytes.length !== PRIVATE_KEY_BYTES) {
        return txErr("vault_error", "Signing private key must be 32 bytes");
      }
      let pk: ReturnType<IrisWasmApi["createPrivateKey"]>;
      try {
        pk = api.createPrivateKey(signingKeyBytes);
      } catch {
        return txErr("vault_error", "Failed to construct WASM signing key");
      }
      try {
        const derivedPkh = derivePublicKeyHash(api, pk.publicKey);
        if (derivedPkh !== ctx.senderPkh) {
          return txErr("vault_error", "Signing key public hash does not match sender PKH");
        }
        await builder.sign(pk);
      } catch {
        return txErr("wasm_build_failed", "Failed to sign transaction");
      } finally {
        pk.free();
      }

      feeNicks = parseNicksString(builder.curFee());
      minimumFeeNicks = parseNicksString(builder.calcFee());
      if (feeNicks < minimumFeeNicks) {
        return txErr("fee_below_minimum", "Post-sign fee fell below minimum required fee");
      }
      if (ctx.feeOverrideNicks !== undefined && feeNicks !== ctx.feeOverrideNicks) {
        return txErr("intent_mismatch", "Post-sign fee diverged from explicit fee override");
      }

      try {
        builder.validate();
      } catch {
        return txErr("wasm_build_failed", "Signed transaction failed consensus validation");
      }
    }

    let rawTx: sdkWasm.RawTxV1;
    let pbRawTx: sdkWasm.PbCom2RawTransaction;
    try {
      const nockchainTx = builder.build();
      rawTx = api.nockchainTxToRawTx(nockchainTx);
      pbRawTx = api.rawTxToProtobuf(rawTx);
    } catch {
      return txErr("wasm_build_failed", "Failed to export built transaction");
    }

    if (signingKeyBytes !== null) {
      let computedId: sdkWasm.Digest;
      try {
        computedId = api.rawTxV1CalcId(rawTx);
      } catch {
        return txErr("wasm_build_failed", "Failed to compute consensus RawTx ID");
      }
      if (rawTx.id !== computedId || pbRawTx.id !== rawTx.id) {
        return txErr("intent_mismatch", "Built RawTx ID failed consensus hash verification");
      }
    }

    // Verify exact built input set matches selected prefix.
    const inputNames = api.rawTxV1InputNames(rawTx);
    const builtInputNoteIds: string[] = [];
    const seenInputs = new Set<string>();
    let selectedTotalNicks = 0n;
    for (const name of inputNames) {
      const noteId = `${name.first}:${name.last}`;
      if (seenInputs.has(noteId)) {
        return txErr("intent_mismatch", "Built transaction contains duplicate input note");
      }
      const matched = preparedById.get(noteId);
      if (matched === undefined) {
        return txErr("intent_mismatch", "Built transaction contains unexpected input note");
      }
      seenInputs.add(noteId);
      builtInputNoteIds.push(noteId);
      selectedTotalNicks += matched.note.assetsNicks;
    }
    if (builtInputNoteIds.length !== preparedPrefix.length) {
      return txErr("intent_mismatch", "Built input count does not match selected prefix");
    }

    // Verify exact seed outputs, parent_hash bindings, lock roots, and BigInt conservation.
    if (pbRawTx.spends.length !== preparedPrefix.length) {
      return txErr("intent_mismatch", "Protobuf spend entry count does not match selected prefix");
    }
    const seenSpendIds = new Set<string>();
    let totalSeedsNicks = 0n;
    let totalFeeNicks = 0n;
    let recipientSeedsNicks = 0n;
    let senderSeedsNicks = 0n;

    for (const spendEntry of pbRawTx.spends) {
      const entryName = spendEntry.name;
      const kind = spendEntry.spend?.spend_kind;
      if (entryName === undefined || kind === undefined || !("Witness" in kind)) {
        return txErr("intent_mismatch", "Built transaction contains non-Witness spend entry");
      }
      const spendNoteId = `${entryName.first}:${entryName.last}`;
      if (seenSpendIds.has(spendNoteId)) {
        return txErr("intent_mismatch", "Protobuf transaction contains duplicate spend entry");
      }
      seenSpendIds.add(spendNoteId);
      const matchedPrepared = preparedById.get(spendNoteId);
      if (matchedPrepared === undefined) {
        return txErr("intent_mismatch", "Spend entry references unknown input note");
      }

      const ws = kind.Witness;
      if (ws.fee?.value === undefined) {
        return txErr("intent_mismatch", "Spend entry missing fee");
      }
      totalFeeNicks += parseNicksString(ws.fee.value);

      for (const seed of ws.seeds) {
        if (seed.parent_hash !== matchedPrepared.parentHash) {
          return txErr("intent_mismatch", "Seed parent_hash does not match consensus NoteV1 hash");
        }
        if (seed.gift?.value === undefined) {
          return txErr("intent_mismatch", "Seed missing gift value");
        }
        const gift = parseNicksString(seed.gift.value);
        totalSeedsNicks += gift;
        if (seed.lock_root === ctx.recipientLockRoot) {
          recipientSeedsNicks += gift;
        }
        if (seed.lock_root === ctx.senderLockRoot) {
          senderSeedsNicks += gift;
        }
        if (seed.lock_root !== ctx.recipientLockRoot && seed.lock_root !== ctx.senderLockRoot) {
          return txErr("intent_mismatch", "Seed targets an unauthorized lock root");
        }
      }
    }

    if (totalFeeNicks !== feeNicks) {
      return txErr("intent_mismatch", "Sum of spend fees does not match builder curFee");
    }
    if (selectedTotalNicks !== totalSeedsNicks + totalFeeNicks) {
      return txErr("intent_mismatch", "Transaction violates BigInt value conservation");
    }

    let finalAmountNicks: bigint;
    let finalChangeNicks: bigint;

    if (ctx.sendMax) {
      if (recipientSeedsNicks !== totalSeedsNicks || totalSeedsNicks <= 0n) {
        return txErr("intent_mismatch", "Send-max outputs must route all net funds to recipient");
      }
      finalAmountNicks = totalSeedsNicks;
      finalChangeNicks = 0n;
    } else if (ctx.isSelfTransfer) {
      if (senderSeedsNicks !== totalSeedsNicks || totalSeedsNicks < ctx.requestedAmountNicks) {
        return txErr("intent_mismatch", "Self-transfer outputs do not cover requested amount");
      }
      finalAmountNicks = ctx.requestedAmountNicks;
      finalChangeNicks = totalSeedsNicks - ctx.requestedAmountNicks;
    } else {
      const expectedChange = selectedTotalNicks - ctx.requestedAmountNicks - feeNicks;
      if (
        recipientSeedsNicks !== ctx.requestedAmountNicks ||
        senderSeedsNicks !== expectedChange ||
        expectedChange < 0n
      ) {
        return txErr("intent_mismatch", "Output seeds do not match requested amount and change");
      }
      finalAmountNicks = ctx.requestedAmountNicks;
      finalChangeNicks = expectedChange;
    }

    // Preserve deterministic candidate ordering for inputNoteIds.
    const orderedInputNoteIds = preparedPrefix.map((p) => p.note.noteId);

    return txOk({
      plan: Object.freeze({
        inputNoteIds: Object.freeze(orderedInputNoteIds),
        selectedTotalNicks,
        amountNicks: finalAmountNicks,
        feeNicks,
        minimumFeeNicks,
        changeNicks: finalChangeNicks,
      }),
      rawTx,
      pbRawTx,
    });
  } catch {
    return txErr("wasm_build_failed", "Unexpected failure during WASM transaction construction");
  } finally {
    builder.free();
  }
}

async function selectAndBuild(
  api: IrisWasmApi,
  req: SendDraftRequest,
  signingKeyBytes: Uint8Array | null
): Promise<TxResult<VerifiedBuildArtifact>> {
  const ctxRes = validateDraftContext(api, req);
  if (!ctxRes.ok) {
    return ctxRes;
  }
  const ctx = ctxRes.value;
  const maxInputs = Math.min(ctx.sortedNotes.length, ctx.maxTxIo);
  const prepCache = new Map<string, PreparedNote>();

  const preparePrefix = (count: number): TxResult<readonly PreparedNote[]> => {
    const out: PreparedNote[] = [];
    for (let i = 0; i < count; i += 1) {
      const note = ctx.sortedNotes[i];
      if (note === undefined) {
        break;
      }
      const res = prepareNote(api, ctx, note, req.coinbaseTimelockBlocks, prepCache);
      if (!res.ok) {
        return res;
      }
      out.push(res.value);
    }
    return txOk(out);
  };

  if (ctx.sendMax) {
    const selectedNotes: PreparedNote[] = [];
    let bestAmountNicks = 0n;
    let bestUnsignedArtifact: VerifiedBuildArtifact | null = null;
    let lastError: TxResult<VerifiedBuildArtifact> = txErr(
      "insufficient_funds",
      "No mature available notes exceed transaction fee"
    );
    const maxRawTxBytes = req.txLimits?.maxRawTxBytes ?? DEFAULT_MAX_RAW_TX_BYTES;
    const maxCandidates = Math.min(ctx.sortedNotes.length, ctx.maxTxIo);

    for (let i = 0; i < maxCandidates && selectedNotes.length < maxInputs; i += 1) {
      const nextNote = ctx.sortedNotes[i];
      if (nextNote === undefined) {
        break;
      }
      const prepNoteRes = prepareNote(api, ctx, nextNote, req.coinbaseTimelockBlocks, prepCache);
      if (!prepNoteRes.ok) {
        return prepNoteRes;
      }
      const candidateNotes = [...selectedNotes, prepNoteRes.value];
      const candidateRes = await buildPrefixWithSpendBuilders(api, ctx, candidateNotes, null);
      if (!candidateRes.ok) {
        lastError = candidateRes;
        if (candidateRes.code !== "insufficient_funds") {
          return candidateRes;
        }
        // Before finding the first valid build, accumulate inputs so multiple small notes can
        // combine to cover the minimum transaction fee.
        if (bestUnsignedArtifact === null) {
          selectedNotes.push(prepNoteRes.value);
        }
        continue;
      }

      // Account for per-input signed PkhSignatureEntry wire bytes so unsigned estimateSend
      // never picks a sendMax set that exceeds maxRawTxBytes once signed.
      const wireCheck = encodeRawTransactionProto(api, candidateRes.value.pbRawTx, req.txLimits);
      if (!wireCheck.ok) {
        if (wireCheck.code === "tx_too_large") {
          if (bestUnsignedArtifact === null) {
            break;
          }
          // Skip an individual large note (e.g. heavy noteData) and still consider smaller ones.
          continue;
        }
        return wireCheck;
      }
      if (wireCheck.value.length + candidateNotes.length * SIGNED_PKH_SIG_ENTRY_MAX_BYTES > maxRawTxBytes) {
        if (bestUnsignedArtifact === null) {
          break;
        }
        continue;
      }

      const net = candidateRes.value.plan.amountNicks;
      // Total tie-breaker: strictly greater net wins; exact ties keep smallest input set.
      // When an individual note (e.g. coinbase note with larger spend condition) does not improve
      // net output, skip only that note rather than stopping early before smaller simple notes.
      if (bestUnsignedArtifact === null || net > bestAmountNicks) {
        selectedNotes.push(prepNoteRes.value);
        bestAmountNicks = net;
        bestUnsignedArtifact = candidateRes.value;
      }
    }

    if (bestUnsignedArtifact === null) {
      return lastError;
    }

    if (signingKeyBytes === null) {
      return txOk(bestUnsignedArtifact);
    }

    return buildPrefixWithSpendBuilders(api, ctx, selectedNotes, signingKeyBytes);
  }

  // Normal & self-transfer: find smallest deterministic prefix `m` whose running total
  // covers `amountNicks + initialFee`, then grow `m += 1` strictly on `insufficient_funds`.
  const initialFeeHint = ctx.feeOverrideNicks ?? ctx.minEngineFeeNicks;
  const initialTarget = ctx.requestedAmountNicks + initialFeeHint;

  let startCount = 0;
  let runningSum = 0n;
  for (let i = 0; i < maxInputs; i += 1) {
    const note = ctx.sortedNotes[i];
    if (note === undefined) {
      break;
    }
    runningSum += note.assetsNicks;
    startCount = i + 1;
    if (runningSum >= initialTarget) {
      break;
    }
  }
  if (runningSum < initialTarget) {
    return txErr("insufficient_funds", "Available mature notes do not cover requested amount and minimum fee");
  }

  let lastErr: TxResult<VerifiedBuildArtifact> = txErr(
    "insufficient_funds",
    "Available mature notes do not cover requested amount and calculated fee"
  );

  for (let count = startCount; count <= maxInputs; count += 1) {
    const prepRes = preparePrefix(count);
    if (!prepRes.ok) {
      return prepRes;
    }

    const res = await buildPrefixWithSpendBuilders(api, ctx, prepRes.value, signingKeyBytes);
    if (res.ok) {
      return res;
    }
    lastErr = res;
    if (res.code !== "insufficient_funds") {
      return res;
    }
  }

  return lastErr;
}

/**
 * Estimate exact inputs, fee, minimum fee, and change for a send without accessing signing keys.
 */
export async function estimateSend(
  api: IrisWasmApi,
  req: SendDraftRequest
): Promise<TxResult<UnsignedSendPlan>> {
  const built = await selectAndBuild(api, req, null);
  if (!built.ok) {
    return built;
  }
  return txOk(built.value.plan);
}

/**
 * Build, sign, consensus-validate, and protobuf-serialize a Nockchain v1 transaction.
 */
export async function buildAndSignSend(
  api: IrisWasmApi,
  req: SendDraftRequest,
  privateKeyBytes: Uint8Array
): Promise<TxResult<SignedSendTransaction>> {
  const built = await selectAndBuild(api, req, privateKeyBytes);
  if (!built.ok) {
    return built;
  }

  const encoded = encodeRawTransactionProto(api, built.value.pbRawTx, req.txLimits);
  if (!encoded.ok) {
    return encoded;
  }

  return txOk(
    Object.freeze({
      ...built.value.plan,
      txId: built.value.rawTx.id,
      rawTxProtoBytes: encoded.value,
    })
  );
}
