// MV3 background service worker entry wired to the nocket-web offscreen verifier
// and authenticated Popup/Sidepanel UI IPC bridge (`TC-01`–`TC-05`, `SEC-01`–`SEC-10`).
import { ChromeLocalSettingsStorage } from "../ui/storage";
import { createOffscreenPrivateChainTransport } from "./transport";
import { attachBackgroundUiBridgeListener, BackgroundUiBridge } from "./ui-bridge";

export const NOCKET_WALLET_BACKGROUND_VERSION = "0.1.0";

export { OffscreenDocumentManager, OFFSCREEN_DOCUMENT_PATH } from "./offscreen-manager";
export {
  createOffscreenPrivateChainTransport,
  isAuthorizedOffscreenSender,
  SESSION_SALT_STORAGE_KEY,
  type ConfigureTransportOptions,
  type NocketPrivateChainTransport,
} from "./transport";
export {
  attachBackgroundUiBridgeListener,
  BackgroundUiBridge,
  type AttachBackgroundUiBridgeOptions,
  type BackgroundUiBridgeDeps,
} from "./ui-bridge";

function bootBackgroundServiceWorker(): void {
  if (typeof chrome === "undefined" || chrome.runtime?.onMessage === undefined) {
    return;
  }

  // Register authenticated UI IPC listener synchronously at top-level before any `await`.
  const transport = createOffscreenPrivateChainTransport();
  const bridge = new BackgroundUiBridge({
    transport,
    settingsStorage: new ChromeLocalSettingsStorage(),
  });
  attachBackgroundUiBridgeListener({ bridge });

  const tightenSessionStorageAccessLevel = (): void => {
    if (typeof chrome.storage?.session?.setAccessLevel === "function") {
      void chrome.storage.session
        .setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" as chrome.storage.AccessLevel })
        .catch(() => undefined);
    }
  };

  chrome.runtime?.onInstalled?.addListener(tightenSessionStorageAccessLevel);
  chrome.runtime?.onStartup?.addListener(tightenSessionStorageAccessLevel);
}

bootBackgroundServiceWorker();
