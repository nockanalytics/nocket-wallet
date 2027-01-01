// MV3 background service worker entry wired to the nocket-web offscreen verifier (PR 5).
export const NOCKET_WALLET_BACKGROUND_VERSION = "0.1.0";

export { OffscreenDocumentManager, OFFSCREEN_DOCUMENT_PATH } from "./offscreen-manager";
export {
  createOffscreenPrivateChainTransport,
  isAuthorizedOffscreenSender,
  SESSION_SALT_STORAGE_KEY,
  type ConfigureTransportOptions,
  type NocketPrivateChainTransport,
} from "./transport";

if (typeof chrome !== "undefined") {
  chrome.runtime?.onInstalled?.addListener(() => {
    if (typeof chrome.storage?.session?.setAccessLevel === "function") {
      void chrome.storage.session
        .setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" as chrome.storage.AccessLevel })
        .catch(() => undefined);
    }
  });

  chrome.runtime?.onStartup?.addListener(() => {
    if (typeof chrome.storage?.session?.setAccessLevel === "function") {
      void chrome.storage.session
        .setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" as chrome.storage.AccessLevel })
        .catch(() => undefined);
    }
  });
}
