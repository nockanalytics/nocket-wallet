/**
 * Chrome MV3 Background Service Worker UI IPC bridge (`TC-01`–`TC-05`, `SEC-01`–`SEC-10`).
 *
 * Bridges strictly authenticated top-level Popup/Sidepanel UI requests onto the
 * singleton `NocketPrivateChainTransport`, serializing cold-wake initialization,
 * config/watch-state mutations, `lockKinds` merges, and reset guards behind one mutex.
 */

import { DEFAULT_WALLET_SETTINGS } from "../kernel/settings";
import type { SyncSnapshot } from "../kernel/transport";
import {
  PRE_DISPATCH_BROADCAST_REJECTION_CODES,
  type LockKind,
} from "../transport/config";
import {
  BroadcastIndeterminateError,
  ProtocolMoldError,
  serializeQuorumNotesResult,
  serializeSyncSnapshot,
  type OffscreenErrorPayload,
} from "../transport/protocol";
import {
  EXPECTED_POPUP_PATH,
  EXPECTED_SIDEPANEL_PATH,
  isAuthorizedUiSender,
} from "../transport/sender-auth";
import {
  isUiBridgeChannelEnvelope,
  moldUiBridgeRequest,
  UI_BRIDGE_CHANNEL_TAG,
  type UiBridgeResponse,
  type UiBroadcastResponse,
  type UiSyncSnapshotEvent,
} from "../transport/ui-protocol";
import { SettingsStorageError, type SettingsStorage } from "../ui/storage";
import type { NocketPrivateChainTransport } from "./transport";

export interface BackgroundUiBridgeDeps {
  readonly transport: NocketPrivateChainTransport;
  readonly settingsStorage: SettingsStorage;
  readonly pushEvent?: (event: UiSyncSnapshotEvent) => void;
}

function errPayload(code: string): OffscreenErrorPayload {
  const safe = code.length > 0 ? code : "background_bridge_error";
  return Object.freeze({ code: safe, detail: safe });
}

function errResponse(code: string): { readonly ok: false; readonly error: OffscreenErrorPayload } {
  return Object.freeze({ ok: false, error: errPayload(code) });
}

function broadcastErrResponse(
  outcome: "pre_dispatch_rejected" | "indeterminate",
  code: string
): UiBroadcastResponse {
  return Object.freeze({ ok: false, outcome, error: errPayload(code) });
}

export class BackgroundUiBridge {
  private readonly transport: NocketPrivateChainTransport;
  private readonly settingsStorage: SettingsStorage;
  private readonly pushEvent: (event: UiSyncSnapshotEvent) => void;
  private readonly unsubscribeSync: () => void;

  private controlQueue: Promise<void> = Promise.resolve();
  private hasConfigured = false;
  private activeLockKinds = new Map<string, LockKind>();
  private inFlightBroadcasts = 0;
  private destroyed = false;

  constructor(deps: BackgroundUiBridgeDeps) {
    this.transport = deps.transport;
    this.settingsStorage = deps.settingsStorage;
    this.pushEvent =
      deps.pushEvent ??
      ((event) => {
        if (typeof chrome !== "undefined" && typeof chrome.runtime?.sendMessage === "function") {
          // Best-effort snapshot fanout; benignly rejected when no UI view is open.
          void chrome.runtime.sendMessage(event).catch(() => undefined);
        }
      });

    this.unsubscribeSync = this.transport.subscribeSync((snapshot: SyncSnapshot) => {
      if (this.destroyed) {
        return;
      }
      this.pushEvent(
        Object.freeze({
          channel: UI_BRIDGE_CHANNEL_TAG,
          type: "ui_sync_snapshot" as const,
          snapshot: serializeSyncSnapshot(snapshot),
        })
      );
    });
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.controlQueue.then(fn, fn);
    this.controlQueue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  /**
   * Must ONLY be called from inside `runSerialized()`.
   * Cold-wake initializes the singleton transport from persisted settings without wiping
   * watch state, failing closed on `corrupt_settings` (never falling back to defaults).
   */
  private async ensureConfiguredLocked(): Promise<void> {
    if (this.destroyed) {
      throw new ProtocolMoldError("bridge_destroyed", "bridge_destroyed");
    }
    if (this.hasConfigured) {
      return;
    }
    const stored = await this.settingsStorage.getSettings();
    const settings = stored ?? DEFAULT_WALLET_SETTINGS;
    await this.transport.configure(settings);
    this.hasConfigured = true;
  }

  async handleMessage(raw: unknown): Promise<UiBridgeResponse> {
    if (this.destroyed) {
      return errResponse("bridge_destroyed");
    }

    let req;
    try {
      req = moldUiBridgeRequest(raw);
    } catch (err) {
      const code = err instanceof ProtocolMoldError ? err.code : "invalid_protocol_message";
      return errResponse(code);
    }

    try {
      switch (req.type) {
        case "ui_configure": {
          const snapshot = await this.runSerialized(async () => {
            if (this.destroyed) {
              throw new ProtocolMoldError("bridge_destroyed", "bridge_destroyed");
            }
            const nextWatch =
              req.watch !== null
                ? {
                    lockKinds: new Map<string, LockKind>(req.watch.lockKinds),
                    watchlist: req.watch.firstNames,
                  }
                : undefined;
            const snap = await this.transport.configure(req.settings, nextWatch);
            this.hasConfigured = true;
            if (nextWatch !== undefined) {
              this.activeLockKinds = nextWatch.lockKinds;
            }
            return snap;
          });
          return Object.freeze({ ok: true, snapshot: serializeSyncSnapshot(snapshot) });
        }

        case "ui_set_watch_state": {
          await this.runSerialized(async () => {
            await this.ensureConfiguredLocked();
            const nextMap = new Map<string, LockKind>(req.lockKinds);
            await this.transport.setFirstNameLockKinds(nextMap);
            await this.transport.setWatchlist(req.firstNames);
            this.activeLockKinds = nextMap;
          });
          return Object.freeze({ ok: true });
        }

        case "ui_fetch_quorum_notes": {
          // Merge incoming `lockKinds` inside `controlQueue` so cold-woken SW/Offscreen
          // always has full classification without overwriting unrelated keys (`SEC-10`).
          await this.runSerialized(async () => {
            await this.ensureConfiguredLocked();
            const merged = new Map<string, LockKind>(this.activeLockKinds);
            let changed = false;
            for (const [fn, kind] of req.lockKinds) {
              const existing = merged.get(fn);
              if (existing !== undefined && existing !== kind) {
                throw new ProtocolMoldError("conflicting_lock_kind", "conflicting_lock_kind");
              }
              if (existing === undefined) {
                merged.set(fn, kind);
                changed = true;
              }
            }
            if (changed) {
              await this.transport.setFirstNameLockKinds(merged);
              this.activeLockKinds = merged;
            }
          });
          const result = await this.transport.fetchQuorumNotesByFirstName(req.firstNames);
          return Object.freeze({ ok: true, result: serializeQuorumNotesResult(result) });
        }

        case "ui_broadcast_tx": {
          // Pre-dispatch configuration check (zero network bytes sent if this fails).
          try {
            await this.runSerialized(async () => {
              await this.ensureConfiguredLocked();
            });
          } catch (err) {
            if (err instanceof SettingsStorageError) {
              return broadcastErrResponse("pre_dispatch_rejected", err.code);
            }
            if (
              err instanceof ProtocolMoldError &&
              PRE_DISPATCH_BROADCAST_REJECTION_CODES.has(err.code)
            ) {
              return broadcastErrResponse("pre_dispatch_rejected", err.code);
            }
            return broadcastErrResponse("pre_dispatch_rejected", "not_configured");
          }

          this.inFlightBroadcasts += 1;
          try {
            const result = await this.transport.broadcastTransaction(req.rawTxProtoBytes);
            return Object.freeze({ ok: true, result });
          } catch (err) {
            if (err instanceof BroadcastIndeterminateError) {
              return broadcastErrResponse("indeterminate", err.reason);
            }
            if (
              err instanceof ProtocolMoldError &&
              PRE_DISPATCH_BROADCAST_REJECTION_CODES.has(err.code)
            ) {
              return broadcastErrResponse("pre_dispatch_rejected", err.code);
            }
            return broadcastErrResponse("indeterminate", "indeterminate_upstream");
          } finally {
            this.inFlightBroadcasts -= 1;
          }
        }

        case "ui_check_tx_accepted": {
          await this.runSerialized(async () => {
            await this.ensureConfiguredLocked();
          });
          const result = await this.transport.checkTransactionAccepted(req.txId);
          return Object.freeze({ ok: true, result });
        }

        case "ui_reset_local_state": {
          const snapshot = await this.runSerialized(async () => {
            if (this.inFlightBroadcasts > 0) {
              throw new ProtocolMoldError("broadcast_in_flight", "broadcast_in_flight");
            }
            await this.ensureConfiguredLocked();
            await this.transport.resetLocalState();
            return this.transport.getSyncSnapshot();
          });
          return Object.freeze({ ok: true, snapshot: serializeSyncSnapshot(snapshot) });
        }
      }
    } catch (err) {
      if (err instanceof SettingsStorageError) {
        return errResponse(err.code);
      }
      if (err instanceof ProtocolMoldError) {
        return errResponse(err.code);
      }
      return errResponse("background_bridge_error");
    }
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.unsubscribeSync();
    this.activeLockKinds.clear();
  }
}

export interface AttachBackgroundUiBridgeOptions {
  readonly bridge: BackgroundUiBridge;
  readonly runtime?: Pick<typeof chrome.runtime, "id" | "getURL" | "onMessage">;
}

/**
 * Synchronously attach the authenticated Popup/Sidepanel `chrome.runtime.onMessage` listener.
 */
export function attachBackgroundUiBridgeListener(
  options: AttachBackgroundUiBridgeOptions
): () => void {
  const runtime =
    options.runtime ?? (typeof chrome !== "undefined" ? chrome.runtime : undefined);
  if (runtime === undefined || runtime.onMessage === undefined) {
    return () => undefined;
  }
  const expectedExtensionId = runtime.id;
  const expectedPopupUrl = runtime.getURL(EXPECTED_POPUP_PATH);
  const expectedSidepanelUrl = runtime.getURL(EXPECTED_SIDEPANEL_PATH);
  const expectedExtensionOrigin = `chrome-extension://${expectedExtensionId}`;

  const listener = (
    message: unknown,
    sender: chrome.runtime.MessageSender,
    sendResponse: (response: UiBridgeResponse) => void
  ): boolean => {
    if (
      !isAuthorizedUiSender(
        sender,
        expectedExtensionId,
        expectedExtensionOrigin,
        expectedPopupUrl,
        expectedSidepanelUrl
      ) ||
      !isUiBridgeChannelEnvelope(message)
    ) {
      return false;
    }

    void options.bridge.handleMessage(message).then(
      (response) => {
        sendResponse(response);
      },
      () => {
        sendResponse(errResponse("background_bridge_error"));
      }
    );
    return true;
  };

  runtime.onMessage.addListener(listener);
  return () => {
    runtime.onMessage.removeListener(listener);
  };
}
