import { describe, expect, it } from "vitest";
import { DEFAULT_WALLET_SETTINGS } from "../kernel/settings";
import type { SyncSnapshot } from "../kernel/transport";
import type { IntegrityErrorCode } from "../kernel/utxo";
import {
  classifyIntegrityBanner,
  derivePrivacyStripModel,
  sanitizeRemoteDiagnostic,
  selectMnemonicChallengeIndices,
} from "./view-model";

function makeVerifiedSnapshot(): SyncSnapshot {
  return {
    state: "verified",
    tipHeight: 123_456n,
    tipBlockId: "Block123456",
    checkpointHeight: 100_000n,
    checkpointId: "Checkpoint100000",
    filterTipHeight: 123_456n,
    watchBalancesByFirstName: new Map(),
    error: null,
  };
}

describe("view-model pure presentation & challenge helpers", () => {
  it("banner_exhaustive_and_quorum_divergence: classifies all 13 IntegrityErrorCodes and halts on lastQuorumError divergence", () => {
    const verifiedSnap = makeVerifiedSnapshot();

    // Verified + integrity ok + no divergence -> verified
    expect(classifyIntegrityBanner(verifiedSnap, { ok: true }, null).kind).toBe("verified");

    // Verified snapshot + integrity ok + lastQuorumError divergence -> MUST halt (divergence_halted)
    const divBanner = classifyIntegrityBanner(verifiedSnap, { ok: true }, { code: "divergence" });
    expect(divBanner.kind).toBe("divergence_halted");
    expect(divBanner.severity).toBe("red");
    expect(divBanner.showResetAction).toBe(true);

    // Every IntegrityErrorCode maps to a non-verified banner
    const allCodes: readonly IntegrityErrorCode[] = [
      "tamper_detected",
      "rpc_divergence",
      "not_verified",
      "stale_provenance",
      "not_reconciled",
      "tip_height_mismatch",
      "tip_block_mismatch",
      "filter_height_mismatch",
      "empty_watchlist",
      "unwatched_note_present",
      "missing_watch_balance",
      "malformed_watch_entry",
      "balance_mismatch",
    ];
    for (const code of allCodes) {
      const b = classifyIntegrityBanner(verifiedSnap, { ok: false, code, detail: "raw-secret" }, null);
      expect(b.kind).not.toBe("verified");
      // Raw detail string must never leak into static banner copy
      expect(b.body.includes("raw-secret")).toBe(false);
    }

    expect(
      classifyIntegrityBanner(
        verifiedSnap,
        { ok: false, code: "balance_mismatch", detail: "x" },
        null
      ).kind
    ).toBe("balance_mismatch_halted");
    expect(
      classifyIntegrityBanner(
        { ...verifiedSnap, state: "tamper_detected", error: { code: "tamper", detail: "x", isTamper: true } },
        { ok: true },
        null
      ).kind
    ).toBe("tamper_halted");
    expect(classifyIntegrityBanner(verifiedSnap, null, null).kind).toBe("syncing");
  });

  it("challenge_indices_deterministic_and_biased_free: hand-computed triples distinguish wordCount=12 from 24", () => {
    const seq = (draws: readonly number[]) => {
      let i = 0;
      return () => {
        const v = draws[i % draws.length];
        i += 1;
        return v ?? 0;
      };
    };

    // wordCount = 24: (0 % 24)+1=1, (5 % 24)+1=6, (11 % 24)+1=12
    expect(selectMnemonicChallengeIndices(24, seq([0, 5, 11]))).toEqual([1, 6, 12]);
    // wordCount = 24: (23 % 24)+1=24, (0 % 24)+1=1, (10 % 24)+1=11 -> sorted [1, 11, 24]
    expect(selectMnemonicChallengeIndices(24, seq([23, 0, 10]))).toEqual([1, 11, 24]);
    // wordCount = 12 with draw >= 12: (13 % 12)+1=2, (0 % 12)+1=1, (5 % 12)+1=6 -> [1, 2, 6]
    // (A hardcoded modulus 24 mutant produces [1, 6, 14] and fails!)
    expect(selectMnemonicChallengeIndices(12, seq([13, 0, 5]))).toEqual([1, 2, 6]);

    // Fails closed on wordCount < 3
    expect(() => selectMnemonicChallengeIndices(2, seq([0, 1, 2]))).toThrow(RangeError);
  });

  it("sanitize_remote_diagnostic: strips ASCII control & Unicode bidi overrides and truncates to <= 160 chars", () => {
    const raw = `  hello\u202Eworld\u0007 ${"x".repeat(220)}`;
    const sanitized = sanitizeRemoteDiagnostic(raw);
    expect(sanitized).not.toBeNull();
    expect(sanitized?.includes("\u202E")).toBe(false);
    expect(sanitized?.includes("\u0007")).toBe(false);
    expect((sanitized ?? "").length).toBeLessThanOrEqual(160);
    expect(sanitizeRemoteDiagnostic("   \u202E  ")).toBeNull();
  });

  it("derivePrivacyStripModel interpolates decoyCount, tipHeight, checkpointHeight, and quorum", () => {
    // Default single-RPC settings (requiredK === 1) MUST surface explicit amber single-RPC warning (`SEC-06`)
    const singleStrip = derivePrivacyStripModel(
      makeVerifiedSnapshot(),
      { ...DEFAULT_WALLET_SETTINGS, decoyCount: 8 },
      null
    );
    expect(singleStrip.filterScanLabel).toBe("Local filters · decoy-covered RPC sync");
    expect(singleStrip.decoyLabel).toBe("Decoys: 8");
    expect(singleStrip.tipLabel).toBe("PoW verified tip #123456");
    expect(singleStrip.anchorLabel).toBe("Bootstrap anchor #100000 · Mirror-pinned");
    expect(singleStrip.rpcHealthLabel).toBe("1/1 · single RPC (no quorum)");
    expect(singleStrip.rpcTone).toBe("amber");
    expect(singleStrip.sharedOperatorWarning).not.toBeNull();

    const zeroDecoyStrip = derivePrivacyStripModel(
      makeVerifiedSnapshot(),
      { ...DEFAULT_WALLET_SETTINGS, decoyCount: 0 },
      null
    );
    expect(zeroDecoyStrip.filterScanLabel).toBe("Local filters · direct RPC sync (0 decoys)");

    // Multi-RPC 2/2 quorum shows green and clears shared-operator single-RPC warning
    const quorumStrip = derivePrivacyStripModel(
      makeVerifiedSnapshot(),
      {
        ...DEFAULT_WALLET_SETTINGS,
        rpcEndpoints: DEFAULT_WALLET_SETTINGS.rpcEndpoints.map((ep) => ({ ...ep, enabled: true })),
        requiredK: 2,
        decoyCount: 8,
      },
      null
    );
    expect(quorumStrip.rpcHealthLabel).toBe("2 RPCs · 2/2 quorum");
    expect(quorumStrip.rpcTone).toBe("green");
    expect(quorumStrip.sharedOperatorWarning).toBeNull();

    // Fail-closed tip label + red precedence: requiredK === 1 with active tamper/error MUST stay "red" (never downgraded to "amber")
    const tamperedStrip = derivePrivacyStripModel(
      {
        ...makeVerifiedSnapshot(),
        state: "tamper_detected",
        error: { code: "tamper", detail: "bad pow", isTamper: true },
      },
      DEFAULT_WALLET_SETTINGS,
      null
    );
    expect(tamperedStrip.tipLabel).toBe("PoW verification halted");
    expect(tamperedStrip.tipLabel).not.toContain("verified tip");
    expect(tamperedStrip.rpcTone).toBe("red");
  });
});
