import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
  deriveAccountFirstNames,
  derivePublicKeyHash,
  ensureIrisWasm,
  type IrisWasmApi,
} from "../vault/wasm";
import {
  createAbsoluteTimelockPkhCondition,
  discoverSpendConditionForNote,
} from "./conditions";
import { resolveTxEngineSettings } from "./engine";

const TEST_MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

let wasmApi: IrisWasmApi;
let senderPkh: string;
let simpleFirstName: string;
let coinbaseFirstName: string;

beforeAll(async () => {
  const sdkReq = createRequire(
    resolve(process.cwd(), "node_modules/@nockbox/iris-sdk/package.json")
  );
  const wasmPath = sdkReq.resolve("@nockbox/iris-wasm/iris_wasm_bg.wasm");
  wasmApi = await ensureIrisWasm(readFileSync(wasmPath));

  const master = wasmApi.deriveMasterKeyFromMnemonic(TEST_MNEMONIC, "");
  try {
    const child = master.deriveChild(0);
    try {
      senderPkh = derivePublicKeyHash(wasmApi, child.publicKey);
      const names = deriveAccountFirstNames(wasmApi, senderPkh, 100n);
      simpleFirstName = names.simpleFirstName;
      coinbaseFirstName = names.coinbaseFirstName;
    } finally {
      child.free();
    }
  } finally {
    master.free();
  }
});

describe("TxEngine activation & spend-condition discovery (T1)", () => {
  it("tx_engine_activation_boundaries: resolves exact V1 vs Bythos rules and refuses pre-v1 / negative heights", () => {
    // Negative and pre-v1 mainnet heights fail closed
    expect(resolveTxEngineSettings("mainnet", -1n)).toMatchObject({
      ok: false,
      code: "unsupported_tx_engine_height",
    });
    expect(resolveTxEngineSettings("mainnet", 0n)).toMatchObject({
      ok: false,
      code: "unsupported_tx_engine_height",
    });
    expect(resolveTxEngineSettings("mainnet", 38_999n)).toMatchObject({
      ok: false,
      code: "unsupported_tx_engine_height",
    });

    // Exact V1 activation boundary [39_000, 53_999]
    const atV1Start = resolveTxEngineSettings("mainnet", 39_000n);
    expect(atV1Start.ok).toBe(true);
    if (atV1Start.ok) {
      expect(atV1Start.value.tx_engine_version).toBe(1);
      expect(atV1Start.value.tx_engine_patch).toBe(0);
      expect(atV1Start.value.cost_per_word).toBe("32768");
      expect(atV1Start.value.witness_word_div).toBe(1);
    }

    const atV1End = resolveTxEngineSettings("mainnet", 53_999n);
    expect(atV1End.ok).toBe(true);
    if (atV1End.ok) {
      expect(atV1End.value.tx_engine_patch).toBe(0);
      expect(atV1End.value.cost_per_word).toBe("32768");
    }

    // Exact Bythos activation boundary >= 54_000
    const atBythos = resolveTxEngineSettings("mainnet", 54_000n);
    expect(atBythos.ok).toBe(true);
    if (atBythos.ok) {
      expect(atBythos.value.tx_engine_version).toBe(1);
      expect(atBythos.value.tx_engine_patch).toBe(1);
      expect(atBythos.value.min_fee).toBe("256");
      expect(atBythos.value.cost_per_word).toBe("16384");
      expect(atBythos.value.witness_word_div).toBe(4);
    }

    // Testnet supports Bythos from height 0n, rejects negative
    expect(resolveTxEngineSettings("testnet", -1n)).toMatchObject({
      ok: false,
      code: "unsupported_tx_engine_height",
    });
    const testnet0 = resolveTxEngineSettings("testnet", 0n);
    expect(testnet0.ok).toBe(true);
    if (testnet0.ok) {
      expect(testnet0.value.tx_engine_patch).toBe(1);
      expect(testnet0.value.cost_per_word).toBe("16384");
    }
  });

  it("discoverSpendConditionForNote: verifies simple, relative-timelock coinbase (including mainnet golden), absolute-timelock coinbase, and fails closed on spoofed/unknown locks", () => {
    // 1. Simple PKH match
    const simpleRes = discoverSpendConditionForNote(
      wasmApi,
      senderPkh,
      { nameFirst: simpleFirstName, originPage: 60_000n, lockKind: "simple" },
      100n
    );
    expect(simpleRes.ok).toBe(true);
    if (simpleRes.ok) {
      expect(wasmApi.spendConditionFirstName(simpleRes.value)).toBe(simpleFirstName);
    }

    // 2. Relative-timelock coinbase match
    const cbRes = discoverSpendConditionForNote(
      wasmApi,
      senderPkh,
      { nameFirst: coinbaseFirstName, originPage: 60_000n, lockKind: "coinbase" },
      100n
    );
    expect(cbRes.ok).toBe(true);
    if (cbRes.ok) {
      expect(wasmApi.spendConditionFirstName(cbRes.value)).toBe(coinbaseFirstName);
    }

    // 3. Mainnet protocol-fund coinbase golden vector (tx-engine-1.hoon)
    const mainnetFundPkh = "9EhcJiGhAPcWLYrR9DL4ZPjU2Z9XT6FT2ZFkEEwmSQv7ES2TMC7p6Up";
    const mainnetFundFirstName = "8TvVfU7sbFoY8qV53ffUdBag7Kcqw8LXjsnYgY71nQ1biWE6giRYzkn";
    const goldenRes = discoverSpendConditionForNote(
      wasmApi,
      mainnetFundPkh,
      { nameFirst: mainnetFundFirstName, originPage: 60_000n, lockKind: "coinbase" },
      100n
    );
    expect(goldenRes.ok).toBe(true);
    if (goldenRes.ok) {
      expect(wasmApi.spendConditionFirstName(goldenRes.value)).toBe(mainnetFundFirstName);
    }

    // 4. Absolute-timelock coinbase match (originPage + timelock)
    const absCond = createAbsoluteTimelockPkhCondition(wasmApi, senderPkh, 60_100n);
    if (!absCond.ok) throw new Error("expected abs condition");
    const absFirstName = wasmApi.spendConditionFirstName(absCond.value);
    const absRes = discoverSpendConditionForNote(
      wasmApi,
      senderPkh,
      { nameFirst: absFirstName, originPage: 60_000n, lockKind: "coinbase" },
      100n
    );
    expect(absRes.ok).toBe(true);
    if (absRes.ok) {
      expect(wasmApi.spendConditionFirstName(absRes.value)).toBe(absFirstName);
    }

    // 5. Anti-spoofing: RPC labeling a coinbase note as lockKind="simple" MUST fail closed
    const spoofedSimple = discoverSpendConditionForNote(
      wasmApi,
      senderPkh,
      { nameFirst: coinbaseFirstName, originPage: 60_000n, lockKind: "simple" },
      100n
    );
    expect(spoofedSimple).toMatchObject({ ok: false, code: "unknown_lock_root" });

    // 6. Negative originPage fails closed
    const negOrigin = discoverSpendConditionForNote(
      wasmApi,
      senderPkh,
      { nameFirst: coinbaseFirstName, originPage: -50n, lockKind: "coinbase" },
      100n
    );
    expect(negOrigin).toMatchObject({ ok: false, code: "malformed_note" });

    // 7. Unknown arbitrary Tip5 digest fails closed
    const unknownLock = discoverSpendConditionForNote(
      wasmApi,
      senderPkh,
      { nameFirst: mainnetFundFirstName, originPage: 60_000n, lockKind: "coinbase" },
      100n
    );
    expect(unknownLock).toMatchObject({ ok: false, code: "unknown_lock_root" });
  });
});
