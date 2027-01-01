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
  hasChannelTag,
  OFFSCREEN_CHANNEL_TAG,
  serializeSyncSnapshot,
  type OffscreenResponse,
  type OffscreenSyncSnapshotEvent,
} from "../transport/protocol";
import {
  EXPECTED_SERVICE_WORKER_PATH,
  isAuthorizedBackgroundSender,
} from "../transport/sender-auth";
import type { NocketKernelLimitsLike } from "../transport/molds";
import {
  OffscreenVerifierHost,
  type CreateNocketClientOptions,
  type CreateWalletRpcClientOptions,
  type NocketClientLike,
  type WalletRpcClientLike,
} from "./host";

export { EXPECTED_SERVICE_WORKER_PATH, isAuthorizedBackgroundSender };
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
 * Resolve the expected MV3 Background Service Worker URL without `chrome.runtime.getManifest()`,
 * which Chrome MV3 intentionally omits inside Offscreen Documents.
 */
function getExpectedServiceWorkerUrl(
  runtime: Pick<typeof chrome.runtime, "getURL"> = chrome.runtime
): string {
  return runtime.getURL(EXPECTED_SERVICE_WORKER_PATH);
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

export interface BootOffscreenRuntimeDeps {
  readonly runtime?: Pick<typeof chrome.runtime, "id" | "getURL" | "onMessage" | "sendMessage">;
  readonly initHost?: () => Promise<Pick<OffscreenVerifierHost, "handleMessage">>;
}

export function bootOffscreenRuntime(deps: BootOffscreenRuntimeDeps = {}): () => void {
  const runtime =
    deps.runtime ?? (typeof chrome !== "undefined" ? chrome.runtime : undefined);
  if (runtime === undefined || runtime.onMessage === undefined) {
    return () => undefined;
  }

  const expectedExtensionId = runtime.id;
  const expectedSwUrl = getExpectedServiceWorkerUrl(runtime);
  const initHostFn = deps.initHost ?? initOffscreenHost;
  let hostPromise: Promise<Pick<OffscreenVerifierHost, "handleMessage">> | null = null;

  const getHost = (): Promise<Pick<OffscreenVerifierHost, "handleMessage">> => {
    if (hostPromise === null) {
      hostPromise = initHostFn().catch((err: unknown) => {
        hostPromise = null;
        throw err;
      });
    }
    return hostPromise;
  };

  const listener = (
    message: unknown,
    sender: chrome.runtime.MessageSender,
    sendResponse: (response: OffscreenResponse) => void
  ): boolean => {
    if (
      !isAuthorizedBackgroundSender(sender, expectedExtensionId, expectedSwUrl) ||
      !hasChannelTag(message, OFFSCREEN_CHANNEL_TAG)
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
  };

  // Register listener synchronously at module evaluation before any `await` (`SEC-01`).
  runtime.onMessage.addListener(listener);

  // Warm up WASM immediately so the first configure RPC is fast.
  void getHost().catch(() => undefined);

  return () => {
    runtime.onMessage.removeListener(listener);
  };
}

bootOffscreenRuntime();
