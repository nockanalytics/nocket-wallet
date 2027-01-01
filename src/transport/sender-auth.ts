/**
 * Pure, side-effect-free Chrome MV3 `MessageSender` authentication gates and canonical
 * built extension script/page paths (`TC-05`, `SEC-05`).
 *
 * Zero Chrome global accesses, zero offscreen/WASM imports — safely shared by
 * `src/offscreen/main.ts`, `src/background/transport.ts`, `src/background/ui-bridge.ts`,
 * and `src/ui/background-transport.ts`.
 */

export const EXPECTED_SERVICE_WORKER_PATH = "service-worker-loader.js" as const;
export const EXPECTED_OFFSCREEN_PATH = "offscreen.html" as const;
export const EXPECTED_POPUP_PATH = "index.html" as const;
export const EXPECTED_SIDEPANEL_PATH = "sidepanel.html" as const;

/**
 * Strictly authenticates the extension's Background Service Worker sender.
 * Rejects popup, sidepanel, tabs, iframes, documents, and foreign extensions.
 */
export function isAuthorizedBackgroundSender(
  sender: chrome.runtime.MessageSender,
  expectedExtensionId: string,
  expectedServiceWorkerUrl: string
): boolean {
  if (expectedExtensionId.length === 0 || expectedServiceWorkerUrl.length === 0) {
    return false;
  }
  return (
    sender.id === expectedExtensionId &&
    sender.tab === undefined &&
    sender.frameId === undefined &&
    sender.documentId === undefined &&
    sender.url === expectedServiceWorkerUrl
  );
}

/**
 * Strictly authenticates the extension's Offscreen Document sender.
 * Rejects extension tabs opened to `offscreen.html` (`sender.tab !== undefined`),
 * popup, sidepanel, and foreign extensions.
 */
export function isAuthorizedOffscreenSender(
  sender: chrome.runtime.MessageSender,
  expectedExtensionId: string,
  expectedOffscreenUrl: string
): boolean {
  if (expectedExtensionId.length === 0 || expectedOffscreenUrl.length === 0) {
    return false;
  }
  const expectedOrigin = `chrome-extension://${expectedExtensionId}`;
  return (
    sender.id === expectedExtensionId &&
    sender.origin === expectedOrigin &&
    sender.tab === undefined &&
    (sender.frameId === undefined || sender.frameId === 0) &&
    sender.url === expectedOffscreenUrl
  );
}

/**
 * Strictly authenticates the extension's top-level UI document senders (Popup or Sidepanel).
 *
 * Enforces:
 * - Exact extension ID (`sender.id`) and exact non-opaque extension origin (`sender.origin`)
 * - Real document context (`typeof sender.documentId === "string" && sender.documentId.length > 0`)
 * - Exact canonical `index.html` or `sidepanel.html` URL (zero query/fragment, rejects `offscreen.html`)
 * - Chromium `MessageSender` top-level frame check:
 *   `sender.tab !== undefined ? sender.frameId === 0 : (sender.frameId === undefined || sender.frameId === 0)`
 */
export function isAuthorizedUiSender(
  sender: chrome.runtime.MessageSender,
  expectedExtensionId: string,
  expectedExtensionOrigin: string,
  expectedPopupUrl: string,
  expectedSidepanelUrl: string
): boolean {
  if (
    expectedExtensionId.length === 0 ||
    expectedExtensionOrigin.length === 0 ||
    expectedPopupUrl.length === 0 ||
    expectedSidepanelUrl.length === 0
  ) {
    return false;
  }
  if (sender.id !== expectedExtensionId) {
    return false;
  }
  if (sender.origin !== expectedExtensionOrigin) {
    return false;
  }
  if (typeof sender.documentId !== "string" || sender.documentId.length === 0) {
    return false;
  }
  if (sender.url !== expectedPopupUrl && sender.url !== expectedSidepanelUrl) {
    return false;
  }
  if (sender.tab !== undefined) {
    return sender.frameId === 0;
  }
  return sender.frameId === undefined || sender.frameId === 0;
}
