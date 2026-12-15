/**
 * bakeoff500_v1: frozen, pre-registered $500 compounding PAPER bake-off, stocks/ETFs lane vs crypto lane. PAPER / RESEARCH ONLY: zero live orders,
 * no broker or order code path exists, `proven: false`, `liveReady: false`. Each lane is ONE rule, hashed (canonical-JSON SHA-256 of the lane spec plus the shared
 * protocol) and pinned: the module refuses to load when an object and its pinned hash disagree. Any change is a NEW hypothesis with a NEW id and a new
 * forward clock. Zero parameter sweeps. Not eq_dip_rebound_v1, not eq_intraday_10m_v1, not crypto Lane 1 dip-rebound, not etf_trend_rot_v1.
 *
 * Dev window ends 2026-08-26. The sealed holdout (2026-08-27 onwards, the same sealed zone the other equity and crypto tests respect) is never fetched
 * by the dev run (every URL ends at or before the dev end, a request past it is refused before a URL is built) and any row dated after it is dropped from
 * its date alone before its values are read.
 */
import { createHash } from "node:crypto";
import { stableJson } from "../append-only-log";

export const BAKEOFF_FAMILY = "bakeoff500_v1" as const;
export const BAKEOFF_REFUSED = "BAKEOFF500_REFUSED" as const;
export const refuse = (why: string): never => {
  throw new Error(BAKEOFF_REFUSED + ":" + why);
};

export const PAPER_HEADER = "PAPER / RESEARCH ONLY - NOT PROVEN - ZERO LIVE ORDERS";
export const STAMPS = { proven: false, liveReady: false, paperOnly: true, liveOrders: 0 } as const;
export const DEV_END_DATE = "2026-08-26" as const;
export const SEALED_FROM_DATE = "2026-08-27" as const;
export const START_CAPITAL_USD = 500 as const;
export const MONTHLY_TARGET_USD = { min: 10, max: 50 } as const;
export const RANDOM_RESAMPLES = 2000 as const;
export const RANDOM_QUANTILE = 0.9 as const;
export const COST_MULTIPLIERS = [1, 2] as const;
export const FORWARD_MIN_DAYS = 42 as const;
export const FORWARD_FINAL_DAYS = 56 as const;
export const FORWARD_MIN_ROUND_TRIPS = 3 as const;

/** Shared protocol: part of both lane hashes, so the controls and the locked decision rule are frozen with each lane. */
export const PROTOCOL = {
  startCapitalUsd: START_CAPITAL_USD,
  sizing: "ALL_IN_SINGLE_POSITION_FRACTIONAL_UNITS",
  compounding: "ALL_PROCEEDS_REINVESTED_NET_OF_COSTS",
  cashYield: 0,
  fillRule: "DECISION_AT_COMPLETED_DAILY_CLOSE__FILL_AT_NEXT_DAILY_OPEN",
  dividends: "CASH_DIVIDEND_REINVESTED_AT_EX_DATE_OPEN_TO_CLOSE__TOTAL_RETURN_INDEX",
  endMark: "LIQUIDATED_AT_LAST_COMPLETED_CLOSE_NET_OF_EXIT_COST",
  costStressMultipliers: [...COST_MULTIPLIERS],
  controls: {
    buyAndHold: "STATIC_EQUAL_WEIGHT_OF_LANE_UNIVERSE_BOUGHT_AT_THE_STRATEGYS_FIRST_FILL_SAME_COSTS_END_LIQUIDATED",
    randomTiming: {
      resamples: RANDOM_RESAMPLES,
      beatQuantile: RANDOM_QUANTILE,
      quantileRule: "NEAREST_RANK_sorted[ceil(q*n)-1]",
      match: ["ROUND_TRIP_COUNT", "HOLD_SESSIONS_PER_ROUND_TRIP_IN_STRATEGY_ORDER"],
      assetChoice: "UNIFORM_FROM_LANE_UNIVERSE",
      placement: "SORTED_UNIFORM_INTEGER_CUTS_OF_THE_FREE_SESSIONS",
      prng: "mulberry32(parseInt(specHash[0..8],16))",
    },
  },
  devGate: "INFORMATIONAL_ONLY_NEVER_BLOCKS_THE_FORWARD_CLOCK",
  forwardDecision: {
    pending: "FORWARD_DAYS<" + FORWARD_MIN_DAYS,
    interim: FORWARD_MIN_DAYS + "<=FORWARD_DAYS<" + FORWARD_FINAL_DAYS + " (non-binding)",
    final: "FORWARD_DAYS>=" + FORWARD_FINAL_DAYS + " (binding, evaluated once)",
    laneQualifies: "ROUND_TRIPS>=" + FORWARD_MIN_ROUND_TRIPS + " AND NET_USD_AT_2X_COSTS>BUY_AND_HOLD_AT_2X_COSTS AND NET_USD_AT_2X_COSTS>RANDOM_P90_AT_2X_COSTS",
    outcome: "EXACTLY_ONE_QUALIFIES_WINS__BOTH_QUALIFY_HIGHER_NET_USD_AT_2X_WINS__NEITHER_NO_WINNER_SAID_PLAINLY",
    forwardDaysCountedAs: "CALENDAR_DAYS_FROM_THE_CLOCK_START_DATE_INCLUSIVE",
  },
  monthlyTargetUsd: MONTHLY_TARGET_USD,
} as const;

export const STOCK_SPEC = {
  id: "bk500_stock_rs63_v1",
  lane: "STOCKS",
  hypothesis: "Weekly top-1 relative strength among six liquid ETFs with an absolute-momentum cash filter",
  universe: ["SPY", "QQQ", "IWM", "EFA", "TLT", "GLD"],
  rule: {
    decisionDay: "FRIDAY_COMPLETED_CLOSE_ONLY__A_HOLIDAY_FRIDAY_SKIPS_THE_WEEK",
    score: "close[t]/close[t-63 sessions]-1 on split-adjusted closes",
    pick: "HIGHEST_SCORE__TIES_BY_UNIVERSE_ORDER",
    cashFilter: "IF_TOP_SCORE<=0_HOLD_CASH",
    other: "NO_STOPS_NO_REBALANCE_BETWEEN_DECISIONS_NO_SHORTING_NO_LEVERAGE",
    lookbackSessions: 63,
  },
  costBpsPerSide: 3,
  costNote: "spread+slippage, commission $0",
  data: {
    provider: "massive",
    endpoints: ["/v2/aggs/ticker/{T}/range/1/day/{from}/{to}?adjusted=true", "/stocks/v1/dividends", "/stocks/v1/splits"],
    priceField: "split-adjusted open and close",
    splitGuard: "ANY_SPLIT_IN_THE_FETCHED_WINDOW_REFUSES_THE_RUN",
    dataFrom: "2024-12-20",
    evalStart: "FIRST_SESSION_WITH_63_PRIOR_SESSIONS",
    devEnd: DEV_END_DATE,
    sealedHoldoutFrom: SEALED_FROM_DATE,
  },
  protocol: PROTOCOL,
} as const;

export const CRYPTO_SPEC = {
  id: "bk500_crypto_donchian55_v1",
  lane: "CRYPTO",
  hypothesis: "Daily Donchian 55-day breakout entry with 20-day-low exit on BTC-USD and ETH-USD, one position at a time",
  universe: ["BTC-USD", "ETH-USD"],
  rule: {
    decisionDay: "EVERY_COMPLETED_UTC_DAILY_CLOSE",
    entry: "WHEN_FLAT: asset whose close[t] > max(close[t-55..t-1]); if both, the higher close[t]/close[t-55]-1; ties BTC",
    exit: "WHEN_HELD: close[t] < min(close[t-20..t-1]) then cash (no re-entry the same day)",
    other: "NO_STOPS_NO_SHORTING_NO_LEVERAGE_CASH_BETWEEN_TRADES",
    entryChannelDays: 55,
    exitChannelDays: 20,
  },
  costBpsPerSide: 60,
  costNote: "50 bps exchange fee + 10 bps slippage per side (arena floor 50, same 60 as the weekly BTC arena rows)",
  data: {
    provider: "coinbase-exchange-public-candles",
    endpoints: ["/products/{BTC-USD|ETH-USD}/candles?granularity=86400"],
    priceField: "daily open and close (00:00 UTC bars)",
    dataFrom: "2016-10-01",
    evalStart: "2017-01-01",
    devEnd: DEV_END_DATE,
    sealedHoldoutFrom: SEALED_FROM_DATE,
  },
  protocol: PROTOCOL,
} as const;

export type LaneId = "STOCKS" | "CRYPTO";
export const LANE_SPECS = { STOCKS: STOCK_SPEC, CRYPTO: CRYPTO_SPEC } as const;
export const specHashOf = (spec: unknown): string => createHash("sha256").update(stableJson(spec)).digest("hex");

export const STOCK_SPEC_HASH = "c849aed0fd95357a092852fa93611119754aa00d24073616c3ad1bfe75028d5e";
export const CRYPTO_SPEC_HASH = "3b8377562a76fd8ff0c89fb8605812dcac4afcd5f3ab00138ab6c57ed3027522";
export const SPEC_HASHES = { STOCKS: STOCK_SPEC_HASH, CRYPTO: CRYPTO_SPEC_HASH } as const;

if (specHashOf(STOCK_SPEC) !== STOCK_SPEC_HASH) refuse("stock-spec-hash-mismatch");
if (specHashOf(CRYPTO_SPEC) !== CRYPTO_SPEC_HASH) refuse("crypto-spec-hash-mismatch");
