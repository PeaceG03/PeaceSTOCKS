/** Valid-day construction (skip accounting), Control A / B, day-clustered metrics and the pre-registered dev gate for eq_intraday_10m_v1. */
import { US_EQUITY_MARKET_CALENDAR } from "../us-calendar";
import { simulateDay, type Bar, type DayResult } from "./simulator";
import { FROZEN_SPEC, SPEC_ID } from "./spec";
import { blockBootstrapCi, fnv1a, mdeEx, mean, mulberry32, neweyWestDifference, neweyWestMean, sampleSd } from "./stats";

export interface TenMinDay {
  bars: Map<string, Bar>;
  /** Count of regular-session bars whose start is off the 10-minute grid anchored at 09:30. */
  offGrid: number;
}
export interface DailyData {
  /** sessionDate -> unadjusted regular close and volume. */
  rows: Map<string, { c: number; v: number }>;
  dividends: Map<string, number>;
  splits: Map<string, number>;
}

export type SkipReason = (typeof FROZEN_SPEC.universe.skipReasons)[number];

export interface DayBuild {
  days: DayResult[];
  skips: Record<SkipReason, number>;
  liquidityIneligible: number;
  /** Calendar trading sessions in [firstEligibleDate, end]. */
  denominator: number;
  skipped: number;
  firstEligibleDate: string | undefined;
  warmupSessions: number;
  tenMinSessionsWithAnyBar: number;
}

const addDays = (d: string, n: number): string => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const median = (x: number[]): number => {
  const s = [...x].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

/** Calendar trading sessions (NORMAL or HALF_DAY) in [from, to] with their kind. */
export function calendarSessions(from: string, to: string): Array<{ date: string; kind: "NORMAL" | "HALF_DAY" }> {
  const out: Array<{ date: string; kind: "NORMAL" | "HALF_DAY" }> = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const k = US_EQUITY_MARKET_CALENDAR.getSession(d).kind;
    if (k === "NORMAL" || k === "HALF_DAY") out.push({ date: d, kind: k });
  }
  return out;
}

export function buildDays(daily: DailyData, tenmin: ReadonlyMap<string, TenMinDay>, range: { from: string; to: string }): DayBuild {
  const u = FROZEN_SPEC.universe;
  const cal = calendarSessions(range.from, range.to);
  const skips: Record<SkipReason, number> = { EARLY_CLOSE: 0, MISSING_BARS: 0, TIMESTAMP_ERROR: 0, DAILY_MISSING: 0 };
  const days: DayResult[] = [];
  let liquidityIneligible = 0;
  const dailyDates = [...daily.rows.keys()].sort();
  // Warmup: sessions before the 20th stored daily session of this symbol (strictly prior sessions needed).
  const firstEligibleDate = dailyDates.length > u.trailingSessions ? dailyDates[u.trailingSessions] : undefined;
  const eligible = firstEligibleDate ? cal.filter((s) => s.date >= firstEligibleDate) : [];
  const warmup = cal.length - eligible.length;
  const index = new Map(cal.map((s, i) => [s.date, i] as const));
  let withBars = 0;
  for (const s of eligible) if ((tenmin.get(s.date)?.bars.size ?? 0) > 0) withBars += 1;
  const prevSession = (date: string): string | undefined => {
    const i = index.get(date)!;
    if (i > 0) return cal[i - 1]!.date;
    for (let d = addDays(date, -1), k = 0; k < 10; d = addDays(d, -1), k += 1) {
      const kind = US_EQUITY_MARKET_CALENDAR.getSession(d).kind;
      if (kind === "NORMAL" || kind === "HALF_DAY") return d;
    }
    return undefined;
  };
  const trailing = (date: string): string[] | undefined => {
    const out: string[] = [];
    let d: string | undefined = date;
    while (out.length < u.trailingSessions) {
      d = d ? prevSession(d) : undefined;
      if (!d) return undefined;
      out.push(d);
    }
    return out;
  };
  for (const s of eligible) {
    const date = s.date;
    if (s.kind === "HALF_DAY") {
      skips.EARLY_CLOSE += 1;
      continue;
    }
    const t = tenmin.get(date);
    if (t && t.offGrid > 0) {
      skips.TIMESTAMP_ERROR += 1;
      continue;
    }
    if (!t || !u.requiredBars.every((name) => t.bars.has(name))) {
      skips.MISSING_BARS += 1;
      continue;
    }
    const prev = prevSession(date);
    const prior = prev ? daily.rows.get(prev) : undefined;
    const window = trailing(date);
    const rows = window?.map((d) => daily.rows.get(d));
    const splitRatio = daily.splits.get(date) ?? 1;
    const exDividend = daily.dividends.get(date) ?? 0;
    if (!prior || !rows || rows.some((r) => !r) || !(prior.c / splitRatio - exDividend > 0)) {
      skips.DAILY_MISSING += 1;
      continue;
    }
    const med = median(rows.map((r) => r!.c * r!.v));
    if (!(med >= u.minTrailingMedianDollarVolume)) {
      liquidityIneligible += 1;
      continue;
    }
    days.push(simulateDay({ date, bars: t.bars, priorClose: prior.c, exDividend, splitRatio }));
  }
  const skipped = Object.values(skips).reduce((a, b) => a + b, 0);
  return { days, skips, liquidityIneligible, denominator: eligible.length, skipped, firstEligibleDate, warmupSessions: warmup, tenMinSessionsWithAnyBar: withBars };
}

/** Skip rate is strictly greater than 5% (integer arithmetic; exactly 5% is valid). */
export const skipRateExceeds = (skipped: number, denominator: number): boolean => denominator <= 0 || skipped * 20 > denominator;

export interface ControlAResult {
  draws: number;
  seed: number;
  mean: number;
  p95: number;
  pValue: number;
  mean2x: number;
  p952x: number;
}

/** Control A: `draws` deterministic draws (mulberry32 seed) of n days without replacement from all valid days. */
export function controlA(net: readonly number[], net2x: readonly number[], n: number, ms: number, draws: number = FROZEN_SPEC.controls.a.draws, seed: number = FROZEN_SPEC.controls.a.seed): ControlAResult {
  const nan: ControlAResult = { draws, seed, mean: Number.NaN, p95: Number.NaN, pValue: Number.NaN, mean2x: Number.NaN, p952x: Number.NaN };
  if (n <= 0 || n > net.length) return nan;
  const rnd = mulberry32(seed);
  const idx = net.map((_, i) => i);
  const m1 = new Float64Array(draws);
  const m2 = new Float64Array(draws);
  for (let d = 0; d < draws; d += 1) {
    let a = 0;
    let b = 0;
    for (let i = 0; i < n; i += 1) {
      const j = i + Math.floor(rnd() * (idx.length - i));
      const tmp = idx[i]!;
      idx[i] = idx[j]!;
      idx[j] = tmp;
      a += net[idx[i]!]!;
      b += net2x[idx[i]!]!;
    }
    m1[d] = a / n;
    m2[d] = b / n;
  }
  const s1 = [...m1].sort((p, q) => p - q);
  const s2 = [...m2].sort((p, q) => p - q);
  const q95 = (s: number[]): number => s[Math.ceil(0.95 * (draws - 1))]!;
  const ge = m1.reduce((c, v) => c + (v >= ms ? 1 : 0), 0);
  return { draws, seed, mean: mean([...m1]), p95: q95(s1), pValue: (ge + 1) / (draws + 1), mean2x: mean([...m2]), p952x: q95(s2) };
}

const diff = (r: readonly number[], s: readonly boolean[]): number => {
  const a = r.filter((_, i) => s[i]);
  const b = r.filter((_, i) => !s[i]);
  return a.length && b.length ? mean(a) - mean(b) : Number.NaN;
};

export type DevStatus = "INVALID" | "INSUFFICIENT" | "DEV_PASS" | "DEV_KILL";
export interface GateMetrics {
  skipped: number;
  denominator: number;
  nSig: number;
  Ms: number;
  Mall: number;
  controlAp95: number;
  D: number;
  tD: number;
  Ms2x: number;
  DFirstHalf: number;
  DSecondHalf: number;
  DRemoveTop5Overall: number;
  DRemoveTop5Signal: number;
}
export interface GateDecision {
  status: DevStatus;
  gates: { msAndBeatsAll: boolean; beatsControlA: boolean; dAndT: boolean; twoXPositive: boolean; bothHalves: boolean; removeTop5: boolean; finite: boolean };
  reasons: string[];
}

/** Pre-registered dev gate. INVALID (> 5% skipped) first, then INSUFFICIENT (< 150 signal days), then DEV_PASS only if every condition holds and is finite. */
export function decideStatus(m: GateMetrics): GateDecision {
  const g = FROZEN_SPEC.gate;
  const gates = { msAndBeatsAll: false, beatsControlA: false, dAndT: false, twoXPositive: false, bothHalves: false, removeTop5: false, finite: false };
  const reasons: string[] = [];
  if (skipRateExceeds(m.skipped, m.denominator)) return { status: "INVALID", gates, reasons: ["more than 5% of eligible calendar sessions skipped (data / early close / timestamp)"] };
  if (!(m.nSig >= g.minSignalDays)) return { status: "INSUFFICIENT", gates, reasons: [`fewer than ${g.minSignalDays} signal days`] };
  gates.finite = [m.Ms, m.Mall, m.controlAp95, m.D, m.tD, m.Ms2x, m.DFirstHalf, m.DSecondHalf, m.DRemoveTop5Overall, m.DRemoveTop5Signal].every((v) => Number.isFinite(v));
  gates.msAndBeatsAll = gates.finite && m.Ms >= g.minMs && m.Ms > m.Mall;
  gates.beatsControlA = gates.finite && m.Ms > m.controlAp95;
  gates.dAndT = gates.finite && m.D >= g.minD && m.tD >= g.minTD;
  gates.twoXPositive = gates.finite && m.Ms2x > 0;
  gates.bothHalves = gates.finite && m.DFirstHalf > 0 && m.DSecondHalf > 0;
  gates.removeTop5 = gates.finite && m.DRemoveTop5Overall > 0 && m.DRemoveTop5Signal > 0;
  if (!gates.finite) reasons.push("non-finite statistic (fail closed)");
  if (!gates.msAndBeatsAll) reasons.push("M_s below +2 bps or not above Control B");
  if (!gates.beatsControlA) reasons.push("M_s not above Control A p95");
  if (!gates.dAndT) reasons.push("D below +3 bps or one-sided NW t(D) below 2.0");
  if (!gates.twoXPositive) reasons.push("M_s at 2x costs not positive");
  if (!gates.bothHalves) reasons.push("D not positive in both halves");
  if (!gates.removeTop5) reasons.push("D not positive after removing the top-5 days");
  return { status: Object.values(gates).every(Boolean) ? "DEV_PASS" : "DEV_KILL", gates, reasons };
}

export interface SymbolMetrics {
  nValid: number;
  nSig: number;
  nOther: number;
  Ms: number;
  Ms2x: number;
  Mall: number;
  Mall2x: number;
  meanGrossSignal: number;
  meanGrossOther: number;
  D: number;
  ntD: { se: number; t: number; pOneSided: number; lag: number };
  ntMs: { se: number; t: number; lag: number };
  bootstrap: { D: { blockDays: number; resamples: number; ci95: [number, number] }; Ms: { blockDays: number; resamples: number; ci95: [number, number] } };
  controlA: ControlAResult;
  mde: { sigmaR: number; value: number; formula: string };
  halves: { first: number; second: number; nFirst: number; nSecond: number };
  removeTop5: { overall: number; signal: number };
  exitKinds: Record<string, number>;
}

export function computeMetrics(days: readonly DayResult[]): SymbolMetrics {
  const n = days.length;
  const r = days.map((d) => d.r);
  const s = days.map((d) => d.signal);
  const net = days.map((d) => d.net);
  const net2 = days.map((d) => d.net2x);
  const sigNet = net.filter((_, i) => s[i]);
  const nSig = sigNet.length;
  const Ms = mean(sigNet);
  const D = diff(r, s);
  const nw = neweyWestDifference(r, s);
  const nwMs = neweyWestMean(sigNet);
  const idx = days.map((_, i) => i);
  const bootD = blockBootstrapCi(idx, s, (yy) => diff(yy.map((i) => r[i]!), yy.map((i) => s[i]!)), `${FROZEN_SPEC.stats.blockBootstrap.seedKey}|D`);
  const bootMs = blockBootstrapCi(idx, s, (yy) => mean(yy.filter((i) => s[i]).map((i) => net[i]!)), `${FROZEN_SPEC.stats.blockBootstrap.seedKey}|Ms`);
  const h = Math.floor(n / 2);
  const dOf = (sel: number[]): number => diff(sel.map((i) => r[i]!), sel.map((i) => s[i]!));
  const first = idx.slice(0, h);
  const second = idx.slice(h);
  const byR = [...idx].sort((a, b) => r[b]! - r[a]! || a - b);
  const top5All = new Set(byR.slice(0, 5));
  const top5Sig = new Set(byR.filter((i) => s[i]).slice(0, 5));
  const exitKinds: Record<string, number> = {};
  for (const d of days) exitKinds[d.exitKind] = (exitKinds[d.exitKind] ?? 0) + 1;
  const sigma = sampleSd(r);
  return {
    nValid: n,
    nSig,
    nOther: n - nSig,
    Ms,
    Ms2x: mean(days.filter((d) => d.signal).map((d) => d.net2x)),
    Mall: mean(net),
    Mall2x: mean(net2),
    meanGrossSignal: mean(r.filter((_, i) => s[i])),
    meanGrossOther: mean(r.filter((_, i) => !s[i])),
    D,
    ntD: { se: nw.se, t: nw.t, pOneSided: nw.pOneSided, lag: nw.lag },
    ntMs: { se: nwMs.se, t: nwMs.t, lag: nwMs.lag },
    bootstrap: { D: bootD, Ms: bootMs },
    controlA: controlA(net, net2, nSig, Ms),
    mde: { sigmaR: sigma, value: mdeEx(sigma, nSig, n - nSig), formula: FROZEN_SPEC.controls.mde },
    halves: { first: dOf(first), second: dOf(second), nFirst: first.length, nSecond: second.length },
    removeTop5: { overall: dOf(idx.filter((i) => !top5All.has(i))), signal: dOf(idx.filter((i) => !top5Sig.has(i))) },
    exitKinds,
  };
}

export interface SymbolEvaluation {
  symbol: string;
  gating: boolean;
  status: DevStatus;
  decision: GateDecision;
  coverage: { firstEligibleDate: string | undefined; warmupSessions: number; denominator: number; tenMinSessionsWithAnyBar: number; skipped: number; skipRate: number; skips: Record<SkipReason, number>; liquidityIneligible: number };
  metrics: SymbolMetrics | undefined;
}

export const toGateMetrics = (build: Pick<DayBuild, "skipped" | "denominator">, m: SymbolMetrics): GateMetrics => ({
  skipped: build.skipped,
  denominator: build.denominator,
  nSig: m.nSig,
  Ms: m.Ms,
  Mall: m.Mall,
  controlAp95: m.controlA.p95,
  D: m.D,
  tD: m.ntD.t,
  Ms2x: m.Ms2x,
  DFirstHalf: m.halves.first,
  DSecondHalf: m.halves.second,
  DRemoveTop5Overall: m.removeTop5.overall,
  DRemoveTop5Signal: m.removeTop5.signal,
});

export function evaluateSymbol(symbol: string, gating: boolean, build: DayBuild): SymbolEvaluation {
  const coverage = { firstEligibleDate: build.firstEligibleDate, warmupSessions: build.warmupSessions, denominator: build.denominator, tenMinSessionsWithAnyBar: build.tenMinSessionsWithAnyBar, skipped: build.skipped, skipRate: build.denominator > 0 ? build.skipped / build.denominator : 1, skips: build.skips, liquidityIneligible: build.liquidityIneligible };
  if (skipRateExceeds(build.skipped, build.denominator) || build.days.length === 0) {
    const decision = decideStatus({ skipped: build.skipped, denominator: build.denominator, nSig: 0, Ms: Number.NaN, Mall: Number.NaN, controlAp95: Number.NaN, D: Number.NaN, tD: Number.NaN, Ms2x: Number.NaN, DFirstHalf: Number.NaN, DSecondHalf: Number.NaN, DRemoveTop5Overall: Number.NaN, DRemoveTop5Signal: Number.NaN });
    const status: DevStatus = decision.status === "INVALID" ? "INVALID" : "INSUFFICIENT";
    return { symbol, gating, status, decision: { ...decision, status }, coverage, metrics: build.days.length ? computeMetrics(build.days) : undefined };
  }
  const metrics = computeMetrics(build.days);
  const decision = decideStatus(toGateMetrics(build, metrics));
  return { symbol, gating, status: decision.status, decision, coverage, metrics };
}

export { SPEC_ID, fnv1a };
