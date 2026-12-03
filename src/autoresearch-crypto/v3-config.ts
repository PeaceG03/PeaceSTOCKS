/**
 * v3 "Pre-2024 Deep-History" config for the crypto track (docs/CRYPTO_PAPER_PICKER.md). OPT-IN and EXPLORATORY.
 *
 * v3 only adds a SEALED back-holdout over `2021-01-01T00:00:00Z .. 2024-05-31T23:00:00Z` (3.42 years, including the whole 2022 bear
 * market) plus a 1464h feature warm-up before it (`2020-11-01T00:00:00Z`). That window is strictly disjoint from the dev window
 * (`2024-06-01 .. 2026-08-26`, config.ts) and from the already-spent forward holdout (`2026-08-27 .. 2026-11-20`): it ends 1 hour
 * before the dev window starts. It uses the existing 26-pair v2 Coinbase USD universe, read-only from universe.ts.
 *
 * Kept OUTSIDE config.ts / coinbase-client.ts / columnar-cache.ts on purpose: those files are part of the v1 / v2 dev cache keys and
 * their dev-window firewall (`assertDevMs`) must keep refusing anything before 2024-06-01. v3 has its own window guard
 * (`assertV3Ms`) and its own cache format (v3-sync-cli.ts).
 *
 * Survivorship: the universe lists pairs that trade today (delistedCoverage "MISSING", survivorshipDisclosure true). Pairs that
 * listed on Coinbase AFTER the warm-up start have no candles before their first one: those bars are missing (NaN, validMask 0, never
 * forward-filled or back-filled), so the pair is uninvestable until `minHistoryBars` valid bars exist (point-in-time, zero lookahead).
 */
import { DELISTED_COVERAGE, DEV_FROM_MS, HOLDOUT_START_MS, isoOf, SURVIVORSHIP_DISCLOSURE, VENUE } from "./config";
import { MAX_LOOKBACK_HOURS } from "./features";
import { UNIVERSE_V2 } from "./universe";

export const CRYPTO_V3 = "CRYPTO_V3";
const HOUR_MS = 3_600_000;

export const CRYPTO_V3_PRE2024_WARMUP_START = "2020-11-01T00:00:00Z";
export const CRYPTO_V3_PRE2024_EVAL_START = "2021-01-01T00:00:00Z";
export const CRYPTO_V3_PRE2024_EVAL_END = "2024-05-31T23:00:00Z";
export const CRYPTO_V3_PRE2024_WARMUP_START_MS = Date.parse(CRYPTO_V3_PRE2024_WARMUP_START);
export const CRYPTO_V3_PRE2024_EVAL_START_MS = Date.parse(CRYPTO_V3_PRE2024_EVAL_START);
export const CRYPTO_V3_PRE2024_EVAL_END_MS = Date.parse(CRYPTO_V3_PRE2024_EVAL_END);

/** Hourly bars of warm-up before the first evaluated bar (1464 = 61 days; the longest feature needs 1441). */
export const CRYPTO_V3_WARMUP_BARS = (CRYPTO_V3_PRE2024_EVAL_START_MS - CRYPTO_V3_PRE2024_WARMUP_START_MS) / HOUR_MS;
/** Hourly bars of the evaluation window (29,928 = 1247 days). */
export const CRYPTO_V3_EVAL_BARS = (CRYPTO_V3_PRE2024_EVAL_END_MS - CRYPTO_V3_PRE2024_EVAL_START_MS) / HOUR_MS + 1;
/** Hourly bars of the whole cache grid (warm-up + evaluation). */
export const CRYPTO_V3_TOTAL_BARS = CRYPTO_V3_WARMUP_BARS + CRYPTO_V3_EVAL_BARS;

/** The existing 26-pair v2 universe, read-only. */
export const CRYPTO_V3_PRE2024_UNIVERSE: readonly string[] = UNIVERSE_V2;

export const CRYPTO_V3_CACHE_VERSION = 1;
/** Sync completeness floors: BTC-USD (benchmark / regime anchor) must be (almost) complete and a core of pairs must be investable at the eval start. */
export const CRYPTO_V3_MIN_CORE_PAIRS = 8;
export const CRYPTO_V3_BTC_MIN_VALID_FRACTION = 0.995;

export const CRYPTO_V3_STAMPS = {
  delistedCoverage: DELISTED_COVERAGE,
  survivorshipDisclosure: SURVIVORSHIP_DISCLOSURE,
  venue: VENUE,
  exploratory: true,
  proven: false,
} as const;

export const refuseV3 = (why: string): never => {
  throw new Error(`${CRYPTO_V3}:${why}`);
};

/** Epoch-ms bar time inside the v3 grid [warm-up start, eval end]; nothing at or after the dev window is ever allowed. */
export function assertV3Ms(ms: number, role: string): number {
  if (!Number.isInteger(ms)) return refuseV3(`${role}:invalid-time`);
  if (ms % HOUR_MS !== 0) return refuseV3(`${role}:not-hour-aligned`);
  if (ms < CRYPTO_V3_PRE2024_WARMUP_START_MS) return refuseV3(`${role}:${isoOf(ms)}<${CRYPTO_V3_PRE2024_WARMUP_START}`);
  if (ms > CRYPTO_V3_PRE2024_EVAL_END_MS) return refuseV3(`${role}:${isoOf(ms)}>${CRYPTO_V3_PRE2024_EVAL_END}`);
  return ms;
}

/** Calendar sub-periods (UTC, inclusive bar-open times) of the evaluation window; 2022 is the full bear market, 2024 is Jan-May. */
export interface V3AnnualPeriod {
  label: "2021" | "2022" | "2023" | "2024";
  from: string;
  to: string;
}
export const CRYPTO_V3_ANNUAL_PERIODS: readonly V3AnnualPeriod[] = [
  { label: "2021", from: "2021-01-01T00:00:00Z", to: "2021-12-31T23:00:00Z" },
  { label: "2022", from: "2022-01-01T00:00:00Z", to: "2022-12-31T23:00:00Z" },
  { label: "2023", from: "2023-01-01T00:00:00Z", to: "2023-12-31T23:00:00Z" },
  { label: "2024", from: "2024-01-01T00:00:00Z", to: "2024-05-31T23:00:00Z" },
];

/** Fails closed at module load: grid arithmetic, warm-up depth, disjointness from the dev window and the spent holdout, annual tiling. */
export function assertV3WindowInvariants(): void {
  if (!(Number.isInteger(CRYPTO_V3_WARMUP_BARS) && CRYPTO_V3_WARMUP_BARS >= MAX_LOOKBACK_HOURS + 1)) refuseV3("warmup-too-short");
  if (CRYPTO_V3_WARMUP_BARS < 720) refuseV3("warmup-below-720h");
  if (CRYPTO_V3_EVAL_BARS !== 29_928) refuseV3("eval-bars");
  if (!(CRYPTO_V3_PRE2024_EVAL_END_MS + HOUR_MS === DEV_FROM_MS)) refuseV3("not-adjacent-to-dev-window");
  if (!(CRYPTO_V3_PRE2024_EVAL_END_MS < DEV_FROM_MS && CRYPTO_V3_PRE2024_EVAL_END_MS < HOLDOUT_START_MS)) refuseV3("overlaps-dev-or-holdout");
  const periods = CRYPTO_V3_ANNUAL_PERIODS;
  if (Date.parse(periods[0]!.from) !== CRYPTO_V3_PRE2024_EVAL_START_MS || Date.parse(periods.at(-1)!.to) !== CRYPTO_V3_PRE2024_EVAL_END_MS) refuseV3("annual-bounds");
  for (let i = 1; i < periods.length; i += 1) if (Date.parse(periods[i]!.from) !== Date.parse(periods[i - 1]!.to) + HOUR_MS) refuseV3("annual-gap");
}
assertV3WindowInvariants();
