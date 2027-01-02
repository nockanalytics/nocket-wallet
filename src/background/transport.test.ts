import { describe, expect, it, vi } from "vitest";
import { DEFAULT_WALLET_SETTINGS, type WalletSettings } from "../kernel/settings";
import { isAuthorizedBackgroundSender } from "../offscreen/main";
import { MAINNET_DECOY_POOL } from "../transport/decoy-pool";
import {
  BroadcastIndeterminateError,
  encodeStrictBase64,
  OFFSCREEN_CHANNEL_TAG,
  serializeQuorumNotesResult,
  serializeSyncSnapshot,
  type OffscreenRequest,
} from "../transport/protocol";
import { OffscreenDocumentManager } from "./offscreen-manager";
import {
  createOffscreenPrivateChainTransport,
  isAuthorizedOffscreenSender,
  SESSION_SALT_STORAGE_KEY,
  type ChromeRuntimeBridgeLike,
  type SessionSaltStorageLike,
} from "./transport";

const EXT_ID = "abcdefghijklmnopabcdefghijklmnop";
const SW_URL = `chrome-extension://${EXT_ID}/service-worker-loader.js`;
const OFFSCREEN_URL = `chrome-extension://${EXT_ID}/offscreen.html`;
const FN_A = MAINNET_DECOY_POOL[0] ?? "";
const FN_B = MAINNET_DECOY_POOL[1] ?? "";

function createMemorySessionStorage(): SessionSaltStorageLike & {
  readonly store: Map<string, unknown>;
  readonly accessLevelCalls: string[];
} {
  const store = new Map<string, unknown>();
  const accessLevelCalls: string[] = [];
  return {
    store,
    accessLevelCalls,
    async get(key) {
      return store.has(key) ? { [key]: store.get(key) } : {};
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) {
        store.set(k, v);
      }
    },
    async setAccessLevel(opts) {
      accessLevelCalls.push(opts.accessLevel);
    },
  };
}

describe("MV3 sender authentication gates (SEC-01)", () => {
  it("authenticates only the exact Background Service Worker in offscreen/main.ts", () => {
    expect(
      isAuthorizedBackgroundSender(
        { id: EXT_ID, url: SW_URL } as chrome.runtime.MessageSender,
        EXT_ID,
        SW_URL
      )
    ).toBe(true);

    // Reject popup, sidepanel, tab, iframe, documentId, foreign extension
    const hostileSenders: chrome.runtime.MessageSender[] = [
      { id: EXT_ID, url: `chrome-extension://${EXT_ID}/index.html` },
      { id: EXT_ID, url: `chrome-extension://${EXT_ID}/sidepanel.html` },
      { id: EXT_ID, url: SW_URL, tab: { id: 1 } as chrome.tabs.Tab },
      { id: EXT_ID, url: SW_URL, frameId: 0 },
      { id: EXT_ID, url: SW_URL, documentId: "doc-1" },
      { id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", url: SW_URL },
      { id: EXT_ID, url: undefined },
    ];
    for (const s of hostileSenders) {
      expect(isAuthorizedBackgroundSender(s, EXT_ID, SW_URL)).toBe(false);
    }
  });

  it("authenticates only the exact Offscreen Document without sender.tab in background/transport.ts", () => {
    const extOrigin = `chrome-extension://${EXT_ID}`;
    expect(
      isAuthorizedOffscreenSender(
        { id: EXT_ID, origin: extOrigin, url: OFFSCREEN_URL } as chrome.runtime.MessageSender,
        EXT_ID,
        OFFSCREEN_URL
      )
    ).toBe(true);
    expect(
      isAuthorizedOffscreenSender(
        { id: EXT_ID, origin: extOrigin, url: OFFSCREEN_URL, frameId: 0 } as chrome.runtime.MessageSender,
        EXT_ID,
        OFFSCREEN_URL
      )
    ).toBe(true);

    // Missing/foreign origin or non-zero frameId MUST be rejected!
    expect(
      isAuthorizedOffscreenSender(
        { id: EXT_ID, url: OFFSCREEN_URL } as chrome.runtime.MessageSender,
        EXT_ID,
        OFFSCREEN_URL
      )
    ).toBe(false);
    expect(
      isAuthorizedOffscreenSender(
        { id: EXT_ID, origin: "null", url: OFFSCREEN_URL } as chrome.runtime.MessageSender,
        EXT_ID,
        OFFSCREEN_URL
      )
    ).toBe(false);
    expect(
      isAuthorizedOffscreenSender(
        { id: EXT_ID, origin: extOrigin, url: OFFSCREEN_URL, frameId: 1 } as chrome.runtime.MessageSender,
        EXT_ID,
        OFFSCREEN_URL
      )
    ).toBe(false);

    // Tab opened to chrome-extension://<id>/offscreen.html MUST be rejected!
    expect(
      isAuthorizedOffscreenSender(
        { id: EXT_ID, origin: extOrigin, url: OFFSCREEN_URL, tab: { id: 9 } as chrome.tabs.Tab },
        EXT_ID,
        OFFSCREEN_URL
      )
    ).toBe(false);
    expect(
      isAuthorizedOffscreenSender(
        { id: EXT_ID, origin: extOrigin, url: `chrome-extension://${EXT_ID}/index.html` },
        EXT_ID,
        OFFSCREEN_URL
      )
    ).toBe(false);
    expect(
      isAuthorizedOffscreenSender(
        { id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", origin: extOrigin, url: OFFSCREEN_URL },
        EXT_ID,
        OFFSCREEN_URL
      )
    ).toBe(false);
  });
});

describe("OffscreenDocumentManager serialized creation and typed getContexts race recovery (TC-07)", () => {
  it("serializes concurrent ensureDocument calls and recovers via typed getContexts without error-string matching", async () => {
    let contexts: unknown[] = [];
    let createCalls = 0;
    const manager = new OffscreenDocumentManager({
      getOffscreenUrl: () => OFFSCREEN_URL,
      getOffscreenContexts: async () => contexts,
      createOffscreenDocument: async () => {
        createCalls += 1;
        // Simulate arbitrary unknown Chrome error string while document already materialized
        contexts = [{ contextType: "OFFSCREEN_DOCUMENT", documentUrl: OFFSCREEN_URL }];
        throw new Error("arbitrary localized or reworded error");
      },
    });

    const [r1, r2] = await Promise.all([manager.ensureDocument(), manager.ensureDocument()]);
    expect(createCalls).toBe(1);
    expect(r1).toBe(false);
    expect(r2).toBe(false);

    // When document is genuinely absent after rejection, rethrow!
    const failingManager = new OffscreenDocumentManager({
      getOffscreenUrl: () => OFFSCREEN_URL,
      getOffscreenContexts: async () => [],
      createOffscreenDocument: async () => {
        throw new Error("Only a single offscreen document may be created");
      },
    });
    await expect(failingManager.ensureDocument()).rejects.toThrow();
  });
});

describe("createOffscreenPrivateChainTransport production path, sessionSalt, wire protocol, and zero-retry broadcast (TC-08, SEC-05, SEC-08, SEC-13)", () => {
  it("flows validateSettings -> config.ts -> configure over JSON wire, shares serialized sessionSalt across cold SW calls, ignores spoofed pushes, and enforces zero-retry broadcast", async () => {
    let offscreenExists = false;
    const recordedEnvelopes: OffscreenRequest[] = [];
    const pushListeners: ((msg: unknown, sender: chrome.runtime.MessageSender) => void)[] = [];
    let sendHandler: (req: OffscreenRequest) => Promise<unknown> = async () => ({ ok: true });

    const manager = new OffscreenDocumentManager({
      getOffscreenUrl: () => OFFSCREEN_URL,
      getOffscreenContexts: async () => (offscreenExists ? [{ documentUrl: OFFSCREEN_URL }] : []),
      createOffscreenDocument: async () => {
        offscreenExists = true;
      },
    });

    const bridge: ChromeRuntimeBridgeLike = {
      extensionId: EXT_ID,
      async sendMessage(req) {
        // Force real JSON round-trip just like Chrome MV3 `chrome.runtime.sendMessage`!
        const wireCopy = JSON.parse(JSON.stringify(req)) as OffscreenRequest;
        recordedEnvelopes.push(wireCopy);
        const resp = await sendHandler(wireCopy);
        return JSON.parse(JSON.stringify(resp));
      },
      addMessageListener(listener) {
        pushListeners.push(listener);
        return () => {
          const idx = pushListeners.indexOf(listener);
          if (idx >= 0) {
            pushListeners.splice(idx, 1);
          }
        };
      },
    };

    const sessionStorage = createMemorySessionStorage();
    const transport = createOffscreenPrivateChainTransport({
      offscreenManager: manager,
      runtimeBridge: bridge,
      sessionStorage,
      controlRpcTimeoutMs: 100,
    });

    // Cold SW before configure() fails closed
    const coldNotes = await transport.fetchQuorumNotesByFirstName([FN_A]);
    expect(coldNotes).toEqual({ ok: false, code: "network_error", detail: "transport_not_configured" });

    // Production path: WalletSettings -> configure (concurrent cold-SW calls share ONE serialized sessionSalt `SEC-13`)
    const mainnetSettings: WalletSettings = {
      ...DEFAULT_WALLET_SETTINGS,
      rpcEndpoints: [
        { origin: "https://grpc.nockanalytics.com", label: "NA", enabled: true },
      ],
      requiredK: 1,
      decoyCount: 4,
    };

    const verifiedSnapshot = serializeSyncSnapshot({
      state: "verified",
      tipHeight: 210_900n,
      tipBlockId: FN_A,
      checkpointHeight: null,
      checkpointId: null,
      filterTipHeight: 210_900n,
      watchBalancesByFirstName: new Map([[FN_A, { status: "exact", balanceNicks: 65_536n }]]),
      error: null,
    });

    sendHandler = async (req) => {
      if (req.type === "configure" || req.type === "get_snapshot" || req.type === "reset_local_state") {
        return { ok: true, snapshot: verifiedSnapshot };
      }
      if (req.type === "fetch_quorum_notes") {
        return {
          ok: true,
          result: serializeQuorumNotesResult({
            ok: true,
            height: 210_900n,
            blockId: FN_A,
            notesByFirstName: new Map([
              [
                FN_A,
                [
                  {
                    noteId: `${FN_A}:${FN_B}`,
                    version: 1,
                    originPage: 200_000n,
                    nameFirst: FN_A,
                    nameLast: FN_B,
                    assetsNicks: 65_536n,
                    noteData: [],
                    protoNoteB64: encodeStrictBase64(new Uint8Array([1, 2, 3])),
                    lockKind: "simple",
                  },
                ],
              ],
            ]),
          }),
        };
      }
      if (req.type === "check_tx_accepted") {
        return { ok: true, result: { ok: true, accepted: true } };
      }
      return { ok: true };
    };

    const [s1, s2] = await Promise.all([
      transport.configure(mainnetSettings, {
        lockKinds: new Map([[FN_A, "simple"]]),
        watchlist: [FN_A],
      }),
      transport.configure(mainnetSettings, {
        lockKinds: new Map([[FN_A, "simple"]]),
        watchlist: [FN_A],
      }),
    ]);
    expect(s1.state).toBe("verified");
    expect(s2.state).toBe("verified");
    expect(sessionStorage.accessLevelCalls).toContain("TRUSTED_CONTEXTS");
    const persistedSalt = sessionStorage.store.get(SESSION_SALT_STORAGE_KEY);
    expect(typeof persistedSalt).toBe("string");

    // Both concurrent configure envelopes carried the EXACT same sessionSalt!
    const cfgEnvelopes = recordedEnvelopes.filter((e) => e.type === "configure");
    expect(cfgEnvelopes.length).toBe(2);
    if (cfgEnvelopes[0]?.type === "configure" && cfgEnvelopes[1]?.type === "configure") {
      expect(cfgEnvelopes[0].config.sessionSaltB64).toBe(persistedSalt);
      expect(cfgEnvelopes[1].config.sessionSaltB64).toBe(persistedSalt);
    }

    // Wire round-trip for fetchQuorumNotesByFirstName & checkTransactionAccepted
    const q = await transport.fetchQuorumNotesByFirstName([FN_A]);
    expect(q.ok).toBe(true);
    if (q.ok) {
      expect(q.height).toBe(210_900n);
      expect(q.notesByFirstName.get(FN_A)?.[0]?.assetsNicks).toBe(65_536n);
    }
    expect(await transport.checkTransactionAccepted(FN_B)).toEqual({ ok: true, accepted: true });

    // Spoofed push from a tab opened to offscreen.html MUST be ignored (`SEC-01`)
    const sub = vi.fn();
    transport.subscribeSync(sub);
    const spoofedEvent = {
      channel: OFFSCREEN_CHANNEL_TAG,
      type: "sync_snapshot",
      snapshot: serializeSyncSnapshot({
        state: "tamper_detected",
        tipHeight: null,
        tipBlockId: null,
        checkpointHeight: null,
        checkpointId: null,
        filterTipHeight: null,
        watchBalancesByFirstName: new Map(),
        error: { code: "spoof", detail: "spoof", isTamper: true },
      }),
    };
    for (const l of pushListeners) {
      l(spoofedEvent, { id: EXT_ID, url: OFFSCREEN_URL, tab: { id: 42 } as chrome.tabs.Tab });
    }
    expect(sub).not.toHaveBeenCalled();
    expect(transport.getSyncSnapshot().state).toBe("verified");

    // Genuine push from Offscreen Document updates cached snapshot & notifies subscriber
    for (const l of pushListeners) {
      l(spoofedEvent, {
        id: EXT_ID,
        origin: `chrome-extension://${EXT_ID}`,
        url: OFFSCREEN_URL,
      } as chrome.runtime.MessageSender);
    }
    expect(sub).toHaveBeenCalledTimes(1);
    expect(transport.getSyncSnapshot().state).toBe("tamper_detected");

    // Zero-retry broadcast on timeout -> THROWS BroadcastIndeterminateError("indeterminate_timeout"), sent ONCE!
    let bcastSends = 0;
    sendHandler = async (req) => {
      if (req.type === "broadcast_tx") {
        bcastSends += 1;
        return new Promise(() => {
          // Never resolves -> triggers SW timeout
        });
      }
      return { ok: true, snapshot: verifiedSnapshot };
    };
    await expect(transport.broadcastTransaction(new Uint8Array([1, 2, 3]))).rejects.toMatchObject({
      name: "BroadcastIndeterminateError",
      reason: "indeterminate_timeout",
    });
    expect(bcastSends).toBe(1);

    // Zero-retry broadcast on disconnect -> THROWS BroadcastIndeterminateError("indeterminate_disconnect"), sent ONCE!
    bcastSends = 0;
    sendHandler = async (req) => {
      if (req.type === "broadcast_tx") {
        bcastSends += 1;
        throw new Error("channel closed");
      }
      return { ok: true, snapshot: verifiedSnapshot };
    };
    await expect(transport.broadcastTransaction(new Uint8Array([1, 2, 3]))).rejects.toMatchObject({
      name: "BroadcastIndeterminateError",
      reason: "indeterminate_disconnect",
    });
    expect(bcastSends).toBe(1);

    // Post-dispatch acceptedCount=0 with non-definitive upstream error -> THROWS BroadcastIndeterminateError("indeterminate_upstream")!
    bcastSends = 0;
    sendHandler = async (req) => {
      if (req.type === "broadcast_tx") {
        bcastSends += 1;
        return {
          ok: true,
          result: {
            acceptedCount: 0,
            requiredK: 1,
            perUpstream: [
              { origin: "https://grpc.nockanalytics.com", ok: false, error: "operator_error:internal_error" },
            ],
          },
        };
      }
      return { ok: true, snapshot: verifiedSnapshot };
    };
    await expect(transport.broadcastTransaction(new Uint8Array([1, 2, 3]))).rejects.toMatchObject({
      name: "BroadcastIndeterminateError",
      reason: "indeterminate_upstream",
    });
    expect(bcastSends).toBe(1);

    // Post-dispatch acceptedCount=0 with 100% allowlisted definitive rejection returns BroadcastResult safely
    sendHandler = async (req) => {
      if (req.type === "broadcast_tx") {
        return {
          ok: true,
          result: {
            acceptedCount: 0,
            requiredK: 1,
            perUpstream: [
              { origin: "https://grpc.nockanalytics.com", ok: false, error: "operator_error:poke_failed" },
            ],
          },
        };
      }
      return { ok: true, snapshot: verifiedSnapshot };
    };
    const bDefinitive = await transport.broadcastTransaction(new Uint8Array([1, 2, 3]));
    expect(bDefinitive.acceptedCount).toBe(0);
    expect(bDefinitive.perUpstream[0]?.error).toBe("operator_error:poke_failed");
    expect(new BroadcastIndeterminateError("indeterminate_timeout")).toBeInstanceOf(Error);

    // Explicit pre-dispatch `not_configured` IS safe to auto-reconfigure once and send broadcast
    let bcastStep = 0;
    sendHandler = async (req) => {
      if (req.type === "configure") {
        return { ok: true, snapshot: verifiedSnapshot };
      }
      if (req.type === "broadcast_tx") {
        bcastStep += 1;
        if (bcastStep === 1) {
          return { ok: false, error: { code: "not_configured", detail: "not_configured" } };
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
    };
    const bRecovered = await transport.broadcastTransaction(new Uint8Array([1, 2, 3]));
    expect(bcastStep).toBe(2);
    expect(bRecovered.acceptedCount).toBe(1);

    transport.destroy();
  });

  it("serializes overlapping configure() calls so a failing earlier configure never clobbers a succeeding later configure", async () => {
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
      checkpointHeight: null,
      checkpointId: null,
      filterTipHeight: 210_900n,
      watchBalancesByFirstName: new Map(),
      error: null,
    });

    const observedOrigins: string[] = [];
    const bridge: ChromeRuntimeBridgeLike = {
      extensionId: EXT_ID,
      async sendMessage(req) {
        if (req.type === "configure") {
          observedOrigins.push(req.config.mirrorOrigin);
          if (req.config.mirrorOrigin === "http://127.0.0.1:8080") {
            return {
              ok: false,
              error: { code: "invalid_mirror_origin", detail: "invalid_mirror_origin" },
            };
          }
          return { ok: true, snapshot: verifiedSnapshot };
        }
        return { ok: true, result: { ok: true, accepted: true } };
      },
      addMessageListener: () => () => undefined,
    };

    const transport = createOffscreenPrivateChainTransport({
      offscreenManager: manager,
      runtimeBridge: bridge,
      sessionStorage: createMemorySessionStorage(),
      controlRpcTimeoutMs: 100,
    });

    const badSettings: WalletSettings = {
      ...DEFAULT_WALLET_SETTINGS,
      mirrorOrigin: "http://127.0.0.1:8080",
      rpcEndpoints: [{ origin: "https://grpc.nockanalytics.com", label: "NA", enabled: true }],
      requiredK: 1,
    };
    const goodSettings: WalletSettings = {
      ...DEFAULT_WALLET_SETTINGS,
      mirrorOrigin: "https://snapshots.nockanalytics.com",
      rpcEndpoints: [{ origin: "https://grpc.nockanalytics.com", label: "NA", enabled: true }],
      requiredK: 1,
    };

    const [rBad, rGood] = await Promise.allSettled([
      transport.configure(badSettings),
      transport.configure(goodSettings),
    ]);
    expect(rBad.status).toBe("rejected");
    expect(rGood.status).toBe("fulfilled");
    expect(observedOrigins).toEqual([
      "http://127.0.0.1:8080",
      "https://snapshots.nockanalytics.com",
    ]);
    // Good configuration remained committed and usable!
    expect(await transport.checkTransactionAccepted(FN_A)).toEqual({ ok: true, accepted: true });
    transport.destroy();
  });
});
