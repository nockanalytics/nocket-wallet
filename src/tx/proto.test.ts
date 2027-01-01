import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import * as sdkWasm from "@nockbox/iris-sdk/wasm";
import { base58 } from "@scure/base";
import { beforeAll, describe, expect, it } from "vitest";
import type { SpendableNote } from "../kernel/transport";
import {
  GOLDILOCKS_PRIME,
  deriveAccountFirstNames,
  derivePublicKeyHash,
  digestToBelts,
  ensureIrisWasm,
  type IrisWasmApi,
} from "../vault/wasm";
import { buildAndSignSend } from "./builder";
import {
  DEFAULT_MAX_RAW_TX_BYTES,
  DEFAULT_MAX_TX_IO,
  encodeRawTransactionProto,
  spendableNoteToWasmNote,
  validateNoteDataKey,
} from "./proto";
import { sortSpendableCandidates } from "./selection";

const TEST_MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

let wasmApi: IrisWasmApi;
let senderPkh: string;
let recipientPkh: string;
let senderPrivBytes: Uint8Array;
let simpleFirstName: string;
let coinbaseFirstName: string;

function beltsToDigestBase58(belts: readonly [bigint, bigint, bigint, bigint, bigint]): string {
  let acc = 0n;
  let power = 1n;
  for (const b of belts) {
    acc += b * power;
    power *= GOLDILOCKS_PRIME;
  }
  const bytes: number[] = [];
  let rem = acc;
  while (rem > 0n) {
    bytes.push(Number(rem & 0xffn));
    rem >>= 8n;
  }
  bytes.reverse();
  return base58.encode(new Uint8Array(bytes));
}

function makeNote(params: {
  idSeed: bigint;
  originPage: bigint;
  assetsNicks: bigint;
  lockKind: "simple" | "coinbase";
  noteData?: SpendableNote["noteData"];
}): SpendableNote {
  const nameFirst = params.lockKind === "simple" ? simpleFirstName : coinbaseFirstName;
  const nameLast = sdkWasm.hashU64(params.idSeed);
  return {
    noteId: `${nameFirst}:${nameLast}`,
    version: 1,
    originPage: params.originPage,
    nameFirst,
    nameLast,
    assetsNicks: params.assetsNicks,
    noteData: params.noteData ?? [],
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
    const c0 = master.deriveChild(0);
    const c1 = master.deriveChild(1);
    try {
      senderPkh = derivePublicKeyHash(wasmApi, c0.publicKey);
      recipientPkh = derivePublicKeyHash(wasmApi, c1.publicKey);
      if (c0.privateKey === undefined) throw new Error("expected privateKey");
      senderPrivBytes = new Uint8Array(c0.privateKey);
      const names = deriveAccountFirstNames(wasmApi, senderPkh, 100n);
      simpleFirstName = names.simpleFirstName;
      coinbaseFirstName = names.coinbaseFirstName;
    } finally {
      c1.free();
      c0.free();
    }
  } finally {
    master.free();
  }
});

describe("protobuf wire serializer, belt decomposition, and deterministic selection (T2)", () => {
  it("digestToBelts: losslessly round-trips canonical 39-byte and 40-byte Tip5 digests", () => {
    // 40-byte mainnet protocol fund digest
    const d40 = "9EhcJiGhAPcWLYrR9DL4ZPjU2Z9XT6FT2ZFkEEwmSQv7ES2TMC7p6Up";
    const belts40 = digestToBelts(wasmApi, d40);
    for (const b of belts40) {
      expect(b).toBeGreaterThanOrEqual(0n);
      expect(b).toBeLessThan(GOLDILOCKS_PRIME);
    }
    expect(beltsToDigestBase58(belts40)).toBe(d40);

    // 39-byte leading-zero-stripped canonical digest
    const raw39 = new Uint8Array(39);
    raw39[0] = 0x7f;
    raw39[38] = 0x05;
    const d39 = base58.encode(raw39);
    const belts39 = digestToBelts(wasmApi, d39);
    expect(beltsToDigestBase58(belts39)).toBe(d39);
  });

  it("encodeRawTransactionProto: emits exact protoc-verified wire bytes for simple and coinbase txs and preserves required 0-byte submessages", async () => {
    const simpleNote = makeNote({
      idSeed: 1n,
      originPage: 55_000n,
      assetsNicks: 2_000_000n,
      lockKind: "simple",
    });
    const cbNote = makeNote({
      idSeed: 2n,
      originPage: 55_000n,
      assetsNicks: 2_000_000n,
      lockKind: "coinbase",
    });

    const simpleSigned = await buildAndSignSend(
      wasmApi,
      {
        senderPkh,
        recipientPkh,
        amountNicks: 100_000n,
        availableMatureNotes: [simpleNote],
        networkId: "mainnet",
        verifiedTipHeight: 60_000n,
        coinbaseTimelockBlocks: 100n,
      },
      senderPrivBytes
    );
    expect(simpleSigned.ok).toBe(true);
    if (!simpleSigned.ok) throw new Error(simpleSigned.detail);

    const cbSigned = await buildAndSignSend(
      wasmApi,
      {
        senderPkh,
        recipientPkh,
        amountNicks: 100_000n,
        availableMatureNotes: [cbNote],
        networkId: "mainnet",
        verifiedTipHeight: 60_000n,
        coinbaseTimelockBlocks: 100n,
      },
      senderPrivBytes
    );
    expect(cbSigned.ok).toBe(true);
    if (!cbSigned.ok) throw new Error(cbSigned.detail);

    // Leading tag 0x0a 0x02 0x08 0x01 = field 1 NoteVersion { value: 1 }, followed by 0x12 = field 2 Hash id
    expect([...simpleSigned.value.rawTxProtoBytes.slice(0, 5)]).toEqual([0x0a, 0x02, 0x08, 0x01, 0x12]);
    expect([...cbSigned.value.rawTxProtoBytes.slice(0, 5)]).toEqual([0x0a, 0x02, 0x08, 0x01, 0x12]);

    // Required empty Seed.note_data submessage (tag 3, len 0 -> 0x1a 0x00) MUST be present on wire
    const simpleHex = Buffer.from(simpleSigned.value.rawTxProtoBytes).toString("hex");
    expect(simpleHex).toContain("1a00");

    // Required empty LockTim.abs submessage (tag 2, len 0 -> 0x12 0x00) MUST be present in coinbase tx
    const cbHex = Buffer.from(cbSigned.value.rawTxProtoBytes).toString("hex");
    expect(cbHex).toContain("1200");

    // Exact protoc-verified golden vectors (decoded cleanly via
    // `protoc --decode=nockchain.common.v2.RawTransaction nockchain/common/v2/blockchain.proto`
    // with zero unknown fields, verified 5-belt id, SchnorrPubkey.value wrapper, empty NoteData,
    // and coinbase LockTim { rel { min { value: 100 } } abs {} }).
    const simpleSha256 = createHash("sha256")
      .update(simpleSigned.value.rawTxProtoBytes)
      .digest("hex");
    const cbSha256 = createHash("sha256").update(cbSigned.value.rawTxProtoBytes).digest("hex");

    expect(simpleSigned.value.txId).toBe("2vtodaVBW8yLbBC7ktFH9vdBfPCw5tsyPhVV6kq4HCmunk6okGgXtQ4");
    expect(simpleSigned.value.rawTxProtoBytes.length).toBe(1016);
    expect(simpleSha256).toBe("39fb5c9f3a9747de30e5be4f6fd6565d330f9eb593f03b4c3c04d223ce9660b9");

    expect(cbSigned.value.txId).toBe("4uoV9CA5UtnaC6jS68fTnL2PCDa2Yhr3bXW4y9LyM4mi2qPWjCJphiV");
    expect(cbSigned.value.rawTxProtoBytes.length).toBe(1025);
    expect(cbSha256).toBe("ab626f2282d1709874df6929ab6b2d07a63c7555ee2cd4dda9d93b9b7905a061");
  });

  it("enforces MAX_RAW_TX_BYTES, MAX_TX_IO, canonical NoteData keys, and refuses legacy v0 spends", async () => {
    const simpleNote = makeNote({
      idSeed: 3n,
      originPage: 55_000n,
      assetsNicks: 2_000_000n,
      lockKind: "simple",
    });

    // Rejects payload exceeding maxRawTxBytes (tx_too_large)
    const tooSmallCap = await buildAndSignSend(
      wasmApi,
      {
        senderPkh,
        recipientPkh,
        amountNicks: 100_000n,
        availableMatureNotes: [simpleNote],
        networkId: "mainnet",
        verifiedTipHeight: 60_000n,
        coinbaseTimelockBlocks: 100n,
        txLimits: { maxRawTxBytes: 100 },
      },
      senderPrivBytes
    );
    expect(tooSmallCap).toMatchObject({ ok: false, code: "tx_too_large" });

    // Rejects DEFAULT_MAX_TX_IO overflow (> 4096 spends)
    const fakeSpend = {} as sdkWasm.PbCom2SpendEntry;
    const tooManySpends = encodeRawTransactionProto(wasmApi, {
      version: { value: "1" },
      id: simpleFirstName,
      spends: new Array<sdkWasm.PbCom2SpendEntry>(DEFAULT_MAX_TX_IO + 1).fill(fakeSpend),
    });
    expect(tooManySpends).toMatchObject({ ok: false, code: "tx_too_large" });

    // Rejects oversized DEFAULT_MAX_RAW_TX_BYTES via custom large blob in note_data
    const bigBlob = new Array<number>(200_000).fill(1);
    const bigEntries = new Array<sdkWasm.PbCom2NoteDataEntry>(6).fill({
      key: "a",
      blob: bigBlob,
    });
    // 6 * 200_000 = 1_200_000 > DEFAULT_MAX_RAW_TX_BYTES (1_048_576)
    const tooLargeDefault = encodeRawTransactionProto(wasmApi, {
      version: { value: "1" },
      id: simpleFirstName,
      spends: [
        {
          name: { first: simpleFirstName, last: simpleFirstName },
          spend: {
            spend_kind: {
              Witness: {
                witness: {
                  lock_merkle_proof: {
                    spend_condition: {
                      primitives: [{ primitive: { Burn: {} } }],
                    },
                    axis: 1,
                    proof: { root: simpleFirstName, path: [] },
                  },
                  pkh_signature: { entries: [] },
                  hax: [],
                },
                seeds: [
                  {
                    lock_root: simpleFirstName,
                    note_data: { entries: bigEntries },
                    gift: { value: "1" },
                    parent_hash: simpleFirstName,
                  },
                ],
                fee: { value: "1" },
              },
            },
          },
        },
      ],
    });
    expect(DEFAULT_MAX_RAW_TX_BYTES).toBe(1_048_576);
    expect(tooLargeDefault).toMatchObject({ ok: false, code: "tx_too_large" });

    // Rejects legacy v0 spend_kind fail-closed
    const legacySpend = encodeRawTransactionProto(wasmApi, {
      version: { value: "1" },
      id: simpleFirstName,
      spends: [
        {
          name: { first: simpleFirstName, last: simpleFirstName },
          spend: {
            spend_kind: {
              Legacy: { seeds: [], fee: { value: "0" } },
            },
          },
        },
      ],
    });
    expect(legacySpend).toMatchObject({ ok: false, code: "malformed_note" });

    // NoteData key canonical based-atom validation (nockchain-types v1/note.rs:21-37)
    expect(validateNoteDataKey("lock")).toBe(true);
    expect(validateNoteDataKey("abcdefgh")).toBe(true);
    expect(validateNoteDataKey("abcdefghi")).toBe(false); // > 8 bytes
    expect(validateNoteDataKey("ab\0")).toBe(false); // trailing NUL

    const badNoteData = spendableNoteToWasmNote(
      wasmApi,
      makeNote({
        idSeed: 4n,
        originPage: 55_000n,
        assetsNicks: 1_000n,
        lockKind: "simple",
        noteData: [{ key: "too_long_key_99", blobB64: "AQ==" }],
      })
    );
    expect(badNoteData).toMatchObject({ ok: false, code: "malformed_note" });

    // Optional lmp_version: omitted when null/undefined, emitted with tag 0x20 when set
    const makeLmpPb = (lmpVersion?: number | null): sdkWasm.PbCom2RawTransaction => ({
      version: { value: "1" },
      id: simpleFirstName,
      spends: [
        {
          name: { first: simpleFirstName, last: simpleFirstName },
          spend: {
            spend_kind: {
              Witness: {
                witness: {
                  lock_merkle_proof: {
                    spend_condition: {
                      primitives: [{ primitive: { Burn: {} } }],
                    },
                    axis: 1,
                    proof: { root: simpleFirstName, path: [] },
                    lmp_version: lmpVersion,
                  },
                  pkh_signature: { entries: [] },
                  hax: [],
                },
                seeds: [],
                fee: { value: "1" },
              },
            },
          },
        },
      ],
    });
    const withoutLmpVer = encodeRawTransactionProto(wasmApi, makeLmpPb(undefined));
    const withLmpVer = encodeRawTransactionProto(wasmApi, makeLmpPb(1819047270));
    expect(withoutLmpVer.ok).toBe(true);
    expect(withLmpVer.ok).toBe(true);
    if (withoutLmpVer.ok && withLmpVer.ok) {
      // Tag 0x20 (field 4, varint) + varint(1819047270 = 0x6c6c7566 = "full") = 6 bytes
      expect(withLmpVer.value.length - withoutLmpVer.value.length).toBe(6);
      expect(Buffer.from(withLmpVer.value).toString("hex")).toContain("20e6eab1e306");
    }
  });

  it("sortSpendableCandidates: produces total deterministic order (assets desc, originPage asc, noteId asc)", () => {
    const a = makeNote({ idSeed: 100n, originPage: 200n, assetsNicks: 500n, lockKind: "simple" });
    const b = makeNote({ idSeed: 101n, originPage: 100n, assetsNicks: 500n, lockKind: "simple" });
    const c = makeNote({ idSeed: 102n, originPage: 300n, assetsNicks: 900n, lockKind: "simple" });

    const sorted = sortSpendableCandidates([a, b, c]);
    expect(sorted.map((n) => n.noteId)).toEqual([c.noteId, b.noteId, a.noteId]);
  });
});
