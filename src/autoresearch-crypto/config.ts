/**
 * Engine-level constants for the CRYPTO autoresearch track (docs/AUTORESEARCH_CRYPTO.md).
 *
 * Completely separate from the stock tracks (src/autoresearch/, src/autoresearch-intraday/): its own
 * venue, universe, bar grid, fee/delay floors, ledger (autoresearch-crypto-ledger/), and workflow.
 * Everything here lives OUTSIDE `CryptoStrategySpec`, so no mutation can move it: the dev window and
 * sealed-holdout firewall, the Coinbase Advanced Trade fee floor, the execution-delay floor, the
 * untraded-end penalty, the listing-history floor, and the cache version. Every value is re-checked
 * fail-closed by the client, cache, simulator, judge, loop, ledger checker, and CLIs.
 *
 * Read-only research only: public Coinbase Exchange candles (no API key), spot long-only + USD cash,
 * no orders, no authenticated endpoints, no live trading.
 */

export const TRACK = "crypto" as const;
export const VENUE = "COINBASE_EXCHANGE_PUBLIC" as const;
export const QUOTE_CURRENCY = "USD" as const;
export const API_BASE_URL = "https://api.exchange.coinbase.com";
/** The ONLY URL prefix the client may request (public market data, no auth). */
export const API_URL_ALLOWLIST_PREFIX = `${API_BASE_URL}/products/`;

/**
 * Curated liquid Coinbase USD spot pairs that are listed today. Survivorship: pairs delisted before
 * today are NOT included (delistedCoverage "MISSING"), so results are biased toward survivors; every
 * cache, report, and ledger line carries that stamp. Listing dates are honoured per pair through
 * `firstValidBarIndex` + `MIN_HISTORY_HOURS` (no zero fill, no backfill of early history).
 */
export const UNIVERSE = [
  "BTC-USD",
  "ETH-USD",
  "SOL-USD",
  "XRP-USD",
  "ADA-USD",
  "AVAX-USD",
  "DOGE-USD",
  "LINK-USD",
  "LTC-USD",
  "BCH-USD",
  "UNI-USD",
  "AAVE-USD",
] as const;
export const BENCHMARK_PAIR = "BTC-USD" as const;
export const UNIVERSE_SIZE = UNIVERSE.length;
export const PAIR_PATTERN = /^[A-Z0-9]{2,10}-USD$/u;

/** Coinbase granularities supported by this track (seconds). 3600 = 1h (default), 900 = 15m. */
export const SUPPORTED_GRANULARITIES = [900, 3600] as const;
export type Granularity = (typeof SUPPORTED_GRANULARITIES)[number];
export const DEFAULT_GRANULARITY: Granularity = 3600;
/** Coinbase returns at most 300 candles per request. */
export const MAX_CANDLES_PER_REQUEST = 300;

/**
 * Development window (UTC, inclusive bar-open times) strictly before the sealed holdout. The
 * holdout `2026-08-27T00:00:00Z..2026-11-20T23:00:00Z` matches the stock tracks' sealed
 * `2026-08-27..2026-11-20`; nothing in this track reads, fetches, caches, or evaluates it.
 */
export const DEV_FROM = "2024-06-01T00:00:00Z";
export const DEV_TO = "2026-08-26T23:00:00Z";
export const HOLDOUT_START = "2026-08-27T00:00:00Z";
export const HOLDOUT_END = "2026-11-20T23:00:00Z";
export const DEV_FROM_MS = Date.parse(DEV_FROM);
export const DEV_TO_MS = Date.parse(DEV_TO);
export const HOLDOUT_START_MS = Date.parse(HOLDOUT_START);
export const HOLDOUT_END_MS = Date.parse(HOLDOUT_END);
export const HELD_OUT_EVALUATED = false as const;

/**
 * Coinbase Advanced Trade fee + execution floors (un-mutable). 35 bps/side = 25 bps maker tier +
 * 10 bps spread/slippage; the default 50 bps/side = 40 bps Advanced Trade tier + 10 bps spread/slippage.
 */
export const MIN_COST_BPS_PER_SIDE = 35;
export const DEFAULT_COST_BPS_PER_SIDE = 50;
export const MAX_COST_BPS_PER_SIDE = 500;
/** Signal at completed bar t close -> fill at open(t + executionDelayBars). >= 1 on 1h bars, >= 2 below 1h. */
export const MIN_EXECUTION_DELAY_BARS = 1;
export const MIN_EXECUTION_DELAY_BARS_SUBHOURLY = 2;
export const DEFAULT_EXECUTION_DELAY_BARS = 1;
export const MAX_EXECUTION_DELAY_BARS = 12;
/** Haircut on any order still pending (untradable) at the window end. */
export const MIN_UNTRADED_END_PENALTY_BPS = 50;
export const DEFAULT_UNTRADED_END_PENALTY_BPS = 50;

/** Listing-date honesty: >= 168 hours (7 days) of valid history strictly before bar t to be eligible. */
export const MIN_HISTORY_HOURS = 168;
export const CRYPTO_CACHE_VERSION = 1;
export const CRYPTO_FOLDS = 5;
export const DAYS_PER_YEAR = 365;

/** Data-quality stamps carried by every cache, report, and ledger line. */
export const DELISTED_COVERAGE = "MISSING" as const;
export const SURVIVORSHIP_DISCLOSURE = true as const;

export const CRYPTO_REFUSED_HOLDOUT = "CRYPTO_REFUSED_HOLDOUT";
export const CRYPTO_COST_FLOOR = "CRYPTO_COST_FLOOR";
export const CRYPTO_EXECUTION_DELAY_FLOOR = "CRYPTO_EXECUTION_DELAY_FLOOR";
export const CRYPTO_PENALTY_FLOOR = "CRYPTO_PENALTY_FLOOR";
export const CRYPTO_GRANULARITY = "CRYPTO_GRANULARITY";
export const CRYPTO_DATA = "CRYPTO_DATA";

export const hoursToBars = (hours: number, granularity: number): number => Math.round((hours * 3600) / granularity);
export const minHistoryBars = (granularity: number): number => hoursToBars(MIN_HISTORY_HOURS, granularity);

/** Strict `YYYY-MM-DDTHH:mm:ssZ` (or with .sss) UTC timestamp with a real date and time of day. */
export function isStrictUtcTimestamp(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const m = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(\.\d{3})?Z$/u.exec(v);
  if (!m) return false;
  const d = new Date(`${m[1]}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === m[1];
}

export const isoOf = (ms: number): string => new Date(ms).toISOString().replace(".000Z", "Z");

export function assertGranularity(g: unknown): Granularity {
  if (!(SUPPORTED_GRANULARITIES as readonly unknown[]).includes(g)) throw new Error(`${CRYPTO_GRANULARITY}:${String(g)}`);
  return g as Granularity;
}

/** Zone 1 guard: an epoch-ms bar time inside the dev window, strictly before the sealed holdout. */
export function assertDevMs(ms: number, role: string): number {
  if (!Number.isInteger(ms)) throw new Error(`${CRYPTO_REFUSED_HOLDOUT}:${role}:invalid-time`);
  if (ms > DEV_TO_MS || ms >= HOLDOUT_START_MS) throw new Error(`${CRYPTO_REFUSED_HOLDOUT}:${role}:${isoOf(ms)}>${DEV_TO}`);
  if (ms < DEV_FROM_MS) throw new Error(`${CRYPTO_REFUSED_HOLDOUT}:${role}:${isoOf(ms)}<${DEV_FROM}`);
  return ms;
}

/** Dev guard for a strict ISO timestamp string. */
export function assertDevTimestamp(v: string, role: string): string {
  if (!isStrictUtcTimestamp(v)) throw new Error(`${CRYPTO_REFUSED_HOLDOUT}:${role}:invalid-timestamp`);
  assertDevMs(Date.parse(v), role);
  return v;
}

export function assertCryptoCost(bps: number): number {
  if (!(typeof bps === "number" && Number.isFinite(bps) && bps >= MIN_COST_BPS_PER_SIDE && bps <= MAX_COST_BPS_PER_SIDE))
    throw new Error(`${CRYPTO_COST_FLOOR}:${String(bps)}<${MIN_COST_BPS_PER_SIDE}`);
  return bps;
}

export const minDelayFor = (granularity: number): number => (granularity < 3600 ? MIN_EXECUTION_DELAY_BARS_SUBHOURLY : MIN_EXECUTION_DELAY_BARS);

export function assertExecutionDelay(bars: number, granularity: number): number {
  const floor = minDelayFor(granularity);
  if (!(typeof bars === "number" && Number.isInteger(bars) && bars >= floor && bars <= MAX_EXECUTION_DELAY_BARS))
    throw new Error(`${CRYPTO_EXECUTION_DELAY_FLOOR}:${String(bars)}<${floor}`);
  return bars;
}

export function assertUntradedEndPenalty(bps: number): number {
  if (!(typeof bps === "number" && Number.isFinite(bps) && bps >= MIN_UNTRADED_END_PENALTY_BPS))
    throw new Error(`${CRYPTO_PENALTY_FLOOR}:${String(bps)}<${MIN_UNTRADED_END_PENALTY_BPS}`);
  return bps;
}

/** Un-mutable execution parameters. Never part of `CryptoStrategySpec`. */
export interface CryptoEvalConfig {
  granularity: Granularity;
  costBpsPerSide: number;
  executionDelayBars: number;
  untradedEndPenaltyBps: number;
}

export function resolveCryptoEvalConfig(input: Partial<CryptoEvalConfig> = {}): CryptoEvalConfig {
  const granularity = assertGranularity(input.granularity ?? DEFAULT_GRANULARITY);
  return {
    granularity,
    costBpsPerSide: assertCryptoCost(input.costBpsPerSide ?? DEFAULT_COST_BPS_PER_SIDE),
    executionDelayBars: assertExecutionDelay(input.executionDelayBars ?? Math.max(DEFAULT_EXECUTION_DELAY_BARS, minDelayFor(granularity)), granularity),
    untradedEndPenaltyBps: assertUntradedEndPenalty(input.untradedEndPenaltyBps ?? DEFAULT_UNTRADED_END_PENALTY_BPS),
  };
}
