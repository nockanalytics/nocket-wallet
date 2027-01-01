/**
 * Closed JSON-safe Chrome MV3 wire protocol between Popup/Sidepanel UI and
 * Background Service Worker (`TC-01`, `TC-03`, `SEC-02`, `SEC-08`).
 *
 * Uses a channel tag strictly disjoint from `OFFSCREEN_CHANNEL_TAG` and reuses
 * single-owner wire molds from `./protocol` and `../ui/storage`.
 */

import type { WalletSettings } from "../kernel/settings";
import type { BroadcastResult, SyncSnapshot } from "../kernel/transport";
import {
  parseSettingsEnvelope,
  type SerializedSettingsEnvelopeV1,
} from "../ui/storage";
import {
  buildTransportConfigFromSettings,
  MAX_FETCH_FIRST_NAMES,
  type LockKind,
} from "./config";
import {
  assertExactOwnKeys,
  decodeStrictBase64,
  deserializeSyncSnapshot,
  hasChannelTag,
  isPlainObject,
  MAX_BASE58_DIGEST_LEN,
  MAX_ERROR_CODE_LEN,
  MAX_ERROR_DETAIL_LEN,
  MAX_RAW_TX_BYTES,
  MAX_WATCHLIST_ENTRIES,
  moldBroadcastResponse,
  parseBoundedString,
  parseLockKindEntries,
  parseUniqueStringList,
  parseUntrimmedBoundedDigestString,
  ProtocolMoldError,
  type OffscreenAckResponse,
  type OffscreenErrorPayload,
  type OffscreenQuorumNotesResponse,
  type OffscreenSnapshotResponse,
  type OffscreenTxAcceptedResponse,
  type SerializedSyncSnapshot,
} from "./protocol";

export const UI_BRIDGE_CHANNEL_TAG = "nocket_wallet_ui_v1" as const;
export const UI_WATCH_PORT_NAME = "nocket_wallet_ui_watch_v1" as const;

export interface SerializedWatchState {
  readonly firstNames: readonly string[];
  readonly lockKinds: readonly (readonly [string, LockKind])[];
}

export type UiBridgeRequest =
  | {
      readonly channel: typeof UI_BRIDGE_CHANNEL_TAG;
      readonly type: "ui_configure";
      readonly settingsEnvelope: SerializedSettingsEnvelopeV1;
      readonly watch: SerializedWatchState | null;
    }
  | {
      readonly channel: typeof UI_BRIDGE_CHANNEL_TAG;
      readonly type: "ui_set_watch_state";
      readonly firstNames: readonly string[];
      readonly lockKinds: readonly (readonly [string, LockKind])[];
    }
  | {
      readonly channel: typeof UI_BRIDGE_CHANNEL_TAG;
      readonly type: "ui_fetch_quorum_notes";
      readonly firstNames: readonly string[];
      readonly lockKinds: readonly (readonly [string, LockKind])[];
    }
  | {
      readonly channel: typeof UI_BRIDGE_CHANNEL_TAG;
      readonly type: "ui_broadcast_tx";
      readonly rawTxProtoB64: string;
    }
  | {
      readonly channel: typeof UI_BRIDGE_CHANNEL_TAG;
      readonly type: "ui_check_tx_accepted";
      readonly txId: string;
    }
  | {
      readonly channel: typeof UI_BRIDGE_CHANNEL_TAG;
      readonly type: "ui_reset_local_state";
    };

export type MoldedUiBridgeRequest =
  | {
      readonly type: "ui_configure";
      readonly settings: WalletSettings;
      readonly watch: SerializedWatchState | null;
    }
  | {
      readonly type: "ui_set_watch_state";
      readonly firstNames: readonly string[];
      readonly lockKinds: readonly (readonly [string, LockKind])[];
    }
  | {
      readonly type: "ui_fetch_quorum_notes";
      readonly firstNames: readonly string[];
      readonly lockKinds: readonly (readonly [string, LockKind])[];
    }
  | {
      readonly type: "ui_broadcast_tx";
      readonly rawTxProtoBytes: Uint8Array;
    }
  | {
      readonly type: "ui_check_tx_accepted";
      readonly txId: string;
    }
  | {
      readonly type: "ui_reset_local_state";
    };

export type UiBroadcastResponse =
  | { readonly ok: true; readonly result: BroadcastResult }
  | {
      readonly ok: false;
      readonly outcome: "pre_dispatch_rejected" | "indeterminate";
      readonly error: OffscreenErrorPayload;
    };

export type UiBridgeResponse =
  | OffscreenSnapshotResponse
  | OffscreenAckResponse
  | OffscreenQuorumNotesResponse
  | UiBroadcastResponse
  | OffscreenTxAcceptedResponse;

export interface UiSyncSnapshotEvent {
  readonly channel: typeof UI_BRIDGE_CHANNEL_TAG;
  readonly type: "ui_sync_snapshot";
  readonly snapshot: SerializedSyncSnapshot;
}

export function isUiBridgeChannelEnvelope(raw: unknown): boolean {
  return hasChannelTag(raw, UI_BRIDGE_CHANNEL_TAG);
}

function assertFirstNamesCoveredByLockKinds(
  firstNames: readonly string[],
  lockKinds: readonly (readonly [string, LockKind])[],
  label: string
): void {
  const keys = new Set<string>(lockKinds.map(([fn]) => fn));
  for (const fn of firstNames) {
    if (!keys.has(fn)) {
      throw new ProtocolMoldError("unclassified_lock_kind", `${label} contains unclassified firstName`);
    }
  }
}

export function moldUiBridgeRequest(raw: unknown): MoldedUiBridgeRequest {
  if (!isPlainObject(raw) || raw["channel"] !== UI_BRIDGE_CHANNEL_TAG) {
    throw new ProtocolMoldError("invalid_protocol_message", "invalid ui bridge request envelope");
  }
  const type = raw["type"];
  switch (type) {
    case "ui_configure": {
      assertExactOwnKeys(raw, ["channel", "type", "settingsEnvelope", "watch"], "ui.configure");
      let settings: WalletSettings;
      try {
        settings = parseSettingsEnvelope(raw["settingsEnvelope"]);
      } catch {
        throw new ProtocolMoldError("invalid_settings", "invalid settingsEnvelope");
      }
      const built = buildTransportConfigFromSettings(settings);
      if (!built.ok) {
        throw new ProtocolMoldError(built.code, built.code);
      }

      let watch: SerializedWatchState | null = null;
      if (raw["watch"] !== null) {
        const wObj = assertExactOwnKeys(raw["watch"], ["firstNames", "lockKinds"], "ui.configure.watch");
        const firstNames = parseUniqueStringList(
          wObj["firstNames"],
          0,
          MAX_WATCHLIST_ENTRIES,
          MAX_BASE58_DIGEST_LEN,
          "ui.configure.watch.firstNames"
        );
        const lockKinds = parseLockKindEntries(wObj["lockKinds"], "ui.configure.watch.lockKinds");
        assertFirstNamesCoveredByLockKinds(firstNames, lockKinds, "ui.configure.watch");
        watch = Object.freeze({ firstNames, lockKinds });
      }
      return Object.freeze({ type: "ui_configure", settings, watch });
    }
    case "ui_set_watch_state": {
      assertExactOwnKeys(raw, ["channel", "type", "firstNames", "lockKinds"], "ui.set_watch_state");
      const firstNames = parseUniqueStringList(
        raw["firstNames"],
        0,
        MAX_WATCHLIST_ENTRIES,
        MAX_BASE58_DIGEST_LEN,
        "ui.set_watch_state.firstNames"
      );
      const lockKinds = parseLockKindEntries(raw["lockKinds"], "ui.set_watch_state.lockKinds");
      assertFirstNamesCoveredByLockKinds(firstNames, lockKinds, "ui.set_watch_state");
      return Object.freeze({ type: "ui_set_watch_state", firstNames, lockKinds });
    }
    case "ui_fetch_quorum_notes": {
      assertExactOwnKeys(
        raw,
        ["channel", "type", "firstNames", "lockKinds"],
        "ui.fetch_quorum_notes"
      );
      const firstNames = parseUniqueStringList(
        raw["firstNames"],
        1,
        MAX_FETCH_FIRST_NAMES,
        MAX_BASE58_DIGEST_LEN,
        "ui.fetch_quorum_notes.firstNames"
      );
      const lockKinds = parseLockKindEntries(raw["lockKinds"], "ui.fetch_quorum_notes.lockKinds");
      if (lockKinds.length === 0) {
        throw new ProtocolMoldError("unclassified_lock_kind", "ui.fetch_quorum_notes requires lockKinds");
      }
      assertFirstNamesCoveredByLockKinds(firstNames, lockKinds, "ui.fetch_quorum_notes");
      return Object.freeze({ type: "ui_fetch_quorum_notes", firstNames, lockKinds });
    }
    case "ui_broadcast_tx": {
      assertExactOwnKeys(raw, ["channel", "type", "rawTxProtoB64"], "ui.broadcast_tx");
      const rawTxProtoBytes = decodeStrictBase64(raw["rawTxProtoB64"], {
        allowEmpty: false,
        maxBytes: MAX_RAW_TX_BYTES,
      });
      return Object.freeze({ type: "ui_broadcast_tx", rawTxProtoBytes });
    }
    case "ui_check_tx_accepted": {
      assertExactOwnKeys(raw, ["channel", "type", "txId"], "ui.check_tx_accepted");
      return Object.freeze({
        type: "ui_check_tx_accepted",
        txId: parseUntrimmedBoundedDigestString(raw["txId"], "ui.check_tx_accepted.txId"),
      });
    }
    case "ui_reset_local_state": {
      assertExactOwnKeys(raw, ["channel", "type"], "ui.reset_local_state");
      return Object.freeze({ type: "ui_reset_local_state" });
    }
    default:
      throw new ProtocolMoldError("invalid_protocol_message", "unknown ui bridge request type");
  }
}

export function moldUiBroadcastResponse(raw: unknown): UiBroadcastResponse {
  if (!isPlainObject(raw)) {
    throw new ProtocolMoldError("invalid_protocol_message", "ui broadcast response must be plain object");
  }
  if (raw["ok"] === true) {
    const molded = moldBroadcastResponse(raw);
    if (!molded.ok) {
      throw new ProtocolMoldError("invalid_protocol_message", "unexpected broadcast response branch");
    }
    return molded;
  }
  if (raw["ok"] === false) {
    assertExactOwnKeys(raw, ["ok", "outcome", "error"], "uiBroadcastResponse.err");
    const outcome = raw["outcome"];
    if (outcome !== "pre_dispatch_rejected" && outcome !== "indeterminate") {
      throw new ProtocolMoldError("invalid_protocol_message", "uiBroadcastResponse.outcome invalid");
    }
    const errObj = assertExactOwnKeys(raw["error"], ["code", "detail"], "uiBroadcastResponse.error");
    return Object.freeze({
      ok: false,
      outcome,
      error: Object.freeze({
        code: parseBoundedString(errObj["code"], 1, MAX_ERROR_CODE_LEN, "uiBroadcastResponse.error.code"),
        detail: parseBoundedString(
          errObj["detail"],
          1,
          MAX_ERROR_DETAIL_LEN,
          "uiBroadcastResponse.error.detail"
        ),
      }),
    });
  }
  throw new ProtocolMoldError("invalid_protocol_message", "uiBroadcastResponse.ok must be boolean");
}

export function moldUiSyncSnapshotEvent(raw: unknown): SyncSnapshot | null {
  if (
    !isPlainObject(raw) ||
    raw["channel"] !== UI_BRIDGE_CHANNEL_TAG ||
    raw["type"] !== "ui_sync_snapshot"
  ) {
    return null;
  }
  assertExactOwnKeys(raw, ["channel", "type", "snapshot"], "ui.event.sync_snapshot");
  return deserializeSyncSnapshot(raw["snapshot"]);
}
