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
import { resolveCandidate, type ResolvedCandidate } from "./candidates";
import { assertNotionalUsd, DEFAULT_NOTIONAL_USD, runCryptoPaperPicker, type PaperSummary } from "./picker";
import { CRYPTO_PAPER_STAMPS, HOUR_MS, PAPER_HEADER, PAPER_ZONE_FROM_MS, refuse, type CostChoice } from "./stamps";

export const ARENA_ROSTER = ["crypto_v2_def_seq308", "crypto_btc_trend_cash", "crypto_btc_core_def_alts", "crypto_dual_mom_majors"] as const;
export type ArenaCandidateId = (typeof ARENA_ROSTER)[number];

export const ARENA_SUMMARY_KIND = "crypto-paper-arena-summary";
export const ARENA_VERSION = 1;
export const ARENA_MIN_COST_BPS = 50;
export const ARENA_MIN_FORWARD_DAYS = 90;
export const ARENA_MAX_DRAWDOWN = 0.35;
export const STRESS_LABEL = "IN_SAMPLE_OR_SPENT_REFERENCE_ONLY";

export type Qualification = "PROVISIONAL_INSUFFICIENT_DAYS" | "RUBRIC_MET_PENDING_HUMAN_REVIEW" | "RUBRIC_NOT_MET";
const QUALIFICATIONS: readonly Qualification[] = ["PROVISIONAL_INSUFFICIENT_DAYS", "RUBRIC_MET_PENDING_HUMAN_REVIEW", "RUBRIC_NOT_MET"];

/**
 * Honest forward rubric. Under 90 forward days nothing can qualify. From 90 days on a strategy only reaches "rubric met, pending human review" with a
 * positive forward return, a positive excess return over BTC buy-and-hold and a max drawdown <= 35%; that is never `proven` and never `liveReady`.
 */
export function qualify(m: { forwardDaysTracked: number; forwardReturn: number; excessBtcReturn: number; maxDrawdown: number }): Qualification {
  if (!(m.forwardDaysTracked >= ARENA_MIN_FORWARD_DAYS)) return "PROVISIONAL_INSUFFICIENT_DAYS";
  return m.forwardReturn > 0 && m.excessBtcReturn > 0 && m.maxDrawdown <= ARENA_MAX_DRAWDOWN ? "RUBRIC_MET_PENDING_HUMAN_REVIEW" : "RUBRIC_NOT_MET";
}

/** Pre-flight floors: >= 50 bps per side (no sensitivity view in the arena) and the picker's 1-bar fill delay (a delay below 1 would look ahead). */
export function assertArenaFloors(costBpsPerSide: number, executionDelayBars: number, costSensitivityOnly = false): void {
  if (!Number.isFinite(costBpsPerSide) || costBpsPerSide < ARENA_MIN_COST_BPS || costSensitivityOnly) refuse(`arena-cost-below-${ARENA_MIN_COST_BPS}-bps`);
  if (!Number.isInteger(executionDelayBars) || executionDelayBars < 1) refuse("arena-execution-delay-below-1");
  if (executionDelayBars !== 1) refuse("arena-execution-delay-must-be-1");
}

export interface ArenaRow {
  candidateId: string;
  strategyHash: string;
  regime: PaperSummary["regime"];
  investedWeightAfter: number;
  cashWeightAfter: number;
  heldCountAfter: number;
  forwardReturn: number;
  excessBtcReturn: number;
  excessEwReturn: number;
  maxDrawdown: number;
  tradeCount: number;
  rebalanceCount: number;
  stopExitCount: number;
  totalFeeFraction: number;
  qualificationStatus: Qualification;
  proven: false;
  liveReady: false;
  delistedCoverage: typeof DELISTED_COVERAGE;
  survivorshipDisclosure: true;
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
  qualificationRubric: { minForwardDays: number; minForwardReturn: number; minExcessBtcReturn: number; maxDrawdown: number; humanReviewRequired: true; note: string };
  roster: ArenaRow[];
  stressReference?: StressReference;
  note: string;
}

export const ARENA_NOTE =
  "Paper / research only. Four exploratory strategies replayed side-by-side on the same public Coinbase forward window; none is proven, none is live-ready, zero live orders, delisted coverage MISSING (survivorship-biased universe). Costs >= 50 bps per side, fills delayed >= 1 bar.";
export const STRESS_NOTE =
  "Reference only: what-if history on the survivorship-biased v3 pre-2024 cache. Not out-of-sample evidence (the pre-2024 back-holdout window is already spent for crypto_v2_def_seq308) and never a basis for proven or live status.";
const RUBRIC_NOTE =
  "Below 90 forward days every strategy stays PROVISIONAL_INSUFFICIENT_DAYS. From 90 days a strategy needs forwardReturn > 0, excessBtcReturn > 0 and maxDrawdown <= 0.35 to reach RUBRIC_MET_PENDING_HUMAN_REVIEW; that still requires human review and is never proven or live-ready.";

export interface ArenaInput {
  /** The v2 forward window (warm-up + inception..as-of), fetched once by the caller. */
  data: CryptoColumnar;
  features?: CryptoFeatureSet;
  asOfMs: number;
  inceptionMs: number;
  notionalUsd?: number;
  cost: CostChoice;
  engine: CryptoEvalConfig;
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

export function resolveRoster(): ResolvedCandidate[] {
  return ARENA_ROSTER.map((id) => {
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
  const fromBar = (input.inceptionMs - d.startMs) / HOUR_MS;
  const toBar = (input.asOfMs - d.startMs) / HOUR_MS;
  const forwardBars = (input.asOfMs - input.inceptionMs) / HOUR_MS;
  const forwardDays = r6(forwardBars / 24);
  let btcMultiple = Number.NaN;
  let ewMultiple = Number.NaN;
  const rows: ArenaRow[] = roster.map((candidate) => {
    const run = runCryptoPaperPicker({ data: d, features: f, candidate, asOfMs: input.asOfMs, inceptionMs: input.inceptionMs, notionalUsd: notional, cost, engine, dryRun: true });
    const s = run.summary;
    if (!Number.isNaN(btcMultiple) && (btcMultiple !== s.btcMultiple || ewMultiple !== s.ewMultiple)) refuse("arena-benchmark-mismatch");
    btcMultiple = s.btcMultiple;
    ewMultiple = s.ewMultiple;
    const tr = simulateCryptoWindow(d, f, candidate.spec, engine, { fromBar, toBar });
    const forwardReturn = r6(s.equityMultiple - 1);
    const excessBtcReturn = r6(s.equityMultiple - s.btcMultiple);
    const maxDrawdown = r6(maxDrawdownOf(dailyCompound(input.inceptionMs, tr.net)));
    return {
      candidateId: candidate.candidateId,
      strategyHash: candidate.strategyHash,
      regime: s.regime,
      investedWeightAfter: s.investedWeightAfter,
      cashWeightAfter: s.cashWeightAfter,
      heldCountAfter: s.heldCountAfter,
      forwardReturn,
      excessBtcReturn,
      excessEwReturn: r6(s.equityMultiple - s.ewMultiple),
      maxDrawdown,
      tradeCount: s.tradeCount,
      rebalanceCount: s.rebalanceCount,
      stopExitCount: s.stopExitCount,
      totalFeeFraction: r6(tr.costPaid),
      qualificationStatus: qualify({ forwardDaysTracked: forwardDays, forwardReturn, excessBtcReturn, maxDrawdown }),
      proven: false,
      liveReady: false,
      delistedCoverage: DELISTED_COVERAGE,
      survivorshipDisclosure: SURVIVORSHIP_DISCLOSURE,
    };
  });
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
    qualificationRubric: { minForwardDays: ARENA_MIN_FORWARD_DAYS, minForwardReturn: 0, minExcessBtcReturn: 0, maxDrawdown: ARENA_MAX_DRAWDOWN, humanReviewRequired: true, note: RUBRIC_NOTE },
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
  const frozen = resolveRoster();
  for (const [i, r] of v.roster.entries()) {
    if (r.strategyHash !== frozen[i]!.strategyHash) refuse(`arena-summary:hash:${r.candidateId}`);
    if (r.proven !== false || r.liveReady !== false || r.delistedCoverage !== "MISSING" || r.survivorshipDisclosure !== true) refuse(`arena-summary:row-stamps:${r.candidateId}`);
    if (!QUALIFICATIONS.includes(r.qualificationStatus)) refuse(`arena-summary:qualification:${r.candidateId}`);
    if (qualify({ forwardDaysTracked: v.forwardDaysTracked, forwardReturn: r.forwardReturn, excessBtcReturn: r.excessBtcReturn, maxDrawdown: r.maxDrawdown }) !== r.qualificationStatus) refuse(`arena-summary:rubric:${r.candidateId}`);
    for (const k of ["investedWeightAfter", "cashWeightAfter", "forwardReturn", "excessBtcReturn", "excessEwReturn", "maxDrawdown", "totalFeeFraction"] as const) if (!Number.isFinite(r[k])) refuse(`arena-summary:number:${r.candidateId}:${k}`);
    for (const k of ["heldCountAfter", "tradeCount", "rebalanceCount", "stopExitCount"] as const) if (!(Number.isInteger(r[k]) && r[k] >= 0)) refuse(`arena-summary:count:${r.candidateId}:${k}`);
  }
  if (!Number.isFinite(v.btcMultiple) || !Number.isFinite(v.ewMultiple) || !Number.isFinite(v.forwardDaysTracked)) refuse("arena-summary:benchmarks");
  if (v.stressReference !== undefined) {
    const s = v.stressReference;
    if (s.label !== STRESS_LABEL || s.referenceOnly !== true) refuse("arena-summary:stress-label");
    if (!(s.evalConfig.costBpsPerSide >= ARENA_MIN_COST_BPS && s.evalConfig.executionDelayBars >= 1)) refuse("arena-summary:stress-floors");
    if (s.rows.map((r) => r.candidateId).join(",") !== ARENA_ROSTER.join(",")) refuse("arena-summary:stress-roster");
  }
  assertCryptoAggregateOnly(value, "arena-summary");
  if (/"(pair|picks|referenceClose|stopLevel|estQuantity|heldOutEvaluated)"/u.test(JSON.stringify(value))) refuse("arena-summary:per-pair-key");
  if (/\bPROVEN\b/u.test(JSON.stringify(value).replace(/NOT PROVEN/gu, ""))) refuse("arena-summary:PROVEN-text");
  return v;
}

const pct = (x: number): string => `${(x * 100).toFixed(2)}%`;
const signed = (x: number): string => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(2)}%`;

/** The aggregate-only Markdown scoreboard (also appended to the Actions step summary). */
export function renderArenaScoreboard(s: ArenaSummary): string {
  const L: string[] = [];
  L.push(`# ${PAPER_HEADER}`, "", `## Crypto paper arena: forward scoreboard as of ${s.asOfBarUtc}`, "");
  L.push(
    `- Inception bar: ${s.inceptionBarUtc}; as-of bar: ${s.asOfBarUtc}; forward days tracked: ${s.forwardDaysTracked.toFixed(2)} (${s.forwardBarsTracked} hourly bars)`,
    `- Universe: ${s.universeId} (${s.universeSize} public spot pairs, names withheld); cost ${s.engine.costBpsPerSide} bps per side; fills delayed ${s.engine.executionDelayBars} bar(s); dry run (no ledger, zero live orders)`,
    `- Benchmarks over the same window: BTC buy-and-hold multiple ${s.btcMultiple.toFixed(4)}x; equal-weight universe multiple ${s.ewMultiple.toFixed(4)}x`,
    "",
    "| Strategy | Hash | Regime | Invested | Cash | Held | Forward return | vs BTC | vs EW | Max drawdown | Trades | Rebalances | Stop exits | Fees | Status |",
    "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
  );
  for (const r of s.roster)
    L.push(
      `| ${r.candidateId} | ${r.strategyHash.slice(0, 8)} | ${r.regime} | ${pct(r.investedWeightAfter)} | ${pct(r.cashWeightAfter)} | ${r.heldCountAfter} | ${signed(r.forwardReturn)} | ${signed(r.excessBtcReturn)} | ${signed(r.excessEwReturn)} | ${pct(r.maxDrawdown)} | ${r.tradeCount} | ${r.rebalanceCount} | ${r.stopExitCount} | ${pct(r.totalFeeFraction)} | ${r.qualificationStatus} |`,
    );
  L.push(
    "",
    "### Qualification rubric",
    "",
    `- Under ${s.qualificationRubric.minForwardDays} forward days every strategy is PROVISIONAL_INSUFFICIENT_DAYS, whatever its return.`,
    `- From ${s.qualificationRubric.minForwardDays} days a strategy needs forward return > 0, excess return over BTC > 0 and max drawdown <= ${pct(s.qualificationRubric.maxDrawdown)} to reach RUBRIC_MET_PENDING_HUMAN_REVIEW; otherwise RUBRIC_NOT_MET.`,
    "- Meeting the rubric is never proof: human review is required before any live consideration. Every row stays proven: false, liveReady: false.",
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
