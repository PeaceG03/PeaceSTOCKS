/**
 * Fast `Float64Array` intraday evaluator (docs/AUTORESEARCH_INTRADAY_DESIGN.md).
 *
 * Execution model (no lookahead, Massive 15-minute delayed feed):
 *  - Decisions are taken at the COMPLETED close of decision bar t from features of bars <= t (plus
 *    cross-session statistics from sessions <= D-1) and fill at open(t + executionDelayBars), with
 *    executionDelayBars >= 3 (open(t + 3) = 20 minutes after bar t's close). Never at close(t).
 *  - Trailing stops and every other exit signal are evaluated ONLY on completed bar closes (never on a
 *    bar's high / low) and fill no earlier than open(t + executionDelayBars).
 *  - Flat by the close: every position is exited at the open of the final RTH bar (15:50 ET on 39-bar
 *    days, 12:50 ET on 21-bar half days). Zero overnight holds.
 *  - Untraded bars: no entry and no exit fill on NO_TRADE / HALTED / PROVIDER_MISSING. A due exit on an
 *    untraded bar is carried to the next VALID_TRADED bar of the same session; if none occurs through
 *    the close, the position is valued at its last traded close minus `untradedClosePenaltyBps` and
 *    counted in `untradedCloseExits`.
 *  - Honest drifted weights between trades: per bar, with r_k = P_k(b+1) / P_k(b) - 1 (P = open of a
 *    traded bar, else the last traded close), g = sum_k w_k r_k, V' = V (1 + g), w_k' = max(0, w_k (1 + r_k)) / (1 + g),
 *    cash' = cash / (1 + g); 1 + g <= 0 wipes the book. Interior hold bars have 0 turnover. On a trade
 *    bar the cost is costBpsPerSide on the exact sum |w_target - w_drifted| of the executed trades.
 */
import { capWeights } from "../autoresearch/evaluator";
import { normalCdf } from "../autoresearch/stats";
import { MAX_BARS, resolveEvalConfig, SESSIONS_PER_YEAR, INTRADAY_FOLDS, INTRADAY_ZONE, type IntradayEvalConfig } from "./constants";
import { assertIntradayColumnar, cell, deriveIntradayFeatures, type IntradayColumnar, type IntradayDerived } from "./columnar";
import { canonicalizeIntradaySpec, type IntradayStrategySpec } from "./spec";

export const WINSORIZE = 0.01;

export interface SessionResult {
  net: number;
  gross: number;
  ew: number;
  spy: number;
  turnover: number;
  cost: number;
  entries: number;
  exits: number;
  untradedCloseExits: number;
  investedSum: number;
  activeBars: number;
}

export interface IntradayMetrics {
  sessions: number;
  folds: number;
  foldsPositive: number;
  meanNetBpsPerDay: number;
  meanGrossBpsPerDay: number;
  sharpeNet: number;
  maxDrawdownNet: number;
  benchmarkMaxDrawdown: number;
  excessEwMeanBps: number;
  excessEwSharpe: number;
  excessEwT: number;
  excessSpyMeanBps: number | null;
  excessSpySharpe: number | null;
  /** One-sided p of mean(net - EW-500) > 0, uncorrected. */
  rawP: number;
  meanTurnoverPerSession: number;
  meanCostBpsPerSession: number;
  meanInvestedWeight: number;
  activeSessions: number;
  activeSessionFraction: number;
  totalTrades: number;
  totalExits: number;
  untradedCloseExits: number;
  untradedCloseExitRate: number;
  excessEwSkew: number;
  excessEwKurtosis: number;
  excessEwSessions: number;
  excessEwSharpePerSession: number;
  perFold: Array<{ index: number; from: string; to: string; meanNetBps: number; excessEwMeanBps: number; maxDrawdownNet: number; positive: boolean }>;
}

export interface IntradayEvaluation {
  metrics: IntradayMetrics;
  /** In-memory per-session results (never written to the ledger or artifacts). */
  sessionResults: SessionResult[];
}

function interpQuantile(sorted: Float64Array, q: number): number {
  if (sorted.length === 1) return sorted[0]!;
  const pos = q * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

/** Winsorized (1%/99%) cross-sectional z-score over `idx` (direction applied first). */
function zTransform(raw: Float64Array, idx: Int32Array, n: number, direction: number, out: Float64Array): void {
  if (!n) return;
  const vals = new Float64Array(n);
  for (let j = 0; j < n; j += 1) vals[j] = direction * raw[idx[j]!]!;
  const sorted = vals.slice().sort();
  const qlo = interpQuantile(sorted, WINSORIZE);
  const qhi = interpQuantile(sorted, 1 - WINSORIZE);
  let sum = 0;
  for (let j = 0; j < n; j += 1) {
    vals[j] = Math.min(qhi, Math.max(qlo, vals[j]!));
    sum += vals[j]!;
  }
  const mean = sum / n;
  let ss = 0;
  for (let j = 0; j < n; j += 1) ss += (vals[j]! - mean) ** 2;
  const sd = Math.sqrt(ss / n);
  for (let j = 0; j < n; j += 1) out[j] = sd === 0 ? 0 : (vals[j]! - mean) / sd;
}

/** Cross-sectional percentile rank in [0, 1] (average rank for ties; a single name gets 0.5). */
function rankTransform(raw: Float64Array, idx: Int32Array, n: number, direction: number, out: Float64Array): void {
  if (!n) return;
  const order = Array.from({ length: n }, (_, j) => j);
  order.sort((a, b) => direction * raw[idx[a]!]! - direction * raw[idx[b]!]! || a - b);
  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && raw[idx[order[j + 1]!]!] === raw[idx[order[i]!]!]) j += 1;
    const avg = (i + j) / 2;
    for (let m = i; m <= j; m += 1) out[order[m]!] = n === 1 ? 0.5 : avg / (n - 1);
    i = j + 1;
  }
}

/**
 * Target weights by slot decided at the completed close of bar t of session s. Reads ONLY features at
 * (s, t, *) (bars <= t; vol z from sessions <= D-1). Returns [slot, weight] in rank order.
 */
export function decideTargets(data: IntradayColumnar, derived: IntradayDerived, spec: IntradayStrategySpec, s: number, t: number): Array<[number, number]> {
  const N = data.slots;
  const idx = new Int32Array(N);
  const slotOf = new Int32Array(N);
  let n = 0;
  const cols = spec.signal.terms.map((term) => derived.features.get(term.feature)!);
  for (let k = 0; k < N; k += 1) {
    if (!data.slotFilled[s * N + k]) continue;
    const i = cell(N, s, t, k);
    if (!data.valid[i]) continue; // decision bar must have traded (live name at the completed close)
    let ok = true;
    for (const col of cols) if (!Number.isFinite(col[i]!)) ok = false;
    if (!ok) continue;
    idx[n] = i;
    slotOf[n] = k;
    n += 1;
  }
  if (!n) return [];
  const score = new Float64Array(n);
  const tmp = new Float64Array(n);
  for (const [j, term] of spec.signal.terms.entries()) {
    if (term.transform === "z") zTransform(cols[j]!, idx, n, term.direction, tmp);
    else rankTransform(cols[j]!, idx, n, term.direction, tmp);
    for (let m = 0; m < n; m += 1) score[m] = score[m]! + term.weight * tmp[m]!;
  }
  const order: number[] = [];
  for (let m = 0; m < n; m += 1) if (!spec.signal.requirePositiveSignal || score[m]! > 0) order.push(m);
  order.sort((a, b) => score[b]! - score[a]! || slotOf[a]! - slotOf[b]!);
  const picked = order.slice(0, spec.selection.topK);
  if (!picked.length) return [];
  const m = picked.length;
  let w: Float64Array = new Float64Array(m);
  if (spec.weighting.mode === "equal") w.fill(1 / m);
  else {
    const denom = (m * (m + 1)) / 2;
    for (let r = 0; r < m; r += 1) w[r] = (m - r) / denom;
  }
  w = capWeights(w, spec.weighting.maxSingleWeight);
  return picked.map((p, r) => [slotOf[p]!, w[r]!] as [number, number]);
}

/** Decision bars of a session: entryMin, entryMin + step, ... <= entryMax, with fill < final bar. */
export function decisionBars(spec: IntradayStrategySpec, barCount: number, delay: number): number[] {
  const out: number[] = [];
  const last = barCount - 1;
  for (let t = spec.schedule.entryMinInterval; t <= spec.schedule.entryMaxInterval; t += spec.schedule.rebalanceEveryBars) if (t + delay < last) out.push(t);
  return out;
}

/** Simulates one session (flat start, flat by close). */
export function simulateSession(data: IntradayColumnar, derived: IntradayDerived, spec: IntradayStrategySpec, s: number, cfg: IntradayEvalConfig): SessionResult {
  const N = data.slots;
  const B = data.barCount[s]!;
  const L = B - 1;
  const d = cfg.executionDelayBars;
  const bps = cfg.costBpsPerSide / 10_000;
  const pen = cfg.untradedClosePenaltyBps / 10_000;
  const lc = derived.lastClose;
  const res: SessionResult = { net: 0, gross: 0, ew: derived.ewSession[s]!, spy: data.spySession[s]!, turnover: 0, cost: 0, entries: 0, exits: 0, untradedCloseExits: 0, investedSum: 0, activeBars: 0 };
  const decisions = decisionBars(spec, B, d);
  if (!decisions.length) return res;
  const firstFill = decisions[0]! + d;
  const lastFill = decisions.at(-1)! + d;
  const hold = spec.schedule.holdBars;
  const stop = spec.exits.trailingStopPct;
  const timeExitDecision = hold === undefined ? -1 : lastFill + hold;
  const activeEnd = hold === undefined ? L : Math.min(L, timeExitDecision + d);
  const w = new Float64Array(N);
  const pendingFrom = new Int32Array(N).fill(-1); // exit due from this bar (carry while untraded)
  const peak = new Float64Array(N);
  const held = new Set<number>();
  const targetsAt = new Map<number, Array<[number, number]>>();
  const decisionSet = new Set(decisions);
  let V = 1;
  let G = 1;
  const valid = (b: number, k: number): boolean => data.valid[cell(N, s, b, k)] === 1;
  const mark = (b: number, k: number): number => (valid(b, k) ? data.open[cell(N, s, b, k)]! : lc[cell(N, s, b - 1, k)]!);
  for (let b = 0; b <= L; b += 1) {
    // 1) Executions at open(b).
    let tau = 0;
    if (b === L) {
      for (const k of [...held].sort((a, c) => a - c)) {
        if (valid(b, k)) tau += w[k]!;
        else {
          V *= 1 - w[k]! * pen;
          res.untradedCloseExits += 1;
        }
        res.exits += 1;
        w[k] = 0;
        held.delete(k);
      }
    } else {
      // Due exit orders (trailing stop, time exit, carried rebalance exit) fill first, at open(b) of the
      // first VALID_TRADED bar >= their due bar. A later or earlier rebalance never cancels them.
      const exited = new Set<number>();
      for (const k of [...held].sort((a, c) => a - c)) {
        if (pendingFrom[k]! >= 0 && b >= pendingFrom[k]! && valid(b, k)) {
          tau += w[k]!;
          w[k] = 0;
          held.delete(k);
          pendingFrom[k] = -1;
          res.exits += 1;
          exited.add(k);
        }
      }
      const targets = targetsAt.get(b);
      if (targets) {
        const want = new Map<number, number>(targets);
        for (const k of [...new Set([...held, ...want.keys()])].sort((a, c) => a - c)) {
          if (exited.has(k)) continue;
          const desired = want.get(k) ?? 0;
          if (desired === 0) {
            if (valid(b, k)) {
              tau += w[k]!;
              w[k] = 0;
              held.delete(k);
              pendingFrom[k] = -1;
              res.exits += 1;
            } else if (pendingFrom[k]! < 0) pendingFrom[k] = b; // carry to the next traded bar
          } else if (valid(b, k)) {
            tau += Math.abs(desired - w[k]!);
            if (!held.has(k)) {
              res.entries += 1;
              held.add(k);
              peak[k] = data.open[cell(N, s, b, k)]!;
            }
            w[k] = desired;
          }
          // wanted but untraded: held keeps its drifted weight; not held stays in cash (never entered)
        }
      }
    }
    if (tau > 0) {
      const c = tau * bps;
      V *= 1 - c;
      res.turnover += tau;
      res.cost += c;
    }
    if (b === L) break;
    // 2) Invested weight on active trade bars.
    if (b >= firstFill && b < activeEnd) {
      let inv = 0;
      for (const k of held) inv += w[k]!;
      res.investedSum += inv;
      res.activeBars += 1;
    }
    // 3) Hold through bar b: drift by realized bar returns (0 turnover).
    if (held.size) {
      let g = 0;
      const r = new Map<number, number>();
      for (const k of held) {
        const p0 = mark(b, k);
        const p1 = mark(b + 1, k);
        const rk = p0 > 0 && p1 > 0 ? p1 / p0 - 1 : 0;
        r.set(k, rk);
        g += w[k]! * rk;
      }
      if (1 + g <= 0) {
        V = 0;
        G = 0;
        for (const k of held) w[k] = 0;
        held.clear();
      } else {
        for (const k of held) w[k] = Math.max(0, w[k]! * (1 + r.get(k)!)) / (1 + g);
        V *= 1 + g;
        G *= 1 + g;
      }
    }
    // 4) Signals at the COMPLETED close of bar b (fills no earlier than open(b + d)).
    if (stop !== undefined) {
      for (const k of held) {
        if (pendingFrom[k]! >= 0 || !valid(b, k)) continue;
        const c = data.close[cell(N, s, b, k)]!;
        if (c > peak[k]!) peak[k] = c;
        if (c <= peak[k]! * (1 - stop)) pendingFrom[k] = b + d;
      }
    }
    if (b === timeExitDecision) for (const k of held) if (pendingFrom[k]! < 0) pendingFrom[k] = b + d;
    if (decisionSet.has(b)) targetsAt.set(b + d, decideTargets(data, derived, spec, s, b));
  }
  res.net = V - 1;
  res.gross = G - 1;
  return res;
}

export function moments(xs: readonly number[]): { mean: number; sd: number; skew: number; kurtosis: number } {
  const n = xs.length;
  if (n < 2) return { mean: n ? xs[0]! : 0, sd: 0, skew: 0, kurtosis: 3 };
  const m = xs.reduce((a, v) => a + v, 0) / n;
  let m2 = 0;
  let m3 = 0;
  let m4 = 0;
  for (const v of xs) {
    const e = v - m;
    m2 += e * e;
    m3 += e * e * e;
    m4 += e * e * e * e;
  }
  const sd = Math.sqrt(m2 / (n - 1));
  m2 /= n;
  m3 /= n;
  m4 /= n;
  return { mean: m, sd, skew: m2 > 0 ? m3 / m2 ** 1.5 : 0, kurtosis: m2 > 0 ? m4 / (m2 * m2) : 3 };
}

export function maxDrawdown(rets: readonly number[]): number {
  let v = 1;
  let peak = 1;
  let dd = 0;
  for (const r of rets) {
    v *= 1 + r;
    if (v > peak) peak = v;
    if (peak > 0) dd = Math.max(dd, 1 - v / peak);
  }
  return dd;
}

const annSharpe = (xs: readonly number[]): number => {
  const { mean, sd } = moments(xs);
  return sd > 0 ? (mean / sd) * Math.sqrt(SESSIONS_PER_YEAR) : 0;
};

/** 5 contiguous, equal walk-forward test windows over the session index range (no fitting inside). */
export function intradayFolds(sessionCount: number, folds = INTRADAY_FOLDS): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = [];
  if (sessionCount < folds) return out;
  const size = Math.floor(sessionCount / folds);
  for (let f = 0; f < folds; f += 1) out.push({ start: f * size, end: f === folds - 1 ? sessionCount - 1 : (f + 1) * size - 1 });
  return out;
}

export function evaluateIntradaySpec(
  data: IntradayColumnar,
  rawSpec: IntradayStrategySpec,
  config: Partial<IntradayEvalConfig>,
  derived: IntradayDerived = deriveIntradayFeatures(data),
): IntradayEvaluation {
  const cfg = resolveEvalConfig(config);
  assertIntradayColumnar(data);
  if (data.zone !== "dev") throw new Error(`${INTRADAY_ZONE}:evaluate-dev-only`);
  if (data.maxBars !== MAX_BARS) throw new Error("INTRADAY_CACHE_INVALID:maxBars");
  const spec = canonicalizeIntradaySpec(rawSpec);
  const results: SessionResult[] = [];
  for (let s = 0; s < data.sessionCount; s += 1) results.push(simulateSession(data, derived, spec, s, cfg));
  const net = results.map((r) => r.net);
  const ex = results.map((r) => r.net - r.ew);
  const exSpy = results.filter((r) => Number.isFinite(r.spy)).map((r) => r.net - r.spy);
  const mo = moments(ex);
  const n = ex.length;
  const t = mo.sd > 0 ? mo.mean / (mo.sd / Math.sqrt(n)) : 0;
  const folds = intradayFolds(data.sessionCount).map((f, index) => {
    const slice = results.slice(f.start, f.end + 1);
    const meanNet = slice.reduce((a, r) => a + r.net, 0) / slice.length;
    const meanEx = slice.reduce((a, r) => a + r.net - r.ew, 0) / slice.length;
    return { index, from: data.dates[f.start]!, to: data.dates[f.end]!, meanNetBps: meanNet * 1e4, excessEwMeanBps: meanEx * 1e4, maxDrawdownNet: maxDrawdown(slice.map((r) => r.net)), positive: meanEx > 0 };
  });
  const activeBars = results.reduce((a, r) => a + r.activeBars, 0);
  const activeSessions = results.filter((r) => r.entries > 0).length;
  const totalTrades = results.reduce((a, r) => a + r.entries, 0);
  const totalExits = results.reduce((a, r) => a + r.exits, 0);
  const untraded = results.reduce((a, r) => a + r.untradedCloseExits, 0);
  const metrics: IntradayMetrics = {
    sessions: n,
    folds: folds.length,
    foldsPositive: folds.filter((f) => f.positive).length,
    meanNetBpsPerDay: n ? (net.reduce((a, v) => a + v, 0) / n) * 1e4 : 0,
    meanGrossBpsPerDay: n ? (results.reduce((a, r) => a + r.gross, 0) / n) * 1e4 : 0,
    sharpeNet: annSharpe(net),
    maxDrawdownNet: maxDrawdown(net),
    benchmarkMaxDrawdown: maxDrawdown(results.map((r) => r.ew)),
    excessEwMeanBps: mo.mean * 1e4,
    excessEwSharpe: annSharpe(ex),
    excessEwT: t,
    excessSpyMeanBps: exSpy.length ? (exSpy.reduce((a, v) => a + v, 0) / exSpy.length) * 1e4 : null,
    excessSpySharpe: exSpy.length ? annSharpe(exSpy) : null,
    rawP: n >= 2 ? 1 - normalCdf(t) : 1,
    meanTurnoverPerSession: n ? results.reduce((a, r) => a + r.turnover, 0) / n : 0,
    meanCostBpsPerSession: n ? (results.reduce((a, r) => a + r.cost, 0) / n) * 1e4 : 0,
    meanInvestedWeight: activeBars ? results.reduce((a, r) => a + r.investedSum, 0) / activeBars : 0,
    activeSessions,
    activeSessionFraction: n ? activeSessions / n : 0,
    totalTrades,
    totalExits,
    untradedCloseExits: untraded,
    untradedCloseExitRate: totalExits ? untraded / totalExits : 0,
    excessEwSkew: mo.skew,
    excessEwKurtosis: mo.kurtosis,
    excessEwSessions: n,
    excessEwSharpePerSession: mo.sd > 0 ? mo.mean / mo.sd : 0,
    perFold: folds,
  };
  return { metrics, sessionResults: results };
}
