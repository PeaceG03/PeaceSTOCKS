/**
 * Honesty stamps, refusals, and engine-config floors shared by the crypto paper picker and the one-shot crypto holdout
 * (docs/CRYPTO_PAPER_PICKER.md). Everything here is PAPER / RESEARCH ONLY: nothing places, routes, or simulates a live
 * order, nothing reads an API key, and nothing upgrades a candidate's status (`proven` is always false).
 */
import { DEFAULT_COST_BPS_PER_SIDE, DELISTED_COVERAGE, HOLDOUT_END_MS, isoOf, MIN_COST_BPS_PER_SIDE, resolveCryptoEvalConfig, SURVIVORSHIP_DISCLOSURE, VENUE, type CryptoEvalConfig } from "../autoresearch-crypto/config";

export const CRYPTO_PAPER = "CRYPTO_PAPER";
export const refuse = (why: string): never => {
  throw new Error(`${CRYPTO_PAPER}:${why}`);
};

export const PAPER_HEADER = "PAPER / RESEARCH ONLY — NOT PROVEN — ZERO LIVE ORDERS";
export const HOUR_MS = 3_600_000;
export const GRANULARITY = 3600 as const;

/** Stamped on every pick sheet, summary, and ledger entry; a mismatch anywhere fails closed. */
export const CRYPTO_PAPER_STAMPS = {
  mode: "PAPER_SHADOW_ONLY",
  paperOnly: true,
  exploratory: true,
  proven: false,
  liveReady: false,
  zeroLiveOrders: true,
  delistedCoverage: DELISTED_COVERAGE,
  survivorshipDisclosure: SURVIVORSHIP_DISCLOSURE,
  venue: VENUE,
} as const;
export type CryptoPaperStamps = typeof CRYPTO_PAPER_STAMPS;

export function assertCryptoPaperStamps(value: unknown, where: string): void {
  if (!value || typeof value !== "object") refuse(`${where}:not-object`);
  const v = value as Record<string, unknown>;
  for (const [k, want] of Object.entries(CRYPTO_PAPER_STAMPS)) if (v[k] !== want) refuse(`${where}:stamp:${k}`);
}

/** Option / flag names that would mean live trading, broker access, keys, or a status upgrade: always refused. */
export const LIVE_KEY = /^(live|liveOrders?|broker|brokerage|order|orders|placeOrders?|submit|execute|trade|realMoney|apiKey|apiSecret|secret|passphrase|token|auth|promote|proven|liveReady)$/iu;

export function assertNoLiveOptions(options: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(options)) {
    const bare = k.replace(/^-+/u, "").replace(/-([a-z])/gu, (_m, c: string) => c.toUpperCase());
    if (LIVE_KEY.test(bare) && v !== undefined && v !== false) refuse(`live-or-promotion-flag:${bare.slice(0, 32)}`);
  }
}

/** First bar of the paper zone: strictly after the sealed holdout end (2026-11-20T23:00:00Z). */
export const PAPER_ZONE_FROM_MS = HOLDOUT_END_MS + HOUR_MS;
export const PAPER_ZONE_FROM = isoOf(PAPER_ZONE_FROM_MS);
/** Default paper inception: the first paper-zone bar. Replay always starts from fresh USD cash at inception. */
export const DEFAULT_PAPER_INCEPTION = PAPER_ZONE_FROM;
/** Feature warm-up before the first evaluated bar (features need 1441 bars; one spare). */
export const WARMUP_HOURS = 1442;
/** Minimum trailing window the live scanner fetches (warm-up + slack). */
export const LIVE_LOOKBACK_HOURS = 1560;

export interface CostChoice {
  costBpsPerSide: number;
  /** True for any cost below the 50 bps default: a strictly secondary sensitivity view, never a headline result. */
  costSensitivityOnly: boolean;
}

/**
 * Cost per side: default 50 bps; refused below the 35 bps engine floor. A value in [35, 50) is accepted ONLY with the
 * explicit `costSensitivityOnly` flag and is then stamped `costSensitivityOnly: true` everywhere.
 */
export function resolveCost(bps: number | undefined, costSensitivityOnly = false): CostChoice {
  const c = bps ?? DEFAULT_COST_BPS_PER_SIDE;
  const cfg = resolveCryptoEvalConfig({ costBpsPerSide: c });
  if (cfg.costBpsPerSide < MIN_COST_BPS_PER_SIDE) refuse("cost-floor");
  if (cfg.costBpsPerSide < DEFAULT_COST_BPS_PER_SIDE && !costSensitivityOnly) refuse(`cost-below-${DEFAULT_COST_BPS_PER_SIDE}-needs-cost-sensitivity-only`);
  return { costBpsPerSide: cfg.costBpsPerSide, costSensitivityOnly: cfg.costBpsPerSide < DEFAULT_COST_BPS_PER_SIDE };
}

export function resolveEngine(cost: CostChoice, executionDelayBars = 1): CryptoEvalConfig {
  return resolveCryptoEvalConfig({ granularity: GRANULARITY, costBpsPerSide: cost.costBpsPerSide, executionDelayBars });
}

/** Strict `YYYY-MM-DDTHH:00:00Z` hour timestamp -> ms. */
export function parseHourUtc(v: unknown, role: string): number {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:00:00Z$/u.test(v)) return refuse(`${role}:not-an-hour-utc`);
  const ms = Date.parse(v);
  if (!Number.isFinite(ms) || isoOf(ms) !== v) return refuse(`${role}:invalid`);
  return ms;
}

/** Open time of the latest COMPLETED hourly bar at `nowMs` (the in-progress hour is never used). */
export const latestCompletedBarMs = (nowMs: number): number => Math.floor(nowMs / HOUR_MS) * HOUR_MS - HOUR_MS;
