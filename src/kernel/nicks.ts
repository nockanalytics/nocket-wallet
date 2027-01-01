/**
 * Exact BigInt NOCK <-> nicks conversion utilities (1 NOCK = 65,536 nicks = 2^16).
 *
 * Zero JS `number` arithmetic for balances or amounts: because 65,536 = 2^16 divides
 * 10^16 exactly (10^16 / 2^16 = 5^16), every integer nick value has an exact terminating
 * decimal representation with at most 16 fractional digits.
 */

export const NICKS_PER_NOCK = 65_536n;
export const GOLDILOCKS_PRIME = 0xffffffff00000001n;
export const NOCK_MAX_DECIMALS = 16;
export const DECIMAL_SCALE = 10n ** BigInt(NOCK_MAX_DECIMALS);

if (DECIMAL_SCALE % NICKS_PER_NOCK !== 0n) {
  throw new Error("NICKS_PER_NOCK must divide DECIMAL_SCALE exactly");
}

export const NICKS_STEP_DECIMAL = DECIMAL_SCALE / NICKS_PER_NOCK;

export type NicksErrorCode =
  | "empty_input"
  | "invalid_format"
  | "negative_not_allowed"
  | "too_many_decimals"
  | "non_exact_fraction"
  | "invalid_max_decimals";

export class NicksError extends Error {
  readonly code: NicksErrorCode;

  constructor(code: NicksErrorCode, message: string) {
    super(message);
    this.name = "NicksError";
    this.code = code;
  }
}

export interface ParsedFloorNicks {
  readonly nicks: bigint;
  readonly truncated: boolean;
  readonly exactNock: string;
}

export interface FormatNockOptions {
  readonly maxDecimals?: number;
  readonly useGrouping?: boolean;
}

const WHOLE_DIGITS_RE = /^\d+$/;
const DECIMAL_WITH_FRAC_RE = /^(\d+)\.(\d+)$/;
const CANONICAL_NOCK_RE = /^(\d+)(?:\.(\d{1,16}))?$/;

function addThousandsGrouping(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * Parse a canonical non-negative base-10 integer string into `bigint` nicks.
 */
export function parseNicksString(raw: string): bigint {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new NicksError("empty_input", "Nicks string must not be empty");
  }
  if (trimmed.startsWith("-")) {
    throw new NicksError("negative_not_allowed", "Negative nicks values are not allowed");
  }
  if (!WHOLE_DIGITS_RE.test(trimmed)) {
    throw new NicksError("invalid_format", "Nicks string must contain only ASCII digits 0-9");
  }
  return BigInt(trimmed);
}

/**
 * Format an integer `bigint` nick amount into exact base-10 text.
 */
export function formatNicks(nicks: bigint, useGrouping = true): string {
  const negative = nicks < 0n;
  const absStr = (negative ? -nicks : nicks).toString();
  const body = useGrouping ? addThousandsGrouping(absStr) : absStr;
  return negative ? `-${body}` : body;
}

/**
 * Format an integer `bigint` nick amount as decimal NOCK using pure BigInt arithmetic.
 *
 * Defaults to `maxDecimals = 16` (100% lossless and injective). When `maxDecimals < 16`,
 * fractional digits are truncated toward zero (never rounded up above actual balance),
 * and `"-"` is omitted if the truncated magnitude is zero (never emits `"-0"`).
 */
export function formatNicksToNock(nicks: bigint, opts?: FormatNockOptions): string {
  const maxDecimals = opts?.maxDecimals ?? NOCK_MAX_DECIMALS;
  const useGrouping = opts?.useGrouping ?? false;

  if (!Number.isSafeInteger(maxDecimals) || maxDecimals < 0 || maxDecimals > NOCK_MAX_DECIMALS) {
    throw new NicksError(
      "invalid_max_decimals",
      `maxDecimals must be an integer between 0 and ${NOCK_MAX_DECIMALS}`
    );
  }

  const negative = nicks < 0n;
  const abs = negative ? -nicks : nicks;
  const whole = abs / NICKS_PER_NOCK;
  const rem = abs % NICKS_PER_NOCK;

  const fullFrac16 = (rem * NICKS_STEP_DECIMAL).toString().padStart(NOCK_MAX_DECIMALS, "0");
  const slicedFrac = maxDecimals === 0 ? "" : fullFrac16.slice(0, maxDecimals).replace(/0+$/, "");

  const isZeroAfterTrunc = whole === 0n && slicedFrac.length === 0;
  if (isZeroAfterTrunc) {
    return "0";
  }

  const wholeDigits = useGrouping ? addThousandsGrouping(whole.toString()) : whole.toString();
  const magnitude = slicedFrac.length > 0 ? `${wholeDigits}.${slicedFrac}` : wholeDigits;
  return negative ? `-${magnitude}` : magnitude;
}

function parseNockRational(raw: string): { readonly numerator: bigint } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new NicksError("empty_input", "NOCK amount must not be empty");
  }
  if (trimmed.startsWith("-")) {
    throw new NicksError("negative_not_allowed", "Negative NOCK amounts are not allowed");
  }
  const fracMatch = DECIMAL_WITH_FRAC_RE.exec(trimmed);
  if (fracMatch !== null) {
    const fracGroup = fracMatch[2];
    if (fracGroup !== undefined && fracGroup.length > NOCK_MAX_DECIMALS) {
      throw new NicksError(
        "too_many_decimals",
        `NOCK amount supports at most ${NOCK_MAX_DECIMALS} decimal places`
      );
    }
  }
  const match = CANONICAL_NOCK_RE.exec(trimmed);
  if (match === null) {
    throw new NicksError("invalid_format", "Invalid NOCK decimal format");
  }

  const wholeStr = match[1];
  if (wholeStr === undefined) {
    throw new NicksError("invalid_format", "Invalid NOCK decimal format");
  }
  const fracStr = match[2] ?? "";
  const whole = BigInt(wholeStr);
  const fracPadded16 = BigInt(fracStr.padEnd(NOCK_MAX_DECIMALS, "0"));
  const scaled = whole * DECIMAL_SCALE + fracPadded16;
  return { numerator: scaled * NICKS_PER_NOCK };
}

/**
 * Parse a decimal NOCK string into exact `bigint` nicks.
 * Fails closed (`non_exact_fraction`) if the fraction is not an exact integer multiple of 1/65,536.
 */
export function parseNockToNicksExact(raw: string): bigint {
  const { numerator } = parseNockRational(raw);
  if (numerator % DECIMAL_SCALE !== 0n) {
    throw new NicksError(
      "non_exact_fraction",
      "NOCK fraction is not an exact integer multiple of 1 nick (1/65,536 NOCK)"
    );
  }
  return numerator / DECIMAL_SCALE;
}

/**
 * Parse a decimal NOCK string into `bigint` nicks, flooring non-dyadic fractions toward zero
 * (never rounding up above what the caller typed) and reporting whether truncation occurred.
 */
export function parseNockToNicksFloor(raw: string): ParsedFloorNicks {
  const { numerator } = parseNockRational(raw);
  const nicks = numerator / DECIMAL_SCALE;
  const truncated = numerator % DECIMAL_SCALE !== 0n;
  return Object.freeze({
    nicks,
    truncated,
    exactNock: formatNicksToNock(nicks),
  });
}
