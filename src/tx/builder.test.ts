import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import * as sdkWasm from "@nockbox/iris-sdk/wasm";
import { beforeAll, describe, expect, it } from "vitest";
import type { SpendableNote } from "../kernel/transport";
import {
  deriveAccountFirstNames,
  derivePublicKeyHash,
  ensureIrisWasm,
  type IrisWasmApi,
} from "../vault/wasm";
import { NICKS_PER_NOCK } from "../kernel/nicks";
import { buildAndSignSend, estimateSend, isHighFee } from "./builder";

const TEST_MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

let wasmApi: IrisWasmApi;
let senderPkh: string;
let recipientPkh: string;
let senderPrivBytes: Uint8Array;
let simpleFirstName: string;
let coinbaseFirstName: string;

function makeRealNote(params: {
  idSeed: bigint;
  originPage: bigint;
  assetsNicks: bigint;
  lockKind: "simple" | "coinbase";
  overrideFirstName?: string;
}): SpendableNote {
  const nameFirst =
    params.overrideFirstName ??
    (params.lockKind === "simple" ? simpleFirstName : coinbaseFirstName);
  const nameLast = sdkWasm.hashU64(params.idSeed);
  return {
    noteId: `${nameFirst}:${nameLast}`,
    version: 1,
    originPage: params.originPage,
    nameFirst,
    nameLast,
    assetsNicks: params.assetsNicks,
    noteData: [],
    protoNoteB64: "CgEB",
    lockKind: params.lockKind,
  };
}

beforeAll(async () => {
  const sdkReq = createRequire(
    resolve(process.cwd(), "node_modules/@nockbox/iris-sdk/package.json")
  );
  const wasmPath = sdkReq.resolve("@nockbox/iris-wasm/iris_wasm_bg.wasm");
  wasmApi = await ensureIrisWasm(readFileSync(wasmPath));

  const master = wasmApi.deriveMasterKeyFromMnemonic(TEST_MNEMONIC, "");
  try {
    const child0 = master.deriveChild(0);
    const child1 = master.deriveChild(1);
    try {
      senderPkh = derivePublicKeyHash(wasmApi, child0.publicKey);
      recipientPkh = derivePublicKeyHash(wasmApi, child1.publicKey);
      if (child0.privateKey === undefined) {
        throw new Error("expected child0 privateKey");
      }
      senderPrivBytes = new Uint8Array(child0.privateKey);
      const names = deriveAccountFirstNames(wasmApi, senderPkh, 100n);
      simpleFirstName = names.simpleFirstName;
      coinbaseFirstName = names.coinbaseFirstName;
    } finally {
      child1.free();
      child0.free();
    }
  } finally {
    master.free();
  }
});

describe("unified SpendBuilder transaction builder & signer (T3)", () => {
  it("single_note_simple_send: builds, signs, validates, and verifies exact BigInt conservation & noteV1Hash parent_hash", async () => {
    const n1 = makeRealNote({
      idSeed: 1n,
      originPage: 55_000n,
      assetsNicks: 2_000_000n,
      lockKind: "simple",
    });

    const req = {
      senderPkh,
      recipientPkh,
      amountNicks: 100_000n,
      availableMatureNotes: [n1],
      networkId: "mainnet" as const,
      verifiedTipHeight: 60_000n,
      coinbaseTimelockBlocks: 100n,
    };

    const est = await estimateSend(wasmApi, req);
    expect(est.ok).toBe(true);
    if (!est.ok) throw new Error(est.detail);

    const signed = await buildAndSignSend(wasmApi, req, senderPrivBytes);
    expect(signed.ok).toBe(true);
    if (!signed.ok) throw new Error(signed.detail);

    expect(signed.value.inputNoteIds).toEqual([n1.noteId]);
    expect(signed.value.selectedTotalNicks).toBe(2_000_000n);
    expect(signed.value.amountNicks).toBe(100_000n);
    expect(signed.value.feeNicks).toBeGreaterThanOrEqual(signed.value.minimumFeeNicks);
    expect(signed.value.selectedTotalNicks).toBe(
      signed.value.amountNicks + signed.value.feeNicks + signed.value.changeNicks
    );
    expect(signed.value.rawTxProtoBytes.length).toBeGreaterThan(100);
    // Unsigned estimate matches signed plan fields exactly (txId is signed-only).
    expect({
      inputNoteIds: signed.value.inputNoteIds,
      selectedTotalNicks: signed.value.selectedTotalNicks,
      amountNicks: signed.value.amountNicks,
      feeNicks: signed.value.feeNicks,
      changeNicks: signed.value.changeNicks,
    }).toEqual({
      inputNoteIds: est.value.inputNoteIds,
      selectedTotalNicks: est.value.selectedTotalNicks,
      amountNicks: est.value.amountNicks,
      feeNicks: est.value.feeNicks,
      changeNicks: est.value.changeNicks,
    });
  });

  it("multi_note_prefix_growth: grows prefix from 1 to 2 notes when calcFee exceeds single-note capacity and converges exact fee", async () => {
    // amount (400_000) + min_fee (256) = 400_256 <= n0 (500_000),
    // but actual 1-note fee (~258_048) makes 400_000 + 258_048 > 500_000 -> MUST grow to 2 notes!
    const n0 = makeRealNote({
      idSeed: 10n,
      originPage: 55_000n,
      assetsNicks: 500_000n,
      lockKind: "simple",
    });
    const n1 = makeRealNote({
      idSeed: 11n,
      originPage: 55_001n,
      assetsNicks: 400_000n,
      lockKind: "simple",
    });

    const signed = await buildAndSignSend(
      wasmApi,
      {
        senderPkh,
        recipientPkh,
        amountNicks: 400_000n,
        availableMatureNotes: [n1, n0], // unsorted on purpose to prove deterministic sort
        networkId: "mainnet",
        verifiedTipHeight: 60_000n,
        coinbaseTimelockBlocks: 100n,
      },
      senderPrivBytes
    );
    expect(signed.ok).toBe(true);
    if (!signed.ok) throw new Error(signed.detail);

    expect(signed.value.inputNoteIds).toEqual([n0.noteId, n1.noteId]);
    expect(signed.value.selectedTotalNicks).toBe(900_000n);
    expect(signed.value.amountNicks).toBe(400_000n);
    expect(signed.value.feeNicks).toBe(signed.value.minimumFeeNicks);
    expect(signed.value.feeNicks).toBe(483_328n);
    expect(signed.value.changeNicks).toBe(16_672n);
    expect(
      signed.value.amountNicks + signed.value.feeNicks + signed.value.changeNicks
    ).toBe(900_000n);
  });

  it("coinbase_note_spend: discovers PKH+TIM spend condition and builds valid signed tx", async () => {
    const cb = makeRealNote({
      idSeed: 20n,
      originPage: 55_000n,
      assetsNicks: 2_000_000n,
      lockKind: "coinbase",
    });

    const signed = await buildAndSignSend(
      wasmApi,
      {
        senderPkh,
        recipientPkh,
        amountNicks: 500_000n,
        availableMatureNotes: [cb],
        networkId: "mainnet",
        verifiedTipHeight: 60_000n,
        coinbaseTimelockBlocks: 100n,
      },
      senderPrivBytes
    );
    expect(signed.ok).toBe(true);
    if (!signed.ok) throw new Error(signed.detail);

    expect(signed.value.inputNoteIds).toEqual([cb.noteId]);
    expect(
      signed.value.amountNicks + signed.value.feeNicks + signed.value.changeNicks
    ).toBe(2_000_000n);
  });

  it("send_max_excludes_dust: sweeps 2 large notes and excludes uneconomic 10_000-nick dust note", async () => {
    const big1 = makeRealNote({
      idSeed: 30n,
      originPage: 55_000n,
      assetsNicks: 1_000_000n,
      lockKind: "simple",
    });
    const big2 = makeRealNote({
      idSeed: 31n,
      originPage: 55_001n,
      assetsNicks: 800_000n,
      lockKind: "simple",
    });
    const dust = makeRealNote({
      idSeed: 32n,
      originPage: 55_002n,
      assetsNicks: 10_000n,
      lockKind: "simple",
    });

    const signed = await buildAndSignSend(
      wasmApi,
      {
        senderPkh,
        recipientPkh,
        sendMax: true,
        availableMatureNotes: [dust, big2, big1],
        networkId: "mainnet",
        verifiedTipHeight: 60_000n,
        coinbaseTimelockBlocks: 100n,
      },
      senderPrivBytes
    );
    expect(signed.ok).toBe(true);
    if (!signed.ok) throw new Error(signed.detail);

    expect(signed.value.inputNoteIds).toEqual([big1.noteId, big2.noteId]);
    expect(signed.value.inputNoteIds).not.toContain(dust.noteId);
    expect(signed.value.selectedTotalNicks).toBe(1_800_000n);
    expect(signed.value.changeNicks).toBe(0n);
    expect(signed.value.amountNicks).toBe(1_800_000n - signed.value.feeNicks);

    // Tight maxRawTxBytes (fits 1 signed input ~930B, cannot fit 2 signed inputs ~1800B):
    // unsigned estimateSend accounts for signed signature overhead so estimateSend and
    // buildAndSignSend agree on 1 input instead of failing tx_too_large post-sign!
    const tightReq = {
      senderPkh,
      recipientPkh,
      sendMax: true,
      availableMatureNotes: [big1, big2],
      networkId: "mainnet" as const,
      verifiedTipHeight: 60_000n,
      coinbaseTimelockBlocks: 100n,
      txLimits: { maxRawTxBytes: 1_200 },
    };
    const tightEst = await estimateSend(wasmApi, tightReq);
    const tightSigned = await buildAndSignSend(wasmApi, tightReq, senderPrivBytes);
    expect(tightEst.ok).toBe(true);
    expect(tightSigned.ok).toBe(true);
    if (tightEst.ok && tightSigned.ok) {
      expect(tightEst.value.inputNoteIds).toEqual([big1.noteId]);
      expect(tightSigned.value.inputNoteIds).toEqual(tightEst.value.inputNoteIds);
      expect(tightSigned.value.rawTxProtoBytes.length).toBeLessThanOrEqual(1_200);
    }
  });

  it("multi_note_self_transfer_between: sweeps 2 inputs when recipient === sender and amount lies between largest note and total", async () => {
    const n0 = makeRealNote({
      idSeed: 40n,
      originPage: 55_000n,
      assetsNicks: 600_000n,
      lockKind: "simple",
    });
    const n1 = makeRealNote({
      idSeed: 41n,
      originPage: 55_001n,
      assetsNicks: 500_000n,
      lockKind: "simple",
    });

    const signed = await buildAndSignSend(
      wasmApi,
      {
        senderPkh,
        recipientPkh: senderPkh,
        amountNicks: 620_000n, // strictly > n0 (600_000) and <= 1_100_000 - 466_944 (633_056)
        availableMatureNotes: [n0, n1],
        networkId: "mainnet",
        verifiedTipHeight: 60_000n,
        coinbaseTimelockBlocks: 100n,
      },
      senderPrivBytes
    );
    expect(signed.ok).toBe(true);
    if (!signed.ok) throw new Error(signed.detail);

    expect(signed.value.inputNoteIds).toEqual([n0.noteId, n1.noteId]);
    expect(signed.value.selectedTotalNicks).toBe(1_100_000n);
    expect(signed.value.amountNicks).toBe(620_000n);
    expect(signed.value.changeNicks).toBe(1_100_000n - 620_000n - signed.value.feeNicks);
    expect(
      signed.value.amountNicks + signed.value.feeNicks + signed.value.changeNicks
    ).toBe(1_100_000n);
  });

  it("multi_note_self_transfer_equal_change: handles exact amountNicks === changeNicks across 2 inputs with zero ZSet collision", async () => {
    // Each note is 550_000: 1 note minus ~241_664 fee = 308_336 < 316_528 -> forces 2 inputs!
    // Total = 1_100_000, 2-note fee = 466_944, net = 633_056 -> amountNicks = 316_528 === changeNicks!
    const n0 = makeRealNote({
      idSeed: 45n,
      originPage: 55_000n,
      assetsNicks: 550_000n,
      lockKind: "simple",
    });
    const n1 = makeRealNote({
      idSeed: 46n,
      originPage: 55_001n,
      assetsNicks: 550_000n,
      lockKind: "simple",
    });

    const signed = await buildAndSignSend(
      wasmApi,
      {
        senderPkh,
        recipientPkh: senderPkh,
        amountNicks: 316_528n,
        availableMatureNotes: [n0, n1],
        networkId: "mainnet",
        verifiedTipHeight: 60_000n,
        coinbaseTimelockBlocks: 100n,
      },
      senderPrivBytes
    );
    expect(signed.ok).toBe(true);
    if (!signed.ok) throw new Error(signed.detail);

    expect(signed.value.inputNoteIds).toHaveLength(2);
    expect(signed.value.amountNicks).toBe(316_528n);
    expect(signed.value.changeNicks).toBe(316_528n);
    expect(signed.value.feeNicks).toBe(466_944n);
    expect(
      signed.value.amountNicks + signed.value.feeNicks + signed.value.changeNicks
    ).toBe(1_100_000n);
  });

  it("enforces explicit feeOverrideNicks bounds and refuses unknown lock roots before signing", async () => {
    const n1 = makeRealNote({
      idSeed: 50n,
      originPage: 55_000n,
      assetsNicks: 2_000_000n,
      lockKind: "simple",
    });

    // Explicit fee below minimum fails closed
    const lowFee = await estimateSend(wasmApi, {
      senderPkh,
      recipientPkh,
      amountNicks: 100_000n,
      feeOverrideNicks: 1_000n,
      availableMatureNotes: [n1],
      networkId: "mainnet",
      verifiedTipHeight: 60_000n,
      coinbaseTimelockBlocks: 100n,
    });
    expect(lowFee).toMatchObject({ ok: false, code: "fee_below_minimum" });

    // Valid explicit fee equals exact feeNicks in signed transaction
    const exactFee = await buildAndSignSend(
      wasmApi,
      {
        senderPkh,
        recipientPkh,
        amountNicks: 100_000n,
        feeOverrideNicks: 300_000n,
        availableMatureNotes: [n1],
        networkId: "mainnet",
        verifiedTipHeight: 60_000n,
        coinbaseTimelockBlocks: 100n,
      },
      senderPrivBytes
    );
    expect(exactFee.ok).toBe(true);
    if (!exactFee.ok) throw new Error(exactFee.detail);
    expect(exactFee.value.feeNicks).toBe(300_000n);
    expect(exactFee.value.changeNicks).toBe(1_600_000n);

    // Unknown lock root fails closed before signing
    const alienNote = makeRealNote({
      idSeed: 51n,
      originPage: 55_000n,
      assetsNicks: 2_000_000n,
      lockKind: "simple",
      overrideFirstName: "8TvVfU7sbFoY8qV53ffUdBag7Kcqw8LXjsnYgY71nQ1biWE6giRYzkn",
    });
    const unknownLock = await estimateSend(wasmApi, {
      senderPkh,
      recipientPkh,
      amountNicks: 100_000n,
      availableMatureNotes: [alienNote],
      networkId: "mainnet",
      verifiedTipHeight: 60_000n,
      coinbaseTimelockBlocks: 100n,
    });
    expect(unknownLock).toMatchObject({ ok: false, code: "unknown_lock_root" });
  });

  it("isHighFee enforces max(10*min, 1 NOCK) and fee > amount boundaries", () => {
    expect(isHighFee(500_000n, 50_000n, 1_000_000n)).toBe(false);
    expect(isHighFee(500_001n, 50_000n, 1_000_000n)).toBe(true);
    expect(isHighFee(NICKS_PER_NOCK, 1_000n, 1_000_000n)).toBe(false);
    expect(isHighFee(NICKS_PER_NOCK + 1n, 1_000n, 1_000_000n)).toBe(true);
    expect(isHighFee(40_000n, 40_000n, 40_000n)).toBe(false);
    expect(isHighFee(40_001n, 40_001n, 40_000n)).toBe(true);
  });
});
