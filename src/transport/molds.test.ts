import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  computeNetworkProvenance,
  DEFAULT_WALLET_SETTINGS,
  type WalletSettings,
} from "../kernel/settings";
import type { BroadcastResult, QuorumNotesResult, SyncSnapshot } from "../kernel/transport";
import {
  createEmptyAccountUtxoState,
  crossCheckWatchLedger,
  moldWatchBalanceEntry,
  reduceUtxo,
} from "../kernel/utxo";
import { buildTransportConfigFromSettings } from "./config";
import { MAINNET_DECOY_POOL } from "./decoy-pool";
import {
  beltsToCanonicalBase58,
  extractRawTxIdBase58,
  mapClientStatusToSyncSnapshot,
  mapWalletRpcErrorToQuorumResult,
  mapWalletRpcErrorToTxAcceptedResult,
  moldWalletNotesForFirstName,
  reduceAtomicBatchSnapshot,
  validateAndPrepareFetchFirstNames,
  type NocketKernelLimitsLike,
} from "./molds";
import {
  decodeStrictBase64,
  deserializeQuorumNotesResult,
  deserializeSyncSnapshot,
  encodeStrictBase64,
  moldBroadcastResponse,
  moldOffscreenRequest,
  moldTxAcceptedResponse,
  OFFSCREEN_CHANNEL_TAG,
  parseCanonicalBigInt,
  ProtocolMoldError,
  serializeQuorumNotesResult,
  serializeSyncSnapshot,
} from "./protocol";

const GOLDILOCKS_PRIME = 0xffffffff00000001n;
const BUNDLE_DIR = path.resolve(process.cwd(), "public/nocket");

interface RealWasmApi {
  default: (input: { module_or_path: Uint8Array }) => Promise<unknown>;
  kernelLimitsJson: () => string;
  encodeWalletSendTransactionRequest: (txIdB58: string, rawTxBytes: Uint8Array) => Uint8Array;
}

let realWasm: RealWasmApi;
let realLimits: NocketKernelLimitsLike;

function encodeVarint(val: bigint): Uint8Array {
  const out: number[] = [];
  let x = val;
  do {
    let b = Number(x & 0x7fn);
    x >>= 7n;
    if (x > 0n) {
      b |= 0x80;
    }
    out.push(b);
  } while (x > 0n);
  return new Uint8Array(out);
}

function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function encodeLenField(fieldNum: number, payload: Uint8Array): Uint8Array {
  return concatBytes(encodeVarint(BigInt((fieldNum << 3) | 2)), encodeVarint(BigInt(payload.byteLength)), payload);
}

function encodeSingleVarintWrapper(val: bigint, omitZero = true): Uint8Array {
  if (val === 0n && omitZero) {
    return new Uint8Array(0);
  }
  return concatBytes(encodeVarint(0x08n), encodeVarint(val));
}

function buildRawTxProto(
  belts: readonly [bigint, bigint, bigint, bigint, bigint],
  options: { readonly version?: bigint; readonly omitZeroBelts?: boolean; readonly includeSpend?: boolean } = {}
): Uint8Array {
  const version = options.version ?? 1n;
  const omitZero = options.omitZeroBelts ?? true;
  const includeSpend = options.includeSpend ?? true;

  const verMsg = encodeLenField(1, encodeSingleVarintWrapper(version, omitZero));
  const hashChildren = belts.map((b, i) => encodeLenField(i + 1, encodeSingleVarintWrapper(b, omitZero)));
  const idMsg = encodeLenField(2, concatBytes(...hashChildren));
  const spendMsg = includeSpend ? encodeLenField(3, new Uint8Array([0x0a, 0x00])) : new Uint8Array(0);
  return concatBytes(verMsg, idMsg, spendMsg);
}

beforeAll(async () => {
  const wasmJsUrl = pathToFileURL(path.join(BUNDLE_DIR, "nocket_wasm.js")).href;
  const indexJsUrl = pathToFileURL(path.join(BUNDLE_DIR, "index.js")).href;
  const wasmBytes = fs.readFileSync(path.join(BUNDLE_DIR, "nocket_wasm_bg.wasm"));

  realWasm = (await import(/* @vite-ignore */ wasmJsUrl)) as RealWasmApi;
  const indexMod = (await import(/* @vite-ignore */ indexJsUrl)) as {
    moldKernelLimits: (rawJson: string) => NocketKernelLimitsLike;
  };
  await realWasm.default({ module_or_path: wasmBytes });
  realLimits = indexMod.moldKernelLimits(realWasm.kernelLimitsJson());
});

describe("extractRawTxIdBase58 differential verification against real nocket-wasm (TC-02, SEC-03)", () => {
  it("matches nocket-wasm encodeWalletSendTransactionRequest across standard, zero-belt, all-zero, and v0 raw txs", () => {
    const cases: readonly {
      readonly belts: readonly [bigint, bigint, bigint, bigint, bigint];
      readonly version: bigint;
      readonly omitZeroBelts: boolean;
    }[] = [
      { belts: [1n, 2n, 3n, 4n, 5n], version: 1n, omitZeroBelts: true },
      { belts: [0n, 42n, 0n, 999_999n, 0n], version: 1n, omitZeroBelts: true },
      { belts: [0n, 0n, 0n, 0n, 0n], version: 1n, omitZeroBelts: true },
      { belts: [0n, 0n, 0n, 0n, 0n], version: 0n, omitZeroBelts: true },
      {
        belts: [
          GOLDILOCKS_PRIME - 1n,
          GOLDILOCKS_PRIME - 2n,
          0n,
          123456789012345n,
          GOLDILOCKS_PRIME - 1n,
        ],
        version: 1n,
        omitZeroBelts: false,
      },
    ];

    for (const tc of cases) {
      const rawTx = buildRawTxProto(tc.belts, {
        version: tc.version,
        omitZeroBelts: tc.omitZeroBelts,
      });
      const extracted = extractRawTxIdBase58(rawTx);
      expect(extracted).not.toBeNull();
      if (extracted === null) {
        throw new Error("unreachable");
      }
      if (tc.belts.every((b) => b === 0n)) {
        expect(extracted).toBe("1");
      }
      // Authoritative oracle: real nocket-wasm independently decodes `raw_tx.id` and asserts `decoded_id == tx_id`!
      const framed = realWasm.encodeWalletSendTransactionRequest(extracted, rawTx);
      expect(framed.byteLength).toBeGreaterThan(rawTx.byteLength);
    }
  });

  it("rejects out-of-field belts, u64 varint overflow, duplicates, unknown nested fields, bad wire types, and missing spends", () => {
    // 1. belt === GOLDILOCKS_PRIME
    const badPrime = buildRawTxProto([GOLDILOCKS_PRIME, 1n, 2n, 3n, 4n]);
    expect(extractRawTxIdBase58(badPrime)).toBeNull();

    // 2. 10-byte u64 varint overflow (byte[9] = 0x02) inside belt_1
    const overflowVarint = new Uint8Array([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02]);
    const badOverflow = concatBytes(
      encodeLenField(1, encodeSingleVarintWrapper(1n)),
      encodeLenField(
        2,
        concatBytes(
          encodeLenField(1, concatBytes(new Uint8Array([0x08]), overflowVarint)),
          encodeLenField(2, encodeSingleVarintWrapper(1n)),
          encodeLenField(3, encodeSingleVarintWrapper(1n)),
          encodeLenField(4, encodeSingleVarintWrapper(1n)),
          encodeLenField(5, encodeSingleVarintWrapper(1n))
        )
      ),
      encodeLenField(3, new Uint8Array([0x0a, 0x00]))
    );
    expect(extractRawTxIdBase58(badOverflow)).toBeNull();

    // 3. Duplicate version / duplicate id / duplicate belt
    const valid = buildRawTxProto([1n, 2n, 3n, 4n, 5n]);
    const dupVersion = concatBytes(valid, encodeLenField(1, encodeSingleVarintWrapper(1n)));
    expect(extractRawTxIdBase58(dupVersion)).toBeNull();

    const dupId = concatBytes(
      valid,
      encodeLenField(
        2,
        concatBytes(
          encodeLenField(1, encodeSingleVarintWrapper(1n)),
          encodeLenField(2, encodeSingleVarintWrapper(2n)),
          encodeLenField(3, encodeSingleVarintWrapper(3n)),
          encodeLenField(4, encodeSingleVarintWrapper(4n)),
          encodeLenField(5, encodeSingleVarintWrapper(5n))
        )
      )
    );
    expect(extractRawTxIdBase58(dupId)).toBeNull();

    // 4. Unknown field inside Belt (field 2 varint)
    const unknownInBelt = concatBytes(
      encodeLenField(1, encodeSingleVarintWrapper(1n)),
      encodeLenField(
        2,
        concatBytes(
          encodeLenField(1, new Uint8Array([0x08, 0x01, 0x10, 0x01])),
          encodeLenField(2, encodeSingleVarintWrapper(2n)),
          encodeLenField(3, encodeSingleVarintWrapper(3n)),
          encodeLenField(4, encodeSingleVarintWrapper(4n)),
          encodeLenField(5, encodeSingleVarintWrapper(5n))
        )
      ),
      encodeLenField(3, new Uint8Array([0x0a, 0x00]))
    );
    expect(extractRawTxIdBase58(unknownInBelt)).toBeNull();

    // 5. Field 3 (`spends`) with wrong wire type (varint instead of length-delimited)
    const badField3 = concatBytes(
      buildRawTxProto([1n, 2n, 3n, 4n, 5n], { includeSpend: false }),
      new Uint8Array([0x18, 0x01])
    );
    expect(extractRawTxIdBase58(badField3)).toBeNull();

    // 6. Missing spends, version > 1, empty bytes, deprecated wire type 3
    expect(extractRawTxIdBase58(buildRawTxProto([1n, 2n, 3n, 4n, 5n], { includeSpend: false }))).toBeNull();
    expect(extractRawTxIdBase58(buildRawTxProto([1n, 2n, 3n, 4n, 5n], { version: 2n }))).toBeNull();
    expect(extractRawTxIdBase58(new Uint8Array(0))).toBeNull();
    expect(extractRawTxIdBase58(concatBytes(valid, new Uint8Array([0x23])))).toBeNull();

    // Verify beltsToCanonicalBase58 refuses out-of-field belt directly
    expect(beltsToCanonicalBase58([GOLDILOCKS_PRIME, 0n, 0n, 0n, 0n])).toBeNull();
  });
});

describe("mapClientStatusToSyncSnapshot parity with kernel moldWatchBalanceEntry & crossCheckWatchLedger (TC-01, TC-08, SEC-07)", () => {
  const fnExact = MAINNET_DECOY_POOL[0] ?? "";
  const fnBounded = MAINNET_DECOY_POOL[1] ?? "";
  const fnUnderflow = MAINNET_DECOY_POOL[2] ?? "";
  const blockId = MAINNET_DECOY_POOL[3] ?? "";

  it("maps exact, bounded, and underflow balances cleanly with zero leaked keys and passes crossCheckWatchLedger", () => {
    // Inject objects carrying extra properties on exact/underflow to prove the mapper does NOT spread them (`TC-08`).
    const rawStatus = {
      state: "verified",
      role: "leader",
      checkpoint: { height: 200_000n, checkpointId: "cp-200000" },
      tip: { height: 210_900n, blockId },
      error: null,
      filterStatus: {
        state: "synced",
        tipHeight: 210_900n,
        watchlist: [fnExact, fnBounded, fnUnderflow],
        balances: [
          {
            firstName: fnExact,
            status: {
              tag: "exact" as const,
              balanceNicks: 65_536n,
              minNicks: 1n,
              maxNicks: 2n,
            },
          },
          {
            firstName: fnBounded,
            status: { tag: "bounded" as const, minNicks: 100n, maxNicks: 500n },
          },
          {
            firstName: fnUnderflow,
            status: {
              tag: "underflow" as const,
              totalReceived: 10n,
              exactSpent: 20n,
              minNicks: 0n,
            },
          },
        ],
        error: null,
      },
    };

    const snapshot = mapClientStatusToSyncSnapshot(rawStatus, realLimits);
    expect(snapshot.state).toBe("verified");
    expect(snapshot.tipHeight).toBe(210_900n);
    expect(snapshot.filterTipHeight).toBe(210_900n);
    expect(snapshot.checkpointHeight).toBe(200_000n);
    expect(snapshot.checkpointId).toBe("cp-200000");

    const exactEntry = snapshot.watchBalancesByFirstName.get(fnExact);
    const boundedEntry = snapshot.watchBalancesByFirstName.get(fnBounded);
    const underflowEntry = snapshot.watchBalancesByFirstName.get(fnUnderflow);
    expect(exactEntry).toBeDefined();
    expect(boundedEntry).toBeDefined();
    expect(underflowEntry).toBeDefined();

    // Drive real kernel `moldWatchBalanceEntry`!
    if (exactEntry && boundedEntry && underflowEntry) {
      expect(moldWatchBalanceEntry(exactEntry)).toEqual({ status: "exact", balanceNicks: 65_536n });
      expect(moldWatchBalanceEntry(boundedEntry)).toEqual({
        status: "bounded",
        minNicks: 100n,
        maxNicks: 500n,
      });
      expect(moldWatchBalanceEntry(underflowEntry)).toEqual({
        status: "underflow",
        balanceNicks: 0n,
      });
    }

    // Drive real kernel `reduceUtxo` + `crossCheckWatchLedger`!
    const provenance = computeNetworkProvenance(DEFAULT_WALLET_SETTINGS);
    const emptyState = createEmptyAccountUtxoState("acc-0", provenance);
    const quorum: Extract<QuorumNotesResult, { readonly ok: true }> = {
      ok: true,
      height: 210_900n,
      blockId,
      notesByFirstName: new Map([
        [
          fnExact,
          [
            {
              noteId: `${fnExact}:${fnBounded}`,
              version: 1,
              originPage: 210_000n,
              nameFirst: fnExact,
              nameLast: fnBounded,
              assetsNicks: 65_536n,
              noteData: [],
              protoNoteB64: encodeStrictBase64(new Uint8Array([1, 2, 3])),
              lockKind: "simple",
            },
          ],
        ],
        [
          fnBounded,
          [
            {
              noteId: `${fnBounded}:${fnExact}`,
              version: 1,
              originPage: 210_000n,
              nameFirst: fnBounded,
              nameLast: fnExact,
              assetsNicks: 250n,
              noteData: [],
              protoNoteB64: encodeStrictBase64(new Uint8Array([4, 5, 6])),
              lockKind: "coinbase",
            },
          ],
        ],
      ]),
    };
    const reconciled = reduceUtxo(emptyState, {
      type: "reconcile",
      quorum,
      expectedProvenance: provenance,
      watchedFirstNames: [fnExact, fnBounded],
      nowMs: 1_700_000_000_000,
    });
    expect(reconciled.ok).toBe(true);
    if (!reconciled.ok) {
      throw new Error("expected reconcile ok");
    }
    expect(
      crossCheckWatchLedger(reconciled.state, snapshot, [fnExact, fnBounded], provenance)
    ).toEqual({ ok: true });

    // Underflow watched entry fails closed in crossCheckWatchLedger
    const withUnderflow = crossCheckWatchLedger(
      reconciled.state,
      snapshot,
      [fnExact, fnBounded, fnUnderflow],
      provenance
    );
    expect(withUnderflow.ok).toBe(false);
    if (!withUnderflow.ok) {
      expect(withUnderflow.code).toBe("balance_mismatch");
    }
  });

  it("classifies filter integrity/unrecognized errors as tamper_detected, preserves divergence as rpc_divergence, and rejects duplicate balances", () => {
    const filterTamperSnap = mapClientStatusToSyncSnapshot(
      {
        state: "verified",
        checkpoint: null,
        tip: { height: 210_900n, blockId },
        error: null,
        filterStatus: {
          state: "error",
          tipHeight: 210_899n,
          watchlist: [fnExact],
          balances: [],
          error: { kind: "kernel_scanner", code: "filter_header_mismatch" },
        },
      },
      realLimits
    );
    expect(filterTamperSnap.state).toBe("tamper_detected");
    expect(filterTamperSnap.error).toEqual({
      code: "filter_header_mismatch",
      detail: "filter_header_mismatch",
      isTamper: true,
    });

    const unrecognizedSnap = mapClientStatusToSyncSnapshot(
      {
        state: "verified",
        checkpoint: null,
        tip: { height: 210_900n, blockId },
        error: null,
        filterStatus: {
          state: "error",
          tipHeight: 210_899n,
          watchlist: [fnExact],
          balances: [],
          error: { kind: "unrecognized_kernel_code", rawCode: "future_code" },
        },
      },
      realLimits
    );
    expect(unrecognizedSnap.state).toBe("tamper_detected");
    expect(unrecognizedSnap.error?.isTamper).toBe(true);

    // Filter divergence preserves isTamper=false so kernel crossCheckWatchLedger sees rpc_divergence
    const divSnap = mapClientStatusToSyncSnapshot(
      {
        state: "verified",
        checkpoint: null,
        tip: { height: 210_900n, blockId },
        error: null,
        filterStatus: {
          state: "error",
          tipHeight: 210_899n,
          watchlist: [fnExact],
          balances: [],
          error: { kind: "kernel_scanner", code: "divergence" },
        },
      },
      realLimits
    );
    expect(divSnap.state).toBe("error");
    expect(divSnap.error).toEqual({ code: "divergence", detail: "divergence", isTamper: false });
    const provenance = computeNetworkProvenance(DEFAULT_WALLET_SETTINGS);
    const checkDiv = crossCheckWatchLedger(
      createEmptyAccountUtxoState("acc-0", provenance),
      divSnap,
      [fnExact],
      provenance
    );
    expect(checkDiv.ok).toBe(false);
    if (!checkDiv.ok) {
      expect(checkDiv.code).toBe("rpc_divergence");
    }

    // Duplicate balance firstName fails closed as tamper_detected
    const dupSnap = mapClientStatusToSyncSnapshot(
      {
        state: "verified",
        checkpoint: null,
        tip: { height: 210_900n, blockId },
        error: null,
        filterStatus: {
          state: "synced",
          tipHeight: 210_900n,
          watchlist: [fnExact],
          balances: [
            { firstName: fnExact, status: { tag: "exact", balanceNicks: 1n } },
            { firstName: fnExact, status: { tag: "exact", balanceNicks: 2n } },
          ],
          error: null,
        },
      },
      realLimits
    );
    expect(dupSnap.state).toBe("tamper_detected");
    expect(dupSnap.error?.code).toBe("duplicate_watch_balance");

    // Unknown balance status tag fails closed as tamper_detected (never degrades to underflow)
    const badTagSnap = mapClientStatusToSyncSnapshot(
      {
        state: "verified",
        checkpoint: null,
        tip: { height: 210_900n, blockId },
        error: null,
        filterStatus: {
          state: "synced",
          tipHeight: 210_900n,
          watchlist: [fnExact],
          balances: [
            {
              firstName: fnExact,
              status: { tag: "unexpected_future_tag" } as unknown as {
                tag: "exact";
                balanceNicks: bigint;
              },
            },
          ],
          error: null,
        },
      },
      realLimits
    );
    expect(badTagSnap.state).toBe("tamper_detected");
    expect(badTagSnap.error?.code).toBe("invalid_watch_balance_tag");

    // Unknown verifier state fails closed as tamper_detected (never degrades to idle)
    const badStateSnap = mapClientStatusToSyncSnapshot(
      {
        state: "corrupted_unknown_state",
        checkpoint: null,
        tip: null,
        error: null,
        filterStatus: null,
      },
      realLimits
    );
    expect(badStateSnap.state).toBe("tamper_detected");
    expect(badStateSnap.error?.code).toBe("unknown_verifier_state");
  });
});

describe("closed vane error maps & domain molds (TC-06, TC-09, TC-11)", () => {
  it("routes unmapped codes and adversarial protocol violations to non-retryable divergence", () => {
    // Unmapped code absent from pin table (`TC-11`) -> divergence + unrecognized_vane_error
    expect(
      mapWalletRpcErrorToQuorumResult({ kind: "vane", code: "not_a_vane_code", detail: "new" })
    ).toEqual({
      ok: false,
      code: "divergence",
      detail: "unrecognized_vane_error",
    });
    expect(
      mapWalletRpcErrorToQuorumResult({ kind: "unrecognized_kernel_code", rawCode: "brand_new" })
    ).toEqual({
      ok: false,
      code: "divergence",
      detail: "unrecognized_vane_error",
    });
    expect(
      mapWalletRpcErrorToTxAcceptedResult({ kind: "vane", code: "not_a_vane_code", detail: "new" })
    ).toEqual({
      ok: false,
      code: "divergence",
      detail: "unrecognized_vane_error",
    });

    // Adversarial RPC protocol violations (`TC-09`, `TC-11`) -> single image `"divergence"`
    expect(
      mapWalletRpcErrorToQuorumResult({
        kind: "kernel_wallet_rpc",
        code: "expected_first_name_mismatch",
      })
    ).toEqual({ ok: false, code: "divergence", detail: "expected_first_name_mismatch" });
    expect(
      mapWalletRpcErrorToQuorumResult({
        kind: "kernel_wallet_rpc",
        code: "cursor_progress_violation",
      })
    ).toEqual({ ok: false, code: "divergence", detail: "cursor_progress_violation" });

    // Known retryable/transport/quorum mappings
    expect(
      mapWalletRpcErrorToQuorumResult({ kind: "kernel_wallet_rpc", code: "height_skew" })
    ).toEqual({ ok: false, code: "height_skew", detail: "height_skew" });
    expect(
      mapWalletRpcErrorToQuorumResult({ kind: "kernel_wallet_rpc", code: "incomparable_pagination" })
    ).toEqual({ ok: false, code: "quorum_not_met", detail: "incomparable_pagination" });
    expect(
      mapWalletRpcErrorToQuorumResult({ kind: "vane", code: "timeout", detail: "timed out" })
    ).toEqual({ ok: false, code: "network_error", detail: "timeout" });
  });

  it("enforces validateAndPrepareFetchFirstNames, moldWalletNotesForFirstName, and reduceAtomicBatchSnapshot", () => {
    const fnA = MAINNET_DECOY_POOL[0] ?? "";
    const fnB = MAINNET_DECOY_POOL[1] ?? "";
    const lockMap = new Map<string, "simple" | "coinbase">([[fnA, "simple"]]);

    // Untrimmed input rejected (no silent trimming)
    expect(validateAndPrepareFetchFirstNames([` ${fnA}`], lockMap).ok).toBe(false);
    // Unclassified sibling rejected
    const missing = validateAndPrepareFetchFirstNames([fnA, fnB], lockMap);
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.result.detail).toBe("unclassified_lock_kind");
    }

    // Version 0 note fails closed
    const v0Fail = moldWalletNotesForFirstName(
      [
        {
          noteId: `${fnA}:${fnB}`,
          version: 0,
          originPage: 1n,
          nameFirst: fnA,
          nameLast: fnB,
          assetsNicks: 1n,
          noteData: [],
          protoNoteB64: encodeStrictBase64(new Uint8Array([1])),
        },
      ],
      fnA,
      "simple"
    );
    expect(v0Fail.ok).toBe(false);

    // Same height + differing blockId -> divergence; differing height -> height_skew
    const divBatch = reduceAtomicBatchSnapshot([
      { firstName: fnA, height: 100n, blockId: fnA, notes: [] },
      { firstName: fnB, height: 100n, blockId: fnB, notes: [] },
    ]);
    expect(divBatch.kind).toBe("divergence");

    const skewBatch = reduceAtomicBatchSnapshot([
      { firstName: fnA, height: 100n, blockId: fnA, notes: [] },
      { firstName: fnB, height: 101n, blockId: fnB, notes: [] },
    ]);
    expect(skewBatch.kind).toBe("height_skew");
  });
});

describe("protocol.ts strict Base64, BigInt, bounds, and config.ts molds (SEC-06, SEC-09, TC-10)", () => {
  it("fails closed on testnet in buildTransportConfigFromSettings and canonically sorts enabled rpcOrigins", () => {
    const testnetSettings: WalletSettings = {
      ...DEFAULT_WALLET_SETTINGS,
      networkId: "testnet",
    };
    const res = buildTransportConfigFromSettings(testnetSettings);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("unsupported_network");
    }

    const unsortedMainnet: WalletSettings = {
      ...DEFAULT_WALLET_SETTINGS,
      rpcEndpoints: [
        { origin: "https://z-rpc.example", label: "Z", enabled: true },
        { origin: "https://a-rpc.example", label: "A", enabled: true },
        { origin: "https://disabled.example", label: "D", enabled: false },
      ],
      requiredK: 2,
    };
    const ok = buildTransportConfigFromSettings(unsortedMainnet);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.config.rpcOrigins).toEqual(["https://a-rpc.example", "https://z-rpc.example"]);
    }
  });

  it("enforces strict RFC 4648 canonical Base64 (allowEmpty vs non-empty, zero trailing padding bits) and canonical BigInt", () => {
    // Empty allowed for noteData.blobB64, refused for protoNoteB64/rawTx
    expect(decodeStrictBase64("", { allowEmpty: true, maxBytes: 16 }).byteLength).toBe(0);
    expect(() => decodeStrictBase64("", { allowEmpty: false, maxBytes: 16 })).toThrow(
      ProtocolMoldError
    );

    // Non-zero trailing padding bit: "AB==" decodes to [0x00] whose canonical encoding is "AA=="
    expect(() => decodeStrictBase64("AB==", { allowEmpty: false, maxBytes: 16 })).toThrow(
      ProtocolMoldError
    );
    expect(decodeStrictBase64("AA==", { allowEmpty: false, maxBytes: 16 })).toEqual(
      new Uint8Array([0])
    );

    // Canonical BigInt rejects leading zeros, negative, hex, whitespace, oversized
    expect(parseCanonicalBigInt("0", 100n, "x")).toBe(0n);
    expect(() => parseCanonicalBigInt("00", 100n, "x")).toThrow(ProtocolMoldError);
    expect(() => parseCanonicalBigInt("-1", 100n, "x")).toThrow(ProtocolMoldError);
    expect(() => parseCanonicalBigInt("0x10", 100n, "x")).toThrow(ProtocolMoldError);
    expect(() => parseCanonicalBigInt("101", 100n, "x")).toThrow(ProtocolMoldError);
  });

  it("round-trips SyncSnapshot, QuorumNotesResult (with empty blobB64), BroadcastResult, and rejects __proto__ / extra keys", () => {
    const fn = MAINNET_DECOY_POOL[0] ?? "";
    const last = MAINNET_DECOY_POOL[1] ?? "";
    const snap: SyncSnapshot = {
      state: "verified",
      tipHeight: 210_887n,
      tipBlockId: fn,
      checkpointHeight: null,
      checkpointId: null,
      filterTipHeight: 210_887n,
      watchBalancesByFirstName: new Map([
        [fn, { status: "exact", balanceNicks: 123_456n }],
        [last, { status: "bounded", balanceNicks: 10n, minNicks: 10n, maxNicks: null }],
      ]),
      error: null,
    };
    const roundTrippedSnap = deserializeSyncSnapshot(
      JSON.parse(JSON.stringify(serializeSyncSnapshot(snap)))
    );
    expect(roundTrippedSnap.tipHeight).toBe(210_887n);
    expect(roundTrippedSnap.watchBalancesByFirstName.get(fn)).toEqual({
      status: "exact",
      balanceNicks: 123_456n,
    });
    expect(roundTrippedSnap.watchBalancesByFirstName.get(last)).toEqual({
      status: "bounded",
      balanceNicks: 10n,
      minNicks: 10n,
      maxNicks: null,
    });

    // Empty noteData blobB64 round-trips cleanly (`SEC-09`)
    const qRes: QuorumNotesResult = {
      ok: true,
      height: 210_887n,
      blockId: fn,
      notesByFirstName: new Map([
        [
          fn,
          [
            {
              noteId: `${fn}:${last}`,
              version: 1,
              originPage: 200_000n,
              nameFirst: fn,
              nameLast: last,
              assetsNicks: 500n,
              noteData: [{ key: "empty", blobB64: "" }],
              protoNoteB64: encodeStrictBase64(new Uint8Array([9, 8, 7])),
              lockKind: "simple",
            },
          ],
        ],
      ]),
    };
    const rtQ = deserializeQuorumNotesResult(JSON.parse(JSON.stringify(serializeQuorumNotesResult(qRes))));
    expect(rtQ.ok).toBe(true);
    if (rtQ.ok) {
      expect(rtQ.notesByFirstName.get(fn)?.[0]?.noteData[0]).toEqual({ key: "empty", blobB64: "" });
    }

    // Reject extra keys / __proto__ injection
    expect(() =>
      moldOffscreenRequest(JSON.parse(`{"channel":"${OFFSCREEN_CHANNEL_TAG}","type":"get_snapshot","__proto__":{"polluted":true}}`))
    ).toThrow(ProtocolMoldError);

    // BroadcastResult closed 2-key / 3-key perUpstream check
    const validBroadcast: BroadcastResult = {
      acceptedCount: 1,
      requiredK: 1,
      perUpstream: [{ origin: "https://grpc.nockanalytics.com", ok: true }],
    };
    expect(moldBroadcastResponse({ ok: true, result: validBroadcast }).ok).toBe(true);
    expect(() =>
      moldBroadcastResponse({
        ok: true,
        result: {
          acceptedCount: 1,
          requiredK: 1,
          perUpstream: [{ origin: "https://grpc.nockanalytics.com", ok: true, error: "extra" }],
        },
      })
    ).toThrow(ProtocolMoldError);

    expect(moldTxAcceptedResponse({ ok: true, result: { ok: true, accepted: true } }).ok).toBe(true);

    // serializeSyncSnapshot fails closed on bounded entry missing minNicks or maxNicks < minNicks (no ?? fallback)
    expect(() =>
      serializeSyncSnapshot({
        ...snap,
        watchBalancesByFirstName: new Map([[fn, { status: "bounded", balanceNicks: 10n }]]),
      })
    ).toThrow(ProtocolMoldError);
    expect(() =>
      serializeSyncSnapshot({
        ...snap,
        watchBalancesByFirstName: new Map([
          [fn, { status: "bounded", balanceNicks: 10n, minNicks: 20n, maxNicks: 10n }],
        ]),
      })
    ).toThrow(ProtocolMoldError);
  });
});
