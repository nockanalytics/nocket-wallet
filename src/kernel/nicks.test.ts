import { describe, expect, it } from "vitest";
import {
  DECIMAL_SCALE,
  NICKS_PER_NOCK,
  NICKS_STEP_DECIMAL,
  NOCK_MAX_DECIMALS,
  NicksError,
  formatNicks,
  formatNicksToNock,
  parseNicksString,
  parseNockToNicksExact,
  parseNockToNicksFloor,
} from "./nicks";

function expectNicksError(fn: () => unknown, expectedCode: NicksError["code"]): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(NicksError);
  expect((caught as NicksError).code).toBe(expectedCode);
}

describe("nicks kernel (T1)", () => {
  it("establishes exact dyadic scale constants with zero remainder", () => {
    expect(NICKS_PER_NOCK).toBe(65_536n);
    expect(NOCK_MAX_DECIMALS).toBe(16);
    expect(DECIMAL_SCALE).toBe(10_000_000_000_000_000n);
    expect(NICKS_STEP_DECIMAL).toBe(5n ** 16n);
    expect(NICKS_STEP_DECIMAL).toBe(152_587_890_625n);
    expect(NICKS_STEP_DECIMAL * NICKS_PER_NOCK).toBe(DECIMAL_SCALE);
  });

  it("losslessly round-trips boundary and >53-bit BigInt nick values", () => {
    const vectors: readonly [bigint, string][] = [
      [0n, "0"],
      [1n, "0.0000152587890625"],
      [32_768n, "0.5"],
      [65_535n, "0.9999847412109375"],
      [65_536n, "1"],
      [16_384n, "0.25"],
      // Hand-computed: (2^64 - 1) / 65536 = 281474976710655 rem 65535
      [2n ** 64n - 1n, "281474976710655.9999847412109375"],
      // Hand-computed: (10^25 + 1) / 65536 = 152587890625000000000 rem 1
      [10n ** 25n + 1n, "152587890625000000000.0000152587890625"],
    ];

    for (const [nicks, expectedDecimal] of vectors) {
      const formatted = formatNicksToNock(nicks);
      expect(formatted).toBe(expectedDecimal);
      expect(parseNockToNicksExact(formatted)).toBe(nicks);
      const floored = parseNockToNicksFloor(formatted);
      expect(floored).toEqual({
        nicks,
        truncated: false,
        exactNock: expectedDecimal,
      });
    }
  });

  it("truncates toward zero on maxDecimals < 16 and never emits -0", () => {
    expect(formatNicksToNock(-1n, { maxDecimals: 16 })).toBe("-0.0000152587890625");
    expect(formatNicksToNock(-1n, { maxDecimals: 2 })).toBe("0");
    expect(formatNicksToNock(-1n, { maxDecimals: 4 })).toBe("0");
    expect(formatNicksToNock(-1n, { maxDecimals: 5 })).toBe("-0.00001");
    expect(formatNicksToNock(-65_536n, { maxDecimals: 0 })).toBe("-1");
    // 65_535 nicks = 0.9999847412109375 -> must truncate to 0.99, never round up to 1.00
    expect(formatNicksToNock(65_535n, { maxDecimals: 2 })).toBe("0.99");
    expect(formatNicksToNock(65_535n, { maxDecimals: 0 })).toBe("0");
    // Grouping
    expect(formatNicksToNock(1_234_567n * NICKS_PER_NOCK + 32_768n, { useGrouping: true })).toBe(
      "1,234,567.5"
    );
    expect(formatNicks(1_234_567_890n, true)).toBe("1,234,567,890");
    expect(formatNicks(-1_234_567_890n, false)).toBe("-1234567890");
  });

  it("rejects invalid maxDecimals fail-closed", () => {
    expectNicksError(() => formatNicksToNock(0n, { maxDecimals: -1 }), "invalid_max_decimals");
    expectNicksError(() => formatNicksToNock(0n, { maxDecimals: 17 }), "invalid_max_decimals");
    expectNicksError(() => formatNicksToNock(0n, { maxDecimals: 1.5 }), "invalid_max_decimals");
    expectNicksError(
      () => formatNicksToNock(0n, { maxDecimals: Number.NaN }),
      "invalid_max_decimals"
    );
  });

  it("enforces exact dyadic parsing vs explicit floor parsing", () => {
    // 0.1 NOCK = 6553.6 nicks -> NOT exact, floors to 6553 nicks (0.0999908447265625)
    expectNicksError(() => parseNockToNicksExact("0.1"), "non_exact_fraction");
    const floor01 = parseNockToNicksFloor("0.1");
    expect(floor01).toEqual({
      nicks: 6_553n,
      truncated: true,
      exactNock: "0.0999908447265625",
    });

    // Exact dyadic fractions succeed in both
    expect(parseNockToNicksExact("0.5")).toBe(32_768n);
    expect(parseNockToNicksExact("0.0625")).toBe(4_096n);
    expect(parseNockToNicksExact("  12.7500  ")).toBe(12n * NICKS_PER_NOCK + 49_152n);
  });

  it("rejects malformed, negative, empty, and >16-decimal strings with typed error codes", () => {
    expectNicksError(() => parseNockToNicksExact(""), "empty_input");
    expectNicksError(() => parseNockToNicksExact("   "), "empty_input");
    expectNicksError(() => parseNockToNicksExact("-1"), "negative_not_allowed");
    expectNicksError(() => parseNockToNicksExact("-0.5"), "negative_not_allowed");
    expectNicksError(() => parseNockToNicksExact("0.00000000000000001"), "too_many_decimals");
    expectNicksError(() => parseNockToNicksFloor("1.00000000000000000"), "too_many_decimals");
    expectNicksError(() => parseNockToNicksExact("1e5"), "invalid_format");
    expectNicksError(() => parseNockToNicksExact("1,000"), "invalid_format");
    expectNicksError(() => parseNockToNicksExact(".5"), "invalid_format");
    expectNicksError(() => parseNockToNicksExact("1."), "invalid_format");
    expectNicksError(() => parseNockToNicksExact("+1"), "invalid_format");
    expectNicksError(() => parseNockToNicksExact("abc"), "invalid_format");

    // parseNicksString
    expect(parseNicksString("0")).toBe(0n);
    expect(parseNicksString("  18446744073709551615  ")).toBe(2n ** 64n - 1n);
    expectNicksError(() => parseNicksString(""), "empty_input");
    expectNicksError(() => parseNicksString("-5"), "negative_not_allowed");
    expectNicksError(() => parseNicksString("12.34"), "invalid_format");
    expectNicksError(() => parseNicksString("1,000"), "invalid_format");
  });
});
