// Pure, zero-I/O sync state reducer `(SyncState, SyncEvent) -> { state, cards }` (`TC-01`, `TC-13`).
//
// Zero consensus fork-choice in JS: `nocket-core` is the sole cryptographic verifier and
// continuity judge. Disconnected rolling-tail gaps fail closed (`disconnected_gap`) until
// an explicit `reset` command (`SEC-01`).

import { assertVerifiedMatchesManifest, toVaneError } from "./packs.js";

const MAX_U32 = 0xffff_ffff;
const MAX_DISPLAY_BLOCKS = 20;
const VALID_BLOCK_STATES = new Set(["queued", "proving", "verified", "rejected"]);

function verifiedBlocksForTip(tip) {
  if (tip === null) {
    return null;
  }
  return Object.freeze([
    Object.freeze({
      height: tip.height,
      blockId: tip.blockId,
      powKind: tip.powKind,
      state: "verified",
    }),
  ]);
}

function retainVerifiedBlocks(prevBlocks, tip) {
  if (tip === null) {
    return null;
  }
  if (prevBlocks !== null && prevBlocks.length > 0) {
    const verified = prevBlocks.filter((b) => b.state === "verified");
    if (
      verified.length > 0 &&
      verified[verified.length - 1].height === tip.height &&
      verified[verified.length - 1].blockId === tip.blockId
    ) {
      return Object.freeze(verified);
    }
  }
  return verifiedBlocksForTip(tip);
}

function mergeProgressBlocks(prevBlocks, incoming) {
  const frozenIncoming = incoming.map((b) => Object.freeze({ ...b }));
  if (prevBlocks === null || prevBlocks.length === 0) {
    return Object.freeze(frozenIncoming);
  }
  const byHeight = new Map();
  for (const b of prevBlocks) {
    if (b.state === "verified") {
      byHeight.set(b.height, b);
    }
  }
  for (const b of frozenIncoming) {
    byHeight.set(b.height, b);
  }
  const merged = [...byHeight.values()].sort((a, b) =>
    a.height < b.height ? -1 : a.height > b.height ? 1 : 0
  );
  // Keep only a single strictly contiguous tail window ending at the newest entry.
  let start = merged.length - 1;
  while (start > 0 && merged[start - 1].height + 1n === merged[start].height) {
    start -= 1;
  }
  const contiguous = merged.slice(start);
  const tail =
    contiguous.length > MAX_DISPLAY_BLOCKS
      ? contiguous.slice(contiguous.length - MAX_DISPLAY_BLOCKS)
      : contiguous;
  return Object.freeze(tail);
}

function isValidBlocksArray(blocks) {
  if (!Array.isArray(blocks) || blocks.length === 0) {
    return false;
  }
  for (const item of blocks) {
    if (
      !item ||
      typeof item !== "object" ||
      typeof item.height !== "bigint" ||
      item.height < 0n ||
      typeof item.blockId !== "string" ||
      item.blockId.length === 0 ||
      (item.powKind !== "aipow" && item.powKind !== "zkpow") ||
      !VALID_BLOCK_STATES.has(item.state)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Construct initial frozen `SyncState` for a validated `mirrorOrigin`.
 * @param {string} mirrorOrigin
 */
export function initSyncState(mirrorOrigin) {
  return Object.freeze({
    state: "idle",
    storage: "memory",
    mirrorOrigin,
    checkpoint: null,
    tip: null,
    progress: null,
    blocks: null,
    lastVerifyMs: null,
    lastCheckedAtMs: null,
    restoredFromOpfs: false,
    error: null,
    pending: null,
    nextRequestId: 1,
  });
}

/**
 * Peek public `WorkerStatus` from `SyncState` (strips `pending`, `nextRequestId`, and omits
 * tab-level `role`, which is composed strictly in `client.js`).
 */
export function peekWorkerStatus(syncState) {
  return Object.freeze({
    state: syncState.state,
    storage: syncState.storage,
    mirrorOrigin: syncState.mirrorOrigin,
    checkpoint: syncState.checkpoint,
    tip: syncState.tip,
    progress: syncState.progress,
    blocks: syncState.blocks,
    lastVerifyMs: syncState.lastVerifyMs,
    lastCheckedAtMs: syncState.lastCheckedAtMs,
    restoredFromOpfs: syncState.restoredFromOpfs,
    error: syncState.error,
  });
}

function nextReqId(current) {
  return current >= MAX_U32 ? 1 : current + 1;
}

function withStatus(state, patch) {
  return Object.freeze({ ...state, ...patch });
}

function emitCard(state) {
  return Object.freeze({ type: "emit_status", status: peekWorkerStatus(state) });
}

/**
 * Pure atomic reducer `(SyncState, SyncEvent) -> { state: SyncState, cards: SyncCard[] }`.
 */
export function reduce(state, event) {
  switch (event.type) {
    case "boot_loaded": {
      const next = withStatus(state, {
        state: event.tip !== null ? "verified" : "idle",
        storage: event.storage,
        checkpoint: event.checkpoint ?? null,
        tip: event.tip,
        progress: null,
        blocks: verifiedBlocksForTip(event.tip),
        restoredFromOpfs: event.restoredFromOpfs,
        error: null,
        pending: null,
      });
      return { state: next, cards: [emitCard(next)] };
    }

    case "sync_requested": {
      if (state.state === "tamper_detected" || state.state === "paused" || state.state === "syncing") {
        return { state, cards: [] };
      }
      const next = withStatus(state, {
        state: "syncing",
        progress: null,
        error: null,
        pending: null,
      });
      return { state: next, cards: [emitCard(next), Object.freeze({ type: "fetch_head" })] };
    }

    case "head_failed": {
      if (state.state !== "syncing") {
        return { state, cards: [] };
      }
      const next = withStatus(state, {
        state: "error",
        progress: null,
        blocks: retainVerifiedBlocks(state.blocks, state.tip),
        lastCheckedAtMs: event.nowMs,
        error: event.error,
        pending: null,
      });
      return { state: next, cards: [emitCard(next)] };
    }

    case "head_fetched": {
      if (state.state !== "syncing") {
        return { state, cards: [] };
      }
      const { manifest, nowMs } = event;
      const tip = state.tip;

      // 1. Already at exact verified tip -> zero pack fetch.
      if (
        tip !== null &&
        manifest.tail.lastHeight === tip.height &&
        manifest.tail.tipBlockId === tip.blockId
      ) {
        const next = withStatus(state, {
          state: "verified",
          lastCheckedAtMs: nowMs,
          error: null,
          pending: null,
        });
        return { state: next, cards: [emitCard(next)] };
      }

      // 2. Mirror height regression -> fail closed (`stale_mirror`), keep verified tip.
      if (tip !== null && manifest.tail.lastHeight < tip.height) {
        const next = withStatus(state, {
          state: "error",
          lastCheckedAtMs: nowMs,
          error: Object.freeze({
            kind: "vane",
            code: "stale_mirror",
            detail: `mirror tip ${manifest.tail.lastHeight} is behind verified tip ${tip.height}`,
          }),
          pending: null,
        });
        return { state: next, cards: [emitCard(next)] };
      }

      // 3. Disconnected rolling-tail gap -> fail closed (`SEC-01`), zero pack fetch.
      if (tip !== null && manifest.tail.firstHeight > tip.height + 1n) {
        const next = withStatus(state, {
          state: "error",
          lastCheckedAtMs: nowMs,
          error: Object.freeze({
            kind: "vane",
            code: "disconnected_gap",
            detail: `mirror tail starts at ${manifest.tail.firstHeight}, beyond verified tip ${tip.height} + 1; explicit reset required`,
          }),
          pending: null,
        });
        return { state: next, cards: [emitCard(next)] };
      }

      // 4. Incremental next single block OR same-height differing block_id (defer to nocket-core).
      if (
        tip !== null &&
        (manifest.tail.lastHeight === tip.height + 1n || manifest.tail.lastHeight === tip.height)
      ) {
        const pending = Object.freeze({ manifest, kind: "latest_block", requestId: null });
        const next = withStatus(state, { pending });
        return {
          state: next,
          cards: [
            Object.freeze({
              type: "fetch_pack",
              kind: "latest_block",
              path: manifest.latestBlock.path,
              expectedByteLen: manifest.latestBlock.byteLen,
              expectedSha256: manifest.latestBlock.sha256,
            }),
          ],
        };
      }

      // 4b. Cold start with a pinned checkpoint: enforce checkpoint-relative staleness/gap/extension.
      if (tip === null && state.checkpoint !== null) {
        const cp = state.checkpoint;
        if (manifest.tail.lastHeight < cp.height) {
          const next = withStatus(state, {
            state: "error",
            lastCheckedAtMs: nowMs,
            error: Object.freeze({
              kind: "vane",
              code: "stale_mirror",
              detail: `mirror tip ${manifest.tail.lastHeight} is behind pinned checkpoint ${cp.height}`,
            }),
            pending: null,
          });
          return { state: next, cards: [emitCard(next)] };
        }
        if (manifest.tail.firstHeight > cp.height + 1n) {
          const next = withStatus(state, {
            state: "error",
            lastCheckedAtMs: nowMs,
            error: Object.freeze({
              kind: "vane",
              code: "disconnected_gap",
              detail: `mirror tail starts at ${manifest.tail.firstHeight}, beyond pinned checkpoint ${cp.height} + 1`,
            }),
            pending: null,
          });
          return { state: next, cards: [emitCard(next)] };
        }
        if (
          manifest.tail.lastHeight === cp.height + 1n ||
          manifest.tail.lastHeight === cp.height
        ) {
          const pending = Object.freeze({ manifest, kind: "latest_block", requestId: null });
          const next = withStatus(state, { pending });
          return {
            state: next,
            cards: [
              Object.freeze({
                type: "fetch_pack",
                kind: "latest_block",
                path: manifest.latestBlock.path,
                expectedByteLen: manifest.latestBlock.byteLen,
                expectedSha256: manifest.latestBlock.sha256,
              }),
            ],
          };
        }
      }

      // 5. Cold start (`tip === null`) OR overlapping/contiguous multi-block tail catch-up.
      const pending = Object.freeze({ manifest, kind: "tail", requestId: null });
      const next = withStatus(state, { pending });
      return {
        state: next,
        cards: [
          Object.freeze({
            type: "fetch_pack",
            kind: "tail",
            path: manifest.tail.path,
            expectedByteLen: manifest.tail.byteLen,
            expectedSha256: manifest.tail.sha256,
          }),
        ],
      };
    }

    case "pack_failed": {
      if (state.state !== "syncing" || state.pending === null) {
        return { state, cards: [] };
      }
      const next = withStatus(state, {
        state: "error",
        progress: null,
        blocks: retainVerifiedBlocks(state.blocks, state.tip),
        lastCheckedAtMs: event.nowMs,
        error: event.error,
        pending: null,
      });
      return { state: next, cards: [emitCard(next)] };
    }

    case "pack_fetched": {
      if (
        state.state !== "syncing" ||
        state.pending === null ||
        state.pending.kind !== event.kind ||
        state.pending.requestId !== null
      ) {
        return { state, cards: [] };
      }
      const requestId = state.nextRequestId;
      const next = withStatus(state, {
        pending: Object.freeze({ ...state.pending, requestId }),
        nextRequestId: nextReqId(requestId),
      });
      return {
        state: next,
        cards: [Object.freeze({ type: "poke_pack", requestId, bytes: event.bytes })],
      };
    }

    case "verify_progress": {
      if (
        state.state !== "syncing" ||
        state.pending === null ||
        state.pending.requestId === null ||
        event.requestId !== state.pending.requestId
      ) {
        return { state, cards: [] };
      }
      if (
        !Number.isSafeInteger(event.completed) ||
        !Number.isSafeInteger(event.total) ||
        event.total < 1 ||
        event.completed < 0 ||
        event.completed > event.total
      ) {
        return { state, cards: [] };
      }
      let nextBlocks = state.blocks;
      if (event.blocks !== undefined) {
        if (!isValidBlocksArray(event.blocks)) {
          return { state, cards: [] };
        }
        nextBlocks = mergeProgressBlocks(state.blocks, event.blocks);
      }
      const next = withStatus(state, {
        progress: Object.freeze({ completed: event.completed, total: event.total }),
        blocks: nextBlocks,
      });
      return { state: next, cards: [emitCard(next)] };
    }

    case "poke_completed": {
      // Stale or mismatched poke outcome is a strict no-op (`TC-13`).
      if (
        state.pending === null ||
        state.pending.requestId === null ||
        event.outcome.requestId !== state.pending.requestId
      ) {
        return { state, cards: [] };
      }
      const { manifest, kind } = state.pending;
      const { outcome, verifyMs, nowMs } = event;

      if (outcome.tag === "verified") {
        try {
          assertVerifiedMatchesManifest(outcome, manifest, kind);
        } catch (err) {
          // SEC-02: kernel was already mutated by pokeProofPack -> invalidate_kernel, NO save_nks1,
          // preserve pre-poke verified tip snapshot, halt polling.
          const next = withStatus(state, {
            state: "tamper_detected",
            progress: null,
            lastVerifyMs: verifyMs,
            lastCheckedAtMs: nowMs,
            error: toVaneError(err, "manifest_tip_mismatch"),
            pending: null,
          });
          return {
            state: next,
            cards: [
              Object.freeze({ type: "invalidate_kernel" }),
              Object.freeze({ type: "stop_polling" }),
              emitCard(next),
            ],
          };
        }
        const verifiedHeaderCount =
          state.checkpoint !== null
            ? outcome.tip.verifiedHeaderCount
            : state.tip === null
              ? Number(outcome.lastHeight - outcome.firstHeight + 1n)
              : outcome.lastHeight > state.tip.height
                ? state.tip.verifiedHeaderCount + Number(outcome.lastHeight - state.tip.height)
                : state.tip.verifiedHeaderCount;
        const verifiedTip = Object.freeze({
          ...outcome.tip,
          verifiedHeaderCount,
        });
        const settledBlocks =
          state.blocks !== null &&
          state.blocks.length > 0 &&
          !state.blocks.some((b) => b.state === "rejected") &&
          state.blocks[state.blocks.length - 1].height === verifiedTip.height &&
          state.blocks[state.blocks.length - 1].blockId === verifiedTip.blockId
            ? Object.freeze(
                state.blocks.map((b) => Object.freeze({ ...b, state: "verified" }))
              )
            : verifiedBlocksForTip(verifiedTip);
        const next = withStatus(state, {
          state: "verified",
          tip: verifiedTip,
          progress: null,
          blocks: settledBlocks,
          lastVerifyMs: verifyMs,
          lastCheckedAtMs: nowMs,
          restoredFromOpfs: false,
          error: null,
          pending: null,
        });
        return {
          state: next,
          cards: [Object.freeze({ type: "save_nks1" }), emitCard(next)],
        };
      }

      if (outcome.tag === "rejected") {
        const next = withStatus(state, {
          state: "tamper_detected",
          progress: null,
          lastVerifyMs: verifyMs,
          lastCheckedAtMs: nowMs,
          error: outcome.error,
          pending: null,
        });
        return {
          state: next,
          cards: [Object.freeze({ type: "stop_polling" }), emitCard(next)],
        };
      }

      if (outcome.tag === "event_rejected") {
        if (
          outcome.error.kind === "kernel_event_rejected" &&
          outcome.error.isTamper === true
        ) {
          const next = withStatus(state, {
            state: "tamper_detected",
            progress: null,
            lastVerifyMs: verifyMs,
            lastCheckedAtMs: nowMs,
            error: outcome.error,
            pending: null,
          });
          return {
            state: next,
            cards: [Object.freeze({ type: "stop_polling" }), emitCard(next)],
          };
        }
        const next = withStatus(state, {
          state: "error",
          progress: null,
          blocks: retainVerifiedBlocks(state.blocks, state.tip),
          lastVerifyMs: verifyMs,
          lastCheckedAtMs: nowMs,
          error: outcome.error,
          pending: null,
        });
        return { state: next, cards: [emitCard(next)] };
      }

      return { state, cards: [] };
    }

    case "pause": {
      if (state.state === "tamper_detected" || state.state === "paused") {
        return { state, cards: [] };
      }
      const next = withStatus(state, {
        state: "paused",
        progress: null,
        blocks: retainVerifiedBlocks(state.blocks, state.tip),
        pending: null,
      });
      return {
        state: next,
        cards: [Object.freeze({ type: "stop_polling" }), emitCard(next)],
      };
    }

    case "resume": {
      if (state.state !== "paused") {
        return { state, cards: [] };
      }
      const next = withStatus(state, {
        state: "syncing",
        progress: null,
        error: null,
        pending: null,
      });
      return {
        state: next,
        cards: [
          Object.freeze({ type: "start_polling" }),
          emitCard(next),
          Object.freeze({ type: "fetch_head" }),
        ],
      };
    }

    case "reset": {
      const next = withStatus(state, {
        state: "idle",
        tip: null,
        progress: null,
        blocks: null,
        lastVerifyMs: null,
        lastCheckedAtMs: null,
        restoredFromOpfs: false,
        error: null,
        pending: null,
      });
      return {
        state: next,
        cards: [
          Object.freeze({ type: "stop_polling" }),
          Object.freeze({ type: "reset_kernel_and_opfs" }),
          emitCard(next),
        ],
      };
    }

    default:
      return { state, cards: [] };
  }
}
