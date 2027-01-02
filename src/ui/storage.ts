/**
 * Strictly molded persistence adapters for `WalletSettings` and cached `AccountUtxoState`.
 *
 * Security invariants:
 * - Sole disk owner of `WalletSettings` (`WalletVault` does not persist settings).
 * - Versioned envelopes (`version: 1`) with exact key validation and absent-vs-`null` distinction.
 * - All `bigint` fields serialized as canonical base-10 decimal strings and validated strictly
 *   via `/^\d+$/` before `parseNicksString`.
 * - Full cross-field `TrackedNote <-> ReservationRecord` consistency and value conservation checks
 *   on UTXO load; fails closed with `UtxoStorageError` on any corruption or tamper.
 * - UTXO storage keys hash the account PKH suffix via SHA-256 so plaintext PKHs do not appear
 *   in `chrome.storage.local` key names.
 * - `clearAll()` removes strictly prefix-matched `nocket_wallet_utxo_v1:*` keys and NEVER calls
 *   `area.clear()`, preserving the encrypted vault and user settings.
 */

import { GOLDILOCKS_PRIME, parseNicksString } from "../kernel/nicks";
import { validateSettings, type DecoyCount, type NetworkId, type RpcEndpointConfig, type WalletSettings } from "../kernel/settings";
import type { SpendableNote } from "../kernel/transport";
import {
  MAX_ACTIVITY_ENTRIES,
  createEmptyAccountUtxoState,
  type AccountUtxoState,
  type ActivityEntry,
  type ActivityFailureReason,
  type ReservationRecord,
  type TrackedNote,
} from "../kernel/utxo";
import {
  decryptUtxoCachePayload,
  encryptUtxoCachePayload,
} from "../vault/crypto";
import type { UtxoStateStore } from "../vault/send";

export const SETTINGS_STORAGE_KEY = "nocket_wallet_settings_v1";
export const UTXO_STORAGE_KEY_PREFIX = "nocket_wallet_utxo_v1:";

export type SettingsStorageErrorCode = "corrupt_settings" | "storage_unavailable";
export type UtxoStorageErrorCode = "corrupt_utxo_state" | "storage_unavailable";

export class SettingsStorageError extends Error {
  readonly code: SettingsStorageErrorCode;

  constructor(code: SettingsStorageErrorCode, message: string) {
    super(message);
    this.name = "SettingsStorageError";
    this.code = code;
  }
}

export class UtxoStorageError extends Error {
  readonly code: UtxoStorageErrorCode;

  constructor(code: UtxoStorageErrorCode, message: string) {
    super(message);
    this.name = "UtxoStorageError";
    this.code = code;
  }
}

export interface SettingsStorage {
  getSettings(): Promise<WalletSettings | null>;
  setSettings(settings: WalletSettings): Promise<void>;
  clearSettings(): Promise<void>;
}

export interface PersistentUtxoStateStore extends UtxoStateStore {
  clearAll(): Promise<void>;
  getStorageKey(accountPkh: string): Promise<string>;
  /**
   * Optional AES-256-GCM cache-key provider derived from the unlocked vault session.
   * When bound, all UTXO state payloads are encrypted at rest (`version: 2`) and
   * plaintext/tampered entries fail closed with `UtxoStorageError("corrupt_utxo_state")`.
   */
  setCacheKeyProvider?(provider: (() => CryptoKey) | null): void;
  /** Optional observer notified with the exact raw stored envelope immediately before write. */
  setEnvelopeObserver?(observer: ((key: string, rawEnvelope: unknown) => void) | null): void;
}

const STRICT_DECIMAL_RE = /^\d+$/;

/**
 * Strictly parse an unpadded canonical base-10 decimal string (rejects whitespace, hex,
 * signs, empty strings, and non-strings) into a non-negative `bigint`.
 */
export function parseStrictDecimalBigInt(raw: unknown): bigint | null {
  if (typeof raw !== "string" || !STRICT_DECIMAL_RE.test(raw)) {
    return null;
  }
  try {
    return parseNicksString(raw);
  } catch {
    return null;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(obj: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(obj);
  if (keys.length !== expected.length) {
    return false;
  }
  for (const key of expected) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) {
      return false;
    }
  }
  return true;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i];
    if (b === undefined) {
      break;
    }
    out += b.toString(16).padStart(2, "0");
  }
  return out;
}

/**
 * Compute the hashed storage key for an account's cached UTXO state so plaintext PKHs
 * do not appear in storage key names.
 */
export async function computeUtxoStorageKey(accountPkh: string): Promise<string> {
  const encoded = new TextEncoder().encode(`nocket_utxo_v1:${accountPkh}`);
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  return `${UTXO_STORAGE_KEY_PREFIX}${bytesToHex(new Uint8Array(digest))}`;
}

// ---------------------------------------------------------------------------
// Settings Envelope Molding
// ---------------------------------------------------------------------------

interface SerializedSettingsPayload {
  readonly networkId: NetworkId;
  readonly rpcEndpoints: readonly RpcEndpointConfig[];
  readonly requiredK: number;
  readonly mirrorOrigin: string;
  readonly decoyCount: DecoyCount;
  readonly coinbaseTimelockBlocksStr: string;
  readonly autoLockMinutes: number;
  readonly fiatPriceEnabled: boolean;
}

export interface SerializedSettingsEnvelopeV1 {
  readonly version: 1;
  readonly settings: SerializedSettingsPayload;
}

const SETTINGS_ENVELOPE_KEYS = ["version", "settings"] as const;
const SETTINGS_PAYLOAD_KEYS = [
  "networkId",
  "rpcEndpoints",
  "requiredK",
  "mirrorOrigin",
  "decoyCount",
  "coinbaseTimelockBlocksStr",
  "autoLockMinutes",
  "fiatPriceEnabled",
] as const;
const RPC_ENDPOINT_KEYS = ["origin", "label", "enabled"] as const;

export function serializeSettingsEnvelope(settings: WalletSettings): SerializedSettingsEnvelopeV1 {
  const validated = validateSettings(settings);
  if (!validated.ok) {
    throw new SettingsStorageError("corrupt_settings", "Refusing to persist invalid settings");
  }
  const s = validated.settings;
  return {
    version: 1,
    settings: {
      networkId: s.networkId,
      rpcEndpoints: s.rpcEndpoints.map((ep) => ({
        origin: ep.origin,
        label: ep.label,
        enabled: ep.enabled,
      })),
      requiredK: s.requiredK,
      mirrorOrigin: s.mirrorOrigin,
      decoyCount: s.decoyCount,
      coinbaseTimelockBlocksStr: s.coinbaseTimelockBlocks.toString(),
      autoLockMinutes: s.autoLockMinutes,
      fiatPriceEnabled: s.fiatPriceEnabled,
    },
  };
}

export function parseSettingsEnvelope(raw: unknown): WalletSettings {
  if (!isPlainRecord(raw) || !hasExactKeys(raw, SETTINGS_ENVELOPE_KEYS) || raw["version"] !== 1) {
    throw new SettingsStorageError("corrupt_settings", "Stored settings envelope is corrupt");
  }
  const inner = raw["settings"];
  if (!isPlainRecord(inner) || !hasExactKeys(inner, SETTINGS_PAYLOAD_KEYS)) {
    throw new SettingsStorageError("corrupt_settings", "Stored settings payload is corrupt");
  }

  const timelock = parseStrictDecimalBigInt(inner["coinbaseTimelockBlocksStr"]);
  if (timelock === null) {
    throw new SettingsStorageError("corrupt_settings", "Stored coinbase timelock is invalid");
  }

  const rawEndpoints = inner["rpcEndpoints"];
  if (!Array.isArray(rawEndpoints)) {
    throw new SettingsStorageError("corrupt_settings", "Stored rpcEndpoints is invalid");
  }
  const endpoints: RpcEndpointConfig[] = [];
  for (const ep of rawEndpoints) {
    if (!isPlainRecord(ep) || !hasExactKeys(ep, RPC_ENDPOINT_KEYS)) {
      throw new SettingsStorageError("corrupt_settings", "Stored RPC endpoint entry is corrupt");
    }
    if (
      typeof ep["origin"] !== "string" ||
      typeof ep["label"] !== "string" ||
      typeof ep["enabled"] !== "boolean"
    ) {
      throw new SettingsStorageError("corrupt_settings", "Stored RPC endpoint fields are invalid");
    }
    endpoints.push({
      origin: ep["origin"],
      label: ep["label"],
      enabled: ep["enabled"],
    });
  }

  const networkId = inner["networkId"];
  const requiredK = inner["requiredK"];
  const mirrorOrigin = inner["mirrorOrigin"];
  const decoyCount = inner["decoyCount"];
  const autoLockMinutes = inner["autoLockMinutes"];
  const fiatPriceEnabled = inner["fiatPriceEnabled"];

  if (
    (networkId !== "mainnet" && networkId !== "testnet") ||
    typeof requiredK !== "number" ||
    typeof mirrorOrigin !== "string" ||
    (decoyCount !== 0 && decoyCount !== 4 && decoyCount !== 8) ||
    typeof autoLockMinutes !== "number" ||
    typeof fiatPriceEnabled !== "boolean"
  ) {
    throw new SettingsStorageError("corrupt_settings", "Stored settings field types are invalid");
  }

  const validated = validateSettings({
    networkId,
    rpcEndpoints: endpoints,
    requiredK,
    mirrorOrigin,
    decoyCount,
    coinbaseTimelockBlocks: timelock,
    autoLockMinutes,
    fiatPriceEnabled,
  });
  if (!validated.ok) {
    throw new SettingsStorageError("corrupt_settings", "Stored settings failed validation");
  }
  return validated.settings;
}

export class ChromeLocalSettingsStorage implements SettingsStorage {
  private readonly area: chrome.storage.StorageArea;
  private readonly key: string;

  constructor(area?: chrome.storage.StorageArea, key = SETTINGS_STORAGE_KEY) {
    if (area !== undefined) {
      this.area = area;
    } else if (typeof chrome !== "undefined" && chrome.storage?.local !== undefined) {
      this.area = chrome.storage.local;
    } else {
      throw new SettingsStorageError(
        "storage_unavailable",
        "chrome.storage.local is unavailable in this environment"
      );
    }
    this.key = key;
  }

  async getSettings(): Promise<WalletSettings | null> {
    const result = await this.area.get(this.key);
    if (!Object.prototype.hasOwnProperty.call(result, this.key) || result[this.key] === undefined) {
      return null;
    }
    return parseSettingsEnvelope(result[this.key]);
  }

  async setSettings(settings: WalletSettings): Promise<void> {
    const envelope = serializeSettingsEnvelope(settings);
    await this.area.set({ [this.key]: envelope });
  }

  async clearSettings(): Promise<void> {
    await this.area.remove(this.key);
  }
}

export class MemorySettingsStorage implements SettingsStorage {
  private rawJson: string | null = null;
  private hasValue = false;

  async getSettings(): Promise<WalletSettings | null> {
    if (!this.hasValue) {
      return null;
    }
    if (this.rawJson === null) {
      throw new SettingsStorageError("corrupt_settings", "Stored settings value is null");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(this.rawJson);
    } catch {
      throw new SettingsStorageError("corrupt_settings", "Stored settings JSON is malformed");
    }
    return parseSettingsEnvelope(parsed);
  }

  async setSettings(settings: WalletSettings): Promise<void> {
    const envelope = serializeSettingsEnvelope(settings);
    this.rawJson = JSON.stringify(envelope);
    this.hasValue = true;
  }

  async clearSettings(): Promise<void> {
    this.rawJson = null;
    this.hasValue = false;
  }

  /** Test helper to inject raw/corrupt JSON directly. */
  writeRawJsonForTest(json: string | null): void {
    this.rawJson = json;
    this.hasValue = true;
  }
}

// ---------------------------------------------------------------------------
// UTXO State Envelope Molding (Fail-Closed Cross-Field Invariants)
// ---------------------------------------------------------------------------

const UTXO_ENVELOPE_KEYS = [
  "version",
  "accountId",
  "provenance",
  "notes",
  "reservations",
  "activities",
  "lastReconciledHeightStr",
  "lastReconciledBlockId",
] as const;

const TRACKED_NOTE_KEYS = [
  "note",
  "lifecycle",
  "reservedByTxId",
  "discoveredAtMs",
  "spentAtHeightStr",
] as const;

const SPENDABLE_NOTE_KEYS = [
  "noteId",
  "version",
  "originPageStr",
  "nameFirst",
  "nameLast",
  "assetsNicksStr",
  "noteData",
  "protoNoteB64",
  "lockKind",
] as const;

const NOTE_DATA_ENTRY_KEYS = ["key", "blobB64"] as const;

const RESERVATION_KEYS = [
  "txId",
  "inputNoteIds",
  "recipientPkh",
  "amountNicksStr",
  "feeNicksStr",
  "changeNicksStr",
  "createdAtMs",
  "status",
] as const;

const ACTIVITY_KEYS = [
  "id",
  "direction",
  "status",
  "amountNicksStr",
  "feeNicksStr",
  "counterpartyPkh",
  "heightStr",
  "timestampMs",
  "noteIds",
  "lockKind",
  "failureReason",
] as const;

export function serializeUtxoEnvelope(state: AccountUtxoState): Record<string, unknown> {
  return {
    version: 1,
    accountId: state.accountId,
    provenance: state.provenance,
    notes: Array.from(state.notes.values()).map((t) => ({
      note: {
        noteId: t.note.noteId,
        version: t.note.version,
        originPageStr: t.note.originPage.toString(),
        nameFirst: t.note.nameFirst,
        nameLast: t.note.nameLast,
        assetsNicksStr: t.note.assetsNicks.toString(),
        noteData: t.note.noteData.map((nd) => ({ key: nd.key, blobB64: nd.blobB64 })),
        protoNoteB64: t.note.protoNoteB64,
        lockKind: t.note.lockKind,
      },
      lifecycle: t.lifecycle,
      reservedByTxId: t.reservedByTxId,
      discoveredAtMs: t.discoveredAtMs,
      spentAtHeightStr: t.spentAtHeight === null ? null : t.spentAtHeight.toString(),
    })),
    reservations: Array.from(state.reservations.values()).map((r) => ({
      txId: r.txId,
      inputNoteIds: [...r.inputNoteIds],
      recipientPkh: r.recipientPkh,
      amountNicksStr: r.amountNicks.toString(),
      feeNicksStr: r.feeNicks.toString(),
      changeNicksStr: r.changeNicks.toString(),
      createdAtMs: r.createdAtMs,
      status: r.status,
    })),
    activities: state.activities.map((a) => ({
      id: a.id,
      direction: a.direction,
      status: a.status,
      amountNicksStr: a.amountNicks.toString(),
      feeNicksStr: a.feeNicks === null ? null : a.feeNicks.toString(),
      counterpartyPkh: a.counterpartyPkh,
      heightStr: a.height === null ? null : a.height.toString(),
      timestampMs: a.timestampMs,
      noteIds: [...a.noteIds],
      lockKind: a.lockKind,
      failureReason: a.failureReason,
    })),
    lastReconciledHeightStr:
      state.lastReconciledHeight === null ? null : state.lastReconciledHeight.toString(),
    lastReconciledBlockId: state.lastReconciledBlockId,
  };
}

function parseFailureReason(raw: unknown): ActivityFailureReason | null {
  if (raw === null) {
    return null;
  }
  if (!isPlainRecord(raw)) {
    throw new UtxoStorageError("corrupt_utxo_state", "Stored activity failureReason is corrupt");
  }
  const kind = raw["kind"];
  if (
    kind === "reorged_out" ||
    kind === "input_orphaned_by_reorg" ||
    kind === "input_spent_externally"
  ) {
    if (!hasExactKeys(raw, ["kind"])) {
      throw new UtxoStorageError("corrupt_utxo_state", "Unexpected keys in activity failureReason");
    }
    return Object.freeze({ kind });
  }
  if (kind === "rollback") {
    if (!hasExactKeys(raw, ["kind", "detail"]) || typeof raw["detail"] !== "string") {
      throw new UtxoStorageError("corrupt_utxo_state", "Invalid rollback failureReason");
    }
    return Object.freeze({ kind: "rollback", detail: raw["detail"] });
  }
  throw new UtxoStorageError("corrupt_utxo_state", "Unknown activity failureReason kind");
}

function parseSpendableNote(raw: unknown): SpendableNote {
  if (!isPlainRecord(raw) || !hasExactKeys(raw, SPENDABLE_NOTE_KEYS)) {
    throw new UtxoStorageError("corrupt_utxo_state", "Stored SpendableNote is corrupt");
  }
  if (raw["version"] !== 1) {
    throw new UtxoStorageError("corrupt_utxo_state", "Unsupported note version");
  }
  const nameFirst = raw["nameFirst"];
  const nameLast = raw["nameLast"];
  const noteId = raw["noteId"];
  const protoNoteB64 = raw["protoNoteB64"];
  const lockKind = raw["lockKind"];
  if (
    typeof nameFirst !== "string" ||
    nameFirst.length === 0 ||
    typeof nameLast !== "string" ||
    nameLast.length === 0 ||
    typeof noteId !== "string" ||
    noteId !== `${nameFirst}:${nameLast}` ||
    typeof protoNoteB64 !== "string" ||
    protoNoteB64.length === 0 ||
    (lockKind !== "simple" && lockKind !== "coinbase")
  ) {
    throw new UtxoStorageError("corrupt_utxo_state", "Stored SpendableNote fields are invalid");
  }

  const originPage = parseStrictDecimalBigInt(raw["originPageStr"]);
  const assetsNicks = parseStrictDecimalBigInt(raw["assetsNicksStr"]);
  if (originPage === null || assetsNicks === null || assetsNicks >= GOLDILOCKS_PRIME) {
    throw new UtxoStorageError("corrupt_utxo_state", "Stored SpendableNote numeric fields invalid");
  }

  const rawNoteData = raw["noteData"];
  if (!Array.isArray(rawNoteData)) {
    throw new UtxoStorageError("corrupt_utxo_state", "Stored noteData is not an array");
  }
  const noteData: { readonly key: string; readonly blobB64: string }[] = [];
  for (const entry of rawNoteData) {
    if (
      !isPlainRecord(entry) ||
      !hasExactKeys(entry, NOTE_DATA_ENTRY_KEYS) ||
      typeof entry["key"] !== "string" ||
      typeof entry["blobB64"] !== "string"
    ) {
      throw new UtxoStorageError("corrupt_utxo_state", "Stored noteData entry is corrupt");
    }
    noteData.push(Object.freeze({ key: entry["key"], blobB64: entry["blobB64"] }));
  }

  return Object.freeze({
    noteId,
    version: 1,
    originPage,
    nameFirst,
    nameLast,
    assetsNicks,
    noteData: Object.freeze(noteData),
    protoNoteB64,
    lockKind,
  });
}

function parseUtxoEnvelope(raw: unknown, expectedAccountPkh: string): AccountUtxoState {
  if (!isPlainRecord(raw) || !hasExactKeys(raw, UTXO_ENVELOPE_KEYS) || raw["version"] !== 1) {
    throw new UtxoStorageError("corrupt_utxo_state", "Stored UTXO envelope is corrupt");
  }
  const accountId = raw["accountId"];
  const provenance = raw["provenance"];
  if (typeof accountId !== "string" || accountId !== expectedAccountPkh) {
    throw new UtxoStorageError("corrupt_utxo_state", "Stored UTXO accountId mismatch");
  }
  if (typeof provenance !== "string") {
    throw new UtxoStorageError("corrupt_utxo_state", "Stored UTXO provenance is invalid");
  }

  const rawHeight = raw["lastReconciledHeightStr"];
  const rawBlockId = raw["lastReconciledBlockId"];
  let lastReconciledHeight: bigint | null = null;
  let lastReconciledBlockId: string | null = null;
  if (rawHeight === null && rawBlockId === null) {
    lastReconciledHeight = null;
    lastReconciledBlockId = null;
  } else if (typeof rawHeight === "string" && typeof rawBlockId === "string" && rawBlockId.length > 0) {
    const parsedH = parseStrictDecimalBigInt(rawHeight);
    if (parsedH === null || provenance.length === 0) {
      throw new UtxoStorageError("corrupt_utxo_state", "Stored reconciled height or provenance invalid");
    }
    lastReconciledHeight = parsedH;
    lastReconciledBlockId = rawBlockId;
  } else {
    throw new UtxoStorageError("corrupt_utxo_state", "Stored lastReconciledHeight/BlockId mismatch");
  }

  const rawNotes = raw["notes"];
  const rawReservations = raw["reservations"];
  const rawActivities = raw["activities"];
  if (!Array.isArray(rawNotes) || !Array.isArray(rawReservations) || !Array.isArray(rawActivities)) {
    throw new UtxoStorageError("corrupt_utxo_state", "Stored UTXO collections are corrupt");
  }
  if (rawActivities.length > MAX_ACTIVITY_ENTRIES) {
    throw new UtxoStorageError("corrupt_utxo_state", "Stored activity list exceeds maximum bound");
  }

  const notes = new Map<string, TrackedNote>();
  for (const item of rawNotes) {
    if (!isPlainRecord(item) || !hasExactKeys(item, TRACKED_NOTE_KEYS)) {
      throw new UtxoStorageError("corrupt_utxo_state", "Stored TrackedNote is corrupt");
    }
    const note = parseSpendableNote(item["note"]);
    if (notes.has(note.noteId)) {
      throw new UtxoStorageError("corrupt_utxo_state", "Duplicate noteId in stored UTXO state");
    }
    const lifecycle = item["lifecycle"];
    const reservedByTxId = item["reservedByTxId"];
    const discoveredAtMs = item["discoveredAtMs"];
    const rawSpentAt = item["spentAtHeightStr"];

    if (
      (lifecycle !== "available" && lifecycle !== "in_flight" && lifecycle !== "spent") ||
      typeof discoveredAtMs !== "number" ||
      !Number.isSafeInteger(discoveredAtMs) ||
      discoveredAtMs < 0
    ) {
      throw new UtxoStorageError("corrupt_utxo_state", "Stored TrackedNote metadata is invalid");
    }

    if (lifecycle === "in_flight") {
      if (typeof reservedByTxId !== "string" || reservedByTxId.length === 0) {
        throw new UtxoStorageError("corrupt_utxo_state", "in_flight note missing reservedByTxId");
      }
    } else if (reservedByTxId !== null) {
      throw new UtxoStorageError("corrupt_utxo_state", "Non-in_flight note has reservedByTxId");
    }

    let spentAtHeight: bigint | null = null;
    if (lifecycle === "spent") {
      spentAtHeight = parseStrictDecimalBigInt(rawSpentAt);
      if (spentAtHeight === null) {
        throw new UtxoStorageError("corrupt_utxo_state", "spent note missing valid spentAtHeight");
      }
    } else if (rawSpentAt !== null) {
      throw new UtxoStorageError("corrupt_utxo_state", "Non-spent note has spentAtHeight");
    }

    notes.set(
      note.noteId,
      Object.freeze({
        note,
        lifecycle,
        reservedByTxId: lifecycle === "in_flight" ? (reservedByTxId as string) : null,
        discoveredAtMs,
        spentAtHeight,
      })
    );
  }

  const reservations = new Map<string, ReservationRecord>();
  for (const item of rawReservations) {
    if (!isPlainRecord(item) || !hasExactKeys(item, RESERVATION_KEYS)) {
      throw new UtxoStorageError("corrupt_utxo_state", "Stored ReservationRecord is corrupt");
    }
    const txId = item["txId"];
    const recipientPkh = item["recipientPkh"];
    const createdAtMs = item["createdAtMs"];
    const status = item["status"];
    const rawInputNoteIds = item["inputNoteIds"];
    if (
      typeof txId !== "string" ||
      txId.length === 0 ||
      reservations.has(txId) ||
      typeof recipientPkh !== "string" ||
      recipientPkh.length === 0 ||
      typeof createdAtMs !== "number" ||
      !Number.isSafeInteger(createdAtMs) ||
      createdAtMs < 0 ||
      (status !== "reserved" && status !== "broadcasted") ||
      !Array.isArray(rawInputNoteIds) ||
      rawInputNoteIds.length === 0
    ) {
      throw new UtxoStorageError("corrupt_utxo_state", "Stored ReservationRecord fields invalid");
    }

    const inputNoteIds: string[] = [];
    const seenInputs = new Set<string>();
    for (const nid of rawInputNoteIds) {
      if (typeof nid !== "string" || nid.length === 0 || seenInputs.has(nid)) {
        throw new UtxoStorageError("corrupt_utxo_state", "Stored reservation inputNoteIds invalid");
      }
      seenInputs.add(nid);
      inputNoteIds.push(nid);
    }

    const amountNicks = parseStrictDecimalBigInt(item["amountNicksStr"]);
    const feeNicks = parseStrictDecimalBigInt(item["feeNicksStr"]);
    const changeNicks = parseStrictDecimalBigInt(item["changeNicksStr"]);
    if (amountNicks === null || amountNicks <= 0n || feeNicks === null || changeNicks === null) {
      throw new UtxoStorageError("corrupt_utxo_state", "Stored reservation amounts invalid");
    }

    // Verify every reserved input note exists, is `in_flight` for this txId, and conserves value.
    let inputSum = 0n;
    for (const nid of inputNoteIds) {
      const tracked = notes.get(nid);
      if (
        tracked === undefined ||
        tracked.lifecycle !== "in_flight" ||
        tracked.reservedByTxId !== txId
      ) {
        throw new UtxoStorageError(
          "corrupt_utxo_state",
          "Stored reservation references non-in_flight or mismatched note"
        );
      }
      inputSum += tracked.note.assetsNicks;
    }
    if (inputSum !== amountNicks + feeNicks + changeNicks) {
      throw new UtxoStorageError(
        "corrupt_utxo_state",
        "Stored reservation fails exact BigInt value conservation"
      );
    }

    reservations.set(
      txId,
      Object.freeze({
        txId,
        inputNoteIds: Object.freeze(inputNoteIds),
        recipientPkh,
        amountNicks,
        feeNicks,
        changeNicks,
        createdAtMs,
        status,
      })
    );
  }

  // Bidirectional check: every `in_flight` note must belong to a live reservation listing it.
  for (const tracked of notes.values()) {
    if (tracked.lifecycle === "in_flight") {
      const res = tracked.reservedByTxId === null ? undefined : reservations.get(tracked.reservedByTxId);
      if (res === undefined || !res.inputNoteIds.includes(tracked.note.noteId)) {
        throw new UtxoStorageError(
          "corrupt_utxo_state",
          "Stored in_flight note has no matching reservation"
        );
      }
    }
  }

  const activities: ActivityEntry[] = [];
  for (const item of rawActivities) {
    if (!isPlainRecord(item) || !hasExactKeys(item, ACTIVITY_KEYS)) {
      throw new UtxoStorageError("corrupt_utxo_state", "Stored ActivityEntry is corrupt");
    }
    const id = item["id"];
    const direction = item["direction"];
    const status = item["status"];
    const counterpartyPkh = item["counterpartyPkh"];
    const timestampMs = item["timestampMs"];
    const rawNoteIds = item["noteIds"];
    const lockKind = item["lockKind"];

    if (
      typeof id !== "string" ||
      id.length === 0 ||
      (direction !== "incoming" && direction !== "outgoing") ||
      (status !== "pending" && status !== "confirmed" && status !== "failed") ||
      (counterpartyPkh !== null && typeof counterpartyPkh !== "string") ||
      typeof timestampMs !== "number" ||
      !Number.isSafeInteger(timestampMs) ||
      timestampMs < 0 ||
      !Array.isArray(rawNoteIds) ||
      (lockKind !== null && lockKind !== "simple" && lockKind !== "coinbase")
    ) {
      throw new UtxoStorageError("corrupt_utxo_state", "Stored ActivityEntry fields invalid");
    }

    const noteIds: string[] = [];
    for (const nid of rawNoteIds) {
      if (typeof nid !== "string" || nid.length === 0) {
        throw new UtxoStorageError("corrupt_utxo_state", "Stored ActivityEntry noteIds invalid");
      }
      noteIds.push(nid);
    }

    const amountNicks = parseStrictDecimalBigInt(item["amountNicksStr"]);
    const feeNicks =
      item["feeNicksStr"] === null ? null : parseStrictDecimalBigInt(item["feeNicksStr"]);
    const height = item["heightStr"] === null ? null : parseStrictDecimalBigInt(item["heightStr"]);
    if (
      amountNicks === null ||
      (item["feeNicksStr"] !== null && feeNicks === null) ||
      (item["heightStr"] !== null && height === null)
    ) {
      throw new UtxoStorageError("corrupt_utxo_state", "Stored ActivityEntry numeric fields invalid");
    }

    const failureReason = parseFailureReason(item["failureReason"]);

    activities.push(
      Object.freeze({
        id,
        direction,
        status,
        amountNicks,
        feeNicks,
        counterpartyPkh,
        height,
        timestampMs,
        noteIds: Object.freeze(noteIds),
        lockKind,
        failureReason,
      })
    );
  }

  return Object.freeze({
    accountId,
    provenance,
    notes,
    reservations,
    activities: Object.freeze(activities),
    lastReconciledHeight,
    lastReconciledBlockId,
  });
}

async function decodeStoredUtxoEnvelope(
  rawStored: unknown,
  storageKey: string,
  accountPkh: string,
  cacheKeyProvider: (() => CryptoKey) | null
): Promise<AccountUtxoState> {
  if (cacheKeyProvider !== null) {
    const cacheKey = cacheKeyProvider();
    let plaintext: string;
    try {
      plaintext = await decryptUtxoCachePayload(cacheKey, storageKey, rawStored);
    } catch {
      throw new UtxoStorageError("corrupt_utxo_state", "Encrypted UTXO cache failed verification");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(plaintext);
    } catch {
      throw new UtxoStorageError("corrupt_utxo_state", "Decrypted UTXO cache JSON is malformed");
    }
    return parseUtxoEnvelope(parsed, accountPkh);
  }
  return parseUtxoEnvelope(rawStored, accountPkh);
}

async function encodeStoredUtxoEnvelope(
  state: AccountUtxoState,
  storageKey: string,
  accountPkh: string,
  cacheKeyProvider: (() => CryptoKey) | null
): Promise<unknown> {
  if (state.accountId !== accountPkh) {
    throw new UtxoStorageError("corrupt_utxo_state", "Refusing to store mismatched accountId");
  }
  const plainEnvelope = serializeUtxoEnvelope(state);
  return cacheKeyProvider !== null
    ? encryptUtxoCachePayload(cacheKeyProvider(), storageKey, JSON.stringify(plainEnvelope))
    : plainEnvelope;
}

export class ChromeLocalUtxoStateStore implements PersistentUtxoStateStore {
  private readonly area: chrome.storage.StorageArea;
  private cacheKeyProvider: (() => CryptoKey) | null = null;
  private envelopeObserver: ((key: string, rawEnvelope: unknown) => void) | null = null;

  constructor(area?: chrome.storage.StorageArea, cacheKeyProvider?: () => CryptoKey) {
    if (area !== undefined) {
      this.area = area;
    } else if (typeof chrome !== "undefined" && chrome.storage?.local !== undefined) {
      this.area = chrome.storage.local;
    } else {
      throw new UtxoStorageError(
        "storage_unavailable",
        "chrome.storage.local is unavailable in this environment"
      );
    }
    this.cacheKeyProvider = cacheKeyProvider ?? null;
  }

  setCacheKeyProvider(provider: (() => CryptoKey) | null): void {
    this.cacheKeyProvider = provider;
  }

  setEnvelopeObserver(observer: ((key: string, rawEnvelope: unknown) => void) | null): void {
    this.envelopeObserver = observer;
  }

  getStorageKey(accountPkh: string): Promise<string> {
    return computeUtxoStorageKey(accountPkh);
  }

  async getState(accountPkh: string): Promise<AccountUtxoState> {
    const key = await this.getStorageKey(accountPkh);
    const result = await this.area.get(key);
    if (!Object.prototype.hasOwnProperty.call(result, key) || result[key] === undefined) {
      return createEmptyAccountUtxoState(accountPkh, "");
    }
    return decodeStoredUtxoEnvelope(result[key], key, accountPkh, this.cacheKeyProvider);
  }

  async setState(accountPkh: string, state: AccountUtxoState): Promise<void> {
    const key = await this.getStorageKey(accountPkh);
    const toStore = await encodeStoredUtxoEnvelope(state, key, accountPkh, this.cacheKeyProvider);
    this.envelopeObserver?.(key, toStore);
    await this.area.set({ [key]: toStore });
  }

  async clearAll(): Promise<void> {
    // Prefix-filtered removal ONLY; NEVER call `area.clear()` which would destroy the vault.
    const all = await this.area.get(null);
    const keysToRemove = Object.keys(all).filter((k) => k.startsWith(UTXO_STORAGE_KEY_PREFIX));
    if (keysToRemove.length > 0) {
      await this.area.remove(keysToRemove);
    }
  }
}

export class MemoryUtxoStateStore implements PersistentUtxoStateStore {
  private readonly store = new Map<string, string | null>();
  private cacheKeyProvider: (() => CryptoKey) | null = null;
  private envelopeObserver: ((key: string, rawEnvelope: unknown) => void) | null = null;

  constructor(cacheKeyProvider?: () => CryptoKey) {
    this.cacheKeyProvider = cacheKeyProvider ?? null;
  }

  setCacheKeyProvider(provider: (() => CryptoKey) | null): void {
    this.cacheKeyProvider = provider;
  }

  setEnvelopeObserver(observer: ((key: string, rawEnvelope: unknown) => void) | null): void {
    this.envelopeObserver = observer;
  }

  getStorageKey(accountPkh: string): Promise<string> {
    return computeUtxoStorageKey(accountPkh);
  }

  async getState(accountPkh: string): Promise<AccountUtxoState> {
    const key = await this.getStorageKey(accountPkh);
    if (!this.store.has(key)) {
      return createEmptyAccountUtxoState(accountPkh, "");
    }
    const rawJson = this.store.get(key);
    if (rawJson === undefined || rawJson === null) {
      throw new UtxoStorageError("corrupt_utxo_state", "Stored UTXO value is null");
    }
    let parsedOuter: unknown;
    try {
      parsedOuter = JSON.parse(rawJson);
    } catch {
      throw new UtxoStorageError("corrupt_utxo_state", "Stored UTXO JSON is malformed");
    }
    return decodeStoredUtxoEnvelope(parsedOuter, key, accountPkh, this.cacheKeyProvider);
  }

  async setState(accountPkh: string, state: AccountUtxoState): Promise<void> {
    const key = await this.getStorageKey(accountPkh);
    const toStore = await encodeStoredUtxoEnvelope(state, key, accountPkh, this.cacheKeyProvider);
    this.envelopeObserver?.(key, toStore);
    this.store.set(key, JSON.stringify(toStore));
  }

  async clearAll(): Promise<void> {
    for (const key of Array.from(this.store.keys())) {
      if (key.startsWith(UTXO_STORAGE_KEY_PREFIX)) {
        this.store.delete(key);
      }
    }
  }

  /** Test helper to inject raw/corrupt JSON for an account key. */
  async writeRawJsonForTest(accountPkh: string, json: string | null): Promise<void> {
    const key = await this.getStorageKey(accountPkh);
    this.store.set(key, json);
  }

  /** Test inspection helper returning raw persisted JSON string for an account key. */
  async inspectRawJsonForTest(accountPkh: string): Promise<string | null | undefined> {
    const key = await this.getStorageKey(accountPkh);
    return this.store.get(key);
  }

  /** Test inspection helper returning stored keys count. */
  sizeForTest(): number {
    return this.store.size;
  }
}
