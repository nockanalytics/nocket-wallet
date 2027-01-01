// Dedicated ES Module Web Worker card interpreter over `nocket-wasm` + `sync.js` + `opfs.js`.
//
// Zero consensus logic or fork-choice lives here: `worker.js` initializes WASM, molds external
// inputs, and interprets `SyncCard`s emitted by `sync.js`.

import initWasm, {
  encodeGetBlockDetailsRequest,
  encodeGetTransactionDetailsRequest,
  kernelLimitsJson,
  NocketFilterScanner,
  NocketWasm,
} from "./nocket_wasm.js";
import {
  composeFilterStatus,
  isValidWatchInput,
  moldScannerError,
  moldScannerStatus,
  parseFilterConfig,
  runPrivateFilterScan,
} from "./filters.js";
import { openFilterCacheStore, openNks1Store } from "./opfs.js";
import {
  moldCheckpointJson,
  moldKernelLimits,
  moldPackPlan,
  moldPokeOutcome,
  moldVerifiedTipJson,
  moldWasmCodeError,
  PackMoldError,
  parseCheckpointBytes,
  parseMirrorOrigin,
  parsePollConfig,
  runFetchHead,
  runFetchPack,
  toVaneError,
} from "./packs.js";
import { initSyncState, peekWorkerStatus, reduce } from "./sync.js";

const MAX_VERIFY_WORKERS = 4;

let initialized = false;
let wasmBytes = null;
let limits = null;
let store = null;
let kernel = null;
let syncState = null;
let pollConfig = null;
let pollTimer = null;
let shuttingDown = false;
let activeVerifyRun = null;
let pinnedCheckpointBytes = null;

// Opt-in private filter scanner state (initialized strictly when `msg.filters` is passed to `start`).
let filterConfig = null;
let filterStore = null;
let scanner = null;
let filterRestoredFromOpfs = false;
let filterStatus = null;
let activeFilterRun = null;

function abortActiveVerification() {
  if (activeVerifyRun !== null) {
    activeVerifyRun.aborted = true;
    if (typeof activeVerifyRun.onAbort === "function") {
      activeVerifyRun.onAbort();
    }
    activeVerifyRun = null;
  }
}

function abortActiveFilterScan() {
  if (activeFilterRun !== null) {
    activeFilterRun.aborted = true;
    try {
      activeFilterRun.controller.abort("aborted");
    } catch {
      // Best-effort abort.
    }
    activeFilterRun = null;
  }
}

function freeScanner() {
  if (scanner !== null) {
    try {
      scanner.free();
    } catch {
      // Best-effort cleanup.
    }
    scanner = null;
  }
}

function freshScanner() {
  freeScanner();
  scanner = new NocketFilterScanner();
}

function postWorkerStatus(baseStatus) {
  self.postMessage({
    kind: "status",
    status: Object.freeze({
      ...baseStatus,
      filterStatus,
    }),
  });
}

function emitFilterStatus(nextFilterStatus) {
  filterStatus = nextFilterStatus;
  if (!shuttingDown && syncState !== null) {
    postWorkerStatus(peekWorkerStatus(syncState));
  }
}

function buildFilterEdgeStatus(edgeFields) {
  if (scanner === null || limits === null) {
    return null;
  }
  return composeFilterStatus(moldScannerStatus(scanner.statusJson(), limits), edgeFields);
}

function stopPollTimer() {
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function startPollTimer() {
  stopPollTimer();
  if (pollConfig && pollConfig.kind === "interval") {
    pollTimer = setInterval(() => {
      enqueueWorkerTask(async () => {
        await dispatch({ type: "sync_requested", nowMs: Date.now() });
        await runFilterScanIfEligible();
      });
    }, pollConfig.ms);
  }
}

function freeKernel() {
  if (kernel !== null) {
    try {
      kernel.free();
    } catch {
      // Best-effort cleanup.
    }
    kernel = null;
  }
}

function peekCheckpoint() {
  if (kernel === null || limits === null) {
    return null;
  }
  return moldCheckpointJson(kernel.checkpointJson(), limits);
}

function freshKernel() {
  freeKernel();
  kernel =
    pinnedCheckpointBytes !== null
      ? NocketWasm.newWithCheckpoint(
          limits.defaultRequiredK,
          limits.defaultUpstreamCount,
          pinnedCheckpointBytes
        )
      : new NocketWasm(limits.defaultRequiredK, limits.defaultUpstreamCount);
}

async function ensureWasmInitialized() {
  if (initialized) {
    return;
  }
  const wasmUrl = new URL("./nocket_wasm_bg.wasm", import.meta.url);
  const wasmRes = await fetch(wasmUrl, {
    method: "GET",
    credentials: "same-origin",
    redirect: "manual",
  });
  if (wasmRes.type === "opaqueredirect" || !wasmRes.ok || wasmRes.status !== 200) {
    throw new PackMoldError(
      "wasm_init_failed",
      `failed to fetch nocket_wasm_bg.wasm (status=${wasmRes.status}, type=${wasmRes.type})`
    );
  }
  wasmBytes = new Uint8Array(await wasmRes.arrayBuffer());
  await initWasm({ module_or_path: wasmBytes });
  limits = moldKernelLimits(kernelLimitsJson());
  initialized = true;
}

function checkEntryOutcome(outcome, entry, requestId) {
  if (outcome.tag !== "verified") {
    return Object.freeze({ ...outcome, requestId });
  }
  if (
    !entry ||
    outcome.tip.height !== entry.height ||
    outcome.tip.blockId !== entry.blockId ||
    outcome.tip.parent !== entry.parent
  ) {
    return Object.freeze({
      tag: "rejected",
      requestId,
      error: Object.freeze({ kind: "kernel_verify", code: "block_id_mismatch" }),
    });
  }
  return null;
}

function buildBlockSnapshot(entries, states) {
  return Object.freeze(
    entries.map((e, i) =>
      Object.freeze({
        height: e.height,
        blockId: e.blockId,
        powKind: e.powKind,
        state: states[i],
      })
    )
  );
}

async function verifyHelpersSequential(
  plan,
  planManifest,
  helperIndices,
  requestId,
  verifyTotal,
  run,
  states,
  onProgress
) {
  let completed = 0;
  for (const idx of helperIndices) {
    if (run.aborted || shuttingDown) {
      return { kind: "aborted" };
    }
    states[idx] = "proving";
    onProgress(completed, verifyTotal, buildBlockSnapshot(planManifest.entries, states));
    const packBytes = plan.entryPack(idx);
    let verifier = null;
    let rawOutcome;
    try {
      verifier = new NocketWasm(limits.defaultRequiredK, limits.defaultUpstreamCount);
      rawOutcome = verifier.pokeProofPack(1, packBytes);
    } finally {
      if (verifier !== null) {
        try {
          verifier.free();
        } catch {
          // Best-effort cleanup.
        }
      }
    }
    if (run.aborted || shuttingDown) {
      return { kind: "aborted" };
    }
    const outcome = moldPokeOutcome(rawOutcome, limits);
    const failure = checkEntryOutcome(outcome, planManifest.entries[idx], requestId);
    if (failure !== null) {
      states[idx] = "rejected";
      onProgress(completed, verifyTotal, buildBlockSnapshot(planManifest.entries, states));
      return { kind: "failed", outcome: failure };
    }
    states[idx] = "verified";
    completed += 1;
    onProgress(completed, verifyTotal, buildBlockSnapshot(planManifest.entries, states));
  }
  return { kind: "ok" };
}

function verifyHelpersWithPool(
  plan,
  planManifest,
  helperIndices,
  requestId,
  verifyTotal,
  run,
  states,
  onProgress
) {
  if (typeof Worker !== "function") {
    return verifyHelpersSequential(
      plan,
      planManifest,
      helperIndices,
      requestId,
      verifyTotal,
      run,
      states,
      onProgress
    );
  }
  const hw =
    typeof globalThis.navigator?.hardwareConcurrency === "number" &&
    globalThis.navigator.hardwareConcurrency >= 1
      ? globalThis.navigator.hardwareConcurrency
      : 2;
  const poolSize = Math.min(helperIndices.length, Math.min(hw, MAX_VERIFY_WORKERS));
  const helperUrl = new URL("./verify_worker.js", import.meta.url);

  return new Promise((resolve, reject) => {
    const workers = [];
    const remaining = new Set(helperIndices);
    const assignedByWorker = new Map();
    let nextJobPos = 0;
    let completed = 0;
    let settled = false;

    function terminateAll() {
      for (const w of workers) {
        try {
          w.terminate();
        } catch {
          // Best-effort helper shutdown.
        }
      }
      workers.length = 0;
      assignedByWorker.clear();
    }

    function finishOk() {
      if (settled) return;
      settled = true;
      terminateAll();
      resolve({ kind: "ok" });
    }

    function finishAborted() {
      if (settled) return;
      settled = true;
      terminateAll();
      resolve({ kind: "aborted" });
    }

    function finishFailed(outcome) {
      if (settled) return;
      settled = true;
      terminateAll();
      resolve({ kind: "failed", outcome });
    }

    function finishError(err) {
      if (settled) return;
      settled = true;
      terminateAll();
      reject(err);
    }

    run.onAbort = finishAborted;

    function assignNext(w) {
      if (settled || run.aborted || shuttingDown) {
        finishAborted();
        return;
      }
      if (nextJobPos >= helperIndices.length) {
        assignedByWorker.delete(w);
        return;
      }
      const idx = helperIndices[nextJobPos];
      nextJobPos += 1;
      let packBytes;
      try {
        packBytes = plan.entryPack(idx);
      } catch (err) {
        finishError(err);
        return;
      }
      assignedByWorker.set(w, idx);
      states[idx] = "proving";
      onProgress(completed, verifyTotal, buildBlockSnapshot(planManifest.entries, states));
      const transfer =
        packBytes.byteOffset === 0 && packBytes.byteLength === packBytes.buffer.byteLength
          ? [packBytes.buffer]
          : [];
      w.postMessage({ type: "verify", index: idx, packBytes }, transfer);
    }

    try {
      for (let i = 0; i < poolSize; i += 1) {
        const w = new Worker(helperUrl, { type: "module" });
        workers.push(w);
        w.addEventListener("message", (event) => {
          if (settled) return;
          const msg = event.data;
          if (!msg || typeof msg !== "object") return;
          if (msg.type === "ready") {
            assignNext(w);
            return;
          }
          if (msg.type === "init_error" || msg.type === "verify_error") {
            finishError(
              new PackMoldError("wasm_init_failed", msg.detail || "helper verification worker failed")
            );
            return;
          }
          if (msg.type === "result") {
            const expectedIdx = assignedByWorker.get(w);
            if (expectedIdx === undefined || msg.index !== expectedIdx || !remaining.delete(msg.index)) {
              finishError(
                new PackMoldError(
                  "wasm_init_failed",
                  `helper worker returned unexpected entry index ${String(msg.index)}`
                )
              );
              return;
            }
            assignedByWorker.delete(w);
            let outcome;
            try {
              outcome = moldPokeOutcome(msg.rawOutcome, limits);
            } catch (err) {
              finishError(err);
              return;
            }
            const failure = checkEntryOutcome(outcome, planManifest.entries[msg.index], requestId);
            if (failure !== null) {
              states[msg.index] = "rejected";
              onProgress(completed, verifyTotal, buildBlockSnapshot(planManifest.entries, states));
              finishFailed(failure);
              return;
            }
            states[msg.index] = "verified";
            completed += 1;
            onProgress(completed, verifyTotal, buildBlockSnapshot(planManifest.entries, states));
            if (remaining.size === 0) {
              finishOk();
              return;
            }
            assignNext(w);
          }
        });
        w.addEventListener("error", (err) => {
          finishError(
            new PackMoldError("wasm_init_failed", err?.message || "helper verification worker crashed")
          );
        });
        w.addEventListener("messageerror", () => {
          finishError(
            new PackMoldError("wasm_init_failed", "helper verification worker message deserialization failed")
          );
        });
        w.postMessage({
          type: "init",
          wasmBytes,
          requiredK: limits.defaultRequiredK,
          upstreamCount: limits.defaultUpstreamCount,
        });
      }
    } catch (err) {
      finishError(err);
    }
  });
}

function commitTipEntry(tipPack, tipEntry, requestId, firstHeight, useCandidateKernel) {
  if (pinnedCheckpointBytes !== null) {
    throw new PackMoldError(
      "invalid_checkpoint",
      "commitTipEntry is forbidden when a checkpoint is pinned"
    );
  }
  if (!useCandidateKernel) {
    const rawOutcome = kernel.pokeProofPack(requestId, tipPack);
    const outcome = moldPokeOutcome(rawOutcome, limits);
    const failure = checkEntryOutcome(outcome, tipEntry, requestId);
    if (failure !== null) {
      if (outcome.tag === "verified") {
        freeKernel();
      }
      return failure;
    }
    return Object.freeze({ ...outcome, firstHeight });
  }

  // Incremental multi-block catch-up: verify the final tip on a fresh candidate kernel so an
  // invalid tip never corrupts the existing verified kernel state.
  let candidateKernel = null;
  try {
    candidateKernel = new NocketWasm(limits.defaultRequiredK, limits.defaultUpstreamCount);
    const rawOutcome = candidateKernel.pokeProofPack(requestId, tipPack);
    const outcome = moldPokeOutcome(rawOutcome, limits);
    const failure = checkEntryOutcome(outcome, tipEntry, requestId);
    if (failure !== null) {
      return failure;
    }
    freeKernel();
    kernel = candidateKernel;
    candidateKernel = null;
    return Object.freeze({ ...outcome, firstHeight });
  } finally {
    if (candidateKernel !== null) {
      try {
        candidateKernel.free();
      } catch {
        // Best-effort cleanup.
      }
    }
  }
}

async function commitTipWithProgress(
  plan,
  planManifest,
  states,
  tipIdx,
  completedBeforeTip,
  verifyTotal,
  incremental,
  requestId,
  run
) {
  states[tipIdx] = "proving";
  await dispatch({
    type: "verify_progress",
    requestId,
    completed: completedBeforeTip,
    total: verifyTotal,
    blocks: buildBlockSnapshot(planManifest.entries, states),
  });
  if (run.aborted || shuttingDown) {
    return null;
  }
  const tipRes = commitTipEntry(
    plan.entryPack(tipIdx),
    planManifest.entries[tipIdx],
    requestId,
    planManifest.firstHeight,
    incremental
  );
  if (tipRes.tag !== "verified") {
    states[tipIdx] = "rejected";
    await dispatch({
      type: "verify_progress",
      requestId,
      completed: completedBeforeTip,
      total: verifyTotal,
      blocks: buildBlockSnapshot(planManifest.entries, states),
    });
  }
  return tipRes;
}

async function verifyPackWithPlan(requestId, bytes, run) {
  let plan;
  try {
    plan = kernel.planPack(requestId, bytes);
  } catch (err) {
    if (typeof err === "string") {
      return moldPokeOutcome(err, limits);
    }
    throw err;
  }

  try {
    const planManifest = moldPackPlan(plan.manifestJson(), limits);
    const entryCount = planManifest.entries.length;
    const verifyFrom = planManifest.verifyFromIndex;
    const verifyTotal = entryCount - verifyFrom;
    const tipIdx = entryCount - 1;

    if (pinnedCheckpointBytes !== null) {
      const activeCheckpoint = peekCheckpoint();
      const firstIncludedIdx =
        activeCheckpoint !== null
          ? planManifest.entries.findIndex((entry) => entry.height >= activeCheckpoint.height)
          : 0;
      if (firstIncludedIdx < 0) {
        return Object.freeze({
          tag: "event_rejected",
          requestId,
          error: Object.freeze({
            kind: "kernel_event_rejected",
            code: "checkpoint_conflict",
            isTamper: limits.tamperReducerErrorCodes.has("checkpoint_conflict"),
          }),
        });
      }
      const displayEntries =
        firstIncludedIdx > 0 ? planManifest.entries.slice(firstIncludedIdx) : planManifest.entries;
      const displayVerifyFrom = Math.max(0, verifyFrom - firstIncludedIdx);
      const states = displayEntries.map((_, i) => (i < displayVerifyFrom ? "verified" : "proving"));
      await dispatch({
        type: "verify_progress",
        requestId,
        completed: 0,
        total: verifyTotal,
        blocks: buildBlockSnapshot(displayEntries, states),
      });
      if (run.aborted || shuttingDown) {
        return null;
      }
      const packBytes = verifyFrom > 0 ? plan.unverifiedSuffixPack() : bytes;
      const outcome = moldPokeOutcome(kernel.pokeProofPack(requestId, packBytes), limits);
      if (outcome.tag !== "verified") {
        for (let i = displayVerifyFrom; i < displayEntries.length; i += 1) {
          states[i] = "rejected";
        }
        await dispatch({
          type: "verify_progress",
          requestId,
          completed: 0,
          total: verifyTotal,
          blocks: buildBlockSnapshot(displayEntries, states),
        });
        return outcome;
      }
      return verifyFrom > 0
        ? Object.freeze({ ...outcome, firstHeight: planManifest.firstHeight })
        : outcome;
    }

    const states = planManifest.entries.map((_, i) => (i < verifyFrom ? "verified" : "queued"));
    const emitProgress = (completed, total, blocks) => {
      dispatch({ type: "verify_progress", requestId, completed, total, blocks }).catch(() => {
        // Best-effort progress notification; verification outcome still drives final state.
      });
    };

    if (verifyTotal === 1) {
      return await commitTipWithProgress(
        plan,
        planManifest,
        states,
        tipIdx,
        0,
        1,
        false,
        requestId,
        run
      );
    }

    await dispatch({
      type: "verify_progress",
      requestId,
      completed: 0,
      total: verifyTotal,
      blocks: buildBlockSnapshot(planManifest.entries, states),
    });
    if (run.aborted || shuttingDown) {
      return null;
    }

    const helperIndices = [];
    for (let idx = verifyFrom; idx < tipIdx; idx += 1) {
      helperIndices.push(idx);
    }
    const helperRes = await verifyHelpersWithPool(
      plan,
      planManifest,
      helperIndices,
      requestId,
      verifyTotal,
      run,
      states,
      emitProgress
    );
    if (helperRes.kind === "aborted" || run.aborted || shuttingDown) {
      return null;
    }
    if (helperRes.kind === "failed") {
      return helperRes.outcome;
    }

    return await commitTipWithProgress(
      plan,
      planManifest,
      states,
      tipIdx,
      verifyTotal - 1,
      verifyTotal,
      kernel.verifiedHeaderCount() > 0,
      requestId,
      run
    );
  } finally {
    try {
      plan.free();
    } catch {
      // Best-effort WASM cleanup.
    }
  }
}

async function dispatch(event) {
  if (shuttingDown || syncState === null) {
    return;
  }
  const { state, cards } = reduce(syncState, event);
  syncState = state;
  for (const card of cards) {
    if (shuttingDown) {
      return;
    }
    await interpretCard(card);
  }
}

async function interpretCard(card) {
  switch (card.type) {
    case "emit_status": {
      postWorkerStatus(card.status);
      return;
    }
    case "stop_polling": {
      stopPollTimer();
      return;
    }
    case "start_polling": {
      startPollTimer();
      return;
    }
    case "invalidate_kernel": {
      freeKernel();
      return;
    }
    case "reset_kernel_and_opfs": {
      if (store !== null) {
        try {
          await store.clear();
        } catch {
          // Best-effort OPFS clear on explicit reset.
        }
      }
      freshKernel();
      if (filterStore !== null) {
        try {
          await filterStore.clear();
        } catch {
          // Best-effort OPFS filter cache clear on explicit reset.
        }
        freshScanner();
        filterRestoredFromOpfs = false;
        filterStatus = buildFilterEdgeStatus({
          state: "idle",
          storage: filterStore.mode,
          cachedEpochs: 0,
          downloadedEpochs: 0,
          restoredFromOpfs: false,
          error: null,
        });
      }
      return;
    }
    case "save_nks1": {
      if (kernel !== null && store !== null) {
        let saved;
        try {
          saved = kernel.saveNks1();
        } catch (err) {
          const molded = moldWasmCodeError(err, limits, "opfs_too_large");
          if (molded.code === limits.anchorTooLargeSaveCode) {
            return;
          }
          throw err;
        }
        await store.save(saved);
      }
      return;
    }
    case "fetch_head": {
      try {
        const manifest = await runFetchHead(fetch, syncState.mirrorOrigin, limits);
        await dispatch({ type: "head_fetched", manifest, nowMs: Date.now() });
      } catch (err) {
        await dispatch({
          type: "head_failed",
          error: toVaneError(err, "network_error"),
          nowMs: Date.now(),
        });
      }
      return;
    }
    case "fetch_pack": {
      try {
        const bytes = await runFetchPack(fetch, syncState.mirrorOrigin, card, limits);
        await dispatch({ type: "pack_fetched", kind: card.kind, bytes });
      } catch (err) {
        await dispatch({
          type: "pack_failed",
          error: toVaneError(err, "network_error"),
          nowMs: Date.now(),
        });
      }
      return;
    }
    case "poke_pack": {
      if (kernel === null) {
        return;
      }
      const run = { aborted: false, onAbort: null };
      activeVerifyRun = run;
      const t0 = performance.now();
      let outcome;
      try {
        outcome = await verifyPackWithPlan(card.requestId, card.bytes, run);
      } catch (err) {
        if (!run.aborted && !shuttingDown) {
          await dispatch({
            type: "pack_failed",
            error: toVaneError(err, "wasm_init_failed"),
            nowMs: Date.now(),
          });
        }
        return;
      } finally {
        if (activeVerifyRun === run) {
          activeVerifyRun = null;
        }
      }
      if (outcome === null || run.aborted || shuttingDown) {
        return;
      }
      const verifyMs = performance.now() - t0;
      await dispatch({
        type: "poke_completed",
        outcome,
        verifyMs,
        nowMs: Date.now(),
      });
      return;
    }
    default:
      return;
  }
}

async function runFilterScanIfEligible({ explicit = false } = {}) {
  if (shuttingDown || syncState === null || scanner === null || filterStore === null || filterConfig === null) {
    return;
  }
  if (syncState.state === "tamper_detected") {
    if (explicit) {
      emitFilterStatus(
        buildFilterEdgeStatus({
          state: "error",
          storage: filterStore.mode,
          cachedEpochs: filterStatus ? filterStatus.cachedEpochs : 0,
          downloadedEpochs: filterStatus ? filterStatus.downloadedEpochs : 0,
          restoredFromOpfs: filterRestoredFromOpfs,
          error: Object.freeze({
            kind: "vane",
            code: "tamper_detected",
            detail: "filter scanning refused while verifier is in tamper_detected state",
          }),
        })
      );
    }
    return;
  }
  if (syncState.state === "paused") {
    return;
  }

  const kernelSnap = moldScannerStatus(scanner.statusJson(), limits);
  if (kernelSnap.watchlist.length === 0) {
    emitFilterStatus(
      composeFilterStatus(kernelSnap, {
        state: "idle",
        storage: filterStore.mode,
        cachedEpochs: 0,
        downloadedEpochs: 0,
        restoredFromOpfs: filterRestoredFromOpfs,
        error: null,
      })
    );
    return;
  }

  abortActiveFilterScan();
  const run = { aborted: false, controller: new AbortController() };
  activeFilterRun = run;

  emitFilterStatus(
    composeFilterStatus(kernelSnap, {
      state: "scanning",
      storage: filterStore.mode,
      cachedEpochs: 0,
      downloadedEpochs: 0,
      restoredFromOpfs: filterRestoredFromOpfs,
      error: null,
    })
  );

  try {
    const finalStatus = await runPrivateFilterScan({
      scanner,
      getVerifier: () => (kernel !== null ? kernel : undefined),
      encodeBlockReq: encodeGetBlockDetailsRequest,
      encodeTxReq: encodeGetTransactionDetailsRequest,
      filterConfig,
      limits,
      fetchImpl: fetch,
      opfsCache: filterStore,
      storage: filterStore.mode,
      restoredFromOpfs: filterRestoredFromOpfs,
      signal: run.controller.signal,
      onProgress(progressStatus) {
        if (!run.aborted && !shuttingDown) {
          emitFilterStatus(progressStatus);
        }
      },
    });
    if (!run.aborted && !shuttingDown) {
      emitFilterStatus(finalStatus);
    }
  } catch (err) {
    if (run.aborted || shuttingDown || (err instanceof PackMoldError && err.code === "aborted")) {
      return;
    }
    emitFilterStatus(
      buildFilterEdgeStatus({
        state: "error",
        storage: filterStore.mode,
        cachedEpochs: filterStatus ? filterStatus.cachedEpochs : 0,
        downloadedEpochs: filterStatus ? filterStatus.downloadedEpochs : 0,
        restoredFromOpfs: filterRestoredFromOpfs,
        error: moldScannerError(err, limits),
      })
    );
  } finally {
    if (activeFilterRun === run) {
      activeFilterRun = null;
    }
  }
}

function validateWatchEntryInput(raw) {
  if (!isValidWatchInput(raw)) {
    throw new PackMoldError("invalid_watchlist_entry", "watchlist entry must be a trimmed non-empty string");
  }
  return raw;
}

async function handleFilterWatchlistCommand(msg) {
  if (shuttingDown || scanner === null || filterStore === null || filterConfig === null) {
    return;
  }
  try {
    if (msg.type === "filter_add_watch") {
      const entry = validateWatchEntryInput(msg.firstName);
      scanner.addWatchFirstName(entry);
    } else if (msg.type === "filter_remove_watch") {
      const entry = validateWatchEntryInput(msg.firstName);
      scanner.removeWatchFirstName(entry);
    } else if (msg.type === "filter_set_watchlist") {
      if (!Array.isArray(msg.firstNames)) {
        throw new PackMoldError("invalid_watchlist_entry", "watchlist must be an array");
      }
      if (msg.firstNames.length > limits.maxWatchlistLen) {
        throw new PackMoldError("watchlist_too_large", "watchlist exceeds maxWatchlistLen");
      }
      const cleaned = msg.firstNames.map((entry) => validateWatchEntryInput(entry));
      scanner.setWatchlist(cleaned);
    } else {
      return;
    }

    const kernelSnap = moldScannerStatus(scanner.statusJson(), limits);
    await filterStore.saveWatchlist(kernelSnap.watchlist);
    emitFilterStatus(
      composeFilterStatus(kernelSnap, {
        state: "idle",
        storage: filterStore.mode,
        cachedEpochs: 0,
        downloadedEpochs: 0,
        restoredFromOpfs: filterRestoredFromOpfs,
        error: null,
      })
    );
    if (kernelSnap.watchlist.length > 0) {
      await runFilterScanIfEligible();
    }
  } catch (err) {
    emitFilterStatus(
      buildFilterEdgeStatus({
        state: "error",
        storage: filterStore.mode,
        cachedEpochs: filterStatus ? filterStatus.cachedEpochs : 0,
        downloadedEpochs: filterStatus ? filterStatus.downloadedEpochs : 0,
        restoredFromOpfs: filterRestoredFromOpfs,
        error: moldScannerError(err, limits),
      })
    );
  }
}

function postBootError(mirrorOrigin, error) {
  pinnedCheckpointBytes = null;
  syncState = null;
  postWorkerStatus(
    Object.freeze({
      state: "error",
      storage: "memory",
      mirrorOrigin,
      checkpoint: null,
      tip: null,
      progress: null,
      blocks: null,
      lastVerifyMs: null,
      lastCheckedAtMs: Date.now(),
      restoredFromOpfs: false,
      error,
    })
  );
}

async function handleStart(msg) {
  let mirrorOrigin;
  let poll;
  let rawCheckpoint = null;
  const hasFilters = msg.filters !== undefined && msg.filters !== null;
  const hasCheckpoint = msg.checkpoint !== undefined && msg.checkpoint !== null;
  try {
    mirrorOrigin = parseMirrorOrigin(msg.mirrorOrigin);
    poll = parsePollConfig(msg.poll);
    if (hasCheckpoint) {
      rawCheckpoint = parseCheckpointBytes(msg.checkpoint);
    }
    if (hasFilters) {
      parseFilterConfig(msg.filters, mirrorOrigin, null);
    }
  } catch (err) {
    postBootError(
      typeof msg.mirrorOrigin === "string" ? msg.mirrorOrigin : "",
      toVaneError(err, hasCheckpoint ? "invalid_checkpoint" : "invalid_mirror_origin")
    );
    return;
  }

  pollConfig = poll;
  pinnedCheckpointBytes = rawCheckpoint;
  syncState = initSyncState(mirrorOrigin);
  filterConfig = null;
  filterStore = null;
  freeScanner();
  filterRestoredFromOpfs = false;
  filterStatus = null;

  postWorkerStatus(
    Object.freeze({
      ...peekWorkerStatus(syncState),
      state: "syncing",
    })
  );

  try {
    await ensureWasmInitialized();
  } catch (err) {
    postBootError(mirrorOrigin, toVaneError(err, "wasm_init_failed"));
    return;
  }

  let checkpointIdForStore = null;
  if (pinnedCheckpointBytes !== null) {
    try {
      freshKernel();
      const probed = peekCheckpoint();
      if (probed === null) {
        throw new PackMoldError("invalid_checkpoint", "pinned kernel returned null checkpoint");
      }
      checkpointIdForStore = probed.checkpointId;
    } catch (err) {
      freeKernel();
      postBootError(mirrorOrigin, moldWasmCodeError(err, limits, "invalid_checkpoint"));
      return;
    }
  }

  store = await openNks1Store(limits, undefined, checkpointIdForStore);

  // Restore opaque NKS1 bytes via cryptographic re-verification inside `nocket-wasm` (`TC-09`).
  let restoredTip = null;
  let restoredFromOpfs = false;
  try {
    const savedBytes = await store.load();
    if (savedBytes !== null) {
      freeKernel();
      if (pinnedCheckpointBytes !== null) {
        kernel = NocketWasm.loadNks1WithCheckpoint(savedBytes, pinnedCheckpointBytes);
      } else {
        kernel = NocketWasm.loadNks1(savedBytes);
        if (kernel.checkpointJson() !== undefined && kernel.checkpointJson() !== null) {
          throw new PackMoldError(
            "invalid_checkpoint",
            "unpinned store unexpectedly contained a checkpoint-pinned NKS1 state"
          );
        }
      }
      restoredTip = moldVerifiedTipJson(kernel.verifiedTipJson(), limits);
      restoredFromOpfs = restoredTip !== null;
    } else if (kernel === null) {
      freshKernel();
    }
  } catch {
    // Corrupt, oversized, downgraded, or tampered OPFS blob -> clear and start fresh.
    try {
      await store.clear();
    } catch {
      // Best-effort clear.
    }
    freshKernel();
  }

  const activeCheckpoint = peekCheckpoint();

  // Opt-in private filter scanner initialization (single deterministic watchlist boot path).
  let filterBootError = null;
  if (hasFilters) {
    filterStore = await openFilterCacheStore(limits);
    freshScanner();
    try {
      filterConfig = parseFilterConfig(msg.filters, mirrorOrigin, limits);
      const persisted = await filterStore.loadWatchlist();
      if (persisted !== null) {
        scanner.setWatchlist(persisted);
        filterRestoredFromOpfs = true;
      } else if (filterConfig.watchlist !== undefined) {
        scanner.setWatchlist([...filterConfig.watchlist]);
        const bootSnap = moldScannerStatus(scanner.statusJson(), limits);
        await filterStore.saveWatchlist(bootSnap.watchlist);
      }
    } catch (err) {
      filterBootError = moldScannerError(err, limits);
    }
    filterStatus = buildFilterEdgeStatus({
      state: filterBootError !== null ? "error" : "idle",
      storage: filterStore.mode,
      cachedEpochs: 0,
      downloadedEpochs: 0,
      restoredFromOpfs: filterRestoredFromOpfs,
      error: filterBootError,
    });
  }

  await dispatch({
    type: "boot_loaded",
    checkpoint: activeCheckpoint,
    tip: restoredTip,
    restoredFromOpfs,
    storage: store.mode,
  });

  startPollTimer();
  await dispatch({ type: "sync_requested", nowMs: Date.now() });
  if (hasFilters && filterBootError === null) {
    await runFilterScanIfEligible();
  }
}

let queue = Promise.resolve();

function enqueueWorkerTask(task) {
  queue = queue
    .then(async () => {
      if (shuttingDown) {
        return;
      }
      await task();
    })
    .catch((err) => {
      if (!shuttingDown && syncState !== null) {
        postWorkerStatus(
          Object.freeze({
            ...peekWorkerStatus(syncState),
            state: "error",
            lastCheckedAtMs: Date.now(),
            error: toVaneError(err, "network_error"),
          })
        );
      }
    });
}

self.addEventListener("message", (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") {
    return;
  }
  if (msg.type === "pause" || msg.type === "reset" || msg.type === "shutdown") {
    abortActiveVerification();
    abortActiveFilterScan();
  } else if (
    msg.type === "filter_add_watch" ||
    msg.type === "filter_remove_watch" ||
    msg.type === "filter_set_watchlist"
  ) {
    abortActiveFilterScan();
  }
  enqueueWorkerTask(async () => {
    switch (msg.type) {
      case "start":
        await handleStart(msg);
        break;
      case "sync_now":
        await dispatch({ type: "sync_requested", nowMs: Date.now() });
        await runFilterScanIfEligible();
        break;
      case "pause":
        await dispatch({ type: "pause" });
        break;
      case "resume":
        await dispatch({ type: "resume", nowMs: Date.now() });
        await runFilterScanIfEligible();
        break;
      case "reset":
        await dispatch({ type: "reset" });
        break;
      case "filter_add_watch":
      case "filter_remove_watch":
      case "filter_set_watchlist":
        await handleFilterWatchlistCommand(msg);
        break;
      case "filter_scan_now":
        await runFilterScanIfEligible({ explicit: true });
        break;
      case "shutdown":
        shuttingDown = true;
        stopPollTimer();
        abortActiveFilterScan();
        freeScanner();
        freeKernel();
        pinnedCheckpointBytes = null;
        self.close();
        break;
      default:
        break;
    }
  });
});
