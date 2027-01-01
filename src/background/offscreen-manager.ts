/**
 * Serialized Chrome MV3 Offscreen Document lifecycle manager (`TC-07`).
 *
 * - Serializes concurrent creation requests behind a single `creatingPromise`.
 * - Uses typed `chrome.runtime.getContexts` existence checks on creation errors
 *   (zero error-message prose matching).
 */

export const OFFSCREEN_DOCUMENT_PATH = "offscreen.html";
export const OFFSCREEN_JUSTIFICATION =
  "Run local Nocket PoW WebAssembly verifier, OPFS cache, and decoy-covered multi-RPC queries in dedicated Web Workers.";

export interface ChromeOffscreenApiLike {
  readonly getOffscreenUrl: () => string;
  readonly getOffscreenContexts: (documentUrl: string) => Promise<readonly unknown[]>;
  readonly createOffscreenDocument: (params: {
    readonly url: string;
    readonly reasons: readonly chrome.offscreen.Reason[];
    readonly justification: string;
  }) => Promise<void>;
  readonly closeOffscreenDocument?: () => Promise<void>;
}

export function createChromeOffscreenApi(): ChromeOffscreenApiLike {
  return {
    getOffscreenUrl: () => chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH),
    getOffscreenContexts: async (documentUrl: string) => {
      const contexts = await chrome.runtime.getContexts({
        contextTypes: ["OFFSCREEN_DOCUMENT" as chrome.runtime.ContextType],
        documentUrls: [documentUrl],
      });
      return contexts;
    },
    createOffscreenDocument: (params) =>
      chrome.offscreen.createDocument({
        url: params.url,
        reasons: [...params.reasons],
        justification: params.justification,
      }),
    closeOffscreenDocument: () => chrome.offscreen.closeDocument(),
  };
}

export class OffscreenDocumentManager {
  private readonly api: ChromeOffscreenApiLike;
  private creatingPromise: Promise<boolean> | null = null;

  constructor(api?: ChromeOffscreenApiLike) {
    this.api = api ?? createChromeOffscreenApi();
  }

  getOffscreenUrl(): string {
    return this.api.getOffscreenUrl();
  }

  /**
   * Ensure the Offscreen Document exists.
   * Returns `true` if newly created during this call, `false` if already running.
   */
  async ensureDocument(): Promise<boolean> {
    const offscreenUrl = this.api.getOffscreenUrl();
    const existing = await this.api.getOffscreenContexts(offscreenUrl);
    if (existing.length > 0) {
      return false;
    }

    if (this.creatingPromise !== null) {
      return this.creatingPromise;
    }

    const createTask = (async (): Promise<boolean> => {
      const recheck = await this.api.getOffscreenContexts(offscreenUrl);
      if (recheck.length > 0) {
        return false;
      }
      try {
        await this.api.createOffscreenDocument({
          url: OFFSCREEN_DOCUMENT_PATH,
          reasons: ["WORKERS" as chrome.offscreen.Reason],
          justification: OFFSCREEN_JUSTIFICATION,
        });
        return true;
      } catch (createErr) {
        // Typed existence gate (`TC-07`): never branch on Chrome English error prose.
        const postRejectContexts = await this.api.getOffscreenContexts(offscreenUrl);
        if (postRejectContexts.length > 0) {
          return false;
        }
        throw createErr;
      }
    })();

    this.creatingPromise = createTask;
    try {
      return await createTask;
    } finally {
      if (this.creatingPromise === createTask) {
        this.creatingPromise = null;
      }
    }
  }

  async closeDocument(): Promise<void> {
    if (this.api.closeOffscreenDocument !== undefined) {
      await this.api.closeOffscreenDocument();
    }
  }
}
