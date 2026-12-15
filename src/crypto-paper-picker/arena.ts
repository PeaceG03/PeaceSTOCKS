/**
 * Crypto paper ARENA: one forward scoreboard for the whole built-in strategy roster (docs/CRYPTO_PAPER_PICKER.md). The 26-pair v2 forward
 * window is fetched ONCE by the CLI; every roster strategy is then replayed side-by-side from the same paper inception to the same as-of bar
 * through the UNCHANGED production engine and the paper picker's own replay (`runCryptoPaperPicker`, dry run: no ledger, no orders).
 *
 * Output is aggregate-only: per-strategy rows plus two benchmark multiples. No pair names, no prices, no per-pair data, no trade lists. Nothing
 * here proves anything: every row is `proven: false`, `liveReady: false`, `delistedCoverage: "MISSING"` (survivorship-biased universe), and the
 * qualification rubric only ever reaches "rubric met, pending human review" after >= 90 forward days; it never promotes a strategy.
 *
 * Optional `stress` input: a clearly labelled `IN_SAMPLE_OR_SPENT_REFERENCE_ONLY` historical table on the (read-only) v3 pre-2024 cache. It is
 * what-if history on a survivorship-biased universe (and for `crypto_v2_def_seq308` that window is already spent), never evidence.
 */
import { assertCryptoAggregateOnly } from "../autoresearch-crypto/ledger";
import { DAYS_PER_YEAR, DELISTED_COVERAGE, SURVIVORSHIP_DISCLOSURE, VENUE, type CryptoEvalConfig } from "../autoresearch-crypto/config";
import type { CryptoColumnar } from "../autoresearch-crypto/columnar-cache";
import { computeCryptoFeatures, type CryptoFeatureSet } from "../autoresearch-crypto/features";
import { annualBreakdown, dailyCompound, r6, type AnnualBreakdownRow } from "../autoresearch-crypto/back-holdout";
import { maxDrawdownOf, regimeOffSeries, simulateCryptoWindow } from "../autoresearch-crypto/simulator";
import {
  CRYPTO_V3_EVAL_BARS,
  CRYPTO_V3_PRE2024_EVAL_END,
  CRYPTO_V3_PRE2024_EVAL_END_MS,
  CRYPTO_V3_PRE2024_EVAL_START,
  CRYPTO_V3_PRE2024_EVAL_START_MS,
  CRYPTO_V3_PRE2024_WARMUP_START,
  CRYPTO_V3_PRE2024_WARMUP_START_MS,
  CRYPTO_V3_TOTAL_BARS,
  CRYPTO_V3_WARMUP_BARS,
} from "../autoresearch-crypto/v3-config";
import type { V3Coverage } from "../autoresearch-crypto/v3-sync-cli";
import { CANDIDATE_IDS, resolveCandidate, type CandidateId, type ResolvedCandidate } from "./candidates";
import { isWeeklyBtcId, simulateWeeklyBtc, weeklyBtcNeedsData, weeklyCostStamp, WEEKLY_BTC_FORWARD_START_MS, WEEKLY_BTC_FORWARD_START_UTC, WEEKLY_BTC_HASHES, DAY_MS as WEEKLY_DAY_MS, type DailyBar, type WeeklyBtcId } from "./weekly-btc";
import { BOOTSTRAP_BLOCK_DAYS, BOOTSTRAP_RESAMPLES, FAMILY_ALPHA, holmAdjust, overlapReport, rawTest, type DayRecord, type OverlapReport } from "./arena-stats";
import { assertNotionalUsd, DEFAULT_NOTIONAL_USD, runCryptoPaperPicker, type PaperSummary } from "./picker";
import { CRYPTO_PAPER_STAMPS, DEFAULT_PAPER_INCEPTION, HOUR_MS, PAPER_HEADER, PAPER_ZONE_FROM_MS, refuse, resolveCost, resolveEngine, type CostChoice } from "./stamps";

export const ARENA_ROSTER = [
  "crypto_v2_def_seq308",
  "crypto_btc_trend_cash",
  "crypto_btc_core_def_alts",
  "crypto_dual_mom_majors",
  "crypto_v2_def_seq308_weekly",
  "crypto_btc_tiered_weekly",
  "crypto_btc_voltarget_weekly",
] as const;
export type ArenaCandidateId = (typeof ARENA_ROSTER)[number];
const isHourlyId = (id: string): id is CandidateId => (CANDIDATE_IDS as readonly string[]).includes(id);
/** Roster ids replayed on the 1h engine (the weekly BTC strategies run on completed daily bars instead and have no 1h stress row). */
export const HOURLY_ROSTER_IDS: readonly string[] = ARENA_ROSTER.filter(isHourlyId);
/** The simplest baseline: every other strategy must beat it (net, after costs) to justify its complexity. */
export const ARENA_BASELINE_ID: ArenaCandidateId = "crypto_btc_trend_cash";
/** Holm family: ALL registered arena strategies, whatever their forward-window length. */
export const HOLM_FAMILY_SIZE = ARENA_ROSTER.length;

export const ARENA_SUMMARY_KIND = "crypto-paper-arena-summary";
export const ARENA_VERSION = 2;
export const ARENA_MIN_COST_BPS = 50;
/** Stage 1 (elimination round, NOT promotion) starts at 90 forward days; Stage 2 (paper promotion) at 180. */
export const ARENA_ELIMINATION_DAYS = 90;
export const ARENA_PROMOTION_DAYS = 180;
export const ARENA_MIN_FORWARD_DAYS = ARENA_ELIMINATION_DAYS;
export const ARENA_MIN_INVESTED_DAYS = 20;
/** Eliminated when more than 10% net behind the baseline over the strategy's own forward window. */
export const ARENA_ELIMINATION_EXCESS = -0.1;
export const STRESS_LABEL = "IN_SAMPLE_OR_SPENT_REFERENCE_ONLY";
/**
 * SHADOW / INFORMATIONAL cost view: Coinbase US Intro tier is really 0.50% maker / 0.90% taker, so a market order costs ~90 bps per side. Every
 * roster row is re-run through the SAME unchanged strategy / engine at this cost. It never enters qualification, the Holm family, the bootstrap,
 * the overlap report or any gate, whatever `--cost-bps` the arena itself runs at (shadow always uses 90 as its cost_bps input).
 *  - 1h-engine rows: 90 bps per side (the engine's per-side cost).
 *  - weekly BTC rows: derived exactly like their base rows (cost_bps + 10 slippage): 90 fee + 10 slippage = 100 bps per side all-in.
 */
export const SHADOW_COST_BPS = 90;
export const SHADOW_LABEL = "SHADOW_INFORMATIONAL_ONLY";
export const SHADOW_NOTE =
  "SHADOW / informational only: the same unchanged strategy re-run at 90 bps per side (Coinbase US Intro-tier taker/market-order cost; weekly BTC rows 90 fee + 10 slippage). Not used for qualification, Holm, bootstrap, overlap or any gate.";
export const EDIT_RULE = "Any code or parameter edit requires a NEW strategy id and resets its forward clock.";

export type Qualification =
  | "PROVISIONAL_INSUFFICIENT_DAYS"
  | "INSUFFICIENT_EXPOSURE_EXTEND"
  | "ELIMINATED_90D"
  | "SURVIVED_90D_TRACKING"
  | "EXTEND_NEEDS_UP_REGIME"
  | "PAPER_PROMOTION_ELIGIBLE"
  | "FAILED_180D_PROMOTION";
/** A strategy whose forward clock has not started at the as-of bar: reported cleanly (zero everything, in the Holm family) instead of crashing the arena. */
export const NOT_STARTED = "NOT_STARTED_YET" as const;
const QUALIFICATIONS: readonly Qualification[] = ["PROVISIONAL_INSUFFICIENT_DAYS", "INSUFFICIENT_EXPOSURE_EXTEND", "ELIMINATED_90D", "SURVIVED_90D_TRACKING", "EXTEND_NEEDS_UP_REGIME", "PAPER_PROMOTION_ELIGIBLE", "FAILED_180D_PROMOTION"];

/**
 * LOCKED two-stage rubric (pre-registered; changing it needs a new strategy id and resets the forward clock):
 *  - Stage 1, 90-day ELIMINATION round (never a promotion): < 90 forward days -> PROVISIONAL_INSUFFICIENT_DAYS; >= 90 days with < 20 invested days
 *    -> INSUFFICIENT_EXPOSURE_EXTEND; otherwise ELIMINATED_90D when more than 10% net behind the baseline (`crypto_btc_trend_cash`; for the baseline
 *    itself, BTC buy-and-hold and USD cash) or when max drawdown is worse than BTC buy-and-hold; otherwise SURVIVED_90D_TRACKING (< 180 days).
 *  - Stage 2, 180-day PAPER promotion: the same exposure and elimination checks first, then no positive 30-day BTC window in the forward window ->
 *    EXTEND_NEEDS_UP_REGIME; Holm-adjusted lower 95% block-bootstrap bound of the daily excess > 0 -> PAPER_PROMOTION_ELIGIBLE, else FAILED_180D_PROMOTION.
 * PAPER_PROMOTION_ELIGIBLE is still `proven: false`, `liveReady: false`: live consideration needs explicit human governance approval.
 */
export function qualify(m: {
  forwardDaysTracked: number;
  investedDays: number;
  hasUpRegime: boolean;
  excessReturnVsBtcTrendCash: number;
  maxDrawdown: number;
  btcMaxDrawdown: number;
  holmLower95: number;
}): Qualification {
  // Fail closed: every threshold is a NEGATED comparison, so NaN / undefined can never pass a gate.
  if (!(m.forwardDaysTracked >= ARENA_ELIMINATION_DAYS)) return "PROVISIONAL_INSUFFICIENT_DAYS";
  if (!(m.investedDays >= ARENA_MIN_INVESTED_DAYS)) return "INSUFFICIENT_EXPOSURE_EXTEND";
  if (!(m.excessReturnVsBtcTrendCash >= ARENA_ELIMINATION_EXCESS) || !(m.maxDrawdown <= m.btcMaxDrawdown)) return "ELIMINATED_90D";
  if (!(m.forwardDaysTracked >= ARENA_PROMOTION_DAYS)) return "SURVIVED_90D_TRACKING";
  if (m.hasUpRegime !== true) return "EXTEND_NEEDS_UP_REGIME";
  return Number.isFinite(m.holmLower95) && m.holmLower95 > 0 ? "PAPER_PROMOTION_ELIGIBLE" : "FAILED_180D_PROMOTION";
}

/** Pre-flight floors: >= 50 bps per side (no sensitivity view in the arena) and the picker's 1-bar fill delay (a delay below 1 would look ahead). */
export function assertArenaFloors(costBpsPerSide: number, executionDelayBars: number, costSensitivityOnly = false): void {
  if (!Number.isFinite(costBpsPerSide) || costBpsPerSide < ARENA_MIN_COST_BPS || costSensitivityOnly) refuse(`arena-cost-below-${ARENA_MIN_COST_BPS}-bps`);
  if (!Number.isInteger(executionDelayBars) || executionDelayBars < 1) refuse("arena-execution-delay-below-1");
  if (executionDelayBars !== 1) refuse("arena-execution-delay-must-be-1");
}

/** SHADOW / informational re-run of one roster row at 90 bps per side (never enters qualification, Holm, bootstrap, overlap or any gate). */
export interface ShadowRow {
  label: typeof SHADOW_LABEL;
  informationalOnly: true;
  /** All-in cost charged per side: 90 on 1h-engine rows; 100 (90 fee + 10 slippage) on weekly BTC rows. */
  costBpsPerSide: number;
  /** Weekly BTC rows only. */
  feeBpsPerSide?: number;
  slippageBpsPerSide?: number;
  forwardReturn: number;
  excessBtcReturn: number;
  maxDrawdown: number;
  tradeCount: number;
  totalFeeFraction: number;
}

export interface ArenaRow {
  candidateId: string;
  strategyHash: string;
  regime: PaperSummary["regime"] | typeof NOT_STARTED;
  investedWeightAfter: number;
  cashWeightAfter: number;
  heldCountAfter: number;
  /** This strategy's own forward clock (UTC). Existing strategies: the paper inception; later registrations start later. */
  forwardStartUtc: string;
  forwardDaysTracked: number;
  forwardReturn: number;
  excessBtcReturn: number;
  excessEwReturn: number;
  maxDrawdown: number;
  /** Forward UTC days on which the strategy held any non-cash position. */
  investedDays: number;
  /** BTC buy-and-hold had at least one positive full 30-day window inside this strategy's forward window. */
  hasUpRegime: boolean;
  btcMultiple: number;
  btcMaxDrawdown: number;
  /** Baseline return over this strategy's own window (`crypto_btc_trend_cash`, run from the same start). */
  btcTrendCashReturn: number;
  /** Net return minus the baseline. For the baseline itself: minus the better of BTC buy-and-hold and USD cash. */
  excessReturnVsBtcTrendCash: number;
  baseline: "crypto_btc_trend_cash" | "BTC_BUY_AND_HOLD_AND_USD_CASH";
  bootstrap: {
    nDays: number;
    blockDays: number;
    resamples: number;
    meanDailyExcess: number;
    pValue: number;
    ci95: { lower: number; upper: number };
    holmFamilySize: number;
    holmRank: number;
    holmPValue: number;
    holmLower95: number;
  };
  tradeCount: number;
  rebalanceCount: number;
  stopExitCount: number;
  totalFeeFraction: number;
  qualificationStatus: Qualification | typeof NOT_STARTED;
  /** Weekly BTC strategies only: the cost actually charged per side (never below 60 = 50 fee + 10 slippage). Absent on 1h-engine rows. */
  costBpsPerSide?: number;
  feeBpsPerSide?: number;
  slippageBpsPerSide?: number;
  proven: false;
  liveReady: false;
  delistedCoverage: typeof DELISTED_COVERAGE;
  survivorshipDisclosure: true;
  /** SHADOW / informational 90 bps re-run of this row (see `SHADOW_COST_BPS`). Always emitted by `runArena`; absent only on summaries written before it existed. */
  shadow90?: ShadowRow;
}

export interface StressRow {
  candidateId: string;
  strategyHash: string;
  totalReturnNet: number;
  excessBtcReturn: number;
  netSharpe: number;
  excessBtcSharpe: number;
  maxDrawdown: number;
  meanInvestedWeight: number;
  regimeOffBarFraction: number;
  totalFeeFraction: number;
  tradeCount: number;
  rebalanceCount: number;
  stopExitCount: number;
  annual: AnnualBreakdownRow[];
}

export interface StressReference {
  label: typeof STRESS_LABEL;
  referenceOnly: true;
  window: { from: string; to: string };
  warmup: { from: string; hours: number };
  barCount: number;
  dayCount: number;
  universeSize: number;
  evalConfig: { granularity: number; costBpsPerSide: number; executionDelayBars: number; untradedEndPenaltyBps: number };
  btcBenchmarkTotalReturn: number;
  ewBenchmarkTotalReturn: number;
  btcBenchmarkMaxDrawdown: number;
  dataCoverage: V3Coverage | null;
  rows: StressRow[];
  note: string;
}

export interface ArenaSummary {
  kind: typeof ARENA_SUMMARY_KIND;
  version: typeof ARENA_VERSION;
  track: "crypto";
  mode: typeof CRYPTO_PAPER_STAMPS.mode;
  paperOnly: true;
  exploratory: true;
  proven: false;
  liveReady: false;
  zeroLiveOrders: true;
  delistedCoverage: typeof DELISTED_COVERAGE;
  survivorshipDisclosure: true;
  venue: typeof VENUE;
  dryRun: true;
  asOfBarUtc: string;
  inceptionBarUtc: string;
  forwardBarsTracked: number;
  forwardDaysTracked: number;
  universeId: "v2";
  universeSize: number;
  notionalUsd: number;
  engine: { costBpsPerSide: number; costSensitivityOnly: false; executionDelayBars: number; untradedEndPenaltyBps: number };
  btcMultiple: number;
  ewMultiple: number;
  /** Benchmarks over the global forward window: BTC buy-and-hold, USD cash (1.0x), the `crypto_btc_trend_cash` baseline, equal-weight universe. */
  benchmarks: { btcBuyAndHoldMultiple: number; usdCashMultiple: 1; btcTrendCashMultiple: number; ewMultiple: number };
  holmFamilySize: number;
  qualificationRubric: {
    version: 2;
    eliminationDays: number;
    promotionDays: number;
    minInvestedDays: number;
    eliminationExcessVsBtcTrendCash: number;
    eliminationIfDrawdownWorseThanBtc: true;
    bootstrap: { method: "circular-block"; blockDays: number; resamples: number; familyAlpha: number; holmFamilySize: number };
    humanReviewRequired: true;
    editRule: string;
    note: string;
  };
  overlapReport: OverlapReport;
  roster: ArenaRow[];
  stressReference?: StressReference;
  note: string;
}

export const ARENA_NOTE =
  "Paper / research only. Exploratory strategies replayed side-by-side on the same public Coinbase forward window; none is proven, none is live-ready, zero live orders, delisted coverage MISSING (survivorship-biased universe). Costs >= 50 bps per side, fills delayed >= 1 bar.";
export const STRESS_NOTE =
  "Reference only: what-if history on the survivorship-biased v3 pre-2024 cache. Not out-of-sample evidence (the pre-2024 back-holdout window is already spent for crypto_v2_def_seq308) and never a basis for proven or live status.";
const RUBRIC_NOTE =
  "Two-stage locked rubric. Stage 1 (90 days) only ELIMINATES: under 90 forward days PROVISIONAL_INSUFFICIENT_DAYS; from 90 days under 20 invested days INSUFFICIENT_EXPOSURE_EXTEND; more than 10% net behind crypto_btc_trend_cash (the baseline itself: BTC buy-and-hold and USD cash) or a max drawdown worse than BTC buy-and-hold is ELIMINATED_90D; otherwise SURVIVED_90D_TRACKING. Stage 2 (180 days) needs a positive 30-day BTC window (else EXTEND_NEEDS_UP_REGIME) and a Holm-adjusted lower 95% block-bootstrap bound above 0 for PAPER_PROMOTION_ELIGIBLE (else FAILED_180D_PROMOTION); that is still proven: false and liveReady: false and needs human governance approval.";

export interface ArenaInput {
  /** The v2 forward window (warm-up + inception..as-of), fetched once by the caller. */
  data: CryptoColumnar;
  features?: CryptoFeatureSet;
  asOfMs: number;
  inceptionMs: number;
  notionalUsd?: number;
  cost: CostChoice;
  engine: CryptoEvalConfig;
  /** Completed daily BTC-USD bars (anchor 230 days before the weekly clock .. last completed day). Required once any weekly BTC strategy has started. */
  weeklyBtcBars?: readonly DailyBar[];
  /** Optional read-only v3 pre-2024 grid for the reference-only stress table. */
  stress?: { data: CryptoColumnar; coverage?: V3Coverage };
}

const isoZ = (ms: number): string => new Date(ms).toISOString().replace(".000Z", "Z");

const mean = (xs: ArrayLike<number>): number => {
  let s = 0;
  for (let i = 0; i < xs.length; i += 1) s += xs[i]!;
  return xs.length ? s / xs.length : Number.NaN;
};
const sdev = (xs: ArrayLike<number>): number => {
  if (xs.length < 2) return Number.NaN;
  const m = mean(xs);
  let s = 0;
  for (let i = 0; i < xs.length; i += 1) s += (xs[i]! - m) ** 2;
  return Math.sqrt(s / (xs.length - 1));
};
const sharpeDaily = (xs: ArrayLike<number>): number => {
  const s = sdev(xs);
  return s > 0 ? mean(xs) / s : 0;
};
const compound = (rs: ArrayLike<number>): number => {
  let a = 1;
  for (let i = 0; i < rs.length; i += 1) a *= 1 + rs[i]!;
  return a - 1;
};

/** The 1h-engine roster strategies (frozen candidates). The weekly BTC strategies are resolved through `weekly-btc.ts`. */
export function resolveRoster(): ResolvedCandidate[] {
  return ARENA_ROSTER.filter(isHourlyId).map((id) => {
    const c = resolveCandidate({ candidate: id });
    if (c.universe !== "v2") refuse(`arena-roster-universe:${id}`);
    return c;
  });
}

/** Historical what-if table on the v3 pre-2024 grid (pure over `d`; reads nothing from disk). Every row is reference-only. */
export function runStressReference(d: CryptoColumnar, roster: readonly ResolvedCandidate[], engine: CryptoEvalConfig, coverage?: V3Coverage): StressReference {
  if (d.startMs !== CRYPTO_V3_PRE2024_WARMUP_START_MS || d.barCount !== CRYPTO_V3_TOTAL_BARS || d.granularity !== 3600) refuse("stress-grid");
  const fromBar = CRYPTO_V3_WARMUP_BARS;
  const toBar = d.barCount - 1;
  if (d.startMs + fromBar * HOUR_MS !== CRYPTO_V3_PRE2024_EVAL_START_MS || d.startMs + toBar * HOUR_MS !== CRYPTO_V3_PRE2024_EVAL_END_MS || toBar - fromBar + 1 !== CRYPTO_V3_EVAL_BARS) refuse("stress-window");
  const f = computeCryptoFeatures(d);
  const ann = Math.sqrt(DAYS_PER_YEAR);
  let btcTotal = 0;
  let ewTotal = 0;
  let btcDd = 0;
  let days = 0;
  const rows: StressRow[] = roster.map((c) => {
    const tr = simulateCryptoWindow(d, f, c.spec, engine, { fromBar, toBar });
    const nd = dailyCompound(CRYPTO_V3_PRE2024_EVAL_START_MS, tr.net);
    const bd = dailyCompound(CRYPTO_V3_PRE2024_EVAL_START_MS, tr.btc);
    const exB = nd.map((x, i) => x - bd[i]!);
    btcTotal = compound(tr.btc);
    ewTotal = compound(tr.ew);
    btcDd = maxDrawdownOf(bd);
    days = nd.length;
    const rf = c.spec.regimeFilter;
    const off = rf.enabled ? regimeOffSeries(f, rf) : undefined;
    let offBars = 0;
    if (off) for (let t = fromBar; t <= toBar; t += 1) offBars += off[t]!;
    const total = compound(tr.net);
    return {
      candidateId: c.candidateId,
      strategyHash: c.strategyHash,
      totalReturnNet: r6(total),
      excessBtcReturn: r6(total - btcTotal),
      netSharpe: r6(sharpeDaily(nd) * ann),
      excessBtcSharpe: r6(sharpeDaily(exB) * ann),
      maxDrawdown: r6(maxDrawdownOf(nd)),
      meanInvestedWeight: r6(mean(tr.invested)),
      regimeOffBarFraction: r6(offBars / (toBar - fromBar + 1)),
      totalFeeFraction: r6(tr.costPaid),
      tradeCount: tr.trades,
      rebalanceCount: tr.rebalances,
      stopExitCount: tr.stopExits,
      annual: annualBreakdown(CRYPTO_V3_PRE2024_EVAL_START_MS, tr.net, tr.btc, tr.ew, tr.invested),
    };
  });
  return {
    label: STRESS_LABEL,
    referenceOnly: true,
    window: { from: CRYPTO_V3_PRE2024_EVAL_START, to: CRYPTO_V3_PRE2024_EVAL_END },
    warmup: { from: CRYPTO_V3_PRE2024_WARMUP_START, hours: CRYPTO_V3_WARMUP_BARS },
    barCount: toBar - fromBar + 1,
    dayCount: days,
    universeSize: d.pairs.length,
    evalConfig: { granularity: engine.granularity, costBpsPerSide: engine.costBpsPerSide, executionDelayBars: engine.executionDelayBars, untradedEndPenaltyBps: engine.untradedEndPenaltyBps },
    btcBenchmarkTotalReturn: r6(btcTotal),
    ewBenchmarkTotalReturn: r6(ewTotal),
    btcBenchmarkMaxDrawdown: r6(btcDd),
    dataCoverage: coverage ?? null,
    rows,
    note: STRESS_NOTE,
  };
}

export function runArena(input: ArenaInput): ArenaSummary {
  const { data: d, cost, engine } = input;
  assertArenaFloors(cost.costBpsPerSide, engine.executionDelayBars, cost.costSensitivityOnly);
  if (engine.costBpsPerSide !== cost.costBpsPerSide) refuse("engine-cost-mismatch");
  const notional = assertNotionalUsd(input.notionalUsd ?? DEFAULT_NOTIONAL_USD);
  if (input.inceptionMs < PAPER_ZONE_FROM_MS) refuse("inception-before-paper-zone");
  if (!(input.asOfMs > input.inceptionMs)) refuse("as-of-not-after-inception");
  if (d.granularity * 1000 !== HOUR_MS) refuse("granularity");
  const roster = resolveRoster();
  const f = input.features ?? computeCryptoFeatures(d);
  const toBar = (input.asOfMs - d.startMs) / HOUR_MS;
  const forwardBars = (input.asOfMs - input.inceptionMs) / HOUR_MS;
  const forwardDays = r6(forwardBars / 24);
  const DAY = 86_400_000;
  const dayKey = (startMs: number, k: number): number => Math.floor((startMs + k * HOUR_MS) / DAY);
  const mult = (xs: ArrayLike<number>): number => 1 + compound(xs);
  if (weeklyBtcNeedsData(input.asOfMs, input.inceptionMs) && !input.weeklyBtcBars) refuse("arena-weekly-btc-bars-missing");
  // SHADOW / informational only: 90 bps per side regardless of the arena's own cost; used by nothing but the `shadow90` row field.
  const shadowCost = resolveCost(SHADOW_COST_BPS, false);
  const shadowEngine = resolveEngine(shadowCost, engine.executionDelayBars);
  const shadowZero = (extra: { costBpsPerSide: number; feeBpsPerSide?: number; slippageBpsPerSide?: number }): ShadowRow => ({
    label: SHADOW_LABEL,
    informationalOnly: true,
    ...extra,
    forwardReturn: 0,
    excessBtcReturn: 0,
    maxDrawdown: 0,
    tradeCount: 0,
    totalFeeFraction: 0,
  });
  const baselineCandidate = roster.find((c) => c.candidateId === ARENA_BASELINE_ID)!;
  const defaultStartMs = Date.parse(DEFAULT_PAPER_INCEPTION);
  // The baseline (crypto_btc_trend_cash) is replayed from every distinct forward start so each strategy is compared over ITS OWN window.
  const baselines = new Map<number, { ret: number; net: Float64Array; ew: Float64Array; multiple: number }>();
  const baselineFrom = (startMs: number): { ret: number; net: Float64Array; ew: Float64Array; multiple: number } => {
    const hit = baselines.get(startMs);
    if (hit) return hit;
    const run = runCryptoPaperPicker({ data: d, features: f, candidate: baselineCandidate, asOfMs: input.asOfMs, inceptionMs: startMs, notionalUsd: notional, cost, engine, dryRun: true });
    const tr = simulateCryptoWindow(d, f, baselineCandidate.spec, engine, { fromBar: (startMs - d.startMs) / HOUR_MS, toBar });
    const v = { ret: r6(run.summary.equityMultiple - 1), net: tr.net, ew: tr.ew, multiple: run.summary.equityMultiple };
    baselines.set(startMs, v);
    return v;
  };
  let btcMultiple = Number.NaN;
  let ewMultiple = Number.NaN;
  const groupBtc = new Map<number, number>();
  interface Core {
    row: Omit<ArenaRow, "bootstrap" | "qualificationStatus" | "shadow90">;
    shadow: ShadowRow;
    tests: Array<{ daily: number[]; seed: string }>;
    rec: DayRecord;
    notStarted?: true;
  }
  /** Clean placeholder for a strategy whose forward clock has not started at the as-of bar: zero everything, cash, still in the Holm family and the overlap matrix. */
  const notStartedCore = (candidateId: string, strategyHash: string, startMs: number, costStamp: Pick<ArenaRow, "costBpsPerSide" | "feeBpsPerSide" | "slippageBpsPerSide"> | undefined, shadow: ShadowRow): Core => ({
    shadow,
    row: {
      candidateId,
      strategyHash,
      regime: NOT_STARTED,
      investedWeightAfter: 0,
      cashWeightAfter: 1,
      heldCountAfter: 0,
      forwardStartUtc: isoZ(startMs),
      forwardDaysTracked: 0,
      forwardReturn: 0,
      excessBtcReturn: 0,
      excessEwReturn: 0,
      maxDrawdown: 0,
      investedDays: 0,
      hasUpRegime: false,
      btcMultiple: 1,
      btcMaxDrawdown: 0,
      btcTrendCashReturn: 0,
      excessReturnVsBtcTrendCash: 0,
      baseline: candidateId === ARENA_BASELINE_ID ? "BTC_BUY_AND_HOLD_AND_USD_CASH" : "crypto_btc_trend_cash",
      tradeCount: 0,
      rebalanceCount: 0,
      stopExitCount: 0,
      totalFeeFraction: 0,
      ...(costStamp ?? {}),
      proven: false,
      liveReady: false,
      delistedCoverage: DELISTED_COVERAGE,
      survivorshipDisclosure: SURVIVORSHIP_DISCLOSURE,
    },
    tests: [{ daily: [], seed: `${candidateId}|${isoZ(startMs)}|${isoZ(input.asOfMs)}|not-started` }],
    rec: { returns: new Map(), cash: new Map() },
    notStarted: true,
  });
  const weeklyCore = (id: WeeklyBtcId): Core => {
    const startMs = Math.max(WEEKLY_BTC_FORWARD_START_MS, input.inceptionMs);
    const costStamp = weeklyCostStamp(cost.costBpsPerSide);
    if (!(input.asOfMs > startMs)) return notStartedCore(id, WEEKLY_BTC_HASHES[id], startMs, costStamp, shadowZero(weeklyCostStamp(SHADOW_COST_BPS)));
    if (startMs % WEEKLY_DAY_MS !== 0) return refuse(`arena-weekly-btc-start-not-day-aligned:${id}`);
    if (!input.weeklyBtcBars) return refuse("arena-weekly-btc-bars-missing");
    const w = simulateWeeklyBtc({ id, bars: input.weeklyBtcBars, asOfMs: input.asOfMs, costBpsPerSide: costStamp.costBpsPerSide, forwardStartMs: startMs });
    const shadowStamp = weeklyCostStamp(SHADOW_COST_BPS);
    const sw = simulateWeeklyBtc({ id, bars: input.weeklyBtcBars, asOfMs: input.asOfMs, costBpsPerSide: shadowStamp.costBpsPerSide, forwardStartMs: startMs });
    const shadow: ShadowRow = {
      label: SHADOW_LABEL,
      informationalOnly: true,
      ...shadowStamp,
      forwardReturn: r6(sw.equityMultiple - 1),
      excessBtcReturn: r6(sw.equityMultiple - mult(sw.btcDaily)),
      maxDrawdown: r6(sw.maxDrawdown),
      tradeCount: sw.tradeCount,
      totalFeeFraction: r6(sw.totalFeeFraction),
    };
    const n = w.dailyReturns.length;
    const base = baselineFrom(startMs);
    const baseDaily = dailyCompound(startMs, base.net).slice(0, n);
    const ewDaily = dailyCompound(startMs, base.ew).slice(0, n);
    const baseMult = mult(baseDaily);
    const btcMult = mult(w.btcDaily);
    const forwardMult = w.equityMultiple;
    let hasUpRegime = false;
    for (let i = 30; i <= w.btcDaily.length && !hasUpRegime; i += 1) hasUpRegime = compound(w.btcDaily.slice(i - 30, i)) > 0;
    const rec: DayRecord = { returns: new Map(), cash: new Map() };
    w.dayKeys.forEach((key, i) => {
      rec.returns.set(key, w.dailyReturns[i]!);
      rec.cash.set(key, !w.investedDay[i]);
    });
    return {
      shadow,
      row: {
        candidateId: id,
        strategyHash: WEEKLY_BTC_HASHES[id],
        regime: w.weightAfter > 0 ? "RISK_ON" : "RISK_OFF_CASH",
        investedWeightAfter: r6(w.weightAfter),
        cashWeightAfter: r6(1 - w.weightAfter),
        heldCountAfter: w.weightAfter > 0 ? 1 : 0,
        forwardStartUtc: isoZ(startMs),
        forwardDaysTracked: r6((input.asOfMs - startMs) / WEEKLY_DAY_MS),
        forwardReturn: r6(forwardMult - 1),
        excessBtcReturn: r6(forwardMult - btcMult),
        excessEwReturn: r6(forwardMult - mult(ewDaily)),
        maxDrawdown: r6(w.maxDrawdown),
        investedDays: w.investedDay.filter(Boolean).length,
        hasUpRegime,
        btcMultiple: r6(btcMult),
        btcMaxDrawdown: r6(maxDrawdownOf(w.btcDaily)),
        btcTrendCashReturn: r6(baseMult - 1),
        excessReturnVsBtcTrendCash: r6(forwardMult - baseMult),
        baseline: "crypto_btc_trend_cash",
        tradeCount: w.tradeCount,
        rebalanceCount: w.rebalanceCount,
        stopExitCount: 0,
        totalFeeFraction: r6(w.totalFeeFraction),
        ...costStamp,
        proven: false,
        liveReady: false,
        delistedCoverage: DELISTED_COVERAGE,
        survivorshipDisclosure: SURVIVORSHIP_DISCLOSURE,
      },
      tests: [{ daily: w.dailyReturns.map((x, i) => x - baseDaily[i]!), seed: `${id}|${isoZ(startMs)}|${isoZ(input.asOfMs)}|vs-baseline` }],
      rec,
    };
  };
  const cores: Core[] = ARENA_ROSTER.map((rid) => {
    if (isWeeklyBtcId(rid)) return weeklyCore(rid);
    const candidate = roster.find((c) => c.candidateId === rid)!;
    const startMs = candidate.forwardStartUtc ? Math.max(Date.parse(candidate.forwardStartUtc), input.inceptionMs) : input.inceptionMs;
    if (!(input.asOfMs > startMs)) return notStartedCore(candidate.candidateId, candidate.strategyHash, startMs, undefined, shadowZero({ costBpsPerSide: SHADOW_COST_BPS }));
    const fromBar = (startMs - d.startMs) / HOUR_MS;
    const run = runCryptoPaperPicker({ data: d, features: f, candidate, asOfMs: input.asOfMs, inceptionMs: startMs, notionalUsd: notional, cost, engine, dryRun: true });
    const s = run.summary;
    if (groupBtc.has(startMs) && groupBtc.get(startMs) !== s.btcMultiple) refuse("arena-benchmark-mismatch");
    groupBtc.set(startMs, s.btcMultiple);
    if (startMs === input.inceptionMs) {
      if (!Number.isNaN(btcMultiple) && (btcMultiple !== s.btcMultiple || ewMultiple !== s.ewMultiple)) refuse("arena-benchmark-mismatch");
      btcMultiple = s.btcMultiple;
      ewMultiple = s.ewMultiple;
    }
    const tr = simulateCryptoWindow(d, f, candidate.spec, engine, { fromBar, toBar });
    const shadowRun = runCryptoPaperPicker({ data: d, features: f, candidate, asOfMs: input.asOfMs, inceptionMs: startMs, notionalUsd: notional, cost: shadowCost, engine: shadowEngine, dryRun: true }).summary;
    const shadowTr = simulateCryptoWindow(d, f, candidate.spec, shadowEngine, { fromBar, toBar });
    const shadow: ShadowRow = {
      label: SHADOW_LABEL,
      informationalOnly: true,
      costBpsPerSide: SHADOW_COST_BPS,
      forwardReturn: r6(shadowRun.equityMultiple - 1),
      excessBtcReturn: r6(shadowRun.equityMultiple - shadowRun.btcMultiple),
      maxDrawdown: r6(maxDrawdownOf(dailyCompound(startMs, shadowTr.net))),
      tradeCount: shadowRun.tradeCount,
      totalFeeFraction: r6(shadowTr.costPaid),
    };
    const forwardReturn = r6(s.equityMultiple - 1);
    const excessBtcReturn = r6(s.equityMultiple - s.btcMultiple);
    const stratDaily = dailyCompound(startMs, tr.net);
    const btcDaily = dailyCompound(startMs, tr.btc);
    const maxDrawdown = r6(maxDrawdownOf(stratDaily));
    const btcMaxDrawdown = r6(maxDrawdownOf(btcDaily));
    const isBaseline = candidate.candidateId === ARENA_BASELINE_ID;
    const base = baselineFrom(startMs);
    const baseDaily = dailyCompound(startMs, base.net);
    const excessReturnVsBtcTrendCash = r6(isBaseline ? s.equityMultiple - Math.max(s.btcMultiple, 1) : s.equityMultiple - base.multiple);
    const seed = `${candidate.candidateId}|${isoZ(startMs)}|${isoZ(input.asOfMs)}`;
    const tests = isBaseline
      ? [
          { daily: stratDaily.map((x, i) => x - btcDaily[i]!), seed: `${seed}|vs-btc` },
          { daily: [...stratDaily], seed: `${seed}|vs-cash` },
        ]
      : [{ daily: stratDaily.map((x, i) => x - baseDaily[i]!), seed: `${seed}|vs-baseline` }];
    const investedSet = new Set<number>();
    const rec: DayRecord = { returns: new Map(), cash: new Map() };
    tr.invested.forEach((w, k) => {
      const key = dayKey(startMs, k);
      if (w > 1e-9) investedSet.add(key);
      rec.cash.set(key, (rec.cash.get(key) ?? true) && !(w > 1e-9));
    });
    const keys = [...rec.cash.keys()].sort((a, b) => a - b);
    keys.forEach((key, i) => rec.returns.set(key, stratDaily[i]!));
    // positive full 30-day BTC window inside the forward window
    let hasUpRegime = false;
    for (let i = 30; i <= btcDaily.length && !hasUpRegime; i += 1) hasUpRegime = compound(btcDaily.slice(i - 30, i)) > 0;
    return {
      shadow,
      row: {
        candidateId: candidate.candidateId,
        strategyHash: candidate.strategyHash,
        regime: s.regime,
        investedWeightAfter: s.investedWeightAfter,
        cashWeightAfter: s.cashWeightAfter,
        heldCountAfter: s.heldCountAfter,
        forwardStartUtc: isoZ(startMs),
        forwardDaysTracked: r6((input.asOfMs - startMs) / HOUR_MS / 24),
        forwardReturn,
        excessBtcReturn,
        excessEwReturn: r6(s.equityMultiple - s.ewMultiple),
        maxDrawdown,
        investedDays: investedSet.size,
        hasUpRegime,
        btcMultiple: s.btcMultiple,
        btcMaxDrawdown,
        btcTrendCashReturn: base.ret,
        excessReturnVsBtcTrendCash,
        baseline: isBaseline ? "BTC_BUY_AND_HOLD_AND_USD_CASH" : "crypto_btc_trend_cash",
        tradeCount: s.tradeCount,
        rebalanceCount: s.rebalanceCount,
        stopExitCount: s.stopExitCount,
        totalFeeFraction: r6(tr.costPaid),
        proven: false,
        liveReady: false,
        delistedCoverage: DELISTED_COVERAGE,
        survivorshipDisclosure: SURVIVORSHIP_DISCLOSURE,
      },
      tests,
      rec,
    };
  });
  if (cores.every((c) => c.notStarted)) refuse("arena-all-strategies-not-started");
  // deterministic block bootstrap per strategy, then ONE Holm family over ALL registered strategies
  const raws = cores.map((c) => rawTest(c.tests));
  const holm = holmAdjust(raws, FAMILY_ALPHA);
  const rows: ArenaRow[] = cores.map((c, i) => {
    const raw = raws[i]!;
    const h = holm[i]!;
    const bootstrap: ArenaRow["bootstrap"] = {
      nDays: raw.nDays,
      blockDays: BOOTSTRAP_BLOCK_DAYS,
      resamples: BOOTSTRAP_RESAMPLES,
      meanDailyExcess: raw.meanDailyExcess,
      pValue: r6(raw.pValue),
      ci95: raw.ci95,
      holmFamilySize: HOLM_FAMILY_SIZE,
      holmRank: h.holmRank,
      holmPValue: h.holmPValue,
      holmLower95: h.holmLower95,
    };
    const r = c.row;
    if (c.notStarted) return { ...r, bootstrap, qualificationStatus: NOT_STARTED, shadow90: c.shadow };
    return { ...r, bootstrap, qualificationStatus: qualify({ forwardDaysTracked: r.forwardDaysTracked, investedDays: r.investedDays, hasUpRegime: r.hasUpRegime, excessReturnVsBtcTrendCash: r.excessReturnVsBtcTrendCash, maxDrawdown: r.maxDrawdown, btcMaxDrawdown: r.btcMaxDrawdown, holmLower95: h.holmLower95 }), shadow90: c.shadow };
  });
  const globalBase = baselineFrom(input.inceptionMs);
  const summary: ArenaSummary = {
    kind: ARENA_SUMMARY_KIND,
    version: ARENA_VERSION,
    track: "crypto",
    mode: CRYPTO_PAPER_STAMPS.mode,
    paperOnly: true,
    exploratory: true,
    proven: false,
    liveReady: false,
    zeroLiveOrders: true,
    delistedCoverage: DELISTED_COVERAGE,
    survivorshipDisclosure: SURVIVORSHIP_DISCLOSURE,
    venue: VENUE,
    dryRun: true,
    asOfBarUtc: isoZ(input.asOfMs),
    inceptionBarUtc: isoZ(input.inceptionMs),
    forwardBarsTracked: forwardBars,
    forwardDaysTracked: forwardDays,
    universeId: "v2",
    universeSize: d.pairs.length,
    notionalUsd: notional,
    engine: { costBpsPerSide: engine.costBpsPerSide, costSensitivityOnly: false, executionDelayBars: engine.executionDelayBars, untradedEndPenaltyBps: engine.untradedEndPenaltyBps },
    btcMultiple,
    ewMultiple,
    benchmarks: { btcBuyAndHoldMultiple: btcMultiple, usdCashMultiple: 1, btcTrendCashMultiple: r6(globalBase.multiple), ewMultiple },
    holmFamilySize: HOLM_FAMILY_SIZE,
    qualificationRubric: {
      version: 2,
      eliminationDays: ARENA_ELIMINATION_DAYS,
      promotionDays: ARENA_PROMOTION_DAYS,
      minInvestedDays: ARENA_MIN_INVESTED_DAYS,
      eliminationExcessVsBtcTrendCash: ARENA_ELIMINATION_EXCESS,
      eliminationIfDrawdownWorseThanBtc: true,
      bootstrap: { method: "circular-block", blockDays: BOOTSTRAP_BLOCK_DAYS, resamples: BOOTSTRAP_RESAMPLES, familyAlpha: FAMILY_ALPHA, holmFamilySize: HOLM_FAMILY_SIZE },
      humanReviewRequired: true,
      editRule: EDIT_RULE,
      note: RUBRIC_NOTE,
    },
    overlapReport: overlapReport([...ARENA_ROSTER], cores.map((c) => c.rec), new Set(cores.flatMap((c) => (c.notStarted ? [c.row.candidateId] : [])))),
    roster: rows,
    ...(input.stress ? { stressReference: runStressReference(input.stress.data, roster, engine, input.stress.coverage) } : {}),
    note: ARENA_NOTE,
  };
  assertArenaSummary(summary);
  return summary;
}

const PAIR_TOKEN = /\b[A-Z0-9]{2,10}[-/](?:USD|USDC|USDT|EUR|GBP|BTC|ETH)\b/u;
const FORBIDDEN_TEXT = /\b(securityId|currentSymbol|ticker|figi|cusip|isin|referenceClose|stopLevel|estQuantity)\b/iu;

/** Stamps + floors + rubric recomputation + aggregate-only (shared and crypto gates). Fails closed. */
export function assertArenaSummary(value: unknown): ArenaSummary {
  const v = value as ArenaSummary;
  if (!v || v.kind !== ARENA_SUMMARY_KIND || v.version !== ARENA_VERSION || v.track !== "crypto") return refuse("arena-summary:kind");
  for (const [k, want] of Object.entries({ ...CRYPTO_PAPER_STAMPS, dryRun: true }) as Array<[string, unknown]>) if ((v as unknown as Record<string, unknown>)[k] !== want) refuse(`arena-summary:stamp:${k}`);
  if (v.universeId !== "v2") refuse("arena-summary:universe");
  if (!(v.engine?.costBpsPerSide >= ARENA_MIN_COST_BPS) || v.engine.costSensitivityOnly !== false || !(v.engine.executionDelayBars >= 1)) refuse("arena-summary:floors");
  if (!Array.isArray(v.roster) || v.roster.map((r) => r.candidateId).join(",") !== ARENA_ROSTER.join(",")) refuse("arena-summary:roster");
  const frozen = new Map(resolveRoster().map((c) => [c.candidateId as string, c]));
  const asOfMs = Date.parse(v.asOfBarUtc);
  for (const r of v.roster) {
    const weekly = isWeeklyBtcId(r.candidateId);
    const want0 = weekly ? { hash: WEEKLY_BTC_HASHES[r.candidateId as WeeklyBtcId], start: WEEKLY_BTC_FORWARD_START_UTC } : { hash: frozen.get(r.candidateId)!.strategyHash, start: frozen.get(r.candidateId)!.forwardStartUtc };
    if (r.strategyHash !== want0.hash) refuse(`arena-summary:hash:${r.candidateId}`);
    if (weekly) {
      const fee = r.feeBpsPerSide;
      if (!(Number.isFinite(r.costBpsPerSide) && r.costBpsPerSide! >= 60 && r.slippageBpsPerSide === 10 && fee === r.costBpsPerSide! - 10 && fee! >= 50)) refuse(`arena-summary:weekly-cost:${r.candidateId}`);
    } else if (r.costBpsPerSide !== undefined || r.feeBpsPerSide !== undefined || r.slippageBpsPerSide !== undefined) refuse(`arena-summary:cost-keys:${r.candidateId}`);
    if (r.proven !== false || r.liveReady !== false || r.delistedCoverage !== "MISSING" || r.survivorshipDisclosure !== true) refuse(`arena-summary:row-stamps:${r.candidateId}`);
    if (r.qualificationStatus !== NOT_STARTED && !QUALIFICATIONS.includes(r.qualificationStatus)) refuse(`arena-summary:qualification:${r.candidateId}`);
    const own = Date.parse(r.forwardStartUtc);
    const want = want0.start ? Math.max(Date.parse(want0.start), Date.parse(v.inceptionBarUtc)) : Date.parse(v.inceptionBarUtc);
    if (!(own === want)) refuse(`arena-summary:forward-start:${r.candidateId}`);
    const bs = r.bootstrap;
    if (!bs || bs.holmFamilySize !== ARENA_ROSTER.length || !(bs.holmRank >= 1 && bs.holmRank <= ARENA_ROSTER.length)) refuse(`arena-summary:holm-family:${r.candidateId}`);
    for (const x of [bs.meanDailyExcess, bs.pValue, bs.ci95.lower, bs.ci95.upper, bs.holmPValue, bs.holmLower95, r.btcMultiple, r.btcMaxDrawdown, r.btcTrendCashReturn, r.excessReturnVsBtcTrendCash, r.forwardDaysTracked]) if (!Number.isFinite(x)) refuse(`arena-summary:nan:${r.candidateId}`);
    if (!(bs.pValue > 0 && bs.pValue <= 1 && bs.holmPValue >= bs.pValue - 1e-9 && bs.holmPValue <= 1) || !Number.isInteger(r.investedDays) || r.investedDays < 0 || typeof r.hasUpRegime !== "boolean") refuse(`arena-summary:bootstrap:${r.candidateId}`);
    const notStarted = r.qualificationStatus === NOT_STARTED;
    if (notStarted !== !(asOfMs > own) || (r.regime === NOT_STARTED) !== notStarted) refuse(`arena-summary:not-started:${r.candidateId}`);
    if (notStarted) {
      const zero = [r.forwardDaysTracked, r.investedDays, r.forwardReturn, r.maxDrawdown, r.tradeCount, r.rebalanceCount, r.stopExitCount, r.investedWeightAfter, r.heldCountAfter, r.totalFeeFraction, bs.nDays, bs.meanDailyExcess, bs.holmLower95];
      if (zero.some((x) => x !== 0) || r.cashWeightAfter !== 1 || bs.pValue !== 1 || bs.holmPValue !== 1) refuse(`arena-summary:not-started-values:${r.candidateId}`);
    } else if (qualify({ forwardDaysTracked: r.forwardDaysTracked, investedDays: r.investedDays, hasUpRegime: r.hasUpRegime, excessReturnVsBtcTrendCash: r.excessReturnVsBtcTrendCash, maxDrawdown: r.maxDrawdown, btcMaxDrawdown: r.btcMaxDrawdown, holmLower95: bs.holmLower95 }) !== r.qualificationStatus) refuse(`arena-summary:rubric:${r.candidateId}`);
    for (const k of ["investedWeightAfter", "cashWeightAfter", "forwardReturn", "excessBtcReturn", "excessEwReturn", "maxDrawdown", "totalFeeFraction"] as const) if (!Number.isFinite(r[k])) refuse(`arena-summary:number:${r.candidateId}:${k}`);
    for (const k of ["heldCountAfter", "tradeCount", "rebalanceCount", "stopExitCount"] as const) if (!(Number.isInteger(r[k]) && r[k] >= 0)) refuse(`arena-summary:count:${r.candidateId}:${k}`);
    // SHADOW / informational 90 bps view: stamps + cost rule only; it is never read by the rubric above
    if (r.shadow90 !== undefined) {
      const sh = r.shadow90;
      const wantCost: { costBpsPerSide: number; feeBpsPerSide?: number; slippageBpsPerSide?: number } = weekly ? weeklyCostStamp(SHADOW_COST_BPS) : { costBpsPerSide: SHADOW_COST_BPS };
      if (sh.label !== SHADOW_LABEL || sh.informationalOnly !== true) refuse(`arena-summary:shadow-label:${r.candidateId}`);
      if (sh.costBpsPerSide !== wantCost.costBpsPerSide || sh.feeBpsPerSide !== wantCost.feeBpsPerSide || sh.slippageBpsPerSide !== wantCost.slippageBpsPerSide) refuse(`arena-summary:shadow-cost:${r.candidateId}`);
      for (const k of ["forwardReturn", "excessBtcReturn", "maxDrawdown", "totalFeeFraction"] as const) if (!Number.isFinite(sh[k])) refuse(`arena-summary:shadow-number:${r.candidateId}:${k}`);
      if (!(Number.isInteger(sh.tradeCount) && sh.tradeCount >= 0)) refuse(`arena-summary:shadow-count:${r.candidateId}`);
    }
  }
  if (!Number.isFinite(v.btcMultiple) || !Number.isFinite(v.ewMultiple) || !Number.isFinite(v.forwardDaysTracked)) refuse("arena-summary:benchmarks");
  if (v.holmFamilySize !== ARENA_ROSTER.length || v.benchmarks?.usdCashMultiple !== 1 || !Number.isFinite(v.benchmarks.btcTrendCashMultiple) || !Number.isFinite(v.benchmarks.btcBuyAndHoldMultiple)) refuse("arena-summary:benchmarks-v2");
  const ov = v.overlapReport;
  if (!ov || ov.strategies !== ARENA_ROSTER.length || ov.matchups.length !== (ARENA_ROSTER.length * (ARENA_ROSTER.length - 1)) / 2) refuse("arena-summary:overlap");
  for (const p of ov.matchups) {
    const okFrac = p.sharedCashDayFraction === null || (p.sharedCashDayFraction >= 0 && p.sharedCashDayFraction <= 1);
    const okCorr = p.dailyReturnCorrelation === null || (p.dailyReturnCorrelation >= -1 && p.dailyReturnCorrelation <= 1);
    if (!okFrac || !okCorr || (p.dailyReturnCorrelation === null && p.note === undefined) || (p.sharedCashDayFraction !== null && p.sharedCashDayFraction >= ov.warnThreshold && !p.warning)) refuse("arena-summary:overlap-pair");
  }
  if (v.stressReference !== undefined) {
    const s = v.stressReference;
    if (s.label !== STRESS_LABEL || s.referenceOnly !== true) refuse("arena-summary:stress-label");
    if (!(s.evalConfig.costBpsPerSide >= ARENA_MIN_COST_BPS && s.evalConfig.executionDelayBars >= 1)) refuse("arena-summary:stress-floors");
    if (s.rows.map((r) => r.candidateId).join(",") !== HOURLY_ROSTER_IDS.join(",")) refuse("arena-summary:stress-roster");
  }
  assertCryptoAggregateOnly(value, "arena-summary");
  if (/"(pair|picks|referenceClose|stopLevel|estQuantity|heldOutEvaluated)"/u.test(JSON.stringify(value))) refuse("arena-summary:per-pair-key");
  if (/\bPROVEN\b/u.test(JSON.stringify(value).replace(/NOT PROVEN/gu, ""))) refuse("arena-summary:PROVEN-text");
  return v;
}

const pct = (x: number): string => `${(x * 100).toFixed(2)}%`;
const signed = (x: number): string => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(2)}%`;

const shadowCells = (sh: ShadowRow | undefined): string => (sh ? `${sh.costBpsPerSide} | ${signed(sh.forwardReturn)} | ${signed(sh.excessBtcReturn)} | ${pct(sh.maxDrawdown)} | ${sh.tradeCount} | ${pct(sh.totalFeeFraction)}` : "n/a | n/a | n/a | n/a | n/a | n/a");

/** The aggregate-only Markdown scoreboard (also appended to the Actions step summary). */
export function renderArenaScoreboard(s: ArenaSummary): string {
  const L: string[] = [];
  L.push(`# ${PAPER_HEADER}`, "", `## Crypto paper arena: forward scoreboard as of ${s.asOfBarUtc}`, "");
  L.push(
    `- Inception bar: ${s.inceptionBarUtc}; as-of bar: ${s.asOfBarUtc}; forward days tracked: ${s.forwardDaysTracked.toFixed(2)} (${s.forwardBarsTracked} hourly bars)`,
    `- Universe: ${s.universeId} (${s.universeSize} public spot pairs, names withheld); cost ${s.engine.costBpsPerSide} bps per side; fills delayed ${s.engine.executionDelayBars} bar(s); dry run (no ledger, zero live orders)`,
    `- Benchmarks over the global window (inception to as-of): BTC buy-and-hold ${s.benchmarks.btcBuyAndHoldMultiple.toFixed(4)}x; USD cash ${s.benchmarks.usdCashMultiple.toFixed(4)}x; crypto_btc_trend_cash baseline ${s.benchmarks.btcTrendCashMultiple.toFixed(4)}x; equal-weight universe ${s.benchmarks.ewMultiple.toFixed(4)}x`,
    `- Each strategy is scored from its OWN forward clock (Start column); excess is vs crypto_btc_trend_cash over that window (the baseline: vs BTC buy-and-hold and USD cash). Holm family size ${s.holmFamilySize} (all registered strategies).`,
    `- ${SHADOW_NOTE}`,
    ...(() => {
      const w = s.roster.find((r) => isWeeklyBtcId(r.candidateId));
      return w ? [`- Weekly BTC strategies (BTC and USD cash only, daily bars, Sunday decision, next-open fill): ${w.costBpsPerSide} bps per side (${w.feeBpsPerSide} fee + ${w.slippageBpsPerSide} slippage), forward clock ${w.forwardStartUtc}; ${NOT_STARTED} until the as-of bar is after that clock (reported as zeros, still in the Holm family).`] : [];
    })(),
    "",
    "| Strategy | Hash | Start (UTC) | Days | Invested days | Regime | Invested | Cash | Held | Forward return | vs BTC | vs trend-cash | vs EW | Max drawdown | BTC max drawdown | Trades | Rebalances | Stop exits | Fees | Mean daily excess | Raw p | Holm p | Holm lower 95 | Status | SHADOW90 cost (bps/side) | SHADOW90 return | SHADOW90 vs BTC | SHADOW90 max drawdown | SHADOW90 trades | SHADOW90 fees |",
    "| --- | --- | --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const r of s.roster)
    L.push(
      `| ${r.candidateId} | ${r.strategyHash.slice(0, 8)} | ${r.forwardStartUtc.slice(0, 10)} | ${r.forwardDaysTracked.toFixed(2)} | ${r.investedDays} | ${r.regime} | ${pct(r.investedWeightAfter)} | ${pct(r.cashWeightAfter)} | ${r.heldCountAfter} | ${signed(r.forwardReturn)} | ${signed(r.excessBtcReturn)} | ${signed(r.excessReturnVsBtcTrendCash)} | ${signed(r.excessEwReturn)} | ${pct(r.maxDrawdown)} | ${pct(r.btcMaxDrawdown)} | ${r.tradeCount} | ${r.rebalanceCount} | ${r.stopExitCount} | ${pct(r.totalFeeFraction)} | ${signed(r.bootstrap.meanDailyExcess)} | ${r.bootstrap.pValue.toFixed(3)} | ${r.bootstrap.holmPValue.toFixed(3)} | ${signed(r.bootstrap.holmLower95)} | ${r.qualificationStatus} | ${shadowCells(r.shadow90)} |`,
    );
  const q = s.qualificationRubric;
  L.push(
    "",
    "### Qualification rubric (locked two-stage)",
    "",
    `- Under ${q.eliminationDays} forward days every strategy is PROVISIONAL_INSUFFICIENT_DAYS, whatever its return.`,
    `- Stage 1, ${q.eliminationDays}-day ELIMINATION round (not a promotion): from ${q.eliminationDays} days with fewer than ${q.minInvestedDays} invested days the status is INSUFFICIENT_EXPOSURE_EXTEND; more than ${pct(-q.eliminationExcessVsBtcTrendCash)} net behind crypto_btc_trend_cash (the baseline itself: BTC buy-and-hold and USD cash) or a max drawdown worse than BTC buy-and-hold is ELIMINATED_90D; otherwise SURVIVED_90D_TRACKING.`,
    `- Stage 2, ${q.promotionDays}-day PAPER promotion: exposure and elimination checks first, then no positive 30-day BTC window is EXTEND_NEEDS_UP_REGIME; a Holm-adjusted lower 95% bound of the mean daily excess above 0 (circular block bootstrap, ${q.bootstrap.blockDays}-day blocks, ${q.bootstrap.resamples} resamples, family of ${q.bootstrap.holmFamilySize}) is PAPER_PROMOTION_ELIGIBLE, otherwise FAILED_180D_PROMOTION.`,
    "- PAPER_PROMOTION_ELIGIBLE is never proof: every row stays proven: false, liveReady: false and live consideration needs explicit human governance approval.",
    `- ${q.editRule}`,
    "",
    "### Regime / position overlap",
    "",
    `- All-strategies-in-cash day fraction: ${s.overlapReport.allCashDayFraction === null ? "n/a" : pct(s.overlapReport.allCashDayFraction)} (${s.overlapReport.allCashDays} of ${s.overlapReport.allCashOverlapDays} days on which every strategy has data)`,
    ...s.overlapReport.warnings.map((w) => `- WARNING: ${w}`),
    "",
    "| Strategy A | Strategy B | Overlap days | Shared cash-day fraction | Daily return correlation |",
    "| --- | --- | ---: | ---: | --- |",
    ...s.overlapReport.matchups.map((p) => `| ${p.a} | ${p.b} | ${p.overlapDays} | ${p.sharedCashDayFraction === null ? "n/a" : pct(p.sharedCashDayFraction)} | ${p.dailyReturnCorrelation === null ? `null (${p.note ?? "n/a"})` : p.dailyReturnCorrelation.toFixed(3)} |`),
  );
  if (s.stressReference) {
    const t = s.stressReference;
    L.push(
      "",
      `### Historical stress test (${t.label})`,
      "",
      `Window ${t.window.from} .. ${t.window.to} (${t.dayCount} days) on the v3 pre-2024 cache; BTC buy-and-hold ${signed(t.btcBenchmarkTotalReturn)} (max drawdown ${pct(t.btcBenchmarkMaxDrawdown)}), equal-weight ${signed(t.ewBenchmarkTotalReturn)}. ${t.note}`,
      "",
      "| Strategy | Total return | vs BTC | Net Sharpe | Excess Sharpe vs BTC | Max drawdown | Mean invested | Regime-off bars | Fees | Trades | " + t.rows[0]!.annual.map((a) => a.period).join(" | ") + " |",
      "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | " + t.rows[0]!.annual.map(() => "---:").join(" | ") + " |",
    );
    for (const r of t.rows)
      L.push(
        `| ${r.candidateId} | ${signed(r.totalReturnNet)} | ${signed(r.excessBtcReturn)} | ${r.netSharpe.toFixed(2)} | ${r.excessBtcSharpe.toFixed(2)} | ${pct(r.maxDrawdown)} | ${pct(r.meanInvestedWeight)} | ${pct(r.regimeOffBarFraction)} | ${pct(r.totalFeeFraction)} | ${r.tradeCount} | ${r.annual.map((a) => signed(a.strategyReturn)).join(" | ")} |`,
      );
  }
  L.push("", `> ${s.note}`, "");
  return `${L.join("\n")}`;
}

/** Aggregate-only gate for the Markdown scoreboard: no pair symbols, no per-security / price markers, no upgraded status. */
export function assertArenaMarkdownAggregateOnly(text: string): void {
  if (PAIR_TOKEN.test(text)) refuse("arena-markdown:pair-symbol");
  if (FORBIDDEN_TEXT.test(text)) refuse("arena-markdown:forbidden-text");
  if (/\bBBG[A-Z0-9]{9,}\b/u.test(text)) refuse("arena-markdown:figi");
  if (/\$\s?\d/u.test(text)) refuse("arena-markdown:dollar-amount");
  if (/proven: true|liveReady: true|\bLIVE_READY\b/iu.test(text)) refuse("arena-markdown:status-upgrade");
  if (/\bPROVEN\b/u.test(text.replace(/NOT PROVEN/gu, ""))) refuse("arena-markdown:PROVEN-text");
  if (!text.includes(PAPER_HEADER) || !/proven: false, liveReady: false/u.test(text)) refuse("arena-markdown:stamps");
}
