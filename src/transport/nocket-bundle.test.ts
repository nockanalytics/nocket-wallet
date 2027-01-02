import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_WALLET_SETTINGS } from "../kernel/settings";
import {
  buildTransportConfigFromSettings,
  EXTRA_INTEGRITY_TAMPER_CODES,
  MAX_RPC_UPSTREAMS,
} from "./config";
import { MAINNET_DECOY_POOL } from "./decoy-pool";
import { QUORUM_RESULT_CODE_MAP } from "./molds";
import {
  MAX_BASE58_DIGEST_LEN,
  MAX_CHECKPOINT_BYTES,
  MAX_RAW_TX_BYTES,
  MAX_TOTAL_QUORUM_NOTES,
  MAX_WATCHLIST_ENTRIES,
} from "./protocol";
import { EXPECTED_SERVICE_WORKER_PATH } from "./sender-auth";

/**
 * Sole root of trust for vendored `public/nocket/` (`nockanalytics/nocket@3cad86c`, `SEC-11`).
 */
const PINNED_BUNDLE_MANIFEST_SHA256 =
  "e759f060d83f6a9559144a89f409b3dcb7d2b3f1f65761e9e92e56a7aedff041";
const PINNED_WASM_BINDGEN_VERSION = "0.2.131";
const FORBIDDEN_WASM_HOST_PATH_PREFIXES = [
  "/" + "Users" + "/",
  "/" + "home" + "/",
  "\\" + "Users" + "\\",
  "/.cargo/",
  "\\.cargo\\",
  "/.rustup/",
  "\\.rustup\\",
] as const;
const BUNDLE_DIR = path.resolve(process.cwd(), "public/nocket");
const MANIFEST_FILENAME = "bundle-manifest.json";

interface BundleManifestFileEntry {
  readonly path: string;
  readonly byte_len: number;
  readonly sha256: string;
}

interface BundleManifest {
  readonly schema_version: number;
  readonly wasm_bindgen_version: string;
  readonly files: readonly BundleManifestFileEntry[];
}

function sha256Hex(buf: Uint8Array): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

describe("vendored public/nocket bundle integrity and MAINNET_DECOY_POOL verification", () => {
  it("matches pinned bundle-manifest.json SHA-256 with zero symlinks, extra, or missing files", () => {
    const manifestPath = path.join(BUNDLE_DIR, MANIFEST_FILENAME);
    const manifestStat = fs.lstatSync(manifestPath);
    expect(manifestStat.isSymbolicLink()).toBe(false);
    expect(manifestStat.isFile()).toBe(true);

    const manifestBytes = fs.readFileSync(manifestPath);
    expect(sha256Hex(manifestBytes)).toBe(PINNED_BUNDLE_MANIFEST_SHA256);

    const manifest = JSON.parse(manifestBytes.toString("utf-8")) as BundleManifest;
    expect(manifest.schema_version).toBe(1);
    expect(manifest.wasm_bindgen_version).toBe(PINNED_WASM_BINDGEN_VERSION);
    expect(manifest.files.length).toBe(11);

    const onDiskEntries = fs.readdirSync(BUNDLE_DIR).sort();
    const expectedFiles = [...manifest.files.map((f) => f.path), MANIFEST_FILENAME].sort();
    expect(onDiskEntries).toEqual(expectedFiles);

    for (const entry of manifest.files) {
      expect(entry.path.includes("/") || entry.path.includes("\\") || entry.path.includes("..")).toBe(
        false
      );
      const filePath = path.join(BUNDLE_DIR, entry.path);
      const stat = fs.lstatSync(filePath);
      expect(stat.isSymbolicLink()).toBe(false);
      expect(stat.isFile()).toBe(true);

      const bytes = fs.readFileSync(filePath);
      expect(bytes.byteLength).toBe(entry.byte_len);
      expect(sha256Hex(bytes)).toBe(entry.sha256);

      if (entry.path.endsWith(".wasm")) {
        const lower = bytes.toString("latin1").toLowerCase();
        for (const prefix of FORBIDDEN_WASM_HOST_PATH_PREFIXES) {
          expect(lower.includes(prefix.toLowerCase())).toBe(false);
        }
      }
    }
  });

  it("validates all 32 MAINNET_DECOY_POOL entries against real vendored nocket-wasm and excludes heavy mining pool address", async () => {
    expect(MAINNET_DECOY_POOL.length).toBe(32);
    expect(new Set(MAINNET_DECOY_POOL).size).toBe(32);
    expect(
      MAINNET_DECOY_POOL.includes("8TvVfU7sbFoY8qV53ffUdBag7Kcqw8LXjsnYgY71nQ1biWE6giRYzkn")
    ).toBe(false);

    // Default wallet settings must build cleanly for mainnet 1/1 browser gRPC-Web
    const built = buildTransportConfigFromSettings(DEFAULT_WALLET_SETTINGS);
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.config.requiredK).toBe(1);
      expect(built.config.rpcOrigins).toEqual(["https://grpc.nockanalytics.com"]);
    }

    const wasmJsUrl = pathToFileURL(path.join(BUNDLE_DIR, "nocket_wasm.js")).href;
    const wasmBytes = fs.readFileSync(path.join(BUNDLE_DIR, "nocket_wasm_bg.wasm"));
    const wasmMod = (await import(/* @vite-ignore */ wasmJsUrl)) as {
      default: (input: { module_or_path: Uint8Array }) => Promise<unknown>;
      encodeWalletGetBalanceByFirstNameRequest: (
        firstName: string,
        pageToken: string | undefined,
        pageLimit: number
      ) => Uint8Array;
    };
    await wasmMod.default({ module_or_path: wasmBytes });

    for (const digest of MAINNET_DECOY_POOL) {
      const frame = wasmMod.encodeWalletGetBalanceByFirstNameRequest(digest, undefined, 0);
      expect(frame).toBeInstanceOf(Uint8Array);
      expect(frame.byteLength).toBeGreaterThan(5);
    }
  });

  it("pins protocol bounds, EXTRA_INTEGRITY_TAMPER_CODES, and QUORUM_RESULT_CODE_MAP against live nocket-wasm kernelLimitsJson and nocket-web sources", async () => {
    const wasmJsUrl = pathToFileURL(path.join(BUNDLE_DIR, "nocket_wasm.js")).href;
    const wasmBytes = fs.readFileSync(path.join(BUNDLE_DIR, "nocket_wasm_bg.wasm"));
    const wasmMod = (await import(/* @vite-ignore */ wasmJsUrl)) as {
      default: (input: { module_or_path: Uint8Array }) => Promise<unknown>;
      kernelLimitsJson: () => string;
    };
    await wasmMod.default({ module_or_path: wasmBytes });
    const limits = JSON.parse(wasmMod.kernelLimitsJson()) as {
      readonly max_base58_len: number;
      readonly max_raw_tx_bytes: number;
      readonly max_checkpoint_bytes: number;
      readonly max_upstreams: number;
      readonly max_watchlist_len: number;
      readonly max_wallet_balance_notes: number;
      readonly wallet_rpc_error_codes: readonly string[];
      readonly scanner_error_codes: readonly string[];
      readonly reducer_error_codes: readonly string[];
      readonly verify_error_codes: readonly string[];
      readonly checkpoint_error_codes: readonly string[];
    };

    // Exact bound parity with vendored nocket-wasm
    expect(MAX_BASE58_DIGEST_LEN).toBe(limits.max_base58_len);
    expect(MAX_RAW_TX_BYTES).toBe(limits.max_raw_tx_bytes);
    expect(MAX_CHECKPOINT_BYTES).toBe(limits.max_checkpoint_bytes);
    expect(MAX_RPC_UPSTREAMS).toBe(limits.max_upstreams);
    expect(MAX_WATCHLIST_ENTRIES).toBe(limits.max_watchlist_len);
    expect(MAX_TOTAL_QUORUM_NOTES).toBe(limits.max_wallet_balance_notes);

    // Every single code in kernelLimitsJson().wallet_rpc_error_codes is explicitly classified in QUORUM_RESULT_CODE_MAP
    for (const code of limits.wallet_rpc_error_codes) {
      expect(Object.prototype.hasOwnProperty.call(QUORUM_RESULT_CODE_MAP, code)).toBe(true);
    }

    // Every non-synthetic code in EXTRA_INTEGRITY_TAMPER_CODES must exist in real nocket-wasm limits or nocket-web sources
    const knownRealCodes = new Set<string>([
      "tamper_detected",
      ...limits.scanner_error_codes,
      ...limits.reducer_error_codes,
      ...limits.verify_error_codes,
      ...limits.checkpoint_error_codes,
    ]);
    for (const jsFile of ["packs.js", "filters.js", "client.js", "wallet_rpc.js"]) {
      const src = fs.readFileSync(path.join(BUNDLE_DIR, jsFile), "utf-8");
      for (const m of src.matchAll(
        /PackMoldError\(\s*"([^"]+)"|toVaneError\(\s*"([^"]+)"|kind:\s*"vane",\s*code:\s*"([^"]+)"/g
      )) {
        const code = m[1] ?? m[2] ?? m[3];
        if (code !== undefined) {
          knownRealCodes.add(code);
        }
      }
    }
    for (const code of EXTRA_INTEGRITY_TAMPER_CODES) {
      expect(knownRealCodes.has(code)).toBe(true);
    }
    expect(EXTRA_INTEGRITY_TAMPER_CODES.has("divergence")).toBe(false);
  });

  it("verifies built dist/manifest.json parity against EXPECTED_SERVICE_WORKER_PATH and strict MV3 CSP (TC-06, SEC-07)", () => {
    const builtManifestPath = path.resolve(process.cwd(), "dist/manifest.json");
    expect(
      fs.existsSync(builtManifestPath),
      "dist/manifest.json missing — run `pnpm run build` before bundle parity tests"
    ).toBe(true);

    const builtManifest = JSON.parse(fs.readFileSync(builtManifestPath, "utf-8")) as {
      readonly manifest_version: number;
      readonly permissions?: readonly string[];
      readonly host_permissions?: readonly string[];
      readonly externally_connectable?: unknown;
      readonly web_accessible_resources?: unknown;
      readonly content_security_policy?: { readonly extension_pages?: string };
      readonly background?: { readonly service_worker?: string };
    };
    expect(builtManifest.manifest_version).toBe(3);
    expect(builtManifest.background?.service_worker).toBe(EXPECTED_SERVICE_WORKER_PATH);
    expect(builtManifest.permissions).toEqual(["storage", "sidePanel", "offscreen"]);
    expect(builtManifest.host_permissions).toEqual([]);
    expect(builtManifest.externally_connectable).toBeUndefined();
    expect(builtManifest.web_accessible_resources).toBeUndefined();
    expect(builtManifest.content_security_policy?.extension_pages).toBe(
      "script-src 'self' 'wasm-unsafe-eval'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'"
    );
  });
});
