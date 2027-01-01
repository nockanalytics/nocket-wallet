// Strict `NKS1`-only OPFS adapter (`TC-05`, `TC-09`, `SEC-04`).
//
// Single OPFS write primitive (`createSyncAccessHandle`). When OPFS or `createSyncAccessHandle`
// is unavailable (e.g. private browsing or unsupported browser), degrades explicitly to
// `{ mode: "memory" }` surfaced honestly as `storage: "memory"` on every status snapshot.

import { filterCacheKey, isValidWatchInput, MAX_WATCH_INPUT_LEN } from "./filters.js";
import { HEX_64_RE, PackMoldError } from "./packs.js";

const OPFS_DIR_NAME = "nocket-v1";
const OPFS_FILE_NAME = "state.nks1";
const OPFS_FILTERS_DIR_NAME = "filters";
const OPFS_WATCHLIST_FILE_NAME = "watchlist.json";
const MAX_MEMORY_FILTER_CACHE_BYTES = 32 * 1024 * 1024;

function resolveNks1FileName(checkpointId) {
  if (checkpointId === null || checkpointId === undefined) {
    return OPFS_FILE_NAME;
  }
  if (typeof checkpointId !== "string" || !HEX_64_RE.test(checkpointId)) {
    throw new PackMoldError(
      "invalid_checkpoint",
      "OPFS checkpointId must be a 64-character lowercase hex string"
    );
  }
  return `state-${checkpointId}.nks1`;
}

function assertValidNks1Bytes(bytes, limits) {
  if (!(bytes instanceof Uint8Array)) {
    throw new PackMoldError("opfs_invalid_magic", "NKS1 save payload must be a Uint8Array");
  }
  if (bytes.byteLength < 4 || bytes.byteLength > limits.maxSaveBytes) {
    throw new PackMoldError(
      bytes.byteLength > limits.maxSaveBytes ? "opfs_too_large" : "opfs_invalid_magic",
      `NKS1 save payload byteLength out of range (${bytes.byteLength})`
    );
  }
  const magic = limits.nks1MagicBytes;
  for (let i = 0; i < 4; i += 1) {
    if (bytes[i] !== magic[i]) {
      throw new PackMoldError("opfs_invalid_magic", "refusing to persist non-NKS1 bytes");
    }
  }
}

/**
 * Explicit in-memory fallback store enforcing the exact same `NKS1` magic and size invariants.
 */
export function createMemoryNks1Store(limits) {
  /** @type {Uint8Array | null} */
  let saved = null;
  return Object.freeze({
    mode: "memory",
    async load() {
      return saved === null ? null : new Uint8Array(saved);
    },
    async save(bytes) {
      assertValidNks1Bytes(bytes, limits);
      saved = new Uint8Array(bytes);
    },
    async clear() {
      saved = null;
    },
  });
}

/**
 * Create a `SyncAccessHandle`-backed `NKS1` store over a directory handle (exported for unit tests).
 */
export function createOpfsNks1Store(dirHandle, limits, checkpointId = null) {
  const fileName = resolveNks1FileName(checkpointId);
  return Object.freeze({
    mode: "opfs",
    async load() {
      let fileHandle;
      try {
        fileHandle = await dirHandle.getFileHandle(fileName, { create: false });
      } catch (err) {
        if (err && err.name === "NotFoundError") {
          return null;
        }
        throw err;
      }
      const handle = await fileHandle.createSyncAccessHandle();
      try {
        const size = handle.getSize();
        if (size === 0) {
          return null;
        }
        if (size > limits.maxSaveBytes) {
          throw new PackMoldError(
            "opfs_too_large",
            `OPFS NKS1 file size ${size} exceeds maxSaveBytes ${limits.maxSaveBytes}`
          );
        }
        const buf = new Uint8Array(size);
        const readBytes = handle.read(buf, { at: 0 });
        if (readBytes !== size) {
          throw new PackMoldError(
            "opfs_invalid_magic",
            `OPFS short read: got ${readBytes}, expected ${size}`
          );
        }
        return buf;
      } finally {
        handle.close();
      }
    },

    async save(bytes) {
      assertValidNks1Bytes(bytes, limits);
      const fileHandle = await dirHandle.getFileHandle(fileName, { create: true });
      const handle = await fileHandle.createSyncAccessHandle();
      try {
        handle.truncate(0);
        const written = handle.write(bytes, { at: 0 });
        if (written !== bytes.byteLength) {
          throw new PackMoldError(
            "opfs_invalid_magic",
            `OPFS short write: wrote ${written}, expected ${bytes.byteLength}`
          );
        }
        handle.flush();
      } finally {
        handle.close();
      }
    },

    async clear() {
      try {
        await dirHandle.removeEntry(fileName);
      } catch (err) {
        if (err && err.name === "NotFoundError") {
          return;
        }
        throw err;
      }
    },
  });
}

/**
 * Open OPFS `nocket-v1/state.nks1` (or `state-<checkpointId>.nks1` when pinned) using
 * `createSyncAccessHandle` only, or degrade explicitly to `{ mode: "memory" }` when OPFS or
 * `createSyncAccessHandle` is unavailable (`TC-05`, `SEC-03`).
 */
export async function openNks1Store(
  limits,
  storageApi = globalThis.navigator?.storage,
  checkpointId = null
) {
  const fileName = resolveNks1FileName(checkpointId);
  if (!storageApi || typeof storageApi.getDirectory !== "function") {
    return createMemoryNks1Store(limits);
  }
  try {
    const root = await storageApi.getDirectory();
    const dir = await root.getDirectoryHandle(OPFS_DIR_NAME, { create: true });
    // Probe `createSyncAccessHandle` support upfront so `storage: "opfs"` guarantees one write path.
    const probeHandle = await dir.getFileHandle(fileName, { create: true });
    if (typeof probeHandle.createSyncAccessHandle !== "function") {
      return createMemoryNks1Store(limits);
    }
    const syncHandle = await probeHandle.createSyncAccessHandle();
    const initialSize = syncHandle.getSize();
    syncHandle.close();
    if (initialSize === 0) {
      try {
        await dir.removeEntry(fileName);
      } catch {
        // Ignore cleanup failure on empty probe file.
      }
    }
    return createOpfsNks1Store(dir, limits, checkpointId);
  } catch {
    return createMemoryNks1Store(limits);
  }
}

function maxWatchlistJsonBytes(limits) {
  return limits.maxWatchlistLen * (MAX_WATCH_INPUT_LEN + 4) + 64;
}

function parseWatchlistJsonBytes(bytes, limits) {
  const maxBytes = maxWatchlistJsonBytes(limits);
  if (bytes.byteLength === 0 || bytes.byteLength > maxBytes) {
    throw new PackMoldError("corrupt_watchlist", "watchlist.json byte length out of bounds");
  }
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new PackMoldError("corrupt_watchlist", "watchlist.json is not valid UTF-8");
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new PackMoldError("corrupt_watchlist", "watchlist.json is not valid JSON");
  }
  if (!Array.isArray(parsed) || parsed.length > limits.maxWatchlistLen) {
    throw new PackMoldError("corrupt_watchlist", "watchlist.json must be a bounded string array");
  }
  const out = [];
  for (const item of parsed) {
    if (!isValidWatchInput(item)) {
      throw new PackMoldError("corrupt_watchlist", "watchlist.json contains malformed entry");
    }
    out.push(item);
  }
  return Object.freeze(out);
}

function encodeWatchlistJsonBytes(entries, limits) {
  if (!Array.isArray(entries) || entries.length > limits.maxWatchlistLen) {
    throw new PackMoldError("corrupt_watchlist", "watchlist entries exceed maxWatchlistLen");
  }
  for (const item of entries) {
    if (!isValidWatchInput(item)) {
      throw new PackMoldError("corrupt_watchlist", "refusing to persist malformed watchlist entry");
    }
  }
  const bytes = new TextEncoder().encode(JSON.stringify(entries));
  if (bytes.byteLength > maxWatchlistJsonBytes(limits)) {
    throw new PackMoldError("corrupt_watchlist", "serialized watchlist exceeds size cap");
  }
  return bytes;
}

/**
 * Bounded in-memory filter cache & watchlist store (32 MiB FIFO eviction ceiling) used when OPFS
 * or `createSyncAccessHandle` is unavailable.
 */
export function createMemoryFilterCacheStore(limits, maxCacheBytes = MAX_MEMORY_FILTER_CACHE_BYTES) {
  /** @type {Map<string, Uint8Array>} */
  const objects = new Map();
  let totalBytes = 0;
  /** @type {Uint8Array | null} */
  let watchlistBytes = null;

  return Object.freeze({
    mode: "memory",
    async loadObject(parsedPath, maxBytes) {
      const key = filterCacheKey(parsedPath);
      const hit = objects.get(key);
      if (hit === undefined) {
        return null;
      }
      if (hit.byteLength > maxBytes) {
        objects.delete(key);
        totalBytes -= hit.byteLength;
        return null;
      }
      return new Uint8Array(hit);
    },
    async saveObject(parsedPath, bytes, maxBytes) {
      const key = filterCacheKey(parsedPath);
      if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > maxBytes) {
        throw new PackMoldError("opfs_too_large", "filter object byte length out of range");
      }
      if (bytes.byteLength > maxCacheBytes) {
        return;
      }
      const existing = objects.get(key);
      if (existing !== undefined) {
        totalBytes -= existing.byteLength;
        objects.delete(key);
      }
      while (totalBytes + bytes.byteLength > maxCacheBytes && objects.size > 0) {
        const oldestKey = objects.keys().next().value;
        const oldest = objects.get(oldestKey);
        objects.delete(oldestKey);
        if (oldest !== undefined) {
          totalBytes -= oldest.byteLength;
        }
      }
      const copy = new Uint8Array(bytes);
      objects.set(key, copy);
      totalBytes += copy.byteLength;
    },
    async deleteObject(parsedPath) {
      const key = filterCacheKey(parsedPath);
      const existing = objects.get(key);
      if (existing !== undefined) {
        totalBytes -= existing.byteLength;
        objects.delete(key);
      }
    },
    async loadWatchlist() {
      if (watchlistBytes === null) {
        return null;
      }
      return parseWatchlistJsonBytes(watchlistBytes, limits);
    },
    async saveWatchlist(entries) {
      watchlistBytes = encodeWatchlistJsonBytes(entries, limits);
    },
    async clear() {
      objects.clear();
      totalBytes = 0;
      watchlistBytes = null;
    },
  });
}

async function readOpfsFile(dirHandle, fileName, maxBytes, tooLargeCode) {
  let fileHandle;
  try {
    fileHandle = await dirHandle.getFileHandle(fileName, { create: false });
  } catch (err) {
    if (err && err.name === "NotFoundError") {
      return null;
    }
    throw err;
  }
  const handle = await fileHandle.createSyncAccessHandle();
  try {
    const size = handle.getSize();
    if (size === 0) {
      return new Uint8Array(0);
    }
    if (size > maxBytes) {
      throw new PackMoldError(tooLargeCode, `OPFS file size ${size} exceeds limit ${maxBytes}`);
    }
    const buf = new Uint8Array(size);
    const readBytes = handle.read(buf, { at: 0 });
    if (readBytes !== size) {
      throw new PackMoldError(tooLargeCode, `OPFS short read: got ${readBytes}, expected ${size}`);
    }
    return buf;
  } finally {
    handle.close();
  }
}

async function writeOpfsFile(dirHandle, fileName, bytes) {
  const fileHandle = await dirHandle.getFileHandle(fileName, { create: true });
  const handle = await fileHandle.createSyncAccessHandle();
  try {
    handle.truncate(0);
    const written = handle.write(bytes, { at: 0 });
    if (written !== bytes.byteLength) {
      throw new PackMoldError(
        "opfs_write_failed",
        `OPFS short write: wrote ${written}, expected ${bytes.byteLength}`
      );
    }
    handle.flush();
  } catch (err) {
    try {
      handle.close();
    } catch {
      // Ignore close error during cleanup.
    }
    try {
      await dirHandle.removeEntry(fileName);
    } catch {
      // Best-effort cleanup of partially written file.
    }
    throw err;
  }
  handle.close();
}

/**
 * Create a `SyncAccessHandle`-backed immutable filter object & watchlist store over an OPFS dir.
 */
export function createOpfsFilterCacheStore(dirHandle, limits) {
  return Object.freeze({
    mode: "opfs",
    async loadObject(parsedPath, maxBytes) {
      const key = filterCacheKey(parsedPath);
      const buf = await readOpfsFile(dirHandle, key, maxBytes, "opfs_too_large");
      if (buf === null || buf.byteLength === 0) {
        return null;
      }
      return buf;
    },
    async saveObject(parsedPath, bytes, maxBytes) {
      const key = filterCacheKey(parsedPath);
      if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > maxBytes) {
        throw new PackMoldError("opfs_too_large", "filter object byte length out of range");
      }
      await writeOpfsFile(dirHandle, key, bytes);
    },
    async deleteObject(parsedPath) {
      const key = filterCacheKey(parsedPath);
      try {
        await dirHandle.removeEntry(key);
      } catch (err) {
        if (err && err.name === "NotFoundError") {
          return;
        }
        throw err;
      }
    },
    async loadWatchlist() {
      const buf = await readOpfsFile(
        dirHandle,
        OPFS_WATCHLIST_FILE_NAME,
        maxWatchlistJsonBytes(limits),
        "corrupt_watchlist"
      );
      if (buf === null) {
        return null;
      }
      return parseWatchlistJsonBytes(buf, limits);
    },
    async saveWatchlist(entries) {
      const bytes = encodeWatchlistJsonBytes(entries, limits);
      await writeOpfsFile(dirHandle, OPFS_WATCHLIST_FILE_NAME, bytes);
    },
    async clear() {
      if (typeof dirHandle.keys === "function") {
        const names = [];
        for await (const name of dirHandle.keys()) {
          names.push(name);
        }
        for (const name of names) {
          try {
            await dirHandle.removeEntry(name);
          } catch {
            // Best-effort clear.
          }
        }
      } else {
        try {
          await dirHandle.removeEntry(OPFS_WATCHLIST_FILE_NAME);
        } catch {
          // Ignore if absent.
        }
      }
    },
  });
}

/**
 * Open OPFS `nocket-v1/filters/` using `createSyncAccessHandle`, or degrade explicitly to
 * bounded `{ mode: "memory" }` when unavailable.
 */
export async function openFilterCacheStore(limits, storageApi = globalThis.navigator?.storage) {
  if (!storageApi || typeof storageApi.getDirectory !== "function") {
    return createMemoryFilterCacheStore(limits);
  }
  try {
    const root = await storageApi.getDirectory();
    const baseDir = await root.getDirectoryHandle(OPFS_DIR_NAME, { create: true });
    const dir = await baseDir.getDirectoryHandle(OPFS_FILTERS_DIR_NAME, { create: true });
    const probeName = ".probe";
    const probeHandle = await dir.getFileHandle(probeName, { create: true });
    if (typeof probeHandle.createSyncAccessHandle !== "function") {
      try {
        await dir.removeEntry(probeName);
      } catch {
        // Ignore cleanup failure.
      }
      return createMemoryFilterCacheStore(limits);
    }
    const syncHandle = await probeHandle.createSyncAccessHandle();
    syncHandle.close();
    try {
      await dir.removeEntry(probeName);
    } catch {
      // Ignore probe cleanup failure.
    }
    return createOpfsFilterCacheStore(dir, limits);
  } catch {
    return createMemoryFilterCacheStore(limits);
  }
}
