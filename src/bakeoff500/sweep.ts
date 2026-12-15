/**
 * bakeoff500_v2 dev sweep, power (MDE) report and one-touch holdout evaluation. PAPER / RESEARCH ONLY. Every statistic is computed with the same engine
 * for the strategy and for each control, net of the same costs. Selection happens on the DEV window; the holdout is a confirmatory one-touch test of the
 * named primaries and is never run by the dev command.
 */
import { fnv1a, rawTest } from "../crypto-paper-picker/arena-stats";
import { BASKET, COSTS, PERIODS_PER_YEAR, PRIOR_TRIAL_COUNT, PROTOCOL, START_CAPITAL_USD, WINDOWS, ALL_VARIANTS, refuse, type Market, type Variant } from "./spec";
import { buildTr, buyHold, calDays, cagrOf, evaluatorFor, maxDrawdownOf, mean, randomTimingNull, sd, sharpe, simulate, type FillMode, type LaneData, type NullResult, type SimResult, type TrIndex } from "./engine";

export const gateMode = (v: Variant): FillMode => (v.market === "CRYPTO" && v.track === "B" ? "LIMIT" : "MARKET");
export const sideBps = (v: Variant, mode: FillMode): number => (v.market === "STOCKS" ? COSTS.STOCKS.marketBps : mode === "LIMIT" ? COSTS.CRYPTO.limitBps : COSTS.CRYPTO.marketBps);

/* ------------------------------- power (MDE) ------------------------------- */
/** Inverse standard normal CDF (Acklam). */
export function zOf(p: number): number {
  if (!(p > 0 && p < 1)) return Number.NaN;
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const lo = 0.02425;
  if (p < lo) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) / ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1);
  }
  if (p > 1 - lo) return -zOf(1 - p);
  const q = p - 0.5;
  const r = q * q;
  return ((((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q) / (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1);
}

/** Pre-registered expectations for Track B (trades per year, sessions held per trade). Fixed here, before any result. */
export const TRACK_B_EXPECTATION: Record<string, { tradesPerYear: number; holdSessions: number }> = {
  tom: { tradesPerYear: 12, holdSessions: 4 },
  mom5: { tradesPerYear: 45, holdSessions: 3 },
  gated: { tradesPerYear: 40, holdSessions: 3 },
  weekend: { tradesPerYear: 52, holdSessions: 3 },
  mom3: { tradesPerYear: 30, holdSessions: 3 },
};

export interface MdeRow {
  id: string;
  track: "A" | "B";
  market: Market;
  evalDays: number;
  basketDailySd: number;
  /** Track A: minimum detectable annualized mean excess return (percent) at 80% power, one-sided alpha 0.05 uncorrected and Holm-corrected for the whole family. */
  mdeAnnualPctUncorrected: number | null;
  mdeAnnualPctCorrected: number | null;
  /** Track B: expected trades in the window and the minimum detectable mean net edge per trade (bps) vs the 2x round-trip cost. */
  expectedTrades: number | null;
  mdePerTradeBps: number | null;
  roundTripCostBpsAt2x: number | null;
  insufficientPower: boolean;
}

/** Uses only dev-window prices (a volatility estimate); computed and printed BEFORE any strategy result exists. */
export function mdeReport(d: LaneData, market: Market, startIdx: number): MdeRow[] {
  const tr = buildTr(d);
  const endIdx = d.dates.length - 1;
  const P = PERIODS_PER_YEAR[market];
  const out: MdeRow[] = [];
  const familySize = ALL_VARIANTS.length + PRIOR_TRIAL_COUNT;
  const zA = PROTOCOL.power.alphaUncorrectedZ + PROTOCOL.power.power80Z;
  const zC = zOf(1 - 0.05 / familySize) + PROTOCOL.power.power80Z;
  for (const v of ALL_VARIANTS.filter((x) => x.market === market)) {
    const bh = buyHold(d, tr, v.universe, 1, 0, startIdx, endIdx);
    const sdD = sd(bh.rets);
    const n = bh.rets.length;
    const years = n / P;
    if (v.track === "A") {
      out.push({ id: v.id, track: "A", market, evalDays: n, basketDailySd: sdD, mdeAnnualPctUncorrected: (zA * (sdD / Math.sqrt(n)) * P) * 100, mdeAnnualPctCorrected: (zC * (sdD / Math.sqrt(n)) * P) * 100, expectedTrades: null, mdePerTradeBps: null, roundTripCostBpsAt2x: null, insufficientPower: false });
    } else {
      const ex = TRACK_B_EXPECTATION[v.kind] ?? refuse("no-track-b-expectation:" + v.kind);
      const N = Math.max(1, Math.round(ex.tradesPerYear * years));
      const sdTrade = sdD * Math.sqrt(ex.holdSessions);
      const mdeBps = ((zA * sdTrade) / Math.sqrt(N)) * 1e4;
      const rt = 2 * 2 * sideBps(v, gateMode(v));
      out.push({ id: v.id, track: "B", market, evalDays: n, basketDailySd: sdD, mdeAnnualPctUncorrected: null, mdeAnnualPctCorrected: null, expectedTrades: N, mdePerTradeBps: mdeBps, roundTripCostBpsAt2x: rt, insufficientPower: mdeBps > rt });
    }
  }
  return out;
}

/* ------------------------------- per-variant evaluation ------------------------------- */
export interface CostLeg {
  mult: number;
  sideBps: number;
  mode: FillMode;
  finalNetUsd: number;
  afterTaxFinalUsd: number;
  cagr: number;
  sharpe: number;
  maxDrawdown: number;
  meanExposure: number;
  fills: number;
  fees: number;
  feeDragFlag: boolean;
  monthlyUsdMean: number;
  bh: { finalNetUsd: number; sharpe: number; maxDrawdown: number; cagr: number };
  bhExposureMatched: { finalNetUsd: number; sharpe: number; maxDrawdown: number; x: number };
  randomTiming: NullResult;
  meanDailyExcessVsMatchedBh: number;
  rawBootstrapP: number;
  gate: { sharpeVsBh: boolean; drawdownVsBh: boolean; beatsRandomP90: boolean; excessPositive: boolean; bootstrapP05: boolean; sufficientPower: boolean; pass: boolean };
}
export interface VariantResult {
  id: string;
  track: "A" | "B";
  market: Market;
  hash: string;
  window: { from: string; to: string; days: number };
  legs: CostLeg[];
  /** Crypto Track A only: the same strategy under the cheaper limit-order model (informational, not the gate). */
  limitInfo?: { sideBps: number; finalNetUsd: number; sharpe: number; fills: number } | null;
  stats: { trades: number; tradesPerYear: number };
  gatePass: boolean;
  rawP1x: number;
  haltDrawdownLevel: number;
  insufficientPower: boolean;
}

export function evalVariant(v: Variant, d: LaneData, tr: TrIndex, startIdx: number, endIdx: number, hash: string, insufficient: boolean, opts: { resamples?: number; nullShifts?: number } = {}): VariantResult {
  const ev = evaluatorFor(v);
  const P = PERIODS_PER_YEAR[v.market];
  const mode = gateMode(v);
  const legs: CostLeg[] = [];
  const days = calDays(d.dates[startIdx]!, d.dates[endIdx]!);
  const margin = PROTOCOL.devGate.sharpeMargin[v.market];
  for (const mult of COSTS.stressMultipliers) {
    const bps = sideBps(v, mode) * mult;
    const sim = simulate(d, tr, ev, { costBps: bps, mode, startIdx, endIdx });
    const bh = buyHold(d, tr, v.universe, 1, bps, startIdx, endIdx);
    const meanExp = mean(sim.exposure);
    const bhx = buyHold(d, tr, v.universe, Math.min(1, Math.max(0, meanExp)), bps, startIdx, endIdx);
    const excess = sim.rets.map((r, k) => r - bhx.rets[k]!);
    const sh = sharpe(sim.rets, P);
    const nul = randomTimingNull(d, tr, sim.path, bps, startIdx, P, sh, fnv1a(v.id + "|null|" + mult), opts.nullShifts ?? PROTOCOL.controls.nullShifts);
    const rt = rawTest([{ daily: excess, seed: v.id + "|boot|" + mult }], opts.resamples ?? PROTOCOL.significance.resamples, PROTOCOL.significance.blockDays);
    const bhSh = sharpe(bh.rets, P);
    const months = Math.max(1, days / 30.4375);
    const gains = sim.finalNetUsd - START_CAPITAL_USD;
    const grossGains = sim.realizedNet + sim.fees; // realized net of fees plus fees paid = gross realized before costs
    const feeDrag = sim.fills >= 10 && grossGains > 0 && sim.fees > 0.5 * grossGains;
    const sharpeOk = sh >= bhSh + margin;
    const ddOk = sim.maxDrawdown < bh.maxDrawdown;
    const nullOk = sh > nul.sharpeP90;
    const exOk = mean(excess) > 0;
    const pOk = rt.pValue < PROTOCOL.significance.alpha;
    legs.push({
      mult, sideBps: bps, mode, finalNetUsd: sim.finalNetUsd, afterTaxFinalUsd: sim.finalNetUsd - PROTOCOL.tax.assumedOrdinaryRate * Math.max(0, gains), cagr: cagrOf(sim.finalNetUsd / START_CAPITAL_USD, days), sharpe: sh, maxDrawdown: sim.maxDrawdown, meanExposure: meanExp, fills: sim.fills, fees: sim.fees, feeDragFlag: feeDrag, monthlyUsdMean: gains / months,
      bh: { finalNetUsd: bh.finalNetUsd, sharpe: bhSh, maxDrawdown: bh.maxDrawdown, cagr: cagrOf(bh.finalNetUsd / START_CAPITAL_USD, days) },
      bhExposureMatched: { finalNetUsd: bhx.finalNetUsd, sharpe: sharpe(bhx.rets, P), maxDrawdown: bhx.maxDrawdown, x: Math.min(1, Math.max(0, meanExp)) },
      randomTiming: nul, meanDailyExcessVsMatchedBh: mean(excess), rawBootstrapP: rt.pValue,
      gate: { sharpeVsBh: sharpeOk, drawdownVsBh: ddOk, beatsRandomP90: nullOk, excessPositive: exOk, bootstrapP05: false, sufficientPower: !insufficient, pass: false },
    });
  }
  const leg1 = legs.find((l) => l.mult === 1)!;
  const leg2 = legs.find((l) => l.mult === 2)!;
  leg2.gate.bootstrapP05 = leg1.rawBootstrapP < PROTOCOL.significance.alpha;
  leg2.gate.pass = leg2.gate.sharpeVsBh && leg2.gate.drawdownVsBh && leg2.gate.beatsRandomP90 && leg2.gate.excessPositive && leg2.gate.bootstrapP05 && leg2.gate.sufficientPower;
  const raw = (x: number): number => Math.min(0.4, Math.max(0.1, Math.ceil(x * 100 - 1e-9) / 100));
  const sim2 = simulate(d, tr, ev, { costBps: leg2.sideBps, mode, startIdx, endIdx });
  let limitInfo: VariantResult["limitInfo"] = null;
  if (v.market === "CRYPTO" && v.track === "A") {
    const lb = sideBps(v, "LIMIT") * 1;
    const ls = simulate(d, tr, ev, { costBps: lb, mode: "LIMIT", startIdx, endIdx });
    limitInfo = { sideBps: lb, finalNetUsd: ls.finalNetUsd, sharpe: sharpe(ls.rets, P), fills: ls.fills };
  }
  const years = (endIdx - startIdx + 1) / P;
  return { id: v.id, track: v.track, market: v.market, hash, window: { from: d.dates[startIdx]!, to: d.dates[endIdx]!, days: endIdx - startIdx + 1 }, legs, limitInfo, stats: { trades: sim2.fills, tradesPerYear: sim2.fills / years }, gatePass: leg2.gate.pass, rawP1x: leg1.rawBootstrapP, haltDrawdownLevel: raw(1.25 * leg2.maxDrawdown), insufficientPower: insufficient };
}

export interface FamilyRow {
  id: string;
  rawP1x: number;
  holmP: number;
  holmSignificant: boolean;
}
export interface Summary {
  market: Market;
  dataWindow: { from: string; to: string };
  evalFrom: string;
  results: VariantResult[];
  primaries: Record<"A" | "B", string | null>;
  survivors: string[];
}

/** Holm step-down over every NEW variant (all markets, both tracks) plus every earlier trial as a p = 1 placeholder (they sort last and never lower a new variant's adjusted p, they only raise m). */
export function holmFamily(all: ReadonlyArray<{ id: string; rawP1x: number }>, priorCount: number = PRIOR_TRIAL_COUNT, alpha = 0.05): FamilyRow[] {
  const m = all.length + priorCount;
  const order = all.map((r, i) => ({ r, i })).sort((a, b) => a.r.rawP1x - b.r.rawP1x || a.i - b.i);
  let running = 0;
  const out: FamilyRow[] = new Array(all.length);
  order.forEach(({ r, i }, k) => {
    const rank = k + 1;
    running = Math.max(running, Math.min(1, (m - rank + 1) * r.rawP1x));
    out[i] = { id: r.id, rawP1x: r.rawP1x, holmP: running, holmSignificant: running < alpha };
  });
  return out;
}

export function runSweep(market: Market, d: LaneData, hashes: Record<string, string>, mde: MdeRow[], opts: { resamples?: number; nullShifts?: number } = {}): Summary {
  const tr = buildTr(d);
  const startIdx = WINDOWS[market].evalStartSessions;
  const endIdx = d.dates.length - 1;
  if (startIdx >= endIdx) refuse("dev-window-too-short");
  const results: VariantResult[] = [];
  for (const v of ALL_VARIANTS.filter((x) => x.market === market)) {
    const insuff = mde.find((m) => m.id === v.id)?.insufficientPower ?? false;
    results.push(evalVariant(v, d, tr, startIdx, endIdx, hashes[v.id] ?? refuse("no-hash:" + v.id), insuff, opts));
  }
  const primaries: Summary["primaries"] = { A: null, B: null };
  for (const t of ["A", "B"] as const) {
    const pass = results.filter((r) => r.track === t && r.gatePass).sort((a, b) => a.rawP1x - b.rawP1x || (a.id < b.id ? -1 : 1));
    primaries[t] = pass[0]?.id ?? null;
  }
  return { market, dataWindow: { from: d.dates[0]!, to: d.dates[d.dates.length - 1]! }, evalFrom: d.dates[startIdx]!, results, primaries, survivors: results.filter((r) => r.gatePass).map((r) => r.id) };
}

export { BASKET, maxDrawdownOf };
export type { SimResult };
