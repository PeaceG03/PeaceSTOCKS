/**
 * ONE-SHOT sealed pre-2024 bear-market BACK-holdout of ONE frozen crypto candidate (docs/CRYPTO_PAPER_PICKER.md). PAPER / RESEARCH ONLY.
 *
 * Window: 2021-01-01T00:00:00Z .. 2024-05-31T23:00:00Z (3.42 years incl. the full 2022 bear market) after a 1464h feature warm-up that starts
 * 2020-11-01T00:00:00Z (v3-config.ts). It is strictly disjoint from the dev window (2024-06-01 .. 2026-08-26) and from the spent forward holdout
 * (2026-08-27 .. 2026-11-20). The run is refused BEFORE any fetch, cache read or simulation unless the candidate is allowlisted, the request carries
 * the exact `unsealToken` (`UNSEAL-CRYPTO-PRE2024-<first 8 hex of the strategy hash, upper case>`), cost >= 50 bps per side (35..49 only as the explicit
 * `costSensitivityOnly` view, never below 35), execution delay >= 1 bar, and `--out` is outside the repo (real path, symlinks resolved).
 *
 * The engine is the unchanged production `simulateCryptoWindow` over [first eval bar, last eval bar] with fresh USD cash at 2021-01-01T00:00:00Z:
 * no pre-eval return and nothing after 2024-05-31T23:00:00Z (which does not exist in the v3 grid) can enter the score. Late-listed pairs are NaN /
 * validMask 0 before their first Coinbase candle (never filled) and untradable until `minHistoryBars` valid bars exist.
 *
 * Output: an aggregate-only report (no pair names, prices, per-bar series or trade timestamps) stamped `oneShot`, `proven: false`, `liveReady: false`,
 * `exploratory`, delisted coverage MISSING and survivorship disclosed. Once opened for a candidate, 2021-01-01..2024-05-31 is SPENT for tuning.
 * The candidate allowlist hardcodes each frozen spec and re-verifies its hash at load (this directory may not import the paper picker, so
 * src/crypto-paper-picker/back-holdout-candidate.test.ts pins every allowlisted spec to the registered candidate).
 */
import { assertAutoresearchArtifactAggregateOnly } from "../autoresearch/ledger";
import { normalCdf } from "../autoresearch/stats";
import { DAYS_PER_YEAR, DEFAULT_COST_BPS_PER_SIDE, DELISTED_COVERAGE, MIN_COST_BPS_PER_SIDE, resolveCryptoEvalConfig, SURVIVORSHIP_DISCLOSURE, VENUE, type CryptoEvalConfig } from "./config";
import { computeCryptoFeatures } from "./features";
import { assertCryptoAggregateOnly } from "./ledger";
import { maxDrawdownOf, regimeOffSeries, simulateCryptoWindow } from "./simulator";
import { canonicalizeCryptoSpec, hashCryptoSpec, validateCryptoSpec, type CryptoStrategySpec } from "./spec";
import type { CryptoColumnar } from "./columnar-cache";
import {
  CRYPTO_V3_ANNUAL_PERIODS,
  CRYPTO_V3_EVAL_BARS,
  CRYPTO_V3_PRE2024_EVAL_END,
  CRYPTO_V3_PRE2024_EVAL_END_MS,
  CRYPTO_V3_PRE2024_EVAL_START,
  CRYPTO_V3_PRE2024_EVAL_START_MS,
  CRYPTO_V3_PRE2024_UNIVERSE,
  CRYPTO_V3_PRE2024_WARMUP_START,
  CRYPTO_V3_PRE2024_WARMUP_START_MS,
  CRYPTO_V3_TOTAL_BARS,
  CRYPTO_V3_WARMUP_BARS,
} from "./v3-config";
import { assertOutsideRepoReal, type V3Coverage } from "./v3-sync-cli";

export const CRYPTO_BACK_HOLDOUT = "CRYPTO_BACK_HOLDOUT";
export const BACK_HOLDOUT_REPORT_KIND = "crypto-back-holdout-report";
export const BACK_HOLDOUT_REPORT_VERSION = 1;
const HOUR_MS = 3_600_000;

export const refuseBack = (why: string): never => {
  throw new Error(`${CRYPTO_BACK_HOLDOUT}:${why}`);
};

export interface BackHoldoutCandidate {
  id: string;
  strategyHash: string;
  /** Exact confirmation token, `UNSEAL-CRYPTO-PRE2024-<first 8 hex of strategyHash, upper case>`. */
  unsealToken: string;
  universe: "v2";
  spec: CryptoStrategySpec;
}

export const backHoldoutUnsealTokenFor = (strategyHash: string): string => `UNSEAL-CRYPTO-PRE2024-${strategyHash.slice(0, 8).toUpperCase()}`;

/** crypto_v2_def_seq308 (run 47007048557 trialSeq 308), copied verbatim from src/crypto-paper-picker/candidates.ts (pinned by a picker-side test). */
const SEQ308_SPEC: CryptoStrategySpec = {
  version: 1,
  terms: [
    { feature: "breakout_336h", weight: 0.75 },
    { feature: "rel_btc_168h", weight: -0.5 },
    { feature: "vol_168h", weight: -0.5 },
  ],
  topK: 3,
  weighting: "equal",
  maxSingleWeight: 0.4,
  positiveScoreOnly: false,
  rebalanceEveryBars: 336,
  minRebalanceDelta: 0.2,
  rankHysteresis: 0,
  minHoldBars: 240,
  regimeFilter: {
    enabled: true,
    feature: "btc_dd_720h",
    threshold: -0.12,
    breadthThreshold: null,
    maxBtcDrawdown720h: -0.1,
    exitOnRegimeOff: true,
    regimeExitBuffer: 0.04,
    regimeCooldownBars: 48,
  },
  stop: { mode: "trailing", pct: 0.1 },
  stopCooldownBars: 72,
};

export const BACK_HOLDOUT_CANDIDATES: readonly BackHoldoutCandidate[] = [
  {
    id: "crypto_v2_def_seq308",
    strategyHash: "77b6f9203681d45d2d1c70560277ea61977e740211446d4cd6af3ebd1f7057a8",
    unsealToken: "UNSEAL-CRYPTO-PRE2024-77B6F920",
    universe: "v2",
    spec: SEQ308_SPEC,
  },
];

/** Fail closed at load: every allowlisted spec is canonical, hashes to its recorded hash and carries the exact token. */
export function assertBackHoldoutCandidates(list: readonly BackHoldoutCandidate[]): void {
  const seen = new Set<string>();
  for (const c of list) {
    if (seen.has(c.id)) refuseBack(`candidate:${c.id}:duplicate`);
    seen.add(c.id);
    const canon = canonicalizeCryptoSpec(validateCryptoSpec(JSON.parse(JSON.stringify(c.spec))));
    if (JSON.stringify(canon) !== JSON.stringify(c.spec)) refuseBack(`candidate:${c.id}:not-canonical`);
    if (hashCryptoSpec(c.spec) !== c.strategyHash) refuseBack(`candidate:${c.id}:hash-mismatch`);
    if (c.unsealToken !== backHoldoutUnsealTokenFor(c.strategyHash)) refuseBack(`candidate:${c.id}:token`);
    if (c.universe !== "v2") refuseBack(`candidate:${c.id}:universe`);
  }
}
assertBackHoldoutCandidates(BACK_HOLDOUT_CANDIDATES);

export const BACK_HOLDOUT_NOTE =
  "One-shot sealed pre-2024 bear-market back-holdout (2021-01-01..2024-05-31) of one frozen exploratory candidate. Delisted coverage is MISSING and survivorship is disclosed, so a positive result is only a hypothesis for continued paper tracking; it is not proof, it is not live-ready, and no status is upgraded. Once opened for a candidate this window is SPENT for tuning: it may never be used to select, tune or re-seed anything.";

export interface BackHoldoutRequest {
  candidate?: string;
  unsealToken?: string;
  costBps?: number;
  costSensitivityOnly?: boolean;
  executionDelayBars?: number;
  /** When given, must resolve outside the repo (real path). */
  out?: string;
  repoRoot?: string;
}

export interface BackHoldoutResolved {
  candidate: BackHoldoutCandidate;
  engine: CryptoEvalConfig;
  costSensitivityOnly: boolean;
}

/** Cost per side: default 50; refused below the 35 bps engine floor; 35..49 only with the explicit `costSensitivityOnly` flag. */
export function resolveBackCost(bps: number | undefined, costSensitivityOnly = false): { costBpsPerSide: number; costSensitivityOnly: boolean } {
  const c = bps ?? DEFAULT_COST_BPS_PER_SIDE;
  const cfg = resolveCryptoEvalConfig({ costBpsPerSide: c });
  if (cfg.costBpsPerSide < MIN_COST_BPS_PER_SIDE) refuseBack("cost-floor");
  if (cfg.costBpsPerSide < DEFAULT_COST_BPS_PER_SIDE && !costSensitivityOnly) refuseBack(`cost-below-${DEFAULT_COST_BPS_PER_SIDE}-needs-cost-sensitivity-only`);
  return { costBpsPerSide: cfg.costBpsPerSide, costSensitivityOnly: cfg.costBpsPerSide < DEFAULT_COST_BPS_PER_SIDE };
}

/** Validates the request; runs BEFORE any network access, cache read, file write or simulation. */
export function assertBackHoldoutRequest(req: BackHoldoutRequest): BackHoldoutResolved {
  const candidate = BACK_HOLDOUT_CANDIDATES.find((c) => c.id === req.candidate);
  if (!candidate) return refuseBack(`unknown-candidate:${String(req.candidate).slice(0, 40)}`);
  if (typeof req.unsealToken !== "string" || req.unsealToken === "" || req.unsealToken !== candidate.unsealToken) return refuseBack("unseal-token-mismatch");
  const cost = resolveBackCost(req.costBps, req.costSensitivityOnly === true);
  const delay = req.executionDelayBars ?? 1;
  if (!(typeof delay === "number" && Number.isInteger(delay) && delay >= 1)) return refuseBack(`execution-delay-floor:${String(delay)}`);
  const engine = resolveCryptoEvalConfig({ granularity: 3600, costBpsPerSide: cost.costBpsPerSide, executionDelayBars: delay });
  if (req.out !== undefined) assertOutsideRepoReal(req.out, req.repoRoot);
  return { candidate, engine, costSensitivityOnly: cost.costSensitivityOnly };
}

/* ------------------------------ metrics ------------------------------ */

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
export const r6 = (x: number): number => (Number.isFinite(x) ? Math.round(x * 1e6) / 1e6 : 0);

/** Compound consecutive bar returns into UTC calendar days (bar k is the hour starting at `startMs + k * 1h`). */
export function dailyCompound(startMs: number, r: ArrayLike<number>): number[] {
  const days: number[] = [];
  let day = Number.NaN;
  for (let k = 0; k < r.length; k += 1) {
    const dd = Math.floor((startMs + k * HOUR_MS) / 86_400_000);
    if (dd !== day) {
      days.push(0);
      day = dd;
    }
    days[days.length - 1] = (1 + days.at(-1)!) * (1 + r[k]!) - 1;
  }
  return days;
}

export interface AnnualBreakdownRow {
  period: string;
  from: string;
  to: string;
  barCount: number;
  dayCount: number;
  strategyReturn: number;
  btcReturn: number;
  ewReturn: number;
  strategyMaxDrawdown: number;
  btcMaxDrawdown: number;
  excessBtcSharpe: number;
  meanInvestedWeight: number;
}

/**
 * Calendar-year sub-periods of the evaluation traces. `net`, `btc`, `ew` and `invested` are the per-bar traces of the eval window, whose first
 * bar opens at `evalStartMs`. Every row is computed from its own slice only (compounded returns, daily-series drawdown / Sharpe).
 */
export function annualBreakdown(evalStartMs: number, net: ArrayLike<number>, btc: ArrayLike<number>, ew: ArrayLike<number>, invested: ArrayLike<number>): AnnualBreakdownRow[] {
  const slice = (a: ArrayLike<number>, i0: number, i1: number): number[] => Array.from({ length: i1 - i0 + 1 }, (_x, k) => a[i0 + k]!);
  const ann = Math.sqrt(DAYS_PER_YEAR);
  return CRYPTO_V3_ANNUAL_PERIODS.map((p) => {
    const i0 = (Date.parse(p.from) - evalStartMs) / HOUR_MS;
    const i1 = (Date.parse(p.to) - evalStartMs) / HOUR_MS;
    if (!(Number.isInteger(i0) && Number.isInteger(i1) && i0 >= 0 && i1 < net.length && i1 > i0)) return refuseBack(`annual-slice:${p.label}`);
    const n = slice(net, i0, i1);
    const b = slice(btc, i0, i1);
    const e = slice(ew, i0, i1);
    const inv = slice(invested, i0, i1);
    const nd = dailyCompound(Date.parse(p.from), n);
    const bd = dailyCompound(Date.parse(p.from), b);
    const ex = nd.map((x, k) => x - bd[k]!);
    return {
      period: p.label,
      from: p.from,
      to: p.to,
      barCount: n.length,
      dayCount: nd.length,
      strategyReturn: r6(compound(n)),
      btcReturn: r6(compound(b)),
      ewReturn: r6(compound(e)),
      strategyMaxDrawdown: r6(maxDrawdownOf(nd)),
      btcMaxDrawdown: r6(maxDrawdownOf(bd)),
      excessBtcSharpe: r6(sharpeDaily(ex) * ann),
      meanInvestedWeight: r6(mean(inv)),
    };
  });
}

export type BackHoldoutDecision = "EXPLORATORY_BACK_HOLDOUT_SUPPORT" | "EXPLORATORY_BACK_HOLDOUT_NO_SUPPORT";

/** Same honest bar as the forward holdout: SUPPORT only if every condition holds on the full 3.42-year window. */
export function classifyBackHoldout(m: { excessBtcSharpe: number; rawP: number; totalReturnNet: number; maxDrawdown: number }): BackHoldoutDecision {
  return m.excessBtcSharpe > 0 && m.rawP <= 0.05 && m.totalReturnNet > 0 && m.maxDrawdown <= 0.35 ? "EXPLORATORY_BACK_HOLDOUT_SUPPORT" : "EXPLORATORY_BACK_HOLDOUT_NO_SUPPORT";
}

export interface BackHoldoutReport {
  kind: typeof BACK_HOLDOUT_REPORT_KIND;
  version: typeof BACK_HOLDOUT_REPORT_VERSION;
  track: "crypto";
  venue: typeof VENUE;
  oneShot: true;
  backHoldoutWindowEvaluated: true;
  spentForTuning: true;
  exploratory: true;
  proven: false;
  liveReady: false;
  delistedCoverage: typeof DELISTED_COVERAGE;
  survivorshipDisclosure: typeof SURVIVORSHIP_DISCLOSURE;
  candidateId: string;
  strategyHash: string;
  universeId: "v2";
  universeSize: number;
  window: { from: string; to: string };
  warmup: { from: string; hours: number };
  barCount: number;
  dayCount: number;
  evalConfig: { granularity: number; costBpsPerSide: number; executionDelayBars: number; untradedEndPenaltyBps: number };
  costSensitivityOnly: boolean;
  metrics: {
    totalReturnNet: number;
    btcBenchmarkTotalReturn: number;
    ewBenchmarkTotalReturn: number;
    netSharpe: number;
    excessBtcSharpe: number;
    excessEwSharpe: number;
    maxDrawdown: number;
    btcBenchmarkMaxDrawdown: number;
    meanInvestedWeight: number;
    annualizedTurnover: number;
    totalCostFraction: number;
    rawP: number;
    tradeCount: number;
    rebalanceCount: number;
    stopExitCount: number;
    regimeOffBarFraction: number;
    untradedEndPenalty: number;
  };
  annual: AnnualBreakdownRow[];
  dataCoverage: V3Coverage;
  decision: BackHoldoutDecision;
  note: string;
}

/** Evaluate one candidate on the v3 grid (warm-up + eval). Pure over `d`: no network, no file access. */
export function evaluateBackHoldout(d: CryptoColumnar, resolved: BackHoldoutResolved, coverage: V3Coverage): BackHoldoutReport {
  const { candidate, engine, costSensitivityOnly } = resolved;
  if (d.startMs !== CRYPTO_V3_PRE2024_WARMUP_START_MS || d.barCount !== CRYPTO_V3_TOTAL_BARS || d.granularity !== 3600) refuseBack("grid");
  const fromBar = CRYPTO_V3_WARMUP_BARS;
  const toBar = d.barCount - 1;
  if (d.startMs + fromBar * HOUR_MS !== CRYPTO_V3_PRE2024_EVAL_START_MS || d.startMs + toBar * HOUR_MS !== CRYPTO_V3_PRE2024_EVAL_END_MS || toBar - fromBar + 1 !== CRYPTO_V3_EVAL_BARS) refuseBack("window");
  const f = computeCryptoFeatures(d);
  const tr = simulateCryptoWindow(d, f, candidate.spec, engine, { fromBar, toBar });
  const nd = dailyCompound(CRYPTO_V3_PRE2024_EVAL_START_MS, tr.net);
  const bd = dailyCompound(CRYPTO_V3_PRE2024_EVAL_START_MS, tr.btc);
  const ed = dailyCompound(CRYPTO_V3_PRE2024_EVAL_START_MS, tr.ew);
  const exB = nd.map((x, i) => x - bd[i]!);
  const exE = nd.map((x, i) => x - ed[i]!);
  const ann = Math.sqrt(DAYS_PER_YEAR);
  const srB = sharpeDaily(exB);
  const sdB = sdev(exB);
  const tStat = sdB > 0 ? mean(exB) / (sdB / Math.sqrt(exB.length)) : 0;
  const years = nd.length / DAYS_PER_YEAR;
  const rf = candidate.spec.regimeFilter;
  const off = rf.enabled ? regimeOffSeries(f, rf) : undefined;
  let offBars = 0;
  if (off) for (let t = fromBar; t <= toBar; t += 1) offBars += off[t]!;
  const raw = {
    excessBtcSharpe: srB * ann,
    rawP: 1 - normalCdf(tStat),
    totalReturnNet: compound(tr.net),
    maxDrawdown: maxDrawdownOf(nd),
  };
  const report: BackHoldoutReport = {
    kind: BACK_HOLDOUT_REPORT_KIND,
    version: BACK_HOLDOUT_REPORT_VERSION,
    track: "crypto",
    venue: VENUE,
    oneShot: true,
    backHoldoutWindowEvaluated: true,
    spentForTuning: true,
    exploratory: true,
    proven: false,
    liveReady: false,
    delistedCoverage: DELISTED_COVERAGE,
    survivorshipDisclosure: SURVIVORSHIP_DISCLOSURE,
    candidateId: candidate.id,
    strategyHash: candidate.strategyHash,
    universeId: candidate.universe,
    universeSize: CRYPTO_V3_PRE2024_UNIVERSE.length,
    window: { from: CRYPTO_V3_PRE2024_EVAL_START, to: CRYPTO_V3_PRE2024_EVAL_END },
    warmup: { from: CRYPTO_V3_PRE2024_WARMUP_START, hours: CRYPTO_V3_WARMUP_BARS },
    barCount: toBar - fromBar + 1,
    dayCount: nd.length,
    evalConfig: { granularity: engine.granularity, costBpsPerSide: engine.costBpsPerSide, executionDelayBars: engine.executionDelayBars, untradedEndPenaltyBps: engine.untradedEndPenaltyBps },
    costSensitivityOnly,
    metrics: {
      totalReturnNet: r6(raw.totalReturnNet),
      btcBenchmarkTotalReturn: r6(compound(tr.btc)),
      ewBenchmarkTotalReturn: r6(compound(tr.ew)),
      netSharpe: r6(sharpeDaily(nd) * ann),
      excessBtcSharpe: r6(raw.excessBtcSharpe),
      excessEwSharpe: r6(sharpeDaily(exE) * ann),
      maxDrawdown: r6(raw.maxDrawdown),
      btcBenchmarkMaxDrawdown: r6(maxDrawdownOf(bd)),
      meanInvestedWeight: r6(mean(tr.invested)),
      annualizedTurnover: r6(years > 0 ? tr.tradedNotional / years : 0),
      totalCostFraction: r6(tr.costPaid),
      rawP: r6(raw.rawP),
      tradeCount: tr.trades,
      rebalanceCount: tr.rebalances,
      stopExitCount: tr.stopExits,
      regimeOffBarFraction: r6(offBars / (toBar - fromBar + 1)),
      untradedEndPenalty: r6(tr.untradedEndPenalty),
    },
    annual: annualBreakdown(CRYPTO_V3_PRE2024_EVAL_START_MS, tr.net, tr.btc, tr.ew, tr.invested),
    dataCoverage: coverage,
    decision: classifyBackHoldout(raw),
    note: BACK_HOLDOUT_NOTE,
  };
  assertBackHoldoutReport(report);
  return report;
}

/** Stamps + floors + aggregate-only (shared and crypto gates); refuses `heldOutEvaluated` other than false and any PROVEN. */
export function assertBackHoldoutReport(value: unknown): BackHoldoutReport {
  const r = value as BackHoldoutReport;
  if (
    !r ||
    r.kind !== BACK_HOLDOUT_REPORT_KIND ||
    r.version !== BACK_HOLDOUT_REPORT_VERSION ||
    r.oneShot !== true ||
    r.backHoldoutWindowEvaluated !== true ||
    r.spentForTuning !== true ||
    r.exploratory !== true ||
    r.proven !== false ||
    r.liveReady !== false ||
    r.delistedCoverage !== "MISSING" ||
    r.survivorshipDisclosure !== true ||
    r.venue !== VENUE ||
    r.window?.from !== CRYPTO_V3_PRE2024_EVAL_START ||
    r.window?.to !== CRYPTO_V3_PRE2024_EVAL_END ||
    r.warmup?.from !== CRYPTO_V3_PRE2024_WARMUP_START ||
    !(r.warmup?.hours >= 720)
  )
    return refuseBack("report:stamps");
  if (!(r.evalConfig.costBpsPerSide >= 35 && r.evalConfig.executionDelayBars >= 1 && r.evalConfig.untradedEndPenaltyBps >= 50)) return refuseBack("report:floors");
  if ((r.evalConfig.costBpsPerSide < 50) !== r.costSensitivityOnly) return refuseBack("report:cost-sensitivity-stamp");
  const c = BACK_HOLDOUT_CANDIDATES.find((x) => x.id === r.candidateId);
  if (!c || c.strategyHash !== r.strategyHash) return refuseBack("report:candidate");
  if (r.decision !== "EXPLORATORY_BACK_HOLDOUT_SUPPORT" && r.decision !== "EXPLORATORY_BACK_HOLDOUT_NO_SUPPORT") return refuseBack("report:decision");
  if (!Array.isArray(r.annual) || r.annual.map((a) => a.period).join(",") !== CRYPTO_V3_ANNUAL_PERIODS.map((p) => p.label).join(",")) return refuseBack("report:annual");
  assertAutoresearchArtifactAggregateOnly(value);
  assertCryptoAggregateOnly(value, "back-holdout-report");
  if (/"heldOutEvaluated":(?!false)/u.test(JSON.stringify(value))) return refuseBack("report:heldOutEvaluated");
  return r;
}
