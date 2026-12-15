/**
 * bakeoff500_v2: $500 compounding PAPER bake-off, stocks/ETFs vs crypto, two tracks (A slow, B short-term). PAPER / RESEARCH ONLY: zero live orders, no
 * broker or order code path, proven false, liveReady false. Two hashed manifests (Track A, Track B) are LOCKED before any result: the module refuses to load when
 * a manifest and its pinned hash disagree. Any change is a NEW strategy id and a new manifest. Zero parameter sweeps beyond the small fixed grids listed here.
 *
 * Not reused or tuned: crypto Lane 1 dip-rebound, eq_dip_rebound_v1, eq_intraday_10m_v1, etf_trend_rot_v1 (all counted as earlier trials).
 */
import { createHash } from "node:crypto";
import { stableJson } from "../append-only-log";

export const FAMILY = "bakeoff500_v2" as const;
export const REFUSED = "BAKEOFF500_REFUSED" as const;
export const refuse = (why: string): never => {
  throw new Error(REFUSED + ":" + why);
};
export const PAPER_HEADER = "PAPER / RESEARCH ONLY - NOT PROVEN - ZERO LIVE ORDERS";
export const STAMPS = { proven: false, liveReady: false, paperOnly: true, liveOrders: 0 } as const;
export const START_CAPITAL_USD = 500 as const;

export type Market = "STOCKS" | "CRYPTO";
export type Track = "A" | "B";
export const STOCK_BASKET = ["SPY", "QQQ", "IWM", "EFA", "TLT", "GLD"] as const;
export const CRYPTO_BASKET = ["BTC-USD", "ETH-USD"] as const;
export const BASKET: Record<Market, readonly string[]> = { STOCKS: STOCK_BASKET, CRYPTO: CRYPTO_BASKET };

/** Windows. Dev ends 2015-12-31 (stocks) / 2021-12-31 (crypto); the holdout runs to the repo-wide dev end 2026-08-26; 2026-08-27 onwards stays sealed for everything. */
export const WINDOWS = {
  STOCKS: { dataFrom: "2004-11-18", devEnd: "2015-12-31", holdoutFrom: "2016-01-01", holdoutEnd: "2026-08-26", evalStartSessions: 260 },
  CRYPTO: { dataFrom: "2016-06-01", devEnd: "2021-12-31", holdoutFrom: "2022-01-01", holdoutEnd: "2026-08-26", evalStartSessions: 270 },
} as const;
export const SEALED_FROM_DATE = "2026-08-27" as const;

/** Costs per side in bps. Crypto fee tier is Peace-held and NOT CONFIRMED on the account fee page: assumed Coinbase US Intro tier 0.50% maker / 0.90% taker. */
export const COSTS = {
  STOCKS: { marketBps: 3, limitBps: null },
  CRYPTO: { marketBps: 90, limitBps: 50 },
  stressMultipliers: [1, 2],
  cryptoFeeTierConfirmed: false,
  stocksCommissionUsd: 0,
} as const;
export const PERIODS_PER_YEAR: Record<Market, number> = { STOCKS: 252, CRYPTO: 365 };

export const PROTOCOL = {
  startCapitalUsd: START_CAPITAL_USD,
  sizing: "FRACTIONAL_UNITS_LONG_ONLY_NO_LEVERAGE_NO_SHORTING",
  compounding: "ALL_PROCEEDS_REINVESTED_NET_OF_COSTS_CASH_EARNS_0",
  fillRule: "DECISION_AT_COMPLETED_DAILY_CLOSE__FILL_AT_NEXT_DAILY_OPEN__TRADE_ONLY_WHEN_THE_TARGET_WEIGHT_CHANGES",
  prices: "TOTAL_RETURN_ADJUSTED_OPEN_AND_CLOSE (stocks: Yahoo adjclose scaled open; crypto: spot)",
  endMark: "LIQUIDATED_AT_LAST_COMPLETED_CLOSE_NET_OF_EXIT_COST",
  limitFillModel: "CRYPTO_LIMIT_ORDERS_AT_DECISION_CLOSE__BUY_FILLS_ONLY_IF_NEXT_DAY_LOW_TRADES_THROUGH_(LOW<LIMIT)__SELL_ONLY_IF_HIGH>LIMIT__FILL_AT_LIMIT__ONE_DAY_VALIDITY__UNFILLED_RETRIED_BY_THE_NEXT_DAILY_TARGET",
  controls: {
    buyAndHold: "STATIC_EQUAL_WEIGHT_OF_THE_VARIANT_UNIVERSE_FILLED_AT_THE_FIRST_POSSIBLE_OPEN_SAME_COSTS",
    exposureMatchedBuyAndHold: "SAME_BASKET_HELD_AT_THE_STRATEGYS_MEAN_EXPOSURE_X_REST_CASH",
    randomTiming: "ALL_CIRCULAR_SHIFTS_OF_THE_STRATEGYS_DAILY_TARGET_PATH_(SAMPLED_<=500)_KEEPS_EXPOSURE_TRADE_COUNT_AND_HOLD_TIMES_EXACTLY__BEAT_SHARPE_P90_NEAREST_RANK",
    nullShifts: 500,
  },
  significance: { test: "ONE_SIDED_CIRCULAR_BLOCK_BOOTSTRAP_OF_MEAN_DAILY_NET_EXCESS_VS_EXPOSURE_MATCHED_BH_AT_1X_COSTS", blockDays: 6, resamples: 20000, alpha: 0.05, correction: "HOLM_OVER_ALL_NEW_VARIANTS_PLUS_EVERY_EARLIER_TRIAL_(PLACEHOLDERS_WITH_P=1)" },
  devGate: {
    at: "2X_COSTS",
    requires: ["SHARPE>=BH_SHARPE+MARGIN", "MAXDD<BH_MAXDD", "SHARPE>RANDOM_TIMING_P90", "MEAN_EXCESS_VS_EXPOSURE_MATCHED_BH>0", "RAW_BOOTSTRAP_P<0.05_AT_1X", "NOT_INSUFFICIENT_POWER"],
    sharpeMargin: { STOCKS: 0.05, CRYPTO: 0.2 },
    primary: "ONE_PRIMARY_PER_MARKET_PER_TRACK__LOWEST_RAW_P_AMONG_GATE_PASSERS__NAMED_BEFORE_THE_HOLDOUT",
  },
  holdout: "ONE_TOUCH_PER_PRIMARY_NO_CHANGE_AFTER__PASS=DEV_GATE_CRITERIA_AT_2X_COSTS_ON_HOLDOUT_AND_BOOTSTRAP_P<0.05/(NUMBER_OF_PRIMARIES_TOUCHED)",
  halts: { strategyHalt: "1.25 x ITS OWN DEV MAX DRAWDOWN AT 2X COSTS, ROUNDED UP TO 1%, MIN 10% MAX 40%", portfolioCap: "ALL STOP AT 15% TOTAL PAPER LOSS OF 500 USD", feeDragFlag: "FEES>50% OF GROSS GAINS AFTER >=10 FILLS", halted: "STAYS_ON_THE_SCOREBOARD_AND_KEEPS_BEING_TRACKED" },
  power: { alphaUncorrectedZ: 1.645, power80Z: 0.8416, insufficientIf: "MDE_PER_TRADE_BPS>ROUND_TRIP_COST_BPS_AT_2X_COSTS (TRACK B)" },
  decision: { win: "BETTER_SHARPE_AND_MAXDD_THAN_BUY_AND_HOLD_PLUS_BEAT_RANDOM_TIMING_AT_2X_COSTS", elimination: "6-8_WEEKS_ELIMINATION_ONLY", promotion: { B: ">=30_TRADES_AND_>=8_WEEKS", A: ">=6_MONTHS_FORWARD_AND_DAILY_NET_RETURN_BLOCK_BOOTSTRAP_SIGNIFICANCE_VS_CONTROLS_(HOLM_ACROSS_PRIMARIES) - NO_30_TRADE_MINIMUM_FOR_TRACK_A (RULED Dec 15 3:33 PM MT, delegated to Auditor): TRADE_COUNT_REPORTED" }, default: "BUY_AND_HOLD_OR_NOT_VIABLE_AT_THIS_ACCOUNT_SIZE" },
  context: { monthlyUsdTarget: { min: 10, max: 50 }, gate: false },
  tax: { assumedOrdinaryRate: 0.24, note: "illustrative assumption, not Peace's personal rate; short-term gains taxed as ordinary income; realized gains net of realized losses within the strategy, floored at 0" },
} as const;

export interface Variant {
  id: string;
  track: Track;
  market: Market;
  family: string;
  /** Assets the variant may hold; also the buy-and-hold basket. */
  universe: readonly string[];
  kind: string;
  params: Record<string, number | string>;
  hypothesis: string;
  prior: string;
}
const S = (id: string, family: string, universe: string[], kind: string, params: Record<string, number | string>, hypothesis: string, prior: string, track: Track = "A"): Variant => ({ id, track, market: "STOCKS", family, universe, kind, params, hypothesis, prior });
const C = (id: string, family: string, universe: string[], kind: string, params: Record<string, number | string>, hypothesis: string, prior: string, track: Track = "A"): Variant => ({ id, track, market: "CRYPTO", family, universe, kind, params, hypothesis, prior });
const ALL6 = [...STOCK_BASKET];
const BE = [...CRYPTO_BASKET];

export const MANIFEST_A = {
  manifestId: "bakeoff500_v2_trackA",
  track: "A",
  note: "Slow rules only: trend, time-series momentum, volatility targeting, slow rotation. Stocks: weekly (Friday close) or every 4th Friday. Crypto: weekly or slower (Sunday close UTC). Long-only spot, cash earns 0.",
  variants: [
    S("A_S01_trend_sma200_SPY", "trend", ["SPY"], "trend", { assets: "SPY", sma: 200, every: 1 }, "SPY above its 200-day SMA at the weekly close predicts better risk-adjusted returns than holding", "Faber 2007 trend filter; documented drawdown reduction"),
    S("A_S02_trend_sma100_SPY", "trend", ["SPY"], "trend", { assets: "SPY", sma: 100, every: 1 }, "Same with a faster 100-day SMA", "Neighbouring standard trend window"),
    S("A_S03_trend_sma200_EW6", "trend", ALL6, "trend", { assets: "ALL", sma: 200, every: 1 }, "Each of six ETFs held at 1/6 only while above its own 200-day SMA, rest cash", "Faber tactical asset allocation"),
    S("A_S04_tsmom_252_SPY", "tsmom", ["SPY"], "tsmom", { assets: "SPY", lookback: 252, every: 1 }, "Hold SPY only while its 12-month return is positive", "Moskowitz-Ooi-Pedersen time-series momentum"),
    S("A_S05_tsmom_252_EW6", "tsmom", ALL6, "tsmom", { assets: "ALL", lookback: 252, every: 1 }, "Each ETF at 1/6 only while its own 12-month return is positive", "Time-series momentum across asset classes"),
    S("A_S06_tsmom_126_EW6", "tsmom", ALL6, "tsmom", { assets: "ALL", lookback: 126, every: 1 }, "Same with a 6-month lookback", "Neighbouring standard lookback"),
    S("A_S07_voltarget10_SPY", "voltarget", ["SPY"], "voltarget", { assets: "SPY", targetVol: 0.1, volDays: 20, every: 1 }, "SPY weight = min(1, 10% / realized 20-day vol), steps of 0.25", "Moreira-Muir volatility-managed portfolios"),
    S("A_S08_voltarget15_SPY", "voltarget", ["SPY"], "voltarget", { assets: "SPY", targetVol: 0.15, volDays: 20, every: 1 }, "Same with a 15% target", "Neighbouring standard target"),
    S("A_S09_trend200_vt12_SPY", "trendvol", ["SPY"], "trendvol", { assets: "SPY", sma: 200, targetVol: 0.12, volDays: 20, every: 1 }, "Trend filter combined with a 12% volatility target", "Common practitioner combination, one setting"),
    S("A_S10_rotation_top1_126", "rotation", ALL6, "rotation", { top: 1, lookback: 126, every: 4 }, "Every 4th Friday hold the single ETF with the best 6-month return if positive, else cash", "Cross-sectional momentum / relative-strength rotation"),
    S("A_S11_rotation_top2_126", "rotation", ALL6, "rotation", { top: 2, lookback: 126, every: 4 }, "Top two ETFs by 6-month return at 1/2 each if positive, else their share in cash", "Diversified relative strength"),
    S("A_S12_dualmom_SPY_EFA_252", "rotation", ["SPY", "EFA"], "rotation", { top: 1, lookback: 252, every: 4, only: "SPY,EFA" }, "Every 4th Friday the better of SPY and EFA by 12-month return if positive, else cash", "Antonacci dual momentum"),
    C("A_C01_trend_sma200_BTC", "trend", ["BTC-USD"], "trend", { assets: "BTC-USD", sma: 200, every: 1 }, "BTC above its 200-day SMA at the weekly close", "Trend following in a persistent-trend asset"),
    C("A_C02_trend_sma100_BTC", "trend", ["BTC-USD"], "trend", { assets: "BTC-USD", sma: 100, every: 1 }, "Same with a 100-day SMA", "Neighbouring standard window"),
    C("A_C03_trend_sma200_EW2", "trend", BE, "trend", { assets: "ALL", sma: 200, every: 1 }, "BTC and ETH each at 1/2 only while above their own 200-day SMA", "Trend following on the two liquid coins"),
    C("A_C04_tsmom_90_BTC", "tsmom", ["BTC-USD"], "tsmom", { assets: "BTC-USD", lookback: 90, every: 1 }, "Hold BTC only while its 90-day return is positive", "Time-series momentum in crypto"),
    C("A_C05_tsmom_180_BTC", "tsmom", ["BTC-USD"], "tsmom", { assets: "BTC-USD", lookback: 180, every: 1 }, "Same with 180 days", "Slower lookback"),
    C("A_C06_tsmom_90_EW2", "tsmom", BE, "tsmom", { assets: "ALL", lookback: 90, every: 1 }, "BTC and ETH each at 1/2 while their own 90-day return is positive", "Time-series momentum, two coins"),
    C("A_C07_voltarget50_BTC", "voltarget", ["BTC-USD"], "voltarget", { assets: "BTC-USD", targetVol: 0.5, volDays: 30, every: 1 }, "BTC weight = min(1, 50% / realized 30-day vol), steps of 0.25", "Volatility-managed exposure"),
    C("A_C08_voltarget80_BTC", "voltarget", ["BTC-USD"], "voltarget", { assets: "BTC-USD", targetVol: 0.8, volDays: 30, every: 1 }, "Same with an 80% target", "Neighbouring target"),
    C("A_C09_trend200_vt60_BTC", "trendvol", ["BTC-USD"], "trendvol", { assets: "BTC-USD", sma: 200, targetVol: 0.6, volDays: 30, every: 1 }, "Trend filter plus a 60% volatility target", "Common combination, one setting"),
    C("A_C10_rotation_top1_90", "rotation", BE, "rotation", { top: 1, lookback: 90, every: 2 }, "Every 2nd Sunday hold the better of BTC/ETH by 90-day return if positive, else cash", "Relative strength between the two coins"),
    C("A_C11_rotation_top1_180", "rotation", BE, "rotation", { top: 1, lookback: 180, every: 4 }, "Every 4th Sunday hold the better of BTC/ETH by 180-day return if positive, else cash", "Slower relative strength"),
    C("A_C12_trend_sma200_BTC_monthly", "trend", ["BTC-USD"], "trend", { assets: "BTC-USD", sma: 200, every: 4 }, "BTC 200-day SMA trend checked only every 4th Sunday (monthly): fewer trades, fewer fees", "Monthly or slower rebalancing for a 90 bps/side venue"),
  ],
} as const;

export const MANIFEST_B = {
  manifestId: "bakeoff500_v2_trackB",
  track: "B",
  note: "Short-term research (holds < 1 week). May find nothing. Stocks only plus an optional crypto probe that must clear 2x costs under the limit-order model in dev. No dip-rebound, no 10-minute intraday.",
  variants: [
    S("B_S01_tom_SPY", "calendar", ["SPY"], "tom", { assets: "SPY" }, "SPY earns more from the second-to-last weekday of a month through the 3rd weekday of the next than other days", "Turn-of-month effect: month-end pension, payroll and rebalancing inflows (Ariel 1987, Lakonishok-Smidt 1988)", "B"),
    S("B_S02_tom_QQQ", "calendar", ["QQQ"], "tom", { assets: "QQQ" }, "Same turn-of-month window on QQQ", "Same flows, tech-heavy index", "B"),
    S("B_S03_tom_IWM", "calendar", ["IWM"], "tom", { assets: "IWM" }, "Same turn-of-month window on IWM", "Same flows, small caps", "B"),
    S("B_S04_mom5_top1", "short_momentum", ALL6, "mom5", { lookback: 5 }, "Monday close: hold the ETF with the best prior-5-day return (if positive) until Thursday close", "Short-horizon cross-asset momentum persistence in ETFs; no reversal/dip rule", "B"),
    S("B_S05_trendgate_SPY_mon_thu", "gated_hold", ["SPY"], "gated", { assets: "SPY", sma: 50 }, "Hold SPY Monday close to Thursday close only when above its 50-day SMA", "Short holds only in uptrends avoid the worst weeks", "B"),
    C("B_C01_weekend_BTC", "calendar", ["BTC-USD"], "weekend", { assets: "BTC-USD" }, "BTC earns a premium over Friday close to Monday close", "Weekend thin-liquidity premium; low prior, probe only", "B"),
    C("B_C02_mom3_BTC", "short_momentum", ["BTC-USD"], "mom3", { assets: "BTC-USD", threshold: 0.03 }, "Hold BTC while its 3-day return > +3% and today closed up", "Short-term momentum persistence; low prior, probe only", "B"),
  ],
} as const;

export const MANIFESTS = { A: MANIFEST_A, B: MANIFEST_B } as const;
export const ALL_VARIANTS: readonly Variant[] = [...(MANIFEST_A.variants as unknown as Variant[]), ...(MANIFEST_B.variants as unknown as Variant[])];
export const sha = (x: unknown): string => createHash("sha256").update(stableJson(x)).digest("hex");
export const PROTOCOL_HASH = sha({ PROTOCOL, WINDOWS, COSTS, STOCK_BASKET, CRYPTO_BASKET });
export const variantHash = (v: Variant): string => sha({ v, protocol: PROTOCOL_HASH });
export const manifestHashOf = (m: unknown): string => sha({ m, protocol: PROTOCOL_HASH });

export const MANIFEST_A_HASH = "b01297cf3200949fc95f262553d90b84d3f4ec959df23a85fe7ebd21978f2089";
export const MANIFEST_B_HASH = "a8988831df68ef4aceed36dbc2320ca8c3990c5284d4c64f36bc26785cbce8a9";
export const MANIFEST_HASHES = { A: MANIFEST_A_HASH, B: MANIFEST_B_HASH } as const;
if (MANIFEST_A.variants.length > 12 * 2 || MANIFEST_B.variants.length > 8 * 2) refuse("manifest-over-cap");
if (manifestHashOf(MANIFEST_A) !== MANIFEST_A_HASH) refuse("manifest-A-hash-mismatch");
if (manifestHashOf(MANIFEST_B) !== MANIFEST_B_HASH) refuse("manifest-B-hash-mismatch");

/** Every earlier PeaceSTOCKS trial that must count in the multiple-testing correction (documented counts; a lower bound where a source records none). */
export const PRIOR_TRIALS = [
  { source: "crypto defensive v2 autoresearch search (docs/CRYPTO_PAPER_PICKER.md, run 47002943887)", count: 400 },
  { source: "research harness variants (research-ledger/variants.jsonl)", count: 36 },
  { source: "research preregistration rounds 1-3 (13 + 4 + 4 candidates)", count: 21 },
  { source: "crypto paper arena roster", count: 7 },
  { source: "crypto Lane 1 dip-rebound, eq_dip_rebound_v1, eq_intraday_10m_v1, etf_trend_rot_v1", count: 4 },
  { source: "bakeoff500_v1 first looks (stock rs63, crypto donchian55; their dev windows overlap this one)", count: 2 },
] as const;
export const PRIOR_TRIAL_COUNT: number = PRIOR_TRIALS.reduce((a, t) => a + t.count, 0);
