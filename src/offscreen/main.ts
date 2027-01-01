/**
 * Chrome MV3 Offscreen Document entrypoint (`SEC-01`, `SEC-11`).
 *
 * - Registers `chrome.runtime.onMessage.addListener` synchronously at top-level before any `await`.
 * - Strictly authenticates the Background Service Worker sender (rejecting popup, sidepanel,
 *   extension tabs, content scripts, and foreign extensions).
 * - Dynamically imports vendored `public/nocket/index.js` and `public/nocket/nocket_wasm.js`
 *   under `'self'` + `'wasm-unsafe-eval'`.
 */

import {
  OFFSCREEN_CHANNEL_TAG,
  serializeSyncSnapshot,
  type OffscreenResponse,
  type OffscreenSyncSnapshotEvent,
} from "../transport/protocol";
import type { NocketKernelLimitsLike } from "../transport/molds";
import {
  OffscreenVerifierHost,
  type CreateNocketClientOptions,
  type CreateWalletRpcClientOptions,
  type NocketClientLike,
  type WalletRpcClientLike,
} from "./host";

export const NOCKET_WALLET_OFFSCREEN_VERSION = "0.1.0";

interface VendoredNocketIndexModule {
  readonly moldKernelLimits: (rawJson: string) => NocketKernelLimitsLike;
  readonly createNocketClient: (options: CreateNocketClientOptions) => NocketClientLike;
  readonly createWalletRpcClient: (
    options: CreateWalletRpcClientOptions & {
      readonly wasm: VendoredNocketWasmModule;
      readonly limits: NocketKernelLimitsLike;
    }
  ) => WalletRpcClientLike;
}

interface VendoredNocketWasmModule {
  readonly default: (input: { readonly module_or_path: string }) => Promise<unknown>;
  readonly kernelLimitsJson: () => string;
  readonly encodeWalletGetBalanceByFirstNameRequest: (...args: readonly unknown[]) => Uint8Array;
  readonly encodeWalletSendTransactionRequest: (...args: readonly unknown[]) => Uint8Array;
  readonly encodeTransactionAcceptedRequest: (...args: readonly unknown[]) => Uint8Array;
  readonly NocketBalanceRound: unknown;
  readonly NocketBroadcastRound: unknown;
  readonly NocketTxAcceptedRound: unknown;
}

/**
 * Pure Background Service Worker sender authentication gate (`SEC-01`).
 * Rejects popup (`index.html`), sidepanel (`sidepanel.html`), tabs (`sender.tab !== undefined`),
 * iframes (`sender.frameId !== undefined`), documents (`sender.documentId !== undefined`), and
 * foreign extensions (`sender.id !== expectedExtensionId`).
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

function getExpectedServiceWorkerUrl(): string {
  const manifest = chrome.runtime.getManifest();
  const bg = manifest.background;
  if (bg === undefined || !("service_worker" in bg)) {
    return "";
  }
  const swPath = bg.service_worker;
  if (typeof swPath !== "string" || swPath.length === 0) {
    return "";
  }
  return chrome.runtime.getURL(swPath);
}

function isOffscreenChannelEnvelope(raw: unknown): boolean {
  return (
    typeof raw === "object" &&
    raw !== null &&
    !Array.isArray(raw) &&
    (raw as Record<string, unknown>)["channel"] === OFFSCREEN_CHANNEL_TAG
  );
}

async function initOffscreenHost(): Promise<OffscreenVerifierHost> {
  const indexUrl = chrome.runtime.getURL("nocket/index.js");
  const wasmJsUrl = chrome.runtime.getURL("nocket/nocket_wasm.js");
  const wasmBinUrl = chrome.runtime.getURL("nocket/nocket_wasm_bg.wasm");
  const workerUrl = chrome.runtime.getURL("nocket/worker.js");

  const [indexMod, wasmMod] = (await Promise.all([
    import(/* @vite-ignore */ indexUrl),
    import(/* @vite-ignore */ wasmJsUrl),
  ])) as [VendoredNocketIndexModule, VendoredNocketWasmModule];

  await wasmMod.default({ module_or_path: wasmBinUrl });
  const limits = indexMod.moldKernelLimits(wasmMod.kernelLimitsJson());

  return new OffscreenVerifierHost({
    limits,
    workerUrl,
    createNocketClient: (opts) => indexMod.createNocketClient(opts),
    createWalletRpcClient: (opts) =>
      indexMod.createWalletRpcClient({
        wasm: wasmMod,
        limits,
        config: opts.config,
        sessionSalt: opts.sessionSalt,
      }),
    onSnapshot(snapshot) {
      const event: OffscreenSyncSnapshotEvent = Object.freeze({
        channel: OFFSCREEN_CHANNEL_TAG,
        type: "sync_snapshot",
        snapshot: serializeSyncSnapshot(snapshot),
      });
      // Swallow benign rejection when the Background Service Worker is suspended (`SEC-01`).
      chrome.runtime.sendMessage(event).catch(() => undefined);
    },
  });
}

function bootOffscreenRuntime(): void {
  if (typeof chrome === "undefined" || chrome.runtime?.onMessage === undefined) {
    return;
  }

  const expectedExtensionId = chrome.runtime.id;
  const expectedSwUrl = getExpectedServiceWorkerUrl();
  let hostPromise: Promise<OffscreenVerifierHost> | null = null;

  const getHost = (): Promise<OffscreenVerifierHost> => {
    if (hostPromise === null) {
      hostPromise = initOffscreenHost().catch((err: unknown) => {
        hostPromise = null;
        throw err;
      });
    }
    return hostPromise;
  };

  // Register listener synchronously at module evaluation before any `await` (`SEC-01`).
  chrome.runtime.onMessage.addListener(
    (
      message: unknown,
      sender: chrome.runtime.MessageSender,
      sendResponse: (response: OffscreenResponse) => void
    ): boolean => {
      if (
        !isAuthorizedBackgroundSender(sender, expectedExtensionId, expectedSwUrl) ||
        !isOffscreenChannelEnvelope(message)
      ) {
        return false;
      }

      void getHost()
        .then((host) => host.handleMessage(message))
        .then(
          (response) => {
            sendResponse(response);
          },
          () => {
            sendResponse(
              Object.freeze({
                ok: false,
                error: Object.freeze({
                  code: "offscreen_init_failed",
                  detail: "offscreen_init_failed",
                }),
              })
            );
          }
        );

      return true;
    }
  );

  // Warm up WASM immediately so the first configure RPC is fast.
  void getHost().catch(() => undefined);
}

bootOffscreenRuntime();
