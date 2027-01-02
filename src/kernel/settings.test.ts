import { describe, expect, it } from "vitest";
import {
  DEFAULT_WALLET_SETTINGS,
  MAX_AUTO_LOCK_MINUTES,
  MAX_COINBASE_TIMELOCK_BLOCKS,
  computeNetworkProvenance,
  extractRegistrableDomain,
  hasSharedOperatorSingleRpc,
  normalizeOrigin,
  validateSettings,
  type DecoyCount,
  type NetworkId,
  type WalletSettings,
} from "./settings";

describe("settings & provenance kernel (T2)", () => {
  it("normalizes valid HTTPS and loopback HTTP origins and rejects malformed/unsafe origins", () => {
    expect(normalizeOrigin("https://grpc.nockanalytics.com")).toBe(
      "https://grpc.nockanalytics.com"
    );
    expect(normalizeOrigin("  https://RPC.NOCKCHAIN.NET/  ")).toBe("https://rpc.nockchain.net");
    expect(normalizeOrigin("http://127.0.0.1:5556")).toBe("http://127.0.0.1:5556");
    expect(normalizeOrigin("http://[::1]:5556")).toBe("http://[::1]:5556");

    // Rejected origins (including http://localhost which can be hijacked via /etc/hosts or DNS rebinding)
    const invalidOrigins = [
      "",
      "   ",
      "http://localhost:8080/",
      "http://LOCALHOST:5556",
      "http://grpc.nockanalytics.com", // non-loopback HTTP
      "http://192.168.1.1:5556",
      "ftp://snapshots.nockanalytics.com",
      "javascript:alert(1)",
      "https://user:pass@grpc.nockanalytics.com",
      "https://user@grpc.nockanalytics.com",
      "https://:@grpc.nockanalytics.com",
      "https://@grpc.nockanalytics.com",
      "https://grpc.nockanalytics.com/v1", // non-root path
      "https://grpc.nockanalytics.com/a/..", // dot-segment path normalizing to /
      "https://grpc.nockanalytics.com?", // bare ?
      "https://grpc.nockanalytics.com#", // bare #
      "https://grpc.nockanalytics.com/?a=1",
      "https://grpc.nockanalytics.com/#frag",
      "https://grpc.nockanalytics.com /",
    ];

    for (const bad of invalidOrigins) {
      expect(normalizeOrigin(bad), `expected null for '${bad}'`).toBeNull();
    }
  });

  it("detects shared-operator eTLD+1 when mirrorOrigin and sole enabled RPC share operator (requiredK === 1)", () => {
    expect(extractRegistrableDomain("https://snapshots.nockanalytics.com")).toBe(
      "nockanalytics.com"
    );
    expect(extractRegistrableDomain("https://a.b.example.co.uk")).toBe("example.co.uk");
    expect(extractRegistrableDomain("http://127.0.0.1:5556")).toBe("127.0.0.1");

    // Default settings: snapshots.nockanalytics.com + sole enabled grpc.nockanalytics.com (k=1) -> true
    expect(hasSharedOperatorSingleRpc(DEFAULT_WALLET_SETTINGS)).toBe(true);

    // Distinct operator RPC with k=1 -> false
    expect(
      hasSharedOperatorSingleRpc({
        ...DEFAULT_WALLET_SETTINGS,
        rpcEndpoints: [{ origin: "https://rpc.nockchain.net", label: "Nockchain", enabled: true }],
        requiredK: 1,
      })
    ).toBe(false);

    // 2-of-2 quorum with distinct operator -> false
    expect(
      hasSharedOperatorSingleRpc({
        ...DEFAULT_WALLET_SETTINGS,
        rpcEndpoints: DEFAULT_WALLET_SETTINGS.rpcEndpoints.map((ep) => ({ ...ep, enabled: true })),
        requiredK: 2,
      })
    ).toBe(false);

    // 2-of-2 quorum where BOTH enabled RPCs share mirror operator -> true (no false sense of quorum!)
    expect(
      hasSharedOperatorSingleRpc({
        ...DEFAULT_WALLET_SETTINGS,
        rpcEndpoints: [
          { origin: "https://grpc.nockanalytics.com", label: "NA 1", enabled: true },
          { origin: "https://grpc2.nockanalytics.com", label: "NA 2", enabled: true },
        ],
        requiredK: 2,
      })
    ).toBe(true);
  });

  it("defaults fiatPriceEnabled to false and computes exact canonical provenance string", () => {
    expect(DEFAULT_WALLET_SETTINGS.fiatPriceEnabled).toBe(false);
    const res = validateSettings(DEFAULT_WALLET_SETTINGS);
    expect(res.ok).toBe(true);

    const provenance = computeNetworkProvenance(DEFAULT_WALLET_SETTINGS);
    expect(provenance).toBe(
      "v1|net=mainnet|mirror=https://snapshots.nockanalytics.com|k=1|cb=100|rpcs=https://grpc.nockanalytics.com"
    );

    // Reordering RPC endpoints yields byte-identical provenance
    const reordered: WalletSettings = {
      ...DEFAULT_WALLET_SETTINGS,
      rpcEndpoints: [...DEFAULT_WALLET_SETTINGS.rpcEndpoints].reverse(),
    };
    expect(computeNetworkProvenance(reordered)).toBe(provenance);
  });

  it("keeps provenance invariant to local UX/privacy knobs and sensitive to chain fields", () => {
    const baseline = computeNetworkProvenance(DEFAULT_WALLET_SETTINGS);

    const localChanges: WalletSettings = {
      ...DEFAULT_WALLET_SETTINGS,
      decoyCount: 8,
      autoLockMinutes: 60,
      fiatPriceEnabled: true,
    };
    expect(computeNetworkProvenance(localChanges)).toBe(baseline);

    // Disabled RPC endpoint does not alter provenance unless enabled
    const withDisabledRpc: WalletSettings = {
      ...DEFAULT_WALLET_SETTINGS,
      rpcEndpoints: [
        ...DEFAULT_WALLET_SETTINGS.rpcEndpoints,
        { origin: "https://spare.example.org", label: "Spare", enabled: false },
      ],
    };
    expect(computeNetworkProvenance(withDisabledRpc)).toBe(baseline);

    // Every chain-affecting knob changes provenance
    expect(
      computeNetworkProvenance({ ...DEFAULT_WALLET_SETTINGS, networkId: "testnet" })
    ).not.toBe(baseline);
    const twoEnabled = DEFAULT_WALLET_SETTINGS.rpcEndpoints.map((ep) => ({
      ...ep,
      enabled: true,
    }));
    expect(
      computeNetworkProvenance({
        ...DEFAULT_WALLET_SETTINGS,
        rpcEndpoints: twoEnabled,
        requiredK: 2,
      })
    ).not.toBe(
      computeNetworkProvenance({
        ...DEFAULT_WALLET_SETTINGS,
        rpcEndpoints: twoEnabled,
        requiredK: 1,
      })
    );
    expect(
      computeNetworkProvenance({ ...DEFAULT_WALLET_SETTINGS, coinbaseTimelockBlocks: 101n })
    ).not.toBe(baseline);
    expect(
      computeNetworkProvenance({
        ...DEFAULT_WALLET_SETTINGS,
        mirrorOrigin: "https://alt-mirror.example.org",
      })
    ).not.toBe(baseline);
  });

  it("validates every SettingsErrorCode fail-closed", () => {
    const rNet = validateSettings({
      ...DEFAULT_WALLET_SETTINGS,
      networkId: "devnet" as NetworkId,
    });
    expect(rNet.ok).toBe(false);
    if (!rNet.ok) expect(rNet.code).toBe("invalid_network");

    const rMirror = validateSettings({
      ...DEFAULT_WALLET_SETTINGS,
      mirrorOrigin: "http://snapshots.nockanalytics.com",
    });
    expect(rMirror.ok).toBe(false);
    if (!rMirror.ok) expect(rMirror.code).toBe("invalid_origin");

    const rRpcOrigin = validateSettings({
      ...DEFAULT_WALLET_SETTINGS,
      rpcEndpoints: [{ origin: "https://bad.example.org/path", label: "Bad", enabled: true }],
      requiredK: 1,
    });
    expect(rRpcOrigin.ok).toBe(false);
    if (!rRpcOrigin.ok) expect(rRpcOrigin.code).toBe("invalid_origin");

    const rDup = validateSettings({
      ...DEFAULT_WALLET_SETTINGS,
      rpcEndpoints: [
        { origin: "https://grpc.nockanalytics.com/", label: "A", enabled: true },
        { origin: "https://GRPC.NOCKANALYTICS.COM", label: "B", enabled: false },
      ],
      requiredK: 1,
    });
    expect(rDup.ok).toBe(false);
    if (!rDup.ok) expect(rDup.code).toBe("duplicate_rpc_origin");

    const rLabel = validateSettings({
      ...DEFAULT_WALLET_SETTINGS,
      rpcEndpoints: [{ origin: "https://grpc.nockanalytics.com", label: "   ", enabled: true }],
      requiredK: 1,
    });
    expect(rLabel.ok).toBe(false);
    if (!rLabel.ok) expect(rLabel.code).toBe("invalid_rpc_label");

    const rNoRpc = validateSettings({
      ...DEFAULT_WALLET_SETTINGS,
      rpcEndpoints: [{ origin: "https://grpc.nockanalytics.com", label: "Off", enabled: false }],
      requiredK: 1,
    });
    expect(rNoRpc.ok).toBe(false);
    if (!rNoRpc.ok) expect(rNoRpc.code).toBe("no_enabled_rpcs");

    const rKHigh = validateSettings({ ...DEFAULT_WALLET_SETTINGS, requiredK: 3 });
    expect(rKHigh.ok).toBe(false);
    if (!rKHigh.ok) expect(rKHigh.code).toBe("invalid_quorum_k");

    const rKZero = validateSettings({ ...DEFAULT_WALLET_SETTINGS, requiredK: 0 });
    expect(rKZero.ok).toBe(false);
    if (!rKZero.ok) expect(rKZero.code).toBe("invalid_quorum_k");

    const rDecoy = validateSettings({
      ...DEFAULT_WALLET_SETTINGS,
      decoyCount: 2 as DecoyCount,
    });
    expect(rDecoy.ok).toBe(false);
    if (!rDecoy.ok) expect(rDecoy.code).toBe("invalid_decoy_count");

    const rTimelockZero = validateSettings({
      ...DEFAULT_WALLET_SETTINGS,
      coinbaseTimelockBlocks: 0n,
    });
    expect(rTimelockZero.ok).toBe(false);
    if (!rTimelockZero.ok) expect(rTimelockZero.code).toBe("invalid_coinbase_timelock");

    const rTimelockHigh = validateSettings({
      ...DEFAULT_WALLET_SETTINGS,
      coinbaseTimelockBlocks: MAX_COINBASE_TIMELOCK_BLOCKS + 1n,
    });
    expect(rTimelockHigh.ok).toBe(false);
    if (!rTimelockHigh.ok) expect(rTimelockHigh.code).toBe("invalid_coinbase_timelock");

    const rAutoZero = validateSettings({ ...DEFAULT_WALLET_SETTINGS, autoLockMinutes: 0 });
    expect(rAutoZero.ok).toBe(false);
    if (!rAutoZero.ok) expect(rAutoZero.code).toBe("invalid_auto_lock_minutes");

    const rAutoHigh = validateSettings({
      ...DEFAULT_WALLET_SETTINGS,
      autoLockMinutes: MAX_AUTO_LOCK_MINUTES + 1,
    });
    expect(rAutoHigh.ok).toBe(false);
    if (!rAutoHigh.ok) expect(rAutoHigh.code).toBe("invalid_auto_lock_minutes");

    const rFiat = validateSettings({
      ...DEFAULT_WALLET_SETTINGS,
      fiatPriceEnabled: "yes" as unknown as boolean,
    });
    expect(rFiat.ok).toBe(false);
    if (!rFiat.ok) expect(rFiat.code).toBe("invalid_fiat_flag");

    expect(() => computeNetworkProvenance({ ...DEFAULT_WALLET_SETTINGS, requiredK: 99 })).toThrow();
  });
});
