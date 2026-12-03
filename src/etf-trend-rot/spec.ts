/**
 * etf_trend_rot_v1: frozen, pre-registered monthly ETF trend rotation (Faber 5 risky ETFs + SHY). PAPER / RESEARCH ONLY: zero live orders,
 * `proven: false`, `liveReady: false`, `sealedHoldoutTouched: false`. The whole spec is canonical-JSON hashed (SHA-256) and pinned: the module
 * refuses to load when the object and `FROZEN_SPEC_HASH` disagree. Any change is a new hypothesis with a new id. Zero parameter sweeps.
 *
 * Dev window ends 2019-12-31. The sealed holdout (2020-01 .. 2026-11) is never fetched (every URL has period2 <= 2019-12-31 23:59:59 UTC), never
 * parsed (rows after the end are dropped before their values are read) and any requested end date after 2019-12-31 is refused first.
 */
import { createHash } from "node:crypto";
import { stableJson } from "../append-only-log";

export const SPEC_ID = "etf_trend_rot_v1" as const;
export const ETF_TREND_ROT_REFUSED = "ETF_TREND_ROT_REFUSED" as const;
export const refuse = (why: string): never => {
  throw new Error(`${ETF_TREND_ROT_REFUSED}:${why}`);
};

export const RISKY = ["SPY", "EFA", "IEF", "VNQ", "GLD"] as const;
export const CASH = "SHY" as const;
export const ASSETS = [...RISKY, CASH] as const;
export type Asset = (typeof ASSETS)[number];
export const DEV_END_DATE = "2019-12-31" as const;
/** Unix seconds of 2019-12-31T23:59:59Z: the largest period2 any request may carry. */
export const MAX_PERIOD2 = 1577836799 as const;
/** Unix seconds of 2004-01-01T00:00:00Z: before any of the six ETFs existed. */
export const PERIOD1 = 1072915200 as const;

export const FROZEN_SPEC = {
  id: SPEC_ID,
  version: 1,
  proven: false,
  liveReady: false,
  liveOrders: 0,
  sealedHoldoutTouched: false,
  split: { devEndDate: DEV_END_DATE, sealedHoldout: "2020-01..2026-11" },
  universe: { risky: [...RISKY], cash: CASH, riskyWeight: 0.2 },
  data: {
    sourceA: "Yahoo Finance v8 chart API (query1.finance.yahoo.com), adjclose = split + dividend adjusted total-return close",
    sourceB: "Yahoo Finance v8 chart API (query2.finance.yahoo.com), raw split-adjusted close + dividend events; total return index reconstructed by reinvesting each cash dividend at the ex-date close",
    independence: "SAME_VENDOR_DIFFERENT_FIELDS (Stooq is behind a JavaScript proof-of-work check, the Nasdaq API has no ETF history before 2016 and no ETF dividends, every other candidate needs an API key)",
    allowlist: { hosts: ["query1.finance.yahoo.com", "query2.finance.yahoo.com"], pathPrefix: "/v8/finance/chart/", interval: "1d", events: ["div,split", "div"] },
    maxCagrDiffBpsPerYear: 25,
    maxDateSymmetricDifferenceDays: 5,
    simulationSeries: "source A adjclose",
    calendar: "dates present in BOTH sources for ALL six ETFs",
  },
  signal: {
    lookbackMonthEnds: 10,
    rule: "ON iff adjClose(t_end(m)) > mean(adjClose at the last 10 month-end closes t_end(m-9)..t_end(m)); strict >",
    firstDecisionMonth: "earliest month with 10 month-end closes for all six ETFs (derived from data, documented in the report)",
  },
  weights: { on: "0.20 to the ETF", off: "0.20 to SHY (SHY weight = 0.20 x count(OFF))", leverage: false, shorting: false },
  execution: {
    decision: "close of the last trading day of month m",
    trade: "close of the first trading day of month m+1 (t_exec(m+1)); held to t_exec(m+2)",
    finalMark: "last calendar date <= 2019-12-31 (the last execution is the first trading day of 2019-12; no 2020 data is read)",
    firstPeriod: "starts at the first execution date with all-cash start, so the first rebalance pays 3 bps on 100% turnover",
  },
  costs: { bpsPerSide: 3, formula: "cost = bpsPerSide x sum_i |w_target_i - w_drifted_i| of portfolio value", stressMultiple: 2, commissionUsd: 0 },
  tax: "informational: FIFO lots per ETF, share of positive realized gains held < 365 calendar days; gross of nothing else; not gating",
  benchmarks: {
    spy: "buy and hold, entry cost bpsPerSide x 100% on the first execution date, no rebalancing",
    sixtyForty: "60% SPY / 40% IEF rebalanced on the same execution dates with the same costs",
    ew5: "20% each SPY, EFA, IEF, VNQ, GLD rebalanced on the same execution dates with the same costs, no trend rule",
  },
  timingNull: "exact: all M-1 non-zero circular shifts of the M x 5 ON/OFF decision matrix; actual signal row j replaced by row (j+s) mod M; same costs; p90 = nearest-rank sorted[ceil(0.9 n) - 1]; p = count(shiftSharpe >= actual) / (M - 1)",
  sharpe: "primary: mean(r - r_SHY) / sd(r - r_SHY) x sqrt(12) (sample sd, per-period excess return over SHY on the same period); raw mean(r) / sd(r) x sqrt(12) also reported",
  drawdown: "max peak-to-trough on the period-end equity curve starting at 1.0, reported as a positive magnitude",
  cagr: "(final value)^(365.25 / calendar days from first execution date to final mark) - 1",
  gate: {
    one: "net CAGR >= 60/40 CAGR AND net Sharpe >= 60/40 Sharpe AND net Sharpe >= EW5 Sharpe",
    two: "|MDD| <= 0.60 x |SPY MDD| AND |MDD| <= 0.80 x |60/40 MDD|",
    three: "net Sharpe > p90 of the circular-shift timing null",
    four: "gates one to three hold again at 2x costs (6 bps/side, benchmarks and null at 2x too)",
    five: "net Sharpe >= 60/40 Sharpe after removing every period that starts in calendar year 2008 from both series",
    statuses: ["DATA_DIVERGENCE", "DEV_PASS", "DEV_KILL"],
    nanPolicy: "any NaN metric fails its gate",
  },
} as const;

export const specHashOf = (spec: unknown): string => createHash("sha256").update(stableJson(spec)).digest("hex");

/** Pinned canonical SHA-256 of FROZEN_SPEC (computed before any dev run). */
export const FROZEN_SPEC_HASH = "4f5b4fa08c1b0fd3f9107cd8eb4806bbee5d4934039468740337e69ebd878e73";

export function assertFrozenSpec(): string {
  const h = specHashOf(FROZEN_SPEC);
  if (h !== FROZEN_SPEC_HASH) refuse(`spec-hash-mismatch:${h}`);
  return h;
}

/** Refuses any ISO date after the dev end. Runs before any URL is built, fetch issued or row parsed. */
export function assertDevDate(date: string, what = "date"): string {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) return refuse(`bad-${what}:${date}`);
  if (date > DEV_END_DATE) return refuse(`sealed-holdout-${what}:${date}`);
  return date;
}
assertFrozenSpec();
