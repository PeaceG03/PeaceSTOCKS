/**
 * Engine-level constants for the INTRADAY autoresearch track (docs/AUTORESEARCH_INTRADAY_DESIGN.md).
 *
 * Everything here lives OUTSIDE `IntradayStrategySpec`, so no mutation can move it: the dev window and
 * holdout firewall, the execution-delay floor (Massive's feed is 15-minute delayed, so a signal at the
 * completed close of 10-minute bar t can fill no earlier than open(t + 3), 20 minutes later), the cost
 * floor, the untraded-close penalty, the universe size, and the cache version. Every value is checked
 * fail-closed by `spec.ts`, `columnar.ts`, `evaluator.ts`, `judge.ts`, `loop.ts`, and the CLI.
 */
import { AUTORESEARCH_COST_FLOOR, DEV_LAST_DATE, HOLDOUT_END, HOLDOUT_START, MIN_COST_BPS_PER_SIDE } from "../autoresearch/constants";

export { DEV_LAST_DATE, HOLDOUT_END, HOLDOUT_START, MIN_COST_BPS_PER_SIDE };

/** Sealed continuous 10-minute development window (two-month Reply Dust ranges, all <= 2026-08-26). */
export const INTRADAY_DEV_FROM = "2024-11-25";
export const INTRADAY_DEV_TO = "2025-12-31";

/** Hard floor: fill at open(t + 3) at the earliest (20 minutes after bar t's close on 10-minute bars). */
export const MIN_EXECUTION_DELAY_BARS = 3;
export const DEFAULT_EXECUTION_DELAY_BARS = 3;
export const MAX_EXECUTION_DELAY_BARS = 12;
export const DEFAULT_COST_BPS_PER_SIDE = 15;
/** Conservative haircut when a held position finds no VALID_TRADED bar through the session close. */
export const MIN_UNTRADED_CLOSE_PENALTY_BPS = 50;
export const DEFAULT_UNTRADED_CLOSE_PENALTY_BPS = 50;

/** 09:30-16:00 ET = 39 ten-minute bars; 09:30-13:00 ET half days = 21 bars. */
export const MAX_BARS = 39;
export const HALF_DAY_BARS = 21;
export const UNIVERSE_SIZE = 500;
export const LIQUIDITY_LOOKBACK_SESSIONS = 20;
export const VOL_Z_LOOKBACK_SESSIONS = 20;
export const VOL_Z_MIN_OBSERVATIONS = 10;
/** v3 adds the anonymous cross-session link (`prevSlot`, `prevPriceFactor`) used by the multi-day engine. */
export const INTRADAY_CACHE_VERSION = 3;
export const SESSIONS_PER_YEAR = 252;
export const INTRADAY_FOLDS = 5;

export const INTRADAY_REFUSED_HOLDOUT = "INTRADAY_REFUSED_HOLDOUT";
export const INTRADAY_EXECUTION_DELAY_FLOOR = "INTRADAY_EXECUTION_DELAY_FLOOR";
export const INTRADAY_COST_FLOOR = AUTORESEARCH_COST_FLOOR;
export const INTRADAY_PENALTY_FLOOR = "INTRADAY_PENALTY_FLOOR";
export const INTRADAY_ZONE = "INTRADAY_ZONE";

/** Data-quality stamps carried by every cache, report, and ledger line. */
export const DELISTED_COVERAGE = "MISSING" as const;
export const SURVIVORSHIP_DISCLOSURE = true as const;

/** Exact `YYYY-MM-DD` that is a real calendar date. */
export function isRealDate(v: unknown): v is string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(v)) return false;
  const d = new Date(`${v}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/**
 * Zone 1 guard for the intraday track: a real calendar date `<= 2026-08-26` (strictly before the
 * sealed holdout `2026-08-27..2026-11-20`). Fail closed on anything else.
 */
export function assertIntradayDevDate(date: string, role: string): string {
  if (!isRealDate(date)) throw new Error(`${INTRADAY_REFUSED_HOLDOUT}:${role}:invalid-date`);
  if (date > DEV_LAST_DATE || date >= HOLDOUT_START) throw new Error(`${INTRADAY_REFUSED_HOLDOUT}:${role}:${date}>${DEV_LAST_DATE}`);
  return date;
}

/** Execution-delay floor: integer bars in [3, 12]. Throws below 3 (no fill before open(t + 3)). */
export function assertExecutionDelayBars(bars: number): number {
  if (!(typeof bars === "number" && Number.isInteger(bars) && bars >= MIN_EXECUTION_DELAY_BARS && bars <= MAX_EXECUTION_DELAY_BARS))
    throw new Error(`${INTRADAY_EXECUTION_DELAY_FLOOR}:${String(bars)}<${MIN_EXECUTION_DELAY_BARS}`);
  return bars;
}

/** Cost floor: >= 10 bps per side (finite). */
export function assertIntradayCost(bps: number): number {
  if (!(typeof bps === "number" && Number.isFinite(bps) && bps >= MIN_COST_BPS_PER_SIDE)) throw new Error(`${INTRADAY_COST_FLOOR}:${String(bps)}<${MIN_COST_BPS_PER_SIDE}`);
  return bps;
}

/** Untraded-close penalty floor: >= 50 bps (finite). */
export function assertUntradedClosePenalty(bps: number): number {
  if (!(typeof bps === "number" && Number.isFinite(bps) && bps >= MIN_UNTRADED_CLOSE_PENALTY_BPS))
    throw new Error(`${INTRADAY_PENALTY_FLOOR}:${String(bps)}<${MIN_UNTRADED_CLOSE_PENALTY_BPS}`);
  return bps;
}

/** Un-mutable execution parameters. Never part of `IntradayStrategySpec`. */
export interface IntradayEvalConfig {
  executionDelayBars: number;
  costBpsPerSide: number;
  untradedClosePenaltyBps: number;
}

export function resolveEvalConfig(input: Partial<IntradayEvalConfig> = {}): IntradayEvalConfig {
  return {
    executionDelayBars: assertExecutionDelayBars(input.executionDelayBars ?? DEFAULT_EXECUTION_DELAY_BARS),
    costBpsPerSide: assertIntradayCost(input.costBpsPerSide ?? DEFAULT_COST_BPS_PER_SIDE),
    untradedClosePenaltyBps: assertUntradedClosePenalty(input.untradedClosePenaltyBps ?? DEFAULT_UNTRADED_CLOSE_PENALTY_BPS),
  };
}
