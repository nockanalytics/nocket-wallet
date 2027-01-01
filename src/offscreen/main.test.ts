import { describe, expect, it, vi } from "vitest";
import { OFFSCREEN_CHANNEL_TAG, type OffscreenResponse } from "../transport/protocol";
import { EXPECTED_SERVICE_WORKER_PATH } from "../transport/sender-auth";
import { bootOffscreenRuntime } from "./main";

const EXT_ID = "abcdefghijklmnopabcdefghijklmnop";
const SW_URL = `chrome-extension://${EXT_ID}/${EXPECTED_SERVICE_WORKER_PATH}`;

describe("offscreen/main.ts bootOffscreenRuntime under exact MV3 offscreen chrome.runtime surface (TC-06, SEC-05)", () => {
  it("boots without chrome.runtime.getManifest, accepts authentic SW sender, and rejects hostile senders with 0 host calls", async () => {
    const listeners: ((
      msg: unknown,
      sender: chrome.runtime.MessageSender,
      sendResponse: (resp: OffscreenResponse) => void
    ) => boolean)[] = [];

    // Exact Chrome MV3 Offscreen Document runtime surface: NO `getManifest`!
    const mockRuntime = {
      id: EXT_ID,
      getURL: (p: string) => `chrome-extension://${EXT_ID}/${p}`,
      sendMessage: vi.fn(async () => undefined),
      onMessage: {
        addListener: (
          fn: (
            msg: unknown,
            sender: chrome.runtime.MessageSender,
            sendResponse: (resp: OffscreenResponse) => void
          ) => boolean
        ) => {
          listeners.push(fn);
        },
        removeListener: (
          fn: (
            msg: unknown,
            sender: chrome.runtime.MessageSender,
            sendResponse: (resp: OffscreenResponse) => void
          ) => boolean
        ) => {
          const idx = listeners.indexOf(fn);
          if (idx >= 0) listeners.splice(idx, 1);
        },
      },
    } as unknown as Pick<typeof chrome.runtime, "id" | "getURL" | "onMessage" | "sendMessage">;

    const handleMessage = vi.fn(async (): Promise<OffscreenResponse> => ({ ok: true }));
    const dispose = bootOffscreenRuntime({
      runtime: mockRuntime,
      initHost: async () => ({ handleMessage }),
    });

    expect(listeners.length).toBe(1);
    const listener = listeners[0];
    if (listener === undefined) {
      throw new Error("expected listener");
    }

    const validMsg = { channel: OFFSCREEN_CHANNEL_TAG, type: "sync_now" };

    // Hostile senders: popup, sidepanel, tab, iframe, documentId, foreign extension -> ALL return false & 0 host calls
    const hostileSenders: chrome.runtime.MessageSender[] = [
      { id: EXT_ID, url: `chrome-extension://${EXT_ID}/index.html`, documentId: "d1" },
      { id: EXT_ID, url: `chrome-extension://${EXT_ID}/sidepanel.html`, documentId: "d2" },
      { id: EXT_ID, url: SW_URL, tab: { id: 1 } as chrome.tabs.Tab },
      { id: EXT_ID, url: SW_URL, frameId: 0 },
      { id: EXT_ID, url: SW_URL, documentId: "doc-1" },
      { id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", url: SW_URL },
    ];
    for (const hostile of hostileSenders) {
      const sendResp = vi.fn();
      expect(listener(validMsg, hostile, sendResp)).toBe(false);
      expect(sendResp).not.toHaveBeenCalled();
    }
    expect(handleMessage).toHaveBeenCalledTimes(0);

    // Non-offscreen channel from authentic SW -> returns false & 0 host calls
    const otherChanResp = vi.fn();
    expect(
      listener({ channel: "nocket_wallet_ui_v1", type: "ui_reset_local_state" }, { id: EXT_ID, url: SW_URL }, otherChanResp)
    ).toBe(false);
    expect(handleMessage).toHaveBeenCalledTimes(0);

    // Authentic Background Service Worker sender reaches host and receives response
    const swResponse = await new Promise<OffscreenResponse>((resolve) => {
      const keepAlive = listener(validMsg, { id: EXT_ID, url: SW_URL }, resolve);
      expect(keepAlive).toBe(true);
    });
    expect(swResponse).toEqual({ ok: true });
    expect(handleMessage).toHaveBeenCalledTimes(1);

    dispose();
    expect(listeners.length).toBe(0);
  });
});
