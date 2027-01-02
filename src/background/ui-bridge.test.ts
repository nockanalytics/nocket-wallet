import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  computeNetworkProvenance,
  DEFAULT_WALLET_SETTINGS,
  type WalletSettings,
} from "../kernel/settings";
import type { SpendableNote } from "../kernel/transport";
import { createEmptyAccountUtxoState, reduceUtxo } from "../kernel/utxo";
import { MAINNET_DECOY_POOL } from "../transport/decoy-pool";
import {
  BroadcastIndeterminateError,
  encodeStrictBase64,
  serializeSyncSnapshot,
  type OffscreenRequest,
} from "../transport/protocol";
import {
  EXPECTED_POPUP_PATH,
  EXPECTED_SERVICE_WORKER_PATH,
  EXPECTED_SIDEPANEL_PATH,
  isAuthorizedUiSender,
} from "../transport/sender-auth";
import {
  UI_BRIDGE_CHANNEL_TAG,
  UI_WATCH_PORT_NAME,
  type UiBridgeRequest,
  type UiSyncSnapshotEvent,
} from "../transport/ui-protocol";
import { createBackgroundChainTransport, type UiChromeRuntimeBridgeLike } from "../ui/background-transport";
import { MemorySettingsStorage, MemoryUtxoStateStore } from "../ui/storage";
import { executeSend } from "../vault/send";
import { MemoryVaultStorage } from "../vault/storage";
import { WalletVault } from "../vault/vault";
import { ensureIrisWasm, type IrisWasmApi } from "../vault/wasm";
import { OffscreenDocumentManager } from "./offscreen-manager";
import {
  createOffscreenPrivateChainTransport,
  type ChromeRuntimeBridgeLike,
  type SessionSaltStorageLike,
} from "./transport";
import { attachBackgroundUiBridgeListener, BackgroundUiBridge } from "./ui-bridge";

const EXT_ID = "abcdefghijklmnopabcdefghijklmnop";
const EXT_ORIGIN = `chrome-extension://${EXT_ID}`;
const POPUP_URL = `${EXT_ORIGIN}/${EXPECTED_POPUP_PATH}`;
const SIDEPANEL_URL = `${EXT_ORIGIN}/${EXPECTED_SIDEPANEL_PATH}`;
const OFFSCREEN_URL = `${EXT_ORIGIN}/offscreen.html`;
const SW_URL = `${EXT_ORIGIN}/${EXPECTED_SERVICE_WORKER_PATH}`;
const FN_A = MAINNET_DECOY_POOL[0] ?? "";
const FN_B = MAINNET_DECOY_POOL[1] ?? "";

function findIrisWasmBgPath(): string {
  const pnpmDir = path.resolve(process.cwd(), "node_modules/.pnpm");
  for (const entry of fs.readdirSync(pnpmDir)) {
    if (entry.startsWith("@nockbox+iris-wasm@")) {
      const candidate = path.join(
        pnpmDir,
        entry,
        "node_modules/@nockbox/iris-wasm/iris_wasm_bg.wasm"
      );
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }
  throw new Error("iris_wasm_bg.wasm not found");
}

function createMemorySessionStorage(): SessionSaltStorageLike {
  const store = new Map<string, unknown>();
  return {
    async get(key) {
      return store.has(key) ? { [key]: store.get(key) } : {};
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) {
        store.set(k, v);
      }
    },
    async setAccessLevel() {},
  };
}

describe("MV3 UI sender authentication gate (SEC-05)", () => {
  it("accepts native popup/sidepanel and top-level extension tab; rejects offscreen, subframes, opaque origin, missing documentId, query/hash, and foreign IDs", () => {
    const validSenders: chrome.runtime.MessageSender[] = [
      // Native MV3 popup (`tab === undefined`, `frameId === undefined` or `0`)
      { id: EXT_ID, origin: EXT_ORIGIN, url: POPUP_URL, documentId: "doc-popup-1" },
      { id: EXT_ID, origin: EXT_ORIGIN, url: POPUP_URL, documentId: "doc-popup-2", frameId: 0 },
      // Native MV3 sidepanel
      { id: EXT_ID, origin: EXT_ORIGIN, url: SIDEPANEL_URL, documentId: "doc-sp-1" },
      // Top-level extension tab (`tab` set, `frameId === 0`)
      {
        id: EXT_ID,
        origin: EXT_ORIGIN,
        url: POPUP_URL,
        documentId: "doc-tab-1",
        frameId: 0,
        tab: { id: 1 } as chrome.tabs.Tab,
      },
    ];
    for (const s of validSenders) {
      expect(isAuthorizedUiSender(s, EXT_ID, EXT_ORIGIN, POPUP_URL, SIDEPANEL_URL)).toBe(true);
    }

    const hostileSenders: chrome.runtime.MessageSender[] = [
      // Offscreen document
      { id: EXT_ID, origin: EXT_ORIGIN, url: OFFSCREEN_URL, documentId: "doc-off" },
      // Subframe inside popup or tab (`frameId > 0`)
      { id: EXT_ID, origin: EXT_ORIGIN, url: POPUP_URL, documentId: "doc-sub", frameId: 1 },
      {
        id: EXT_ID,
        origin: EXT_ORIGIN,
        url: POPUP_URL,
        documentId: "doc-sub-tab",
        frameId: 2,
        tab: { id: 1 } as chrome.tabs.Tab,
      },
      // Tab without `frameId === 0`
      {
        id: EXT_ID,
        origin: EXT_ORIGIN,
        url: POPUP_URL,
        documentId: "doc-tab-noframe",
        tab: { id: 1 } as chrome.tabs.Tab,
      },
      // Sandboxed / opaque `"null"` origin
      { id: EXT_ID, origin: "null", url: POPUP_URL, documentId: "doc-opaque" },
      // Missing documentId (worker)
      { id: EXT_ID, origin: EXT_ORIGIN, url: POPUP_URL },
      // Query / hash URL smuggling
      { id: EXT_ID, origin: EXT_ORIGIN, url: `${POPUP_URL}?evil=1`, documentId: "doc-q" },
      { id: EXT_ID, origin: EXT_ORIGIN, url: `${SIDEPANEL_URL}#evil`, documentId: "doc-h" },
      // Web page / foreign extension
      { id: EXT_ID, origin: "https://evil.example", url: "https://evil.example/", documentId: "d" },
      {
        id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        origin: EXT_ORIGIN,
        url: POPUP_URL,
        documentId: "d",
      },
    ];
    for (const s of hostileSenders) {
      expect(isAuthorizedUiSender(s, EXT_ID, EXT_ORIGIN, POPUP_URL, SIDEPANEL_URL)).toBe(false);
    }
  });
});

describe("BackgroundUiBridge + createBackgroundChainTransport full JSON wire & double-spend safety (TC-01..TC-07, SEC-01..SEC-10)", () => {
  it("handles cold-SW ui_fetch_quorum_notes, fails closed on corrupt_settings with 0 configure calls, preserves unlocked watch state across locked-popup boot, and guards ui_reset_local_state during broadcast", async () => {
    const offscreenRequests: OffscreenRequest[] = [];
    let offscreenExists = false;
    const manager = new OffscreenDocumentManager({
      getOffscreenUrl: () => OFFSCREEN_URL,
      getOffscreenContexts: async () => (offscreenExists ? [{ documentUrl: OFFSCREEN_URL }] : []),
      createOffscreenDocument: async () => {
        offscreenExists = true;
      },
    });

    const verifiedSnapshot = serializeSyncSnapshot({
      state: "verified",
      tipHeight: 210_900n,
      tipBlockId: FN_A,
      checkpointHeight: 210_000n,
      checkpointId: "cp-1",
      filterTipHeight: 210_900n,
      watchBalancesByFirstName: new Map([[FN_A, { status: "exact", balanceNicks: 0n }]]),
      error: null,
    });

    let releaseBroadcast!: () => void;
    let blockBroadcast = false;
    const swBridge: ChromeRuntimeBridgeLike = {
      extensionId: EXT_ID,
      async sendMessage(req) {
        const wire = JSON.parse(JSON.stringify(req)) as OffscreenRequest;
        offscreenRequests.push(wire);
        if (wire.type === "configure" || wire.type === "reset_local_state") {
          return { ok: true, snapshot: verifiedSnapshot };
        }
        if (wire.type === "fetch_quorum_notes") {
          return {
            ok: true,
            result: {
              ok: true,
              height: "210900",
              blockId: FN_A,
              notesByFirstName: wire.firstNames.map((fn) => [fn, []]),
            },
          };
        }
        if (wire.type === "broadcast_tx") {
          if (blockBroadcast) {
            await new Promise<void>((r) => {
              releaseBroadcast = r;
            });
          }
          return {
            ok: true,
            result: {
              acceptedCount: 1,
              requiredK: 1,
              perUpstream: [{ origin: "https://grpc.nockanalytics.com", ok: true }],
            },
          };
        }
        return { ok: true };
      },
      addMessageListener: () => () => undefined,
    };

    // 1. Corrupt settings on cold-SW wake MUST fail closed with `corrupt_settings` and 0 configure calls!
    const corruptSettings = new MemorySettingsStorage();
    corruptSettings.writeRawJsonForTest("{not-valid-json");
    const corruptSwTransport = createOffscreenPrivateChainTransport({
      offscreenManager: manager,
      runtimeBridge: swBridge,
      sessionStorage: createMemorySessionStorage(),
    });
    const corruptBridge = new BackgroundUiBridge({
      transport: corruptSwTransport,
      settingsStorage: corruptSettings,
    });
    const corruptResp = await corruptBridge.handleMessage({
      channel: UI_BRIDGE_CHANNEL_TAG,
      type: "ui_fetch_quorum_notes",
      firstNames: [FN_A],
      lockKinds: [[FN_A, "simple"]],
    });
    expect(corruptResp).toEqual({
      ok: false,
      error: { code: "corrupt_settings", detail: "corrupt_settings" },
    });
    expect(offscreenRequests.filter((r) => r.type === "configure").length).toBe(0);
    corruptBridge.destroy();
    corruptSwTransport.destroy();

    // 2. Cold-SW wake on healthy settings hydrates lockKinds from `ui_fetch_quorum_notes` and succeeds!
    const settingsStorage = new MemorySettingsStorage();
    const swTransport = createOffscreenPrivateChainTransport({
      offscreenManager: manager,
      runtimeBridge: swBridge,
      sessionStorage: createMemorySessionStorage(),
    });
    const pushedEvents: UiSyncSnapshotEvent[] = [];
    const uiBridge = new BackgroundUiBridge({
      transport: swTransport,
      settingsStorage,
      pushEvent: (ev) => pushedEvents.push(ev),
    });

    // Attach listener and verify malformed request returns sanitized error (never hangs port)
    const registered: ((
      msg: unknown,
      sender: chrome.runtime.MessageSender,
      sendResponse: (resp: unknown) => void
    ) => boolean)[] = [];
    const detach = attachBackgroundUiBridgeListener({
      bridge: uiBridge,
      runtime: {
        id: EXT_ID,
        getURL: (p: string) => `${EXT_ORIGIN}/${p}`,
        onMessage: {
          addListener: (fn: (m: unknown, s: chrome.runtime.MessageSender, r: (x: unknown) => void) => boolean) => {
            registered.push(fn);
          },
          removeListener: () => {},
        },
      } as unknown as Pick<typeof chrome.runtime, "id" | "getURL" | "onMessage">,
    });
    const malformedResp = await new Promise<unknown>((resolve) => {
      const keepOpen = registered[0]?.(
        { channel: UI_BRIDGE_CHANNEL_TAG, type: "ui_unknown_op" },
        { id: EXT_ID, origin: EXT_ORIGIN, url: POPUP_URL, documentId: "doc-1" },
        resolve
      );
      expect(keepOpen).toBe(true);
    });
    expect(malformedResp).toEqual({
      ok: false,
      error: { code: "invalid_protocol_message", detail: "invalid_protocol_message" },
    });
    detach();

    // Wire UI transport proxy over real JSON round-trip
    const uiPushListeners: ((msg: unknown, sender: chrome.runtime.MessageSender) => void)[] = [];
    const uiRuntimeBridge: UiChromeRuntimeBridgeLike = {
      extensionId: EXT_ID,
      expectedServiceWorkerUrl: SW_URL,
      getManifestServiceWorkerPath: () => EXPECTED_SERVICE_WORKER_PATH,
      async sendMessage(req) {
        const wireReq = JSON.parse(JSON.stringify(req)) as UiBridgeRequest;
        const resp = await uiBridge.handleMessage(wireReq);
        return JSON.parse(JSON.stringify(resp));
      },
      addMessageListener(fn) {
        uiPushListeners.push(fn);
        return () => {
          const i = uiPushListeners.indexOf(fn);
          if (i >= 0) uiPushListeners.splice(i, 1);
        };
      },
    };

    const uiTransport = createBackgroundChainTransport({ runtimeBridge: uiRuntimeBridge });

    // Unconfigured UI transport MUST fail closed on broadcastTransaction (no synthetic origin fallback)
    await expect(uiTransport.broadcastTransaction(new Uint8Array([1, 2, 3]))).rejects.toMatchObject({
      code: "transport_not_configured",
    });

    // Set unlocked watch state then simulate a locked popup calling `configureTransport(settings)` (watch omitted!)
    await uiTransport.setWatchState([FN_A, FN_B], new Map([[FN_A, "simple"], [FN_B, "coinbase"]]));
    await uiTransport.configureTransport(DEFAULT_WALLET_SETTINGS);
    const lastConfigure = [...offscreenRequests].reverse().find((r) => r.type === "configure");
    expect(lastConfigure?.type).toBe("configure");
    if (lastConfigure?.type === "configure") {
      expect(lastConfigure.config.watchlist).toEqual([FN_A, FN_B].sort());
    }

    // Cold-SW wake: instantiate fresh BackgroundUiBridge and send `ui_fetch_quorum_notes` directly!
    const coldBridge = new BackgroundUiBridge({
      transport: swTransport,
      settingsStorage,
    });
    const coldFetch = await coldBridge.handleMessage({
      channel: UI_BRIDGE_CHANNEL_TAG,
      type: "ui_fetch_quorum_notes",
      firstNames: [FN_A],
      lockKinds: [[FN_A, "simple"]],
    });
    expect(coldFetch.ok).toBe(true);
    // Conflicting LockKind for existing key fails closed (`SEC-10`)
    const conflictFetch = await coldBridge.handleMessage({
      channel: UI_BRIDGE_CHANNEL_TAG,
      type: "ui_fetch_quorum_notes",
      firstNames: [FN_A],
      lockKinds: [[FN_A, "coinbase"]],
    });
    expect(conflictFetch).toEqual({
      ok: false,
      error: { code: "conflicting_lock_kind", detail: "conflicting_lock_kind" },
    });
    coldBridge.destroy();

    // `ui_reset_local_state` refuses fail-closed while a broadcast is in flight (`SEC-04`)
    blockBroadcast = true;
    const pendingBcast = uiTransport.broadcastTransaction(new Uint8Array([1, 2, 3]));
    await new Promise((r) => setTimeout(r, 15));
    await expect(uiTransport.resetLocalState()).rejects.toMatchObject({
      code: "broadcast_in_flight",
    });
    releaseBroadcast();
    const bRes = await pendingBcast;
    expect(bRes.acceptedCount).toBe(1);

    // Spoofed `ui_sync_snapshot` from offscreen/tab MUST be ignored; authentic SW push accepted
    const sub = vi.fn();
    uiTransport.subscribeSync(sub);
    const tamperEvent = {
      channel: UI_BRIDGE_CHANNEL_TAG,
      type: "ui_sync_snapshot",
      snapshot: serializeSyncSnapshot({
        state: "tamper_detected",
        tipHeight: null,
        tipBlockId: null,
        checkpointHeight: null,
        checkpointId: null,
        filterTipHeight: null,
        watchBalancesByFirstName: new Map(),
        error: { code: "tamper", detail: "tamper", isTamper: true },
      }),
    };
    uiPushListeners[0]?.(tamperEvent, { id: EXT_ID, url: OFFSCREEN_URL });
    expect(sub).not.toHaveBeenCalled();
    uiPushListeners[0]?.(tamperEvent, { id: EXT_ID, url: SW_URL });
    expect(sub).toHaveBeenCalledTimes(1);
    expect(uiTransport.getSyncSnapshot().state).toBe("tamper_detected");

    uiTransport.dispose();
    uiBridge.destroy();
    swTransport.destroy();
  });

  it("drives real executeSend() across UI<->SW<->Offscreen with stateful attempt-2-accepting fake to prove zero-retry and indeterminate preservation (TC-03, TC-07, SEC-01, SEC-02, SEC-09)", async () => {
    const wasmApi: IrisWasmApi = await ensureIrisWasm(fs.readFileSync(findIrisWasmBgPath()));
    const vault = new WalletVault({
      storage: new MemoryVaultStorage(),
      wasmApi,
      settings: DEFAULT_WALLET_SETTINGS,
    });
    const created = await vault.createVault("Correct-Horse-Battery-Staple-99!");
    const acc0 = created.account;
    const acc1 = await vault.addAccount("Recipient");

    const settings: WalletSettings = DEFAULT_WALLET_SETTINGS;
    const provenance = computeNetworkProvenance(settings);
    const note: SpendableNote = {
      noteId: `${acc0.simpleFirstName}:${FN_B}`,
      version: 1,
      originPage: 55_000n,
      nameFirst: acc0.simpleFirstName,
      nameLast: FN_B,
      assetsNicks: 20_000_000n,
      noteData: [],
      protoNoteB64: encodeStrictBase64(new Uint8Array([1, 2, 3])),
      lockKind: "simple",
    };

    const verifiedSnap = serializeSyncSnapshot({
      state: "verified",
      tipHeight: 210_900n,
      tipBlockId: FN_A,
      checkpointHeight: 210_000n,
      checkpointId: "cp-1",
      filterTipHeight: 210_900n,
      watchBalancesByFirstName: new Map([
        [acc0.simpleFirstName, { status: "exact", balanceNicks: note.assetsNicks }],
        [acc0.coinbaseFirstName, { status: "exact", balanceNicks: 0n }],
      ]),
      error: null,
    });

    type Scenario = {
      readonly name: string;
      readonly expectUncertain: boolean;
      readonly mode:
        | "ui_timeout"
        | "ui_disconnect"
        | "sw_timeout"
        | "sw_disconnect"
        | "upstream_timeout"
        | "upstream_internal_error"
        | "definitive_poke_failed";
    };

    const scenarios: readonly Scenario[] = [
      { name: "ui_timeout", expectUncertain: true, mode: "ui_timeout" },
      { name: "ui_disconnect", expectUncertain: true, mode: "ui_disconnect" },
      { name: "sw_timeout", expectUncertain: true, mode: "sw_timeout" },
      { name: "sw_disconnect", expectUncertain: true, mode: "sw_disconnect" },
      { name: "upstream_timeout", expectUncertain: true, mode: "upstream_timeout" },
      { name: "upstream_internal_error", expectUncertain: true, mode: "upstream_internal_error" },
      { name: "definitive_poke_failed", expectUncertain: false, mode: "definitive_poke_failed" },
    ];

    for (const sc of scenarios) {
      let offscreenBroadcastAttempts = 0;
      let uiBroadcastAttempts = 0;
      let offscreenExists = false;

      const manager = new OffscreenDocumentManager({
        getOffscreenUrl: () => OFFSCREEN_URL,
        getOffscreenContexts: async () => (offscreenExists ? [{ documentUrl: OFFSCREEN_URL }] : []),
        createOffscreenDocument: async () => {
          offscreenExists = true;
        },
      });

      const swRuntime: ChromeRuntimeBridgeLike = {
        extensionId: EXT_ID,
        async sendMessage(req) {
          if (req.type === "configure") {
            return { ok: true, snapshot: verifiedSnap };
          }
          if (req.type === "broadcast_tx") {
            offscreenBroadcastAttempts += 1;
            // Stateful attempt-2 trap: any retry would falsely succeed!
            if (offscreenBroadcastAttempts >= 2) {
              return {
                ok: true,
                result: {
                  acceptedCount: 1,
                  requiredK: 1,
                  perUpstream: [{ origin: "https://grpc.nockanalytics.com", ok: true }],
                },
              };
            }
            if (sc.mode === "sw_timeout") {
              return new Promise(() => {});
            }
            if (sc.mode === "sw_disconnect") {
              throw new Error("offscreen disconnected");
            }
            const errToken =
              sc.mode === "upstream_timeout"
                ? "timeout"
                : sc.mode === "upstream_internal_error"
                  ? "operator_error:internal_error"
                  : "operator_error:poke_failed";
            return {
              ok: true,
              result: {
                acceptedCount: 0,
                requiredK: 1,
                perUpstream: [
                  { origin: "https://grpc.nockanalytics.com", ok: false, error: errToken },
                ],
              },
            };
          }
          return { ok: true };
        },
        addMessageListener: () => () => undefined,
      };

      const swTransport = createOffscreenPrivateChainTransport({
        offscreenManager: manager,
        runtimeBridge: swRuntime,
        sessionStorage: createMemorySessionStorage(),
        controlRpcTimeoutMs: 60,
      });
      const uiBridge = new BackgroundUiBridge({
        transport: swTransport,
        settingsStorage: new MemorySettingsStorage(),
      });

      const uiRuntimeBridge: UiChromeRuntimeBridgeLike = {
        extensionId: EXT_ID,
        expectedServiceWorkerUrl: SW_URL,
        getManifestServiceWorkerPath: () => EXPECTED_SERVICE_WORKER_PATH,
        async sendMessage(req) {
          if (req.type === "ui_broadcast_tx") {
            uiBroadcastAttempts += 1;
            if (sc.mode === "ui_timeout") {
              return new Promise(() => {});
            }
            if (sc.mode === "ui_disconnect") {
              throw new Error("sw disconnected");
            }
          }
          const resp = await uiBridge.handleMessage(JSON.parse(JSON.stringify(req)));
          return JSON.parse(JSON.stringify(resp));
        },
        addMessageListener: () => () => undefined,
      };

      const uiTransport = createBackgroundChainTransport({
        runtimeBridge: uiRuntimeBridge,
        controlRpcTimeoutMs: 120,
        broadcastRpcTimeoutMs: 120,
      });
      await uiTransport.configureTransport(settings, {
        firstNames: [acc0.simpleFirstName, acc0.coinbaseFirstName],
        lockKinds: new Map([
          [acc0.simpleFirstName, "simple"],
          [acc0.coinbaseFirstName, "coinbase"],
        ]),
      });

      const utxoStore = new MemoryUtxoStateStore();
      const empty = createEmptyAccountUtxoState(acc0.pkh, provenance);
      const reconciled = reduceUtxo(empty, {
        type: "reconcile",
        quorum: {
          ok: true,
          height: 210_900n,
          blockId: FN_A,
          notesByFirstName: new Map([
            [acc0.simpleFirstName, [note]],
            [acc0.coinbaseFirstName, []],
          ]),
        },
        expectedProvenance: provenance,
        watchedFirstNames: [acc0.simpleFirstName, acc0.coinbaseFirstName],
        nowMs: 1_000,
      });
      expect(reconciled.ok).toBe(true);
      if (reconciled.ok) {
        await utxoStore.setState(acc0.pkh, reconciled.state);
      }

      const sendRes = await executeSend({
        vault,
        wasmApi,
        transport: uiTransport,
        utxoStore,
        settings,
        accountIndex: 0,
        recipientPkh: acc1.pkh,
        amountNicks: 1_000_000n,
        nowMs: 2_000,
      });

      expect(uiBroadcastAttempts, sc.name).toBe(1);
      if (sc.mode !== "ui_timeout" && sc.mode !== "ui_disconnect") {
        expect(offscreenBroadcastAttempts, sc.name).toBe(1);
      }

      const persisted = await utxoStore.getState(acc0.pkh);
      if (sc.expectUncertain) {
        expect(sendRes.ok, sc.name).toBe(false);
        if (!sendRes.ok) {
          expect(sendRes.code, sc.name).toBe("broadcast_uncertain");
        }
        expect(persisted.notes.get(note.noteId)?.lifecycle, sc.name).toBe("in_flight");
      } else {
        expect(sendRes.ok, sc.name).toBe(false);
        if (!sendRes.ok) {
          expect(sendRes.code, sc.name).toBe("broadcast_failed");
        }
        expect(persisted.notes.get(note.noteId)?.lifecycle, sc.name).toBe("available");
      }

      uiTransport.dispose();
      uiBridge.destroy();
      swTransport.destroy();
    }

    expect(new BroadcastIndeterminateError("indeterminate_upstream").reason).toBe(
      "indeterminate_upstream"
    );
  });

  it("port_backed_multi_surface_watchlist_union: maintains union across popup and sidepanel and clears only when last unlocked view disconnects", async () => {
    const watchCalls: { firstNames: readonly string[]; lockKinds: ReadonlyMap<string, string> }[] = [];
    const fakeSwTransport = {
      configure: async () => ({
        state: "verified" as const,
        tipHeight: 210_900n,
        tipBlockId: FN_A,
        checkpointHeight: null,
        checkpointId: null,
        filterTipHeight: 210_900n,
        watchBalancesByFirstName: new Map(),
        error: null,
      }),
      setFirstNameLockKinds: async () => undefined,
      refreshSyncSnapshot: async () => ({
        state: "verified" as const,
        tipHeight: 210_900n,
        tipBlockId: FN_A,
        checkpointHeight: null,
        checkpointId: null,
        filterTipHeight: 210_900n,
        watchBalancesByFirstName: new Map(),
        error: null,
      }),
      syncNow: async () => undefined,
      setWatchState: async (firstNames: readonly string[], lockKinds: ReadonlyMap<string, "simple" | "coinbase">) => {
        watchCalls.push({ firstNames: [...firstNames], lockKinds: new Map(lockKinds) });
      },
      getSyncSnapshot: () => ({
        state: "verified" as const,
        tipHeight: 210_900n,
        tipBlockId: FN_A,
        checkpointHeight: null,
        checkpointId: null,
        filterTipHeight: 210_900n,
        watchBalancesByFirstName: new Map(),
        error: null,
      }),
      subscribeSync: () => () => undefined,
      setWatchlist: async (firstNames: readonly string[]) => {
        watchCalls.push({ firstNames: [...firstNames], lockKinds: new Map() });
      },
      fetchQuorumNotesByFirstName: async () => ({
        ok: true as const,
        height: 210_900n,
        blockId: FN_A,
        notesByFirstName: new Map(),
      }),
      broadcastTransaction: async () => ({ acceptedCount: 1, requiredK: 1, perUpstream: [] }),
      checkTransactionAccepted: async () => ({ ok: true as const, accepted: true }),
      resetLocalState: async () => undefined,
      destroy: () => undefined,
    };

    const settingsStorage = new MemorySettingsStorage();
    await settingsStorage.setSettings(DEFAULT_WALLET_SETTINGS);
    const uiBridge = new BackgroundUiBridge({
      transport: fakeSwTransport,
      settingsStorage,
    });

    const connectListeners: ((port: chrome.runtime.Port) => void)[] = [];
    const messageListeners: ((
      msg: unknown,
      sender: chrome.runtime.MessageSender,
      sendResponse: (resp: unknown) => void
    ) => boolean | undefined)[] = [];

    const mockRuntime = {
      id: EXT_ID,
      getURL: (p: string) => `${EXT_ORIGIN}/${p}`,
      onMessage: {
        addListener: (
          l: (
            msg: unknown,
            sender: chrome.runtime.MessageSender,
            sendResponse: (resp: unknown) => void
          ) => boolean | undefined
        ) => {
          messageListeners.push(l);
        },
        removeListener: () => undefined,
      },
      onConnect: {
        addListener: (l: (port: chrome.runtime.Port) => void) => {
          connectListeners.push(l);
        },
        removeListener: () => undefined,
      },
    } as unknown as typeof chrome.runtime;

    const detach = attachBackgroundUiBridgeListener({ bridge: uiBridge, runtime: mockRuntime });

    const makePort = (sender: chrome.runtime.MessageSender) => {
      const disconnectCbs: (() => void)[] = [];
      let disconnected = false;
      const port = {
        name: UI_WATCH_PORT_NAME,
        sender,
        disconnect: () => {
          disconnected = true;
        },
        onDisconnect: {
          addListener: (cb: () => void) => {
            disconnectCbs.push(cb);
          },
        },
      } as unknown as chrome.runtime.Port;
      return {
        port,
        isDisconnected: () => disconnected,
        triggerDisconnect: () => {
          for (const cb of disconnectCbs) cb();
        },
      };
    };

    const popupSender: chrome.runtime.MessageSender = {
      id: EXT_ID,
      origin: EXT_ORIGIN,
      url: POPUP_URL,
      documentId: "doc-popup",
    };
    const sidepanelSender: chrome.runtime.MessageSender = {
      id: EXT_ID,
      origin: EXT_ORIGIN,
      url: SIDEPANEL_URL,
      documentId: "doc-sidepanel",
    };

    const popupPort = makePort(popupSender);
    const sidepanelPort = makePort(sidepanelSender);
    for (const l of connectListeners) {
      l(popupPort.port);
      l(sidepanelPort.port);
    }

    const sendMsg = (msg: UiBridgeRequest, sender: chrome.runtime.MessageSender) =>
      new Promise<unknown>((resolve) => {
        for (const l of messageListeners) {
          l(msg, sender, resolve);
        }
      });

    // Popup watches FN_A; Sidepanel watches FN_B -> union is [FN_A, FN_B]
    await sendMsg(
      { channel: UI_BRIDGE_CHANNEL_TAG, type: "ui_set_watch_state", firstNames: [FN_A], lockKinds: [[FN_A, "simple"]] },
      popupSender
    );
    await sendMsg(
      { channel: UI_BRIDGE_CHANNEL_TAG, type: "ui_set_watch_state", firstNames: [FN_B], lockKinds: [[FN_B, "coinbase"]] },
      sidepanelSender
    );
    const lastUnion = watchCalls[watchCalls.length - 1];
    expect(lastUnion?.firstNames).toEqual([FN_A, FN_B].sort());

    // Popup closes/disconnects -> Sidepanel's FN_B MUST stay active!
    popupPort.triggerDisconnect();
    await vi.waitFor(() => {
      const latest = watchCalls[watchCalls.length - 1];
      expect(latest?.firstNames).toEqual([FN_B]);
    });

    // Sidepanel disconnects -> 0 unlocked views remain -> transport watchlist cleared to []
    sidepanelPort.triggerDisconnect();
    await vi.waitFor(() => {
      const latest = watchCalls[watchCalls.length - 1];
      expect(latest?.firstNames).toEqual([]);
    });

    detach();
    uiBridge.destroy();
  });
});
