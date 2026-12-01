/**
 * Fast columnar evaluator for a `StrategySpec` over the development folds.
 *
 * Exactly reproduces the streaming research harness (`research-idea-scores` + `research-round2` +
 * `research-round3` + `simulateList` + `seriesMetrics`) for the official ideas expressed as specs:
 * same winsorized z-scores, same floating-point operation order, same hysteresis, same weights,
 * same per-fold turnover/cost accounting. Parity is asserted `< 1e-12` in evaluator-parity.test.ts.
 *
 * Point-in-time rules (pinned; see docs/AUTORESEARCH_DESIGN.md):
 *  - Session D's weights use only row features of session D (bars <= D) and, for vol targeting, sleeve
 *    returns whose exit is already known at D (`exitDate > sessionDate && exitDate <= D`).
 *  - Settlement lag: the return of session t-1 runs open(t) -> open(t+1), so it is NOT known when
 *    session t is DECIDED. Decisions (membership, target weights, vol-target scale) therefore never
 *    read it. On a non-rebalance session (`t % cadence !== 0`) there is no decision and no trade; the
 *    portfolio simply holds what it owns, which has DRIFTED by realized returns (accounting, not a
 *    decision input): after session t, with r = realized return (missing/NaN = 0, r < -1 floored at -1),
 *    V = 1 + sum_j w_j r_j (cash earns 0) and w_i' = max(0, w_i (1 + r_i)) / V (cash c' = c / V,
 *    sum w' <= 1; V <= 0 wipes the portfolio to 0). Non-rebalance turnover and cost are 0.
 *  - On a rebalance session of a multi-day cadence, turnover = sum_i |w_target_i - w_drifted_i|
 *    (no free daily rebalancing). `rebalanceCadence === 1` keeps the existing daily-harness convention
 *    sum_i |w_t - w_{t-1}| (previous target, drift within a session ignored), which is what makes
 *    parity with the streaming evaluator exact.
 *  - Missing / non-finite features exclude the name from eligibility and ranking. A missing outcome
 *    contributes 0 to gross (like 0% cash) with NO renormalization of the survivors.
 *  - Costs: turnover_t = sum_i |w_{i,t} - w_{i,t-1}| (each fold's first session buys everything,
 *    its last also sells everything), cost_t = turnover_t * costBpsPerSide / 10^4, net = gross - cost.
 */
import type { DailyResult } from "../research-costs";
import { foldPositive } from "../research-variants";
import { walkForwardFolds, type Fold, type FoldConfig } from "../research-folds";
import { isCompletedPortfolioReturn, volTargetScale } from "../research-round2";
import { seriesMetrics, type SeriesMetrics } from "../research-stats";
import type { ColumnarDevData } from "./columnar";
import { assertEngineCost, TRADING_DAYS_PER_YEAR, VOL_FLOOR_ANNUALIZED, zoneDateGuard } from "./constants";
import { canonicalizeSpec, VOL_FEATURE, type SignalTerm, type StrategySpec } from "./spec";

export const WINSORIZE = 0.01;
export const DEFAULT_FOLDS: FoldConfig = { trainSessions: 63, testSessions: 63, embargoSessions: 2, mode: "rolling" };

/** Same linear-interpolated quantile as research-idea-scores `quantile` (same op order). */
function interpQuantile(sorted: Float64Array, q: number): number {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

/**
 * Vol eligibility quantile: `v[lo] * (1 - f) + v[hi] * f`. At q = 0.5 this equals the Round 3
 * median bit-for-bit (odd N: the middle element; even N: 0.5a + 0.5b == (a + b) / 2 in IEEE-754).
 */
export function volQuantile(sorted: Float64Array, q: number): number {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const frac = pos - lo;
  if (frac === 0) return sorted[lo]!;
  return sorted[lo]! * (1 - frac) + sorted[lo + 1]! * frac;
}

/** Per-row transformed column (NaN when the raw feature is missing), cached across trials. */
export class TransformCache {
  private readonly cache = new Map<string, Float64Array>();
  constructor(readonly data: ColumnarDevData) {}

  column(term: Pick<SignalTerm, "feature" | "direction" | "transform">): Float64Array {
    const key = `${term.feature}|${term.direction}|${term.transform}`;
    const hit = this.cache.get(key);
    if (hit) return hit;
    const raw = this.data.featureColumns.get(term.feature);
    if (!raw) throw new Error(`AUTORESEARCH_FEATURE_MISSING:${term.feature}`);
    const out = new Float64Array(raw.length).fill(Number.NaN);
    const off = this.data.sessionOffsets;
    for (let t = 0; t < this.data.sessionCount; t += 1) {
      const lo = off[t]!;
      const hi = off[t + 1]!;
      if (term.transform === "z") zSession(raw, lo, hi, term.direction, out);
      else rankSession(raw, lo, hi, term.direction, out);
    }
    this.cache.set(key, out);
    return out;
  }
}

/** Winsorized cross-sectional z (population stdev; zero stdev => 0), identical to crossSectionalZ. */
function zSession(raw: Float64Array, lo: number, hi: number, direction: number, out: Float64Array): void {
  let n = 0;
  for (let r = lo; r < hi; r += 1) if (Number.isFinite(raw[r]!)) n += 1;
  if (!n) return;
  const vals = new Float64Array(n);
  const rows = new Int32Array(n);
  let k = 0;
  for (let r = lo; r < hi; r += 1) {
    const v = raw[r]!;
    if (!Number.isFinite(v)) continue;
    vals[k] = direction * v;
    rows[k] = r;
    k += 1;
  }
  const sorted = vals.slice().sort();
  const qlo = interpQuantile(sorted, WINSORIZE);
  const qhi = interpQuantile(sorted, 1 - WINSORIZE);
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    vals[i] = Math.min(qhi, Math.max(qlo, vals[i]!));
    sum = sum + vals[i]!;
  }
  const mean = sum / n;
  let ss = 0;
  for (let i = 0; i < n; i += 1) ss = ss + (vals[i]! - mean) ** 2;
  const stdev = Math.sqrt(ss / n);
  for (let i = 0; i < n; i += 1) out[rows[i]!] = stdev === 0 ? 0 : (vals[i]! - mean) / stdev;
}

/** Cross-sectional percentile rank in [0, 1] (average rank for ties; a single name gets 0.5). */
function rankSession(raw: Float64Array, lo: number, hi: number, direction: number, out: Float64Array): void {
  const rows: number[] = [];
  for (let r = lo; r < hi; r += 1) if (Number.isFinite(raw[r]!)) rows.push(r);
  const n = rows.length;
  if (!n) return;
  rows.sort((a, b) => direction * raw[a]! - direction * raw[b]! || a - b);
  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && raw[rows[j + 1]!] === raw[rows[i]!]) j += 1;
    const avg = (i + j) / 2;
    for (let k = i; k <= j; k += 1) out[rows[k]!] = n === 1 ? 0.5 : avg / (n - 1);
    i = j + 1;
  }
}

/** Long-only cap: iterative cap-and-redistribute; excess that cannot be placed stays in 0% cash. */
export function capWeights(weights: Float64Array, cap: number): Float64Array {
  if (!(cap > 0 && cap <= 0.2)) throw new Error("AUTORESEARCH_CAP_INVALID");
  let any = false;
  for (const w of weights) if (w > cap) any = true;
  if (!any) return weights; // bit-for-bit unchanged when the cap does not bind
  const w = weights.slice();
  const capped = new Uint8Array(w.length);
  for (let iter = 0; iter < w.length + 1; iter += 1) {
    let excess = 0;
    for (let i = 0; i < w.length; i += 1) {
      if (!capped[i] && w[i]! > cap) {
        excess += w[i]! - cap;
        w[i] = cap;
        capped[i] = 1;
      }
    }
    if (excess <= 0) break;
    let free = 0;
    for (let i = 0; i < w.length; i += 1) if (!capped[i]) free += w[i]!;
    if (!(free > 0)) break;
    for (let i = 0; i < w.length; i += 1) if (!capped[i]) w[i] = w[i]! + excess * (w[i]! / free);
  }
  for (let i = 0; i < w.length; i += 1) if (w[i]! > cap) w[i] = cap;
  return w;
}

/** Per-session decided holdings (security index, weight, outcome) in rank order. */
export interface Decisions {
  heldOffsets: Int32Array;
  heldSec: Int32Array;
  heldW: Float64Array;
  heldR: Float64Array;
  /** true for cadence > 1: held weights drift between rebalances and turnover is vs the drifted entry weights. */
  driftMode: boolean;
  /** Pre-trade (drifted) weights at the start of each session; only filled when driftMode. */
  entryOffsets: Int32Array;
  entrySec: Int32Array;
  entryW: Float64Array;
}

export function decideWeights(data: ColumnarDevData, raw: StrategySpec, cache = new TransformCache(data)): Decisions {
  const spec = canonicalizeSpec(raw);
  if (!(spec.volFloorAnnualized >= VOL_FLOOR_ANNUALIZED)) throw new Error("AUTORESEARCH_VOL_FLOOR");
  const floor = spec.volFloorAnnualized;
  const terms = spec.signal.terms;
  const cols = terms.map((t) => cache.column(t));
  const weightsK = terms.map((t) => t.weight);
  const vol = data.featureColumns.get(VOL_FEATURE)!;
  const off = data.sessionOffsets;
  const nSec = data.securityCount;
  const prevHeld = new Uint8Array(nSec);
  const rowOf = new Int32Array(nSec).fill(-1);
  const cadence = spec.rebalanceCadence;
  const { topK, exitRank } = spec.selection;
  const q = spec.eligibility.maxVolQuantile;
  const target = spec.weighting.volTargetAnnualized;
  const history: Array<{ sessionDate: string; exitDate: string; gross: number }> = [];
  // Zone firewall on every session: dev data must be < 2026-08-27, forward data > 2026-11-20.
  const assertZoneDate = zoneDateGuard(data.zone);

  const drift = cadence > 1;
  const entryOff = new Int32Array(data.sessionCount + 1);
  const entrySecOut: number[] = [];
  const entryWOut: number[] = [];
  const outOff = new Int32Array(data.sessionCount + 1);
  const secOut: number[] = [];
  const wOut: number[] = [];
  const rOut: number[] = [];
  let carrySec: Int32Array | null = null;
  let carrySleeve: Float64Array | null = null;
  let carryW: Float64Array | null = null;

  for (let t = 0; t < data.sessionCount; t += 1) {
    outOff[t] = secOut.length;
    entryOff[t] = entrySecOut.length;
    const lo = off[t]!;
    const hi = off[t + 1]!;
    const date = data.dates[t]!;
    assertZoneDate(date, "evaluate-session");
    assertZoneDate(data.exitDates[t]!, "evaluate-exit");
    if (hi === lo) continue; // no candidates (placeholder / gap): nothing held, carry & held state unchanged
    for (let r = lo; r < hi; r += 1) rowOf[data.securityIdx[r]!] = r;

    if (t % cadence === 0) {
      let volCut = Number.POSITIVE_INFINITY;
      if (q !== undefined) {
        const vs: number[] = [];
        for (let r = lo; r < hi; r += 1) {
          const v = vol[r]!;
          if (Number.isFinite(v) && v > 0) vs.push(v);
        }
        volCut = vs.length ? volQuantile(Float64Array.from(vs).sort(), q) : Number.NEGATIVE_INFINITY;
      }
      const poolRows: number[] = [];
      const poolScore: number[] = [];
      for (let r = lo; r < hi; r += 1) {
        let score = 0;
        let ok = true;
        for (let k = 0; k < cols.length; k += 1) {
          const z = cols[k]![r]!;
          if (Number.isNaN(z)) {
            ok = false;
            break;
          }
          score += weightsK[k]! * z;
        }
        if (!ok) continue;
        const v = vol[r]!;
        const needsVol = q !== undefined || spec.signal.kind === "risk_adjusted" || spec.weighting.mode === "invvol";
        if (needsVol && !Number.isFinite(v)) continue;
        if ((q !== undefined || spec.signal.kind === "risk_adjusted") && !(v > 0)) continue;
        if (q !== undefined && !(v <= volCut)) continue;
        if (spec.signal.requirePositiveSignal && !(score > 0)) continue;
        if (spec.signal.kind === "risk_adjusted") {
          score = score / Math.max(v, floor);
          if (!Number.isFinite(score)) continue;
        }
        poolRows.push(r);
        poolScore.push(score);
      }
      const order = poolRows.map((_, i) => i);
      const ordinal = data.securityOrdinal;
      order.sort((a, b) => poolScore[b]! - poolScore[a]! || ordinal[data.securityIdx[poolRows[a]!]!]! - ordinal[data.securityIdx[poolRows[b]!]!]!);
      const heldRows: number[] = [];
      for (let rank = 1; rank <= order.length; rank += 1) {
        const r = poolRows[order[rank - 1]!]!;
        const s = data.securityIdx[r]!;
        if (rank <= topK || (prevHeld[s] === 1 && rank <= exitRank)) heldRows.push(r);
      }
      prevHeld.fill(0);
      for (const r of heldRows) prevHeld[data.securityIdx[r]!] = 1;
      const n = heldRows.length;
      let sleeve: Float64Array = new Float64Array(n);
      if (n > 0) {
        if (spec.weighting.mode === "equal") for (let i = 0; i < n; i += 1) sleeve[i] = 1 / n;
        else if (spec.weighting.mode === "invvol") {
          let sum = 0;
          for (let i = 0; i < n; i += 1) {
            sleeve[i] = 1 / Math.max(vol[heldRows[i]!]!, floor);
            sum = sum + sleeve[i]!;
          }
          if (!(sum > 0) || !Number.isFinite(sum)) throw new Error("AUTORESEARCH_INVVOL_SUM");
          for (let i = 0; i < n; i += 1) sleeve[i] = sleeve[i]! / sum;
        } else {
          const denom = (n * (n + 1)) / 2;
          for (let i = 0; i < n; i += 1) sleeve[i] = (n - i) / denom;
        }
        sleeve = capWeights(sleeve, spec.weighting.maxSingleWeight);
      }
      let scale = 1.0;
      if (target !== undefined) {
        const known = history.filter((h) => isCompletedPortfolioReturn(h.sessionDate, h.exitDate, date)).map((h) => h.gross);
        scale = volTargetScale(known, target);
      }
      if (!(scale >= 0 && scale <= 1)) throw new Error("AUTORESEARCH_SCALE");
      const w = new Float64Array(n);
      for (let i = 0; i < n; i += 1) w[i] = sleeve[i]! * scale;
      if (drift && carrySec && carryW) {
        // Pre-trade holdings are the DRIFTED weights; turnover is measured against them.
        for (let i = 0; i < carrySec.length; i += 1) {
          entrySecOut.push(carrySec[i]!);
          entryWOut.push(carryW[i]!);
        }
      }
      carrySec = Int32Array.from(heldRows.map((r) => data.securityIdx[r]!));
      carrySleeve = sleeve;
      carryW = w;
    }

    if (drift && t % cadence !== 0 && carrySec && carryW) {
      for (let i = 0; i < carrySec.length; i += 1) {
        entrySecOut.push(carrySec[i]!);
        entryWOut.push(carryW[i]!);
      }
    }

    if (carrySec && carryW && carrySleeve) {
      let exposure = 0;
      let sleeveGross = 0;
      const rs = new Float64Array(carrySec.length);
      for (let i = 0; i < carrySec.length; i += 1) {
        const s = carrySec[i]!;
        const w = carryW[i]!;
        if (!(Number.isFinite(w) && w >= 0)) throw new Error("AUTORESEARCH_WEIGHT");
        exposure += w;
        const row = rowOf[s]!;
        const r = row >= 0 ? data.outcomes[row]! : Number.NaN;
        secOut.push(s);
        wOut.push(w);
        rOut.push(r);
        rs[i] = r;
        if (Number.isFinite(r)) sleeveGross += carrySleeve[i]! * r;
      }
      if (exposure > 1 + 1e-12) throw new Error("AUTORESEARCH_EXPOSURE");
      if (drift) {
        // Honest drift of what the portfolio owns after this session (no trade; cash earns 0).
        let v = 1;
        let vs = 1;
        const rc = new Float64Array(rs.length);
        for (let i = 0; i < rs.length; i += 1) {
          rc[i] = Number.isFinite(rs[i]!) ? Math.max(rs[i]!, -1) : 0;
          v += carryW[i]! * rc[i]!;
          vs += carrySleeve[i]! * rc[i]!;
        }
        const nextW = new Float64Array(rs.length);
        const nextSleeve = new Float64Array(rs.length);
        for (let i = 0; i < rs.length; i += 1) {
          nextW[i] = v > 0 ? Math.max(0, carryW[i]! * (1 + rc[i]!)) / v : 0;
          nextSleeve[i] = vs > 0 ? Math.max(0, carrySleeve[i]! * (1 + rc[i]!)) / vs : 0;
        }
        carryW = nextW;
        carrySleeve = nextSleeve;
      }
      history.push({ sessionDate: date, exitDate: data.exitDates[t]!, gross: sleeveGross });
    } else history.push({ sessionDate: date, exitDate: data.exitDates[t]!, gross: 0 });
    for (let r = lo; r < hi; r += 1) rowOf[data.securityIdx[r]!] = -1;
  }
  outOff[data.sessionCount] = secOut.length;
  entryOff[data.sessionCount] = entrySecOut.length;
  return {
    heldOffsets: outOff,
    heldSec: Int32Array.from(secOut),
    heldW: Float64Array.from(wOut),
    heldR: Float64Array.from(rOut),
    driftMode: drift,
    entryOffsets: entryOff,
    entrySec: Int32Array.from(entrySecOut),
    entryW: Float64Array.from(entryWOut),
  };
}

/** Same accounting as `simulateList` (weights path) over one session range. */
export function simulateRange(
  data: ColumnarDevData,
  d: Decisions,
  range: { start: number; end: number },
  costBpsPerSide: number,
): Array<DailyResult & { invested: number }> {
  const rate = assertEngineCost(costBpsPerSide) / 10_000;
  const prevW = new Float64Array(data.securityCount);
  const cur = new Uint8Array(data.securityCount);
  let prevList: number[] = [];
  const driftScratch = new Float64Array(data.securityCount);
  const driftSeen = new Uint8Array(data.securityCount);
  let driftHeld = false;
  const out: Array<DailyResult & { invested: number }> = [];
  for (let i = range.start; i <= range.end; i += 1) {
    const h0 = d.heldOffsets[i]!;
    const h1 = d.heldOffsets[i + 1]!;
    let gross = 0;
    let holdings = 0;
    let invested = 0;
    for (let k = h0; k < h1; k += 1) {
      const w = d.heldW[k]!;
      if (w > 0) {
        holdings += 1;
        invested += w;
      }
      const r = d.heldR[k]!;
      if (Number.isFinite(r)) gross += w * r;
    }
    let turnover = 0;
    const nowList: number[] = [];
    if (d.driftMode) {
      // Multi-day cadence: turnover vs the DRIFTED pre-trade weights (0 on non-rebalance sessions).
      if (h1 === h0) driftHeld = false;
      else if (!driftHeld || i === range.start) for (let k = h0; k < h1; k += 1) turnover += d.heldW[k]!;
      else {
        const e0 = d.entryOffsets[i]!;
        const e1 = d.entryOffsets[i + 1]!;
        for (let k = e0; k < e1; k += 1) driftScratch[d.entrySec[k]!] = d.entryW[k]!;
        for (let k = h0; k < h1; k += 1) {
          const sec = d.heldSec[k]!;
          turnover += Math.abs(d.heldW[k]! - driftScratch[sec]!);
          driftSeen[sec] = 1;
        }
        for (let k = e0; k < e1; k += 1) if (!driftSeen[d.entrySec[k]!]) turnover += d.entryW[k]!;
        for (let k = e0; k < e1; k += 1) driftScratch[d.entrySec[k]!] = 0;
        for (let k = h0; k < h1; k += 1) driftSeen[d.heldSec[k]!] = 0;
      }
      if (h1 > h0) driftHeld = true;
      if (i === range.end) for (let k = h0; k < h1; k += 1) turnover += d.heldW[k]!;
    } else {
    for (let k = h0; k < h1; k += 1) {
      const w = d.heldW[k]!;
      if (!(w > 0)) continue;
      const s = d.heldSec[k]!;
      turnover += Math.abs(w - prevW[s]!);
      cur[s] = 1;
      nowList.push(k);
    }
    for (const s of prevList) if (!cur[s]) turnover += prevW[s]!;
    if (i === range.end) for (const k of nowList) turnover += d.heldW[k]!;
    for (const s of prevList) prevW[s] = 0;
    prevList = [];
    for (const k of nowList) {
      const s = d.heldSec[k]!;
      cur[s] = 0;
      prevW[s] = d.heldW[k]!;
      prevList.push(s);
    }
    }
    const cost = turnover * rate;
    const spy = data.spyReturns[i]!;
    out.push({
      sessionDate: data.dates[i]!,
      holdings,
      gross,
      turnover,
      cost,
      net: gross - cost,
      universe: data.universeReturns[i]!,
      ...(Number.isNaN(spy) ? {} : { spy }),
      invested,
    });
  }
  return out;
}

export interface FoldEvaluation {
  index: number;
  testWindow: { from: string; to: string };
  metrics: SeriesMetrics;
  positive: boolean;
}

/** Aggregate-only development metrics for one spec (no per-security data). */
export interface DevMetrics {
  sessions: number;
  folds: number;
  foldsPositive: number;
  meanNet: number;
  meanGross: number;
  excessSpyMean: number;
  excessUniverseMean: number;
  excessSpyT: number;
  excessUniverseT: number;
  excessSpySharpe: number;
  excessUniverseSharpe: number;
  /** max(p vs universe, p vs SPY), one-sided, uncorrected. */
  rawP: number;
  sharpeNet: number;
  maxDrawdownNet: number;
  maxDrawdownSpy: number | null;
  meanTurnover: number;
  meanCost: number;
  activeSessionFraction: number;
  meanHoldingsOnActiveDays: number;
  meanInvestedWeight: number;
  /** Per-session moments of the net-minus-SPY series (for the Deflated Sharpe Ratio). */
  excessSpySkew: number;
  excessSpyKurtosis: number;
  excessSpySessions: number;
  excessSpySharpePerSession: number;
  perFold: Array<{ index: number; from: string; to: string; meanNet: number; excessSpyMean: number; excessUniverseMean: number; maxDrawdownNet: number; positive: boolean }>;
}

export interface SpecEvaluation {
  folds: FoldEvaluation[];
  pooled: SeriesMetrics;
  metrics: DevMetrics;
  /** In-memory daily series (never written to the ledger or artifacts). */
  daily: Array<DailyResult & { invested: number }>;
}

export function moments(xs: readonly number[]): { mean: number; sd: number; skew: number; kurtosis: number } {
  const n = xs.length;
  if (n < 2) return { mean: n ? xs[0]! : 0, sd: 0, skew: 0, kurtosis: 3 };
  const m = xs.reduce((s, v) => s + v, 0) / n;
  let m2 = 0;
  let m3 = 0;
  let m4 = 0;
  for (const v of xs) {
    const d = v - m;
    m2 += d * d;
    m3 += d * d * d;
    m4 += d * d * d * d;
  }
  const sdSample = Math.sqrt(m2 / (n - 1));
  m2 /= n;
  m3 /= n;
  m4 /= n;
  return { mean: m, sd: sdSample, skew: m2 > 0 ? m3 / m2 ** 1.5 : 0, kurtosis: m2 > 0 ? m4 / (m2 * m2) : 3 };
}

const annSharpe = (xs: readonly number[]): number => {
  const { mean, sd } = moments(xs);
  return sd > 0 ? (mean / sd) * Math.sqrt(TRADING_DAYS_PER_YEAR) : 0;
};

export function evaluateSpec(
  data: ColumnarDevData,
  spec: StrategySpec,
  options: { costBpsPerSide: number; folds?: FoldConfig; cache?: TransformCache },
): SpecEvaluation {
  const bps = assertEngineCost(options.costBpsPerSide);
  if (data.devCacheVersion !== 3) throw new Error("AUTORESEARCH_DEV_CACHE:version");
  if (data.zone !== "dev") throw new Error(`AUTORESEARCH_ZONE:evaluate-spec-dev-only:${String(data.zone)}`);
  const foldList: Fold[] = walkForwardFolds(data.sessionCount, options.folds ?? DEFAULT_FOLDS);
  const decisions = decideWeights(data, spec, options.cache ?? new TransformCache(data));
  const folds: FoldEvaluation[] = [];
  const daily: Array<DailyResult & { invested: number }> = [];
  for (const fold of foldList) {
    const test = simulateRange(data, decisions, fold.test, bps);
    daily.push(...test);
    const metrics = seriesMetrics(test);
    folds.push({
      index: fold.index,
      testWindow: { from: data.dates[fold.test.start]!, to: data.dates[fold.test.end]! },
      metrics,
      positive: foldPositive(metrics),
    });
  }
  const pooled = seriesMetrics(daily);
  const active = daily.filter((d) => d.holdings >= 1);
  const exSpy = daily.filter((d) => d.spy !== undefined).map((d) => d.net - d.spy!);
  const exUni = daily.map((d) => d.net - d.universe);
  const mo = moments(exSpy);
  const metrics: DevMetrics = {
    sessions: pooled.sessions,
    folds: folds.length,
    foldsPositive: folds.filter((f) => f.positive).length,
    meanNet: pooled.meanNet,
    meanGross: pooled.meanGross,
    excessSpyMean: pooled.excessSpy.mean,
    excessUniverseMean: pooled.excessUniverse.mean,
    excessSpyT: pooled.excessSpy.t,
    excessUniverseT: pooled.excessUniverse.t,
    excessSpySharpe: annSharpe(exSpy),
    excessUniverseSharpe: annSharpe(exUni),
    rawP: Math.max(pooled.excessUniverse.p, pooled.excessSpy.p),
    sharpeNet: pooled.sharpeNet,
    maxDrawdownNet: pooled.maxDrawdownNet,
    maxDrawdownSpy: pooled.maxDrawdownSpy,
    meanTurnover: pooled.meanTurnover,
    meanCost: pooled.meanCost,
    activeSessionFraction: daily.length ? active.length / daily.length : 0,
    meanHoldingsOnActiveDays: active.length ? active.reduce((s, d) => s + d.holdings, 0) / active.length : 0,
    meanInvestedWeight: daily.length ? daily.reduce((s, d) => s + d.invested, 0) / daily.length : 0,
    excessSpySkew: mo.skew,
    excessSpyKurtosis: mo.kurtosis,
    excessSpySessions: exSpy.length,
    excessSpySharpePerSession: mo.sd > 0 ? mo.mean / mo.sd : 0,
    perFold: folds.map((f) => ({
      index: f.index,
      from: f.testWindow.from,
      to: f.testWindow.to,
      meanNet: f.metrics.meanNet,
      excessSpyMean: f.metrics.excessSpy.mean,
      excessUniverseMean: f.metrics.excessUniverse.mean,
      maxDrawdownNet: f.metrics.maxDrawdownNet,
      positive: f.positive,
    })),
  };
  return { folds, pooled, metrics, daily };
}
