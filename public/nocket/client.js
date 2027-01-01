// Main-thread Nocket browser controller with Web Locks multi-tab leader election and
// `BroadcastChannel` status fanout / command forwarding.

import { isValidWatchInput, parseFilterConfig } from "./filters.js";
import {
  NKC1_PREFIX_KEY_BYTES,
  parseCheckpointBytes,
  parseMirrorOrigin,
  parsePollConfig,
  parseSameOriginWorkerUrl,
} from "./packs.js";

const VALID_FOLLOWER_CMDS = new Set(["sync_now", "pause", "resume", "reset", "filter_scan_now"]);

function computeCheckpointKey(bytes) {
  if (bytes === null) {
    return null;
  }
  const limit = Math.min(NKC1_PREFIX_KEY_BYTES, bytes.byteLength);
  let hex = "";
  for (let i = 0; i < limit; i += 1) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return bytes.byteLength > NKC1_PREFIX_KEY_BYTES ? `${hex}:${bytes.byteLength}` : hex;
}

function initialClientStatus(mirrorOrigin, role) {
  return Object.freeze({
    state: "idle",
    role,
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
    filterStatus: null,
  });
}

function serializeFiltersForWorker(parsedFilters) {
  if (parsedFilters === null) {
    return undefined;
  }
  const out = {
    filterMirrorOrigin: parsedFilters.filterMirrorOrigin,
    rpcOrigins: [...parsedFilters.rpcOrigins],
    requiredK: parsedFilters.requiredK,
  };
  if (parsedFilters.expectedFirstHeight !== null) {
    out.expectedFirstHeight = parsedFilters.expectedFirstHeight;
  }
  if (parsedFilters.watchlist !== undefined) {
    out.watchlist = [...parsedFilters.watchlist];
  }
  return out;
}

/**
 * Create a main-thread Nocket lite-verifier controller.
 * Validates `mirrorOrigin`, same-origin `workerUrl` (blocking `blob:`/`data:`), and closed `poll`
 * upfront before spawning any Worker.
 *
 * @param {{
 *   workerUrl: string,
 *   mirrorOrigin: string,
 *   poll: { kind: "off" } | { kind: "interval", ms: number },
 *   channelName?: string,
 *   lockName?: string,
 * }} options
 */
export function createNocketClient(options) {
  if (!options || typeof options !== "object") {
    throw new Error("createNocketClient requires an options object");
  }
  const baseHref = globalThis.location?.href;
  if (typeof baseHref !== "string") {
    throw new Error("createNocketClient requires a browser location");
  }
  const mirrorOrigin = parseMirrorOrigin(options.mirrorOrigin);
  const workerUrl = parseSameOriginWorkerUrl(options.workerUrl, baseHref);
  const poll = parsePollConfig(options.poll);
  const checkpointBytes =
    options.checkpoint !== undefined && options.checkpoint !== null
      ? parseCheckpointBytes(options.checkpoint)
      : null;
  const checkpointKey = computeCheckpointKey(checkpointBytes);
  const parsedFilters =
    options.filters !== undefined && options.filters !== null
      ? parseFilterConfig(options.filters, mirrorOrigin, null)
      : null;
  const filterConfigKey = parsedFilters ? parsedFilters.filterConfigKey : null;
  const lockSuffixParts = [mirrorOrigin];
  if (checkpointKey !== null) {
    lockSuffixParts.push(`cp:${checkpointKey}`);
  }
  if (filterConfigKey !== null) {
    lockSuffixParts.push(filterConfigKey);
  }
  const defaultLockSuffix = lockSuffixParts.join(":");
  const lockName =
    typeof options.lockName === "string" && options.lockName.length > 0
      ? options.lockName
      : `nocket:leader:v1:${defaultLockSuffix}`;
  const channelName =
    typeof options.channelName === "string" && options.channelName.length > 0
      ? options.channelName
      : `nocket:status:v1:${defaultLockSuffix}`;

  const listeners = new Set();
  let started = false;
  let destroyed = false;
  let role = "follower";
  /** @type {Worker | null} */
  let worker = null;
  /** @type {BroadcastChannel | null} */
  let channel = null;
  /** @type {AbortController | null} */
  let lockAbort = null;
  /** @type {(() => void) | null} */
  let releaseLock = null;
  let lastWorkerStatus = null;
  let currentStatus = initialClientStatus(mirrorOrigin, "follower");

  function emit(status) {
    currentStatus = status;
    for (const listener of listeners) {
      try {
        listener(status);
      } catch {
        // Never let a subscriber exception break status fanout.
      }
    }
  }

  function composeStatus(workerStatus, nextRole) {
    return Object.freeze({
      ...workerStatus,
      role: nextRole,
    });
  }

  function broadcast(payload) {
    if (channel !== null) {
      try {
        channel.postMessage(payload);
      } catch {
        // Ignore closed channel during teardown.
      }
    }
  }

  function postToWorker(cmd) {
    if (worker !== null) {
      worker.postMessage(cmd);
    }
  }

  function sendCommand(cmdType) {
    if (!started || destroyed) {
      return;
    }
    if (role === "leader" && worker !== null) {
      postToWorker({ type: cmdType });
      return;
    }
    broadcast({ kind: "cmd", mirrorOrigin, checkpointKey, filterConfigKey, cmd: cmdType });
  }

  function sendFilterCommand(cmdType, payload) {
    if (!started || destroyed) {
      return;
    }
    if (role === "leader" && worker !== null) {
      postToWorker({ type: cmdType, ...payload });
      return;
    }
    broadcast({
      kind: "cmd",
      mirrorOrigin,
      checkpointKey,
      filterConfigKey,
      cmd: cmdType,
      ...payload,
    });
  }

  function spawnLeaderWorker() {
    if (destroyed || worker !== null) {
      return;
    }
    role = "leader";
    worker = new Worker(workerUrl, { type: "module" });
    worker.addEventListener("message", (event) => {
      if (destroyed) {
        return;
      }
      const msg = event.data;
      if (!msg || typeof msg !== "object" || msg.kind !== "status" || !msg.status) {
        return;
      }
      lastWorkerStatus = msg.status;
      const composed = composeStatus(msg.status, "leader");
      emit(composed);
      broadcast({
        kind: "status",
        mirrorOrigin,
        checkpointKey,
        filterConfigKey,
        snapshot: msg.status,
      });
    });
    worker.addEventListener("error", (err) => {
      if (destroyed) {
        return;
      }
      const failedWorkerStatus = Object.freeze({
        state: "error",
        storage: currentStatus.storage,
        mirrorOrigin,
        checkpoint: currentStatus.checkpoint,
        tip: currentStatus.tip,
        progress: null,
        blocks: null,
        lastVerifyMs: currentStatus.lastVerifyMs,
        lastCheckedAtMs: Date.now(),
        restoredFromOpfs: currentStatus.restoredFromOpfs,
        error: Object.freeze({
          kind: "vane",
          code: "wasm_init_failed",
          detail: err?.message || "worker crashed",
        }),
        filterStatus: currentStatus.filterStatus,
      });
      lastWorkerStatus = failedWorkerStatus;
      emit(composeStatus(failedWorkerStatus, "leader"));
      broadcast({
        kind: "status",
        mirrorOrigin,
        checkpointKey,
        filterConfigKey,
        snapshot: failedWorkerStatus,
      });
    });
    const startMsg = { type: "start", mirrorOrigin, poll };
    if (checkpointBytes !== null) {
      startMsg.checkpoint = new Uint8Array(checkpointBytes);
    }
    const workerFilters = serializeFiltersForWorker(parsedFilters);
    if (workerFilters !== undefined) {
      startMsg.filters = workerFilters;
    }
    postToWorker(startMsg);
  }

  function setupBroadcastChannel() {
    if (typeof BroadcastChannel !== "function") {
      return;
    }
    channel = new BroadcastChannel(channelName);
    channel.addEventListener("message", (event) => {
      if (destroyed) {
        return;
      }
      const msg = event.data;
      if (
        !msg ||
        typeof msg !== "object" ||
        msg.mirrorOrigin !== mirrorOrigin ||
        msg.checkpointKey !== checkpointKey ||
        msg.filterConfigKey !== filterConfigKey
      ) {
        return;
      }
      if (msg.kind === "hello" && role === "leader") {
        if (lastWorkerStatus !== null) {
          broadcast({
            kind: "status",
            mirrorOrigin,
            checkpointKey,
            filterConfigKey,
            snapshot: lastWorkerStatus,
          });
        }
        return;
      }
      if (msg.kind === "cmd" && role === "leader") {
        if (typeof msg.cmd === "string" && VALID_FOLLOWER_CMDS.has(msg.cmd)) {
          postToWorker({ type: msg.cmd });
        } else if (
          (msg.cmd === "filter_add_watch" || msg.cmd === "filter_remove_watch") &&
          isValidWatchInput(msg.firstName)
        ) {
          postToWorker({ type: msg.cmd, firstName: msg.firstName });
        } else if (
          msg.cmd === "filter_set_watchlist" &&
          Array.isArray(msg.firstNames) &&
          msg.firstNames.every((s) => isValidWatchInput(s))
        ) {
          postToWorker({ type: "filter_set_watchlist", firstNames: [...msg.firstNames] });
        }
        return;
      }
      if (msg.kind === "status" && role === "follower") {
        if (
          msg.snapshot &&
          typeof msg.snapshot === "object" &&
          msg.snapshot.mirrorOrigin === mirrorOrigin &&
          (msg.snapshot.checkpoint === null) === (checkpointKey === null)
        ) {
          emit(composeStatus(msg.snapshot, "follower"));
        }
      }
    });
  }

  function start() {
    if (started || destroyed) {
      return;
    }
    started = true;
    setupBroadcastChannel();

    const hasLocks =
      typeof navigator !== "undefined" &&
      navigator.locks &&
      typeof navigator.locks.request === "function";

    if (!hasLocks || channel === null) {
      spawnLeaderWorker();
      return;
    }

    // Request latest snapshot immediately in case another tab is already leader.
    broadcast({ kind: "hello", mirrorOrigin, checkpointKey, filterConfigKey });

    lockAbort = new AbortController();
    navigator.locks
      .request(lockName, { mode: "exclusive", signal: lockAbort.signal }, () => {
        if (destroyed) {
          return Promise.resolve();
        }
        spawnLeaderWorker();
        return new Promise((resolve) => {
          releaseLock = resolve;
        });
      })
      .catch(() => {
        // AbortError on destroy is expected; ignore.
      });
  }

  function destroy() {
    if (destroyed) {
      return;
    }
    destroyed = true;
    if (lockAbort !== null) {
      lockAbort.abort();
      lockAbort = null;
    }
    if (worker !== null) {
      try {
        worker.postMessage({ type: "shutdown" });
        worker.terminate();
      } catch {
        // Best-effort teardown.
      }
      worker = null;
    }
    if (releaseLock !== null) {
      releaseLock();
      releaseLock = null;
    }
    if (channel !== null) {
      try {
        channel.close();
      } catch {
        // Ignore.
      }
      channel = null;
    }
    listeners.clear();
  }

  return Object.freeze({
    start,
    syncNow: () => sendCommand("sync_now"),
    pause: () => sendCommand("pause"),
    resume: () => sendCommand("resume"),
    reset: () => sendCommand("reset"),
    addWatchFirstName: (firstName) => sendFilterCommand("filter_add_watch", { firstName }),
    removeWatchFirstName: (firstName) => sendFilterCommand("filter_remove_watch", { firstName }),
    setWatchlist: (firstNames) =>
      sendFilterCommand("filter_set_watchlist", {
        firstNames: Array.isArray(firstNames) ? [...firstNames] : firstNames,
      }),
    scanFiltersNow: () => sendCommand("filter_scan_now"),
    getStatus: () => currentStatus,
    subscribe(listener) {
      listeners.add(listener);
      listener(currentStatus);
      return () => {
        listeners.delete(listener);
      };
    },
    destroy,
  });
}
