/**
 * eq_intraday_10m_v1: frozen, pre-registered 10-minute ETF momentum hypothesis (PAPER / RESEARCH ONLY, zero live orders,
 * `proven: false`, `liveReady: false`, `sealedHoldoutTouched: false`). The whole spec is hashed (canonical JSON, SHA-256) and pinned: the
 * module refuses to load when the object and `FROZEN_SPEC_HASH` disagree, and any change is a new hypothesis with a new id.
 *
 * Bar convention (verified in `src/intraday.ts` `normalizeMassiveTenMinuteBars` / `intradaySessionSpec`): Massive aggregate `t` is the bar START
 * (Unix ms); a bar is named by its start time in America/New_York, so the "09:50" bar spans 09:50-10:00 ET and the "15:50" bar spans
 * 15:50-16:00 ET (the last regular bar of a 16:00 close).
 */
import { createHash } from "node:crypto";
import { stableJson } from "../append-only-log";

export const SPEC_ID = "eq_intraday_10m_v1" as const;
export const EQ_INTRADAY_REFUSED = "EQ_INTRADAY_REFUSED" as const;
export const refuse = (why: string): never => {
  throw new Error(`${EQ_INTRADAY_REFUSED}:${why}`);
};

export const FROZEN_SPEC = {
  id: SPEC_ID,
  version: 1,
  proven: false,
  liveReady: false,
  liveOrders: 0,
  sealedHoldoutTouched: false,
  split: {
    devStartDate: "2024-10-07",
    devEndDate: "2026-08-26",
    spentEquitiesWindows: [{ from: "2026-08-27", to: "2026-11-20" }],
    sealedHoldoutFrom: "2026-11-23",
  },
  universe: {
    primary: "SPY",
    nonGatingReplications: ["QQQ", "IWM"],
    minTrailingMedianDollarVolume: 1_000_000_000,
    trailingSessions: 20,
    requiredBars: ["09:50", "14:50", "15:20", "15:30", "15:40", "15:50"],
    timezone: "America/New_York",
    skipReasons: ["EARLY_CLOSE", "MISSING_BARS", "TIMESTAMP_ERROR", "DAILY_MISSING"],
    maxSkipRate: 0.05,
    skipRateDenominator: "calendar trading sessions (NORMAL or HALF_DAY) from the first session with 20 prior daily sessions through the dev end",
  },
  signal: {
    r1: "close(09:50 bar) / (priorRegularClose - exDividendCashOnDate) - 1 (prior close split-adjusted to the day's share basis)",
    rp: "close(15:20 bar) / close(14:50 bar) - 1",
    longIf: "r1 + rp > 0",
    otherwise: "cash",
  },
  execution: { entry: "open of the 15:30 bar", exit: "close of the 15:50 bar", overnight: false, stopCloseMultiple: 0.99, stopExit: "open of the next bar after a completed 15:30 or 15:40 bar closes <= 0.99 x entry" },
  costs: { perSide: "max(1 bp, 0.10 x (entryBar.high - entryBar.low) / entryBar.open), entry bar = 15:30", roundTrip: "2 x perSide", stressRoundTripMultiple: 2, floorFraction: 0.0001, rangeFraction: 0.1 },
  controls: {
    a: { draws: 10_000, seed: 20261203, rule: "n_sig days drawn without replacement from all valid days, same window, stop and costs" },
    b: "always long the identical window on every valid day, net of costs",
    mde: "2.5 x sigma_r x sqrt(1/n_sig + 1/n_other)",
  },
  stats: { newey: { lag: 5 }, blockBootstrap: { blockDays: 5, resamples: 2000, seedKey: "eq_intraday_10m_v1|bootstrap" }, oneSidedTCritical: 2.0 },
  gate: {
    minSignalDays: 150,
    minMs: 0.0002,
    minD: 0.0003,
    minTD: 2.0,
    halves: "chronological split of valid days at floor(n/2); D > 0 in both halves",
    removeTop5: "D > 0 after removing the 5 highest-r valid days AND after removing the 5 highest-r signal days (both required: the stricter reading)",
    statuses: ["INVALID", "INSUFFICIENT", "DEV_PASS", "DEV_KILL"],
  },
} as const;

export const specHashOf = (spec: unknown): string => createHash("sha256").update(stableJson(spec)).digest("hex");

/** Pinned canonical SHA-256 of FROZEN_SPEC (computed before any dev run). */
export const FROZEN_SPEC_HASH = "82337fe7ff437c435535e1a8542f4c06d58802dd5ac4f39e851925193faf8aca";

export function assertFrozenSpec(): string {
  const h = specHashOf(FROZEN_SPEC);
  if (h !== FROZEN_SPEC_HASH) refuse(`spec-hash-mismatch:${h}`);
  return h;
}
assertFrozenSpec();
