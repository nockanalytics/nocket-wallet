/**
 * Popup / Sidepanel `PrivateChainTransport` proxy over Chrome MV3 IPC to the
 * Background Service Worker (`TC-01`–`TC-05`, `SEC-01`–`SEC-10`).
 *
 * - Strictly authenticates incoming `ui_sync_snapshot` pushes via `isAuthorizedBackgroundSender`
 *   and returns `false` without ever calling `sendResponse` (zero cross-view reply hijack).
 * - Retains session-only in-memory `activeWatch` (cleared on lock/dispose, never written to disk).
 * - Enforces zero-retry fail-closed `BroadcastIndeterminateError` on any post-dispatch
 *   indeterminate response, timeout, disconnect, or non-allowlisted zero-accept result.
 */

import { DEFAULT_WALLET_SETTINGS, type WalletSettings } from "../kernel/settings";
import type {
  BroadcastResult,
  PrivateChainTransport,
  QuorumNotesResult,
  SyncSnapshot,
  TxAcceptedResult,
} from "../kernel/transport";
import {
  computeBatchFetchTimeoutMs,
  DEFAULT_UI_BROADCAST_RPC_TIMEOUT_MS,
  DEFAULT_UI_CONTROL_RPC_TIMEOUT_MS,
  DEFAULT_UI_TX_ACCEPTED_RPC_TIMEOUT_MS,
  isDefinitiveZeroAcceptBroadcast,
  PRE_DISPATCH_BROADCAST_REJECTION_CODES,
  SW_RPC_TIMEOUT_OVERHEAD_MS,
  type LockKind,
} from "../transport/config";
import { createIdleSyncSnapshot } from "../transport/molds";
import {
  BroadcastIndeterminateError,
  encodeStrictBase64,
  MAX_RAW_TX_BYTES,
  moldAckResponse,
  moldQuorumNotesResponse,
  moldSnapshotResponse,
  moldTxAcceptedResponse,
  ProtocolMoldError,
  RpcTimeoutError,
  serializeLockKinds,
  withRpcTimeout,
} from "../transport/protocol";
import {
  EXPECTED_SERVICE_WORKER_PATH,
  isAuthorizedBackgroundSender,
} from "../transport/sender-auth";
import {
  moldUiBroadcastResponse,
  moldUiSyncSnapshotEvent,
  UI_BRIDGE_CHANNEL_TAG,
  UI_WATCH_PORT_NAME,
  type UiBridgeRequest,
} from "../transport/ui-protocol";
import { serializeSettingsEnvelope } from "./storage";

export interface ConfigurablePrivateChainTransport extends PrivateChainTransport {
  configureTransport(
    settings: WalletSettings,
    watch?: {
      readonly firstNames: readonly string[];
      readonly lockKinds: ReadonlyMap<string, LockKind>;
    }
  ): Promise<SyncSnapshot>;
  setWatchState(
    firstNames: readonly string[],
    lockKinds: ReadonlyMap<string, LockKind>
  ): Promise<void>;
  dispose(): void;
}

export function isConfigurableTransport(
  transport: PrivateChainTransport
): transport is ConfigurablePrivateChainTransport {
  const candidate = transport as Partial<ConfigurablePrivateChainTransport>;
  return (
    typeof candidate.configureTransport === "function" &&
    typeof candidate.setWatchState === "function" &&
    typeof candidate.dispose === "function"
  );
}

export interface UiChromeRuntimeBridgeLike {
  readonly extensionId: string;
  readonly expectedServiceWorkerUrl: string;
  getManifestServiceWorkerPath?(): string | null;
  sendMessage(message: UiBridgeRequest): Promise<unknown>;
  addMessageListener(
    listener: (message: unknown, sender: chrome.runtime.MessageSender) => void
  ): () => void;
  connectWatchPort?(onDisconnect?: () => void): () => void;
}

export interface CreateBackgroundChainTransportOptions {
  readonly runtimeBridge?: UiChromeRuntimeBridgeLike;
  readonly controlRpcTimeoutMs?: number;
  readonly broadcastRpcTimeoutMs?: number;
  readonly txAcceptedRpcTimeoutMs?: number;
}

function createDefaultUiRuntimeBridge(): UiChromeRuntimeBridgeLike {
  if (typeof chrome === "undefined" || chrome.runtime === undefined) {
    throw new ProtocolMoldError("runtime_unavailable", "chrome.runtime is unavailable");
  }
  const extensionId = chrome.runtime.id;
  const expectedServiceWorkerUrl = chrome.runtime.getURL(EXPECTED_SERVICE_WORKER_PATH);
  return {
    extensionId,
    expectedServiceWorkerUrl,
    getManifestServiceWorkerPath() {
      if (typeof chrome.runtime.getManifest !== "function") {
        return null;
      }
      const bg = chrome.runtime.getManifest().background;
      if (bg !== undefined && "service_worker" in bg && typeof bg.service_worker === "string") {
        return bg.service_worker;
      }
      return null;
    },
    sendMessage(message) {
      return chrome.runtime.sendMessage(message);
    },
    addMessageListener(listener) {
      const wrapped = (
        msg: unknown,
        sender: chrome.runtime.MessageSender
      ): boolean => {
        listener(msg, sender);
        // Strictly return `false` and NEVER call `sendResponse` (`SEC-05`).
        return false;
      };
      chrome.runtime.onMessage.addListener(wrapped);
      return () => {
        chrome.runtime.onMessage.removeListener(wrapped);
      };
    },
    connectWatchPort(onDisconnect?: () => void) {
      if (typeof chrome.runtime.connect !== "function") {
        return () => undefined;
      }
      const port = chrome.runtime.connect({ name: UI_WATCH_PORT_NAME });
      let intentional = false;
      const handleDisconnect = (): void => {
        if (!intentional) {
          onDisconnect?.();
        }
      };
      port.onDisconnect?.addListener(handleDisconnect);
      return () => {
        intentional = true;
        try {
          port.onDisconnect?.removeListener(handleDisconnect);
        } catch {
          // Ignore listener removal errors on already-closed ports.
        }
        try {
          port.disconnect();
        } catch {
          // Ignore disconnect errors on already-closed ports.
        }
      };
    },
  };
}

function toSanitizedErrorSnapshot(base: SyncSnapshot, code: string): SyncSnapshot {
  const safeCode = code.length > 0 ? code : "transport_error";
  return Object.freeze({
    ...base,
    state: "error" as const,
    error: Object.freeze({
      code: safeCode,
      detail: safeCode,
      isTamper: false,
    }),
  });
}

export function createBackgroundChainTransport(
  options: CreateBackgroundChainTransportOptions = {}
): ConfigurablePrivateChainTransport {
  const runtimeBridge = options.runtimeBridge ?? createDefaultUiRuntimeBridge();
  const controlRpcTimeoutMs = options.controlRpcTimeoutMs ?? DEFAULT_UI_CONTROL_RPC_TIMEOUT_MS;
  const broadcastRpcTimeoutMs =
    options.broadcastRpcTimeoutMs ?? DEFAULT_UI_BROADCAST_RPC_TIMEOUT_MS;
  const txAcceptedRpcTimeoutMs =
    options.txAcceptedRpcTimeoutMs ?? DEFAULT_UI_TX_ACCEPTED_RPC_TIMEOUT_MS;

  const subscribers = new Set<(snapshot: SyncSnapshot) => void>();
  let cachedSnapshot: SyncSnapshot = createIdleSyncSnapshot();
  let activeSettings: WalletSettings | null = null;
  let activeWatch: {
    readonly firstNames: readonly string[];
    readonly lockKinds: ReadonlyMap<string, LockKind>;
  } | null = null;
  let disposed = false;

  const emitSnapshot = (next: SyncSnapshot): void => {
    cachedSnapshot = next;
    for (const cb of Array.from(subscribers)) {
      try {
        cb(next);
      } catch {
        // Never allow a subscriber exception to break snapshot fanout.
      }
    }
  };

  // Runtime manifest parity cross-check (`SEC-07`).
  let manifestParityError: string | null = null;
  if (typeof runtimeBridge.getManifestServiceWorkerPath === "function") {
    const actualSwPath = runtimeBridge.getManifestServiceWorkerPath();
    if (actualSwPath !== null && actualSwPath !== EXPECTED_SERVICE_WORKER_PATH) {
      manifestParityError = "manifest_sw_path_mismatch";
      cachedSnapshot = toSanitizedErrorSnapshot(cachedSnapshot, manifestParityError);
    }
  }

  let disconnectWatchPort: (() => void) | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  const ensureWatchPort = (): void => {
    if (
      disposed ||
      manifestParityError !== null ||
      disconnectWatchPort !== null ||
      typeof runtimeBridge.connectWatchPort !== "function"
    ) {
      return;
    }
    try {
      disconnectWatchPort = runtimeBridge.connectWatchPort(() => {
        disconnectWatchPort = null;
        if (disposed || reconnectTimer !== null) {
          return;
        }
        reconnectTimer = globalThis.setTimeout(() => {
          reconnectTimer = null;
          if (disposed) {
            return;
          }
          ensureWatchPort();
          if (activeWatch !== null) {
            void setWatchState(activeWatch.firstNames, activeWatch.lockKinds).catch(() => undefined);
          }
        }, 0);
      });
    } catch {
      disconnectWatchPort = null;
    }
  };
  ensureWatchPort();

  const removeListener = runtimeBridge.addMessageListener((message, sender) => {
    if (disposed || manifestParityError !== null) {
      return;
    }
    if (
      !isAuthorizedBackgroundSender(
        sender,
        runtimeBridge.extensionId,
        runtimeBridge.expectedServiceWorkerUrl
      )
    ) {
      return;
    }
    try {
      const snapshot = moldUiSyncSnapshotEvent(message);
      if (snapshot !== null) {
        emitSnapshot(snapshot);
      }
    } catch {
      // Ignore malformed push events fail-closed.
    }
  });

  function assertLive(): void {
    if (disposed) {
      throw new ProtocolMoldError("transport_disposed", "transport_disposed");
    }
    if (manifestParityError !== null) {
      throw new ProtocolMoldError(manifestParityError, manifestParityError);
    }
  }

  async function configureTransport(
    settings: WalletSettings,
    watch?: {
      readonly firstNames: readonly string[];
      readonly lockKinds: ReadonlyMap<string, LockKind>;
    }
  ): Promise<SyncSnapshot> {
    try {
      assertLive();
      ensureWatchPort();
      const settingsEnvelope = serializeSettingsEnvelope(settings);
      const req: UiBridgeRequest = Object.freeze({
        channel: UI_BRIDGE_CHANNEL_TAG,
        type: "ui_configure",
        settingsEnvelope,
        watch:
          watch !== undefined
            ? Object.freeze({
                firstNames: Object.freeze([...watch.firstNames]),
                lockKinds: serializeLockKinds(watch.lockKinds),
              })
            : null,
      });
      const raw = await withRpcTimeout(
        runtimeBridge.sendMessage(req),
        controlRpcTimeoutMs,
        "ui_rpc_timeout"
      );
      const molded = moldSnapshotResponse(raw);
      if (!molded.ok) {
        throw new ProtocolMoldError(molded.error.code, molded.error.detail);
      }
      if (disposed) {
        return molded.snapshot;
      }
      activeSettings = settings;
      if (watch !== undefined) {
        activeWatch =
          watch.firstNames.length === 0 && watch.lockKinds.size === 0
            ? null
            : Object.freeze({
                firstNames: Object.freeze([...watch.firstNames]),
                lockKinds: new Map(watch.lockKinds),
              });
      }
      emitSnapshot(molded.snapshot);
      return molded.snapshot;
    } catch (err) {
      const code =
        err instanceof ProtocolMoldError
          ? err.code
          : err instanceof RpcTimeoutError
            ? "background_rpc_timeout"
            : "background_configure_failed";
      if (!disposed) {
        emitSnapshot(toSanitizedErrorSnapshot(cachedSnapshot, code));
      }
      throw err;
    }
  }

  async function setWatchState(
    firstNames: readonly string[],
    lockKinds: ReadonlyMap<string, LockKind>
  ): Promise<void> {
    assertLive();
    ensureWatchPort();
    const frozenFirstNames = Object.freeze([...firstNames]);
    const req: UiBridgeRequest = Object.freeze({
      channel: UI_BRIDGE_CHANNEL_TAG,
      type: "ui_set_watch_state",
      firstNames: frozenFirstNames,
      lockKinds: serializeLockKinds(lockKinds),
    });
    const raw = await withRpcTimeout(
      runtimeBridge.sendMessage(req),
      controlRpcTimeoutMs,
      "ui_rpc_timeout"
    );
    const molded = moldAckResponse(raw);
    if (!molded.ok) {
      throw new ProtocolMoldError(molded.error.code, molded.error.detail);
    }
    if (disposed) {
      return;
    }
    activeWatch =
      frozenFirstNames.length === 0 && lockKinds.size === 0
        ? null
        : Object.freeze({
            firstNames: frozenFirstNames,
            lockKinds: new Map(lockKinds),
          });
  }

  async function setWatchlist(firstNames: readonly string[]): Promise<void> {
    if (firstNames.length === 0) {
      await setWatchState([], new Map());
      return;
    }
    if (activeWatch === null) {
      throw new ProtocolMoldError("unclassified_lock_kind", "unclassified_lock_kind");
    }
    const nextKinds = new Map<string, LockKind>();
    for (const fn of firstNames) {
      const kind = activeWatch.lockKinds.get(fn);
      if (kind === undefined) {
        throw new ProtocolMoldError("unclassified_lock_kind", "unclassified_lock_kind");
      }
      nextKinds.set(fn, kind);
    }
    await setWatchState(firstNames, nextKinds);
  }

  async function fetchQuorumNotesByFirstName(
    firstNames: readonly string[]
  ): Promise<QuorumNotesResult> {
    if (disposed) {
      return Object.freeze({ ok: false, code: "network_error", detail: "transport_disposed" });
    }
    if (manifestParityError !== null) {
      return Object.freeze({ ok: false, code: "network_error", detail: manifestParityError });
    }
    if (activeWatch === null) {
      return Object.freeze({ ok: false, code: "network_error", detail: "unclassified_lock_kind" });
    }
    const subsetLockKinds: (readonly [string, LockKind])[] = [];
    const seen = new Set<string>();
    for (const fn of firstNames) {
      if (seen.has(fn)) {
        return Object.freeze({
          ok: false,
          code: "network_error",
          detail: "duplicate_first_name_input",
        });
      }
      const kind = activeWatch.lockKinds.get(fn);
      if (kind === undefined) {
        return Object.freeze({
          ok: false,
          code: "network_error",
          detail: "unclassified_lock_kind",
        });
      }
      seen.add(fn);
      subsetLockKinds.push(Object.freeze([fn, kind] as const));
    }

    const decoyCount = activeSettings?.decoyCount ?? DEFAULT_WALLET_SETTINGS.decoyCount;
    const timeoutMs =
      computeBatchFetchTimeoutMs(decoyCount, firstNames.length) + 2 * SW_RPC_TIMEOUT_OVERHEAD_MS;

    try {
      const req: UiBridgeRequest = Object.freeze({
        channel: UI_BRIDGE_CHANNEL_TAG,
        type: "ui_fetch_quorum_notes",
        firstNames: Object.freeze([...firstNames]),
        lockKinds: Object.freeze(subsetLockKinds),
      });
      const raw = await withRpcTimeout(
        runtimeBridge.sendMessage(req),
        timeoutMs,
        "ui_rpc_timeout"
      );
      const molded = moldQuorumNotesResponse(raw);
      if (!molded.ok) {
        return Object.freeze({ ok: false, code: "network_error", detail: molded.error.code });
      }
      return molded.result;
    } catch (err) {
      if (err instanceof RpcTimeoutError) {
        return Object.freeze({ ok: false, code: "network_error", detail: "background_rpc_timeout" });
      }
      if (err instanceof ProtocolMoldError) {
        return Object.freeze({ ok: false, code: "network_error", detail: err.code });
      }
      return Object.freeze({ ok: false, code: "network_error", detail: "background_rpc_failed" });
    }
  }

  /**
   * Zero-retry transaction broadcast (`TC-03`, `SEC-01`, `SEC-02`, `SEC-09`).
   * Throws `BroadcastIndeterminateError` on any post-dispatch uncertain outcome so
   * `executeSend()` preserves `in_flight` UTXO reservations.
   */
  async function broadcastTransaction(rawTxProtoBytes: Uint8Array): Promise<BroadcastResult> {
    assertLive();
    const settings = activeSettings;
    if (settings === null) {
      throw new ProtocolMoldError("transport_not_configured", "transport_not_configured");
    }
    const enabledOrigins = settings.rpcEndpoints.filter((ep) => ep.enabled).map((ep) => ep.origin);
    if (enabledOrigins.length === 0) {
      throw new ProtocolMoldError("transport_not_configured", "transport_not_configured");
    }

    const failPreDispatch = (errorCode: string): BroadcastResult =>
      Object.freeze({
        acceptedCount: 0,
        requiredK: settings.requiredK,
        perUpstream: Object.freeze(
          enabledOrigins.map((origin) =>
            Object.freeze({ origin, ok: false as const, error: errorCode })
          )
        ),
      });

    if (
      !(rawTxProtoBytes instanceof Uint8Array) ||
      rawTxProtoBytes.byteLength === 0 ||
      rawTxProtoBytes.byteLength > MAX_RAW_TX_BYTES
    ) {
      return failPreDispatch("invalid_raw_tx");
    }

    const req: UiBridgeRequest = Object.freeze({
      channel: UI_BRIDGE_CHANNEL_TAG,
      type: "ui_broadcast_tx",
      rawTxProtoB64: encodeStrictBase64(rawTxProtoBytes),
    });

    try {
      const raw = await withRpcTimeout(
        runtimeBridge.sendMessage(req),
        broadcastRpcTimeoutMs,
        "ui_rpc_timeout"
      );
      const molded = moldUiBroadcastResponse(raw);
      if (molded.ok) {
        if (molded.result.acceptedCount > 0 || isDefinitiveZeroAcceptBroadcast(molded.result)) {
          return molded.result;
        }
        throw new BroadcastIndeterminateError(
          "indeterminate_upstream",
          "Zero upstreams accepted with non-definitive failure"
        );
      }
      if (
        molded.outcome === "pre_dispatch_rejected" &&
        PRE_DISPATCH_BROADCAST_REJECTION_CODES.has(molded.error.code)
      ) {
        return failPreDispatch(molded.error.code);
      }
      throw new BroadcastIndeterminateError(
        "indeterminate_upstream",
        `Background broadcast indeterminate: ${molded.error.code}`
      );
    } catch (err) {
      if (err instanceof BroadcastIndeterminateError) {
        throw err;
      }
      if (err instanceof RpcTimeoutError) {
        throw new BroadcastIndeterminateError("indeterminate_timeout", "UI broadcast IPC timed out");
      }
      if (err instanceof ProtocolMoldError) {
        throw new BroadcastIndeterminateError(
          "indeterminate_malformed_response",
          "Malformed UI broadcast response"
        );
      }
      throw new BroadcastIndeterminateError(
        "indeterminate_disconnect",
        "UI broadcast IPC disconnected"
      );
    }
  }

  async function checkTransactionAccepted(txId: string): Promise<TxAcceptedResult> {
    if (disposed) {
      return Object.freeze({ ok: false, code: "network_error", detail: "transport_disposed" });
    }
    if (manifestParityError !== null) {
      return Object.freeze({ ok: false, code: "network_error", detail: manifestParityError });
    }
    try {
      const req: UiBridgeRequest = Object.freeze({
        channel: UI_BRIDGE_CHANNEL_TAG,
        type: "ui_check_tx_accepted",
        txId,
      });
      const raw = await withRpcTimeout(
        runtimeBridge.sendMessage(req),
        txAcceptedRpcTimeoutMs,
        "ui_rpc_timeout"
      );
      const molded = moldTxAcceptedResponse(raw);
      if (!molded.ok) {
        return Object.freeze({ ok: false, code: "network_error", detail: molded.error.code });
      }
      return molded.result;
    } catch (err) {
      if (err instanceof RpcTimeoutError) {
        return Object.freeze({ ok: false, code: "network_error", detail: "background_rpc_timeout" });
      }
      if (err instanceof ProtocolMoldError) {
        return Object.freeze({ ok: false, code: "network_error", detail: err.code });
      }
      return Object.freeze({ ok: false, code: "network_error", detail: "background_rpc_failed" });
    }
  }

  async function resetLocalState(): Promise<void> {
    assertLive();
    const req: UiBridgeRequest = Object.freeze({
      channel: UI_BRIDGE_CHANNEL_TAG,
      type: "ui_reset_local_state",
    });
    const raw = await withRpcTimeout(
      runtimeBridge.sendMessage(req),
      controlRpcTimeoutMs,
      "ui_rpc_timeout"
    );
    const molded = moldSnapshotResponse(raw);
    if (!molded.ok) {
      throw new ProtocolMoldError(molded.error.code, molded.error.detail);
    }
    if (!disposed) {
      emitSnapshot(molded.snapshot);
    }
  }

  function getSyncSnapshot(): SyncSnapshot {
    return cachedSnapshot;
  }

  function subscribeSync(cb: (s: SyncSnapshot) => void): () => void {
    subscribers.add(cb);
    return () => {
      subscribers.delete(cb);
    };
  }

  function dispose(): void {
    if (disposed) {
      return;
    }
    disposed = true;
    activeWatch = null;
    if (reconnectTimer !== null) {
      globalThis.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    removeListener();
    if (disconnectWatchPort !== null) {
      disconnectWatchPort();
      disconnectWatchPort = null;
    }
    subscribers.clear();
  }

  return Object.freeze({
    configureTransport,
    setWatchState,
    getSyncSnapshot,
    subscribeSync,
    setWatchlist,
    fetchQuorumNotesByFirstName,
    broadcastTransaction,
    checkTransactionAccepted,
    resetLocalState,
    dispose,
  });
}
