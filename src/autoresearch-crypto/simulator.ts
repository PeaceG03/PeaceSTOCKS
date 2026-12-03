/**
 * Spot long-only + USD cash simulator for the crypto track (multi-period holds, intraday entries and
 * exits, NO forced daily flat-by-close).
 *
 * State: USD holdings h_i >= 0 per pair and cash >= 0; V = sum h_i + cash; weights w_i = h_i / V,
 * cashWeight = cash / V, so sum w_i + cashWeight = 1 exactly, no leverage, no shorting. Between
 * rebalances holdings drift honestly with prices: w_i(t) = w_i(t-1) (1 + r_i(t)) / (1 + R_p(t)).
 *
 * Bar t (in window order):
 *  1. gap mark   held pair valid at t: h_i *= open(t) / lastMark_i   (24/7 venue: close->open gap)
 *  2. fills      pending orders with execBar <= t fill at open(t) for pairs VALID at t; a pair with
 *                an invalid bar cannot trade and its order carries to its next valid bar. Sells
 *                first, then buys (scaled down so cash never goes negative). Every traded USD pays
 *                costBpsPerSide (>= 35 bps floor) on the actual notional |w_target - w_drifted| V.
 *  3. intrabar   held pair valid at t: h_i *= close(t) / open(t)
 *  4. stops      checked ONLY on the completed close(t) (fixed from entry fill, or trailing from the
 *                highest completed close since entry; never high/low, no intrabar lookahead); a hit
 *                schedules an exit at open(t + executionDelayBars) with full cost.
 *  5. signal     every `rebalanceEveryBars` bars, on completed bar t: causal features at t ->
 *                target weights (top-K by z-scored score, eligible pairs only, optional BTC trend +
 *                breadth regime filter -> defensive cash; held pairs kept by rankHysteresis /
 *                minHoldBars, but stop exits and risk-off ALWAYS override both); skipped when
 *                sum |w_target - w_drifted| is below `minRebalanceDelta` (turnover band; a risk-off /
 *                all-cash target always bypasses the band); otherwise an order for open(t + delay).
 * Eligibility at t: valid bar at t, >= minHistoryBars grid bars since the pair's first valid bar
 * (listing-date honesty), and every term feature finite. An order still unfilled at the window end
 * pays `untradedEndPenaltyBps` on its pending notional.
 *
 * Benchmarks on the exact same bar grid and window: BTC-USD buy-and-hold and the equal-weight
 * buy-and-hold of the pairs eligible at the window start (both pay one entry side of cost).
 */
import { CRYPTO_FOLDS, DAYS_PER_YEAR, minHistoryBars, resolveCryptoEvalConfig, type CryptoEvalConfig } from "./config";
import { assertCryptoColumnar, barTimeMs, type CryptoColumnar } from "./columnar-cache";
import type { CryptoFeatureSet } from "./features";
import { normalCdf } from "../autoresearch/stats";
import { validateCryptoSpec, type CryptoStrategySpec } from "./spec";

export const CRYPTO_SIM = "CRYPTO_SIM";
export const ACTIVE_INVESTED_THRESHOLD = 0.05;
const EPS = 1e-12;

export interface SimWindow {
  fromBar: number;
  toBar: number;
}

export interface SimTrace {
  /** Per-bar net return of the strategy over [fromBar, toBar] (internal only, never logged). */
  net: Float64Array;
  btc: Float64Array;
  ew: Float64Array;
  invested: Float64Array;
  /** Per-bar pair weights after the close (internal, tests only). */
  weightsAt?: (bar: number) => number[];
  cashWeightAt?: (bar: number) => number;
  trades: number;
  rebalances: number;
  skippedRebalances: number;
  stopExits: number;
  tradedNotional: number;
  costPaid: number;
  untradedEndPending: number;
  untradedEndPenalty: number;
  carriedFills: number;
}

export interface TargetResult {
  target: number[];
  riskOff: boolean;
}

/** Portfolio state a routine rebalance may consult (all as of the completed close of bar t). */
export interface RebalanceContext {
  /** Drifted weights w_i(t). */
  drift: readonly number[];
  /** Bars since each held pair's entry fill (NaN when not held). */
  ageBars: readonly number[];
  /** Pairs with an in-flight stop exit: always target 0, never retained or re-entered. */
  stopped: ReadonlySet<number>;
}

/**
 * One evaluation of the (memoryless) regime gates at completed bar t with the re-entry `buffer` added to the two indicator thresholds:
 * BTC trend >= threshold + buffer, breadth_720h >= breadthThreshold (never buffered), and, when set, the circuit breaker
 * btc_dd_720h >= maxBtcDrawdown720h + buffer. A missing value is risk-off, like every other gate. With buffer 0 this is exactly the original gate.
 */
function gatesOff(f: CryptoFeatureSet, rf: CryptoStrategySpec["regimeFilter"], t: number, buffer: number): boolean {
  const reg = f.regime[rf.feature][t]!;
  if (!(Number.isFinite(reg) && reg >= rf.threshold + buffer)) return true;
  const bt = rf.breadthThreshold;
  if (bt !== null) {
    const br = f.breadth_720h[t]!;
    if (!(Number.isFinite(br) && br >= bt)) return true;
  }
  const maxDd = rf.maxBtcDrawdown720h;
  if (maxDd !== undefined && maxDd !== null) {
    const dd = f.regime.btc_dd_720h[t]!;
    if (!(Number.isFinite(dd) && dd >= maxDd + buffer)) return true;
  }
  return false;
}

/** True when the spec carries regime memory (a re-entry buffer and / or a post-exit cooldown); otherwise the gate is memoryless and bit-identical to the original. */
const hasRegimeMemory = (rf: CryptoStrategySpec["regimeFilter"]): boolean => (rf.regimeExitBuffer ?? 0) > 0 || (rf.regimeCooldownBars ?? 0) > 0;

const REGIME_SERIES_CACHE = new WeakMap<CryptoFeatureSet, Map<string, Uint8Array>>();

/**
 * Stateful regime series (1 = risk-OFF) for a spec with a re-entry buffer and / or cooldown. Strictly causal: bar t reads only the gates at bars <= t
 * and the state at t - 1, folded forward from bar 0 of the feature grid (the state starts OFF; a NaN warm-up is OFF anyway).
 *  - risk-OFF is instant: gatesOff(t, 0) turns the state OFF; an ON -> OFF flip at bar t arms the cooldown, so bars t .. t + cooldown - 1 stay OFF;
 *  - risk-ON again needs the prior bar OFF, the gates ON at the BUFFERED thresholds and the cooldown elapsed.
 */
export function regimeOffSeries(f: CryptoFeatureSet, rf: CryptoStrategySpec["regimeFilter"]): Uint8Array {
  const buffer = rf.regimeExitBuffer ?? 0;
  const cooldown = rf.regimeCooldownBars ?? 0;
  const key = JSON.stringify([rf.feature, rf.threshold, rf.breadthThreshold, rf.maxBtcDrawdown720h ?? null, buffer, cooldown]);
  let byKey = REGIME_SERIES_CACHE.get(f);
  if (!byKey) REGIME_SERIES_CACHE.set(f, (byKey = new Map()));
  const hit = byKey.get(key);
  if (hit) return hit;
  const n = f.breadth_720h.length;
  const out = new Uint8Array(n);
  let on = false;
  let allowedFrom = Number.NEGATIVE_INFINITY;
  for (let t = 0; t < n; t += 1) {
    if (gatesOff(f, rf, t, 0)) {
      if (on) {
        on = false;
        allowedFrom = t + cooldown;
      }
    } else if (!on && t >= allowedFrom && !gatesOff(f, rf, t, buffer)) on = true;
    out[t] = on ? 0 : 1;
  }
  byKey.set(key, out);
  return out;
}

/**
 * Regime gate at completed bar t: BTC trend >= threshold and, when set, breadth_720h >= breadthThreshold and, when set, the circuit breaker
 * btc_dd_720h >= maxBtcDrawdown720h (a missing value is risk-off, like every other gate). With a re-entry buffer / cooldown the gate has
 * memory (see `regimeOffSeries`); without them it is the original memoryless gate, bit-identical to before.
 */
export function regimeRiskOff(f: CryptoFeatureSet, spec: CryptoStrategySpec, t: number): boolean {
  const rf = spec.regimeFilter;
  if (!rf.enabled) return false;
  if (hasRegimeMemory(rf)) return regimeOffSeries(f, rf)[t] === 1;
  return gatesOff(f, rf, t, 0);
}

/** Cross-sectional ranking at completed bar t (pure; reads only index t of features): eligible pairs, z-scored composite, ranked order. */
export interface RankResult {
  eligible: number[];
  score: Map<number, number>;
  /** Eligible pairs best first (after `positiveScoreOnly`); empty when fewer than 2 pairs are eligible. */
  ranked: number[];
}

/**
 * Point-in-time eligibility at t: a valid (non-forward-filled) bar at t, at least minHistoryBars grid bars since the pair's
 * first valid bar (listing honesty: a pair listed mid-window is never tradable before listing + warm-up), and every term
 * feature finite at t (so the longest term lookback must also have elapsed since listing).
 */
export function rankPairsAt(d: CryptoColumnar, f: CryptoFeatureSet, spec: CryptoStrategySpec, t: number): RankResult {
  const n = d.pairs.length;
  const hist = minHistoryBars(d.granularity);
  const eligible: number[] = [];
  for (let i = 0; i < n; i += 1) {
    const c = d.columns[i]!;
    if (!c.validMask[t] || c.firstValidBarIndex < 0 || t - c.firstValidBarIndex < hist) continue;
    if (spec.terms.some((term) => !Number.isFinite(f.values[term.feature][i]![t]!))) continue;
    if (spec.weighting === "inverse_vol" && !(f.values.vol_168h[i]![t]! > 0)) continue;
    eligible.push(i);
  }
  const score = new Map<number, number>(eligible.map((i) => [i, 0]));
  if (eligible.length >= 2)
    for (const term of spec.terms) {
      const xs = eligible.map((i) => f.values[term.feature][i]![t]!);
      const m = xs.reduce((a, b) => a + b, 0) / xs.length;
      const sd = Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / Math.max(1, xs.length - 1));
      eligible.forEach((i, k) => score.set(i, score.get(i)! + term.weight * (sd > 0 ? (xs[k]! - m) / sd : 0)));
    }
  const ranked = eligible.length >= 2 ? [...eligible].sort((a, b) => score.get(b)! - score.get(a)! || a - b).filter((i) => !spec.positiveScoreOnly || score.get(i)! > 0) : [];
  return { eligible, score, ranked };
}

/** The benchmark (BTC) pair can carry a core / risk-off sleeve at t: valid bar, past its listing warm-up, not in a stop exit. */
export function btcSleeveEligibleAt(d: CryptoColumnar, t: number, stopped: ReadonlySet<number>): boolean {
  const b = d.benchmarkIndex;
  const c = d.columns[b];
  if (!c || stopped.has(b)) return false;
  return c.validMask[t] === 1 && c.firstValidBarIndex >= 0 && t - c.firstValidBarIndex >= minHistoryBars(d.granularity);
}

/**
 * Target weights from causal features at completed bar t (pure; reads only index t of features).
 * Without a context this is the fresh top-K target. With one (routine rebalance):
 *  - regime risk-off -> all cash, or `riskOffBtcWeight` in the benchmark pair when set (overrides minHoldBars and rankHysteresis);
 *  - stopped pairs -> 0 (overrides minHoldBars and rankHysteresis; never re-entered while in flight);
 *  - held pairs younger than minHoldBars are kept (protected);
 *  - held, eligible pairs ranked <= topK + rankHysteresis are kept (hysteresis);
 *  - remaining slots up to topK go to the best-ranked eligible non-held pairs.
 * Optional BTC core (`btcCoreWeight` > 0, risk-on): that fraction is reserved for the benchmark pair (when sleeve-eligible),
 * the ranked sleeve shares the remaining 1 - core, and "held by the sleeve" means drifted weight above the core.
 * A protected pair with no usable weight input (invalid bar / missing feature) keeps its drifted
 * weight unchanged; all other selected pairs share the rest. Every target is >= 0 and sums to <= 1.
 * With both BTC keys omitted / 0 this is bit-identical to the original rule.
 */
export function targetWeightsAt(d: CryptoColumnar, f: CryptoFeatureSet, spec: CryptoStrategySpec, t: number, ctx?: RebalanceContext): TargetResult {
  const n = d.pairs.length;
  const target = new Array<number>(n).fill(0);
  const stopped = ctx?.stopped ?? new Set<number>();
  const b = d.benchmarkIndex;
  if (regimeRiskOff(f, spec, t)) {
    const r = spec.riskOffBtcWeight ?? 0;
    if (r > 0 && btcSleeveEligibleAt(d, t, stopped)) target[b] = r;
    return { target, riskOff: true };
  }
  const coreWanted = spec.btcCoreWeight ?? 0;
  const core = coreWanted > 0 && btcSleeveEligibleAt(d, t, stopped) ? coreWanted : 0;
  // Opt-in BTC-only risk-on book (`btcCoreWeight` exactly 1, spec.ts BTC_ONLY_CORE_WEIGHT): 100% benchmark pair, never any ranked sleeve, and flat cash while the
  // benchmark pair is stopped / not yet sleeve-eligible. Unreachable for every pre-existing spec (their core is <= 0.5), so their targets are bit-identical.
  if (coreWanted >= 1) {
    if (core > 0) target[b] = 1;
    return { target, riskOff: false };
  }
  const { score, ranked } = rankPairsAt(d, f, spec, t);
  // With a core, the benchmark counts as sleeve-held only when its drifted weight exceeds the core by at least half an
  // equal sleeve slot (price drift of the core alone never makes it a sleeve holding). Without a core: original rule.
  const sleeveDrift = (i: number): number => (ctx ? (i === b && core > 0 ? Math.max(0, ctx.drift[i]! - core) : ctx.drift[i]!) : 0);
  const btcSleeveFloor = core > 0 ? (0.5 * (1 - core)) / spec.topK : 0;
  const held = (i: number): boolean => !!ctx && sleeveDrift(i) > 0 && !(i === b && core > 0 && sleeveDrift(i) < btcSleeveFloor) && !stopped.has(i);
  const protectedPairs: number[] = [];
  const kept: number[] = [];
  if (ctx) {
    for (let i = 0; i < n; i += 1) if (held(i) && spec.minHoldBars > 0 && ctx.ageBars[i]! < spec.minHoldBars) protectedPairs.push(i);
    const band = spec.topK + spec.rankHysteresis;
    ranked.forEach((i, r) => {
      if (held(i) && r < band && !protectedPairs.includes(i)) kept.push(i);
    });
  }
  const picks: number[] = [...protectedPairs];
  for (const i of kept) if (picks.length < spec.topK) picks.push(i);
  for (const i of ranked) {
    if (picks.length >= spec.topK) break;
    if (!picks.includes(i) && !stopped.has(i)) picks.push(i);
  }
  // Protected pairs without a usable weight input keep their drifted (sleeve) weight; the rest share the remainder.
  // When a BTC core is reserved, assign protected non-BTC weights first and cap the core so targets cannot exceed 1
  // (core 0.5 + four protected alts at 0.25 would otherwise be 1.5, under-filling the core and implying negative cash).
  // If drifted protected weights still overflow, scale the assigned targets so they sum to 1. With no core or no
  // protected weights this is bit-identical to the original rule.
  const fixed = picks.filter((i) => !score.has(i));
  const free = picks.filter((i) => score.has(i));
  let effectiveCore = 0;
  if (core > 0) {
    let sumProtectedNonBtc = 0;
    for (const i of fixed) if (i !== b) sumProtectedNonBtc += sleeveDrift(i);
    effectiveCore = Math.min(core, Math.max(0, 1 - sumProtectedNonBtc));
    if (effectiveCore > 0) target[b] = effectiveCore;
  }
  if (!picks.length) return { target, riskOff: false };
  let rest = 1 - effectiveCore;
  for (const i of fixed) {
    const w = sleeveDrift(i);
    target[i] = target[i]! + w;
    rest -= w;
  }
  if (core > 0) {
    const assigned = target.reduce((a, x) => a + x, 0);
    if (assigned > 1 + 1e-12) {
      const s = 1 / assigned;
      for (let i = 0; i < n; i += 1) target[i] = target[i]! * s;
      rest = 0;
    } else rest = Math.max(0, 1 - assigned);
  }
  if (free.length && rest > 0) {
    const raw = free.map((i) => (spec.weighting === "inverse_vol" ? 1 / f.values.vol_168h[i]![t]! : 1));
    const tot = raw.reduce((a, x) => a + x, 0);
    free.forEach((i, k) => (target[i] = target[i]! + Math.min(spec.maxSingleWeight, (rest * raw[k]!) / tot)));
  }
  return { target, riskOff: false };
}

/** Passive per-bar snapshot for observers (paper picker); never changes the simulation. */
export interface SimBarState {
  t: number;
  /** Equity relative to 1 at fromBar, after the close of t (before any window-end penalty). */
  value: number;
  weights: number[];
  cashWeight: number;
  /** Bar index of each held pair's entry fill (NaN when flat). */
  entryBar: number[];
  /** Pairs with a stop exit queued on or before t and not yet filled. */
  stopPending: number[];
  /** All unfilled orders after bar t: [pair, target weight, execBar]. */
  pending: Array<[number, number, number]>;
  rebalanceSignal: boolean;
  rebalanced: boolean;
  riskOff: boolean | null;
  /** Present only when `stopCooldownBars` > 0: pairs still inside their post-stop cooldown after bar t (never re-bought on a signal at t). */
  stopCooldown?: number[];
  /** Present (true) only when `exitOnRegimeOff` queued an immediate risk-off exit on this bar. */
  regimeExit?: boolean;
}

interface Pending {
  target: number;
  execBar: number;
}

/** One window of the simulator (fresh USD cash at fromBar). */
export function simulateCryptoWindow(
  d: CryptoColumnar,
  f: CryptoFeatureSet,
  specIn: CryptoStrategySpec,
  cfgIn: Partial<CryptoEvalConfig>,
  w: SimWindow,
  opts: { keepWeights?: boolean; observe?: (state: SimBarState) => void } = {},
): SimTrace {
  const cfg = resolveCryptoEvalConfig({ ...cfgIn, granularity: cfgIn.granularity ?? d.granularity });
  if (cfg.granularity !== d.granularity) throw new Error(`${CRYPTO_SIM}:granularity-mismatch`);
  const spec = validateCryptoSpec(specIn);
  const { fromBar, toBar } = w;
  if (!(Number.isInteger(fromBar) && Number.isInteger(toBar) && fromBar >= 0 && toBar < d.barCount && toBar > fromBar)) throw new Error(`${CRYPTO_SIM}:window`);
  const n = d.pairs.length;
  const fee = cfg.costBpsPerSide / 1e4;
  const delay = cfg.executionDelayBars;
  const len = toBar - fromBar + 1;
  const net = new Float64Array(len);
  const invested = new Float64Array(len);
  const h = new Array<number>(n).fill(0);
  const mark = new Array<number>(n).fill(Number.NaN);
  const entry = new Array<number>(n).fill(Number.NaN);
  const peak = new Array<number>(n).fill(Number.NaN);
  const entryBar = new Array<number>(n).fill(Number.NaN);
  let cash = 1;
  let prevV = 1;
  let pend = new Map<number, Pending>();
  /** Pairs whose pending exit was queued by a stop: a rebalance can neither cancel nor overwrite it. */
  const stopPending = new Set<number>();
  /** Post-stop cooldown: pair i may not be re-bought on a signal at bar t' < cooldownUntil[i] (only used when spec.stopCooldownBars > 0). */
  const stopCd = spec.stopCooldownBars ?? 0;
  const cooldownUntil = new Array<number>(n).fill(Number.NEGATIVE_INFINITY);
  const blockedAt = (t: number): ReadonlySet<number> => {
    if (!(stopCd > 0)) return stopPending;
    const u = new Set<number>(stopPending);
    for (let i = 0; i < n; i += 1) if (t < cooldownUntil[i]!) u.add(i);
    return u;
  };
  const weightLog: number[][] = [];
  const cashLog: number[] = [];
  let trades = 0;
  let rebalances = 0;
  let skipped = 0;
  let stopExits = 0;
  let traded = 0;
  let costPaid = 0;
  let carried = 0;
  const valid = (i: number, t: number): boolean => d.columns[i]!.validMask[t] === 1;
  const value = (): number => h.reduce((a, b) => a + b, 0) + cash;
  for (let t = fromBar; t <= toBar; t += 1) {
    // 1. gap mark
    for (let i = 0; i < n; i += 1) if (h[i]! > 0 && valid(i, t)) {
      h[i] = h[i]! * (d.columns[i]!.open[t]! / mark[i]!);
      mark[i] = d.columns[i]!.open[t]!;
    }
    // 2. fills at open(t)
    const due = [...pend.entries()].filter(([, p]) => p.execBar <= t);
    if (due.length) {
      const V = value();
      const sells: Array<[number, number]> = [];
      const buys: Array<[number, number]> = [];
      for (const [i, p] of due) {
        if (!valid(i, t)) {
          carried += 1;
          continue;
        }
        const delta = p.target * V - h[i]!;
        pend.delete(i);
        if (stopPending.delete(i) && h[i]! > 0) stopExits += 1;
        if (Math.abs(delta) <= EPS * V) continue;
        (delta < 0 ? sells : buys).push([i, delta]);
      }
      for (const [i, delta] of sells) {
        const q = Math.min(h[i]!, -delta);
        h[i] = h[i]! - q;
        if (h[i]! <= EPS) {
          h[i] = 0;
          entry[i] = Number.NaN;
          peak[i] = Number.NaN;
          entryBar[i] = Number.NaN;
        }
        cash += q * (1 - fee);
        costPaid += q * fee;
        traded += q;
        trades += 1;
      }
      const want = buys.reduce((a, [, x]) => a + x, 0);
      if (want > 0) {
        const scale = Math.min(1, cash / (want * (1 + fee)));
        for (const [i, delta] of buys) {
          const q = delta * scale;
          if (q <= EPS) continue;
          const o = d.columns[i]!.open[t]!;
          if (!(h[i]! > 0)) {
            entry[i] = o;
            peak[i] = o;
            entryBar[i] = t;
          }
          h[i] = h[i]! + q;
          mark[i] = o;
          cash -= q * (1 + fee);
          costPaid += q * fee;
          traded += q;
          trades += 1;
        }
        if (cash < 0 && cash > -1e-12) cash = 0;
        if (cash < 0) throw new Error(`${CRYPTO_SIM}:negative-cash`);
      }
    }
    // 3. intrabar to close(t)
    for (let i = 0; i < n; i += 1) if (h[i]! > 0 && valid(i, t)) {
      h[i] = h[i]! * (d.columns[i]!.close[t]! / mark[i]!);
      mark[i] = d.columns[i]!.close[t]!;
    }
    let V = value();
    const k = t - fromBar;
    net[k] = V / prevV - 1;
    prevV = V;
    invested[k] = V > 0 ? (V - cash) / V : 0;
    // 4. stops on completed close(t) only
    if (spec.stop.mode !== "none") {
      for (let i = 0; i < n; i += 1) {
        if (!(h[i]! > 0) || !valid(i, t) || pend.get(i)?.target === 0) continue;
        const c = d.columns[i]!.close[t]!;
        peak[i] = Math.max(peak[i]!, c);
        const ref = spec.stop.mode === "fixed" ? entry[i]! : peak[i]!;
        if (c <= ref * (1 - spec.stop.pct)) {
          pend.set(i, { target: 0, execBar: t + delay });
          stopPending.add(i);
          if (stopCd > 0) cooldownUntil[i] = t + stopCd;
        }
      }
    }
    // 5. rebalance signal on completed bar t
    let signalled = false;
    let rebalancedNow = false;
    let riskOffNow: boolean | null = null;
    if ((t - fromBar) % spec.rebalanceEveryBars === 0 && t + delay <= toBar) {
      signalled = true;
      const drift = h.map((x) => x / V);
      const { target, riskOff } = targetWeightsAt(d, f, spec, t, { drift, ageBars: entryBar.map((e) => (Number.isFinite(e) ? t - e : Number.NaN)), stopped: blockedAt(t) });
      // Pairs with an in-flight stop exit are not re-targeted (no re-entry, no cancellation); the exit
      // still executes, so their weight is excluded from the rebalance. Other targets keep sum <= 1.
      for (const i of stopPending) target[i] = 0;
      const delta = target.reduce((a, x, i) => a + (stopPending.has(i) ? 0 : Math.abs(x - drift[i]!)), 0);
      // M1: a defensive exit to cash (regime risk-off, or an all-zero target) is never blocked by the turnover band,
      // however small the invested weight; the band only damps rebalances between invested portfolios.
      const exitToCash = riskOff || target.every((x) => x === 0);
      riskOffNow = riskOff;
      if ((delta < spec.minRebalanceDelta && !exitToCash) || delta <= 1e-9) skipped += 1;
      else {
        rebalances += 1;
        rebalancedNow = true;
        const next = new Map<number, Pending>();
        target.forEach((x, i) => {
          if (stopPending.has(i)) next.set(i, pend.get(i)!);
          else if (Math.abs(x - drift[i]!) > 1e-9) next.set(i, { target: x, execBar: t + delay });
        });
        pend = next;
      }
    }
    // 5b. optional immediate regime-off exit: a risk-off close queues the risk-off target for open(t + delay) (same delay and fee as any
    // order), regardless of rebalanceEveryBars, minHoldBars and the turnover band. An identical order already in flight is kept, never re-delayed.
    let regimeExitNow = false;
    if (spec.regimeFilter.exitOnRegimeOff === true && !rebalancedNow && t + delay <= toBar && regimeRiskOff(f, spec, t)) {
      const drift = h.map((x) => x / V);
      const { target } = targetWeightsAt(d, f, spec, t, { drift, ageBars: entryBar.map((e) => (Number.isFinite(e) ? t - e : Number.NaN)), stopped: blockedAt(t) });
      for (const i of stopPending) target[i] = 0;
      const next = new Map<number, Pending>();
      let fresh = false;
      target.forEach((x, i) => {
        if (stopPending.has(i)) next.set(i, pend.get(i)!);
        else if (Math.abs(x - drift[i]!) > 1e-9) {
          const inFlight = pend.get(i);
          if (inFlight && Math.abs(inFlight.target - x) <= 1e-9) next.set(i, inFlight);
          else {
            next.set(i, { target: x, execBar: t + delay });
            fresh = true;
          }
        }
      });
      // Orders still in flight for a pair the risk-off target does not move (an all-cash book with a pending buy at delay >= 2) are dropped:
      // a stale buy must never fill into a risk-off regime. Stop exits are always kept. At delay 1 nothing but stop exits can be pending here.
      const cancelled = [...pend.keys()].some((i) => !next.has(i));
      if (fresh || cancelled) {
        if (fresh) {
          rebalances += 1;
          regimeExitNow = true;
          riskOffNow = true;
        }
        pend = next;
      }
    }
    if (opts.observe)
      opts.observe({
        t,
        value: V,
        weights: h.map((x) => x / V),
        cashWeight: cash / V,
        entryBar: [...entryBar],
        stopPending: [...stopPending].sort((a, b) => a - b),
        pending: [...pend.entries()].map(([i, p]) => [i, p.target, p.execBar] as [number, number, number]).sort((a, b) => a[0] - b[0]),
        rebalanceSignal: signalled,
        rebalanced: rebalancedNow,
        riskOff: riskOffNow,
        ...(regimeExitNow ? { regimeExit: true } : {}),
        ...(stopCd > 0 ? { stopCooldown: [...blockedAt(t)].filter((i) => t < cooldownUntil[i]!).sort((a, b) => a - b) } : {}),
      });
    if (opts.keepWeights) {
      weightLog.push(h.map((x) => x / V));
      cashLog.push(cash / V);
    }
    // end of window: untraded pending orders pay the penalty on their pending notional
    if (t === toBar) {
      let pendingNotional = 0;
      let count = 0;
      for (const [i, p] of pend) {
        const dlt = Math.abs(p.target - h[i]! / V);
        if (dlt > 1e-9) {
          pendingNotional += dlt;
          count += 1;
        }
      }
      const pen = (pendingNotional * cfg.untradedEndPenaltyBps) / 1e4;
      if (pen > 0) {
        net[k] = (1 + net[k]!) * (1 - pen) - 1;
        V *= 1 - pen;
      }
      const bm = benchmarks(d, cfg, w);
      return {
        net,
        btc: bm.btc,
        ew: bm.ew,
        invested,
        ...(opts.keepWeights ? { weightsAt: (bar: number) => weightLog[bar - fromBar]!, cashWeightAt: (bar: number) => cashLog[bar - fromBar]! } : {}),
        trades,
        rebalances,
        skippedRebalances: skipped,
        stopExits,
        tradedNotional: traded,
        costPaid,
        untradedEndPending: count,
        untradedEndPenalty: pen,
        carriedFills: carried,
      };
    }
  }
  throw new Error(`${CRYPTO_SIM}:unreachable`);
}

/** Buy-and-hold benchmark returns on the same grid/window: BTC-USD, and EW of pairs eligible at fromBar. */
export function benchmarks(d: CryptoColumnar, cfg: CryptoEvalConfig, w: SimWindow): { btc: Float64Array; ew: Float64Array } {
  const fee = cfg.costBpsPerSide / 1e4;
  const hist = minHistoryBars(d.granularity);
  const run = (members: number[]): Float64Array => {
    const len = w.toBar - w.fromBar + 1;
    const out = new Float64Array(len);
    if (!members.length) return out;
    const alloc = 1 / members.length;
    const h = members.map(() => 0);
    const mark = members.map(() => Number.NaN);
    const bought = members.map(() => false);
    let cash = 1;
    let prev = 1;
    for (let t = w.fromBar; t <= w.toBar; t += 1) {
      members.forEach((i, k) => {
        const c = d.columns[i]!;
        if (!c.validMask[t]) return;
        if (!bought[k]) {
          bought[k] = true;
          h[k] = alloc * (1 - fee);
          cash -= alloc;
          mark[k] = c.open[t]!;
        }
        h[k] = h[k]! * (c.close[t]! / mark[k]!);
        mark[k] = c.close[t]!;
      });
      const V = h.reduce((a, b) => a + b, 0) + cash;
      out[t - w.fromBar] = V / prev - 1;
      prev = V;
    }
    return out;
  };
  const ewMembers: number[] = [];
  for (let i = 0; i < d.pairs.length; i += 1) {
    const c = d.columns[i]!;
    if (c.firstValidBarIndex >= 0 && w.fromBar - c.firstValidBarIndex >= hist) ewMembers.push(i);
  }
  return { btc: run([d.benchmarkIndex]), ew: run(ewMembers) };
}

/* ------------------------------ fold evaluation + metrics ------------------------------ */

export interface CryptoMetrics {
  folds: number;
  foldsPositive: number;
  foldExcessBtcSharpe: number[];
  days: number;
  barsEvaluated: number;
  netSharpe: number;
  excessBtcSharpe: number;
  excessEwSharpe: number;
  excessBtcSharpePerDay: number;
  excessBtcSkew: number;
  excessBtcKurtosis: number;
  rawP: number;
  totalReturnNet: number;
  btcBenchmarkTotalReturn: number;
  ewBenchmarkTotalReturn: number;
  maxDrawdown: number;
  btcBenchmarkMaxDrawdown: number;
  ewBenchmarkMaxDrawdown: number;
  totalTrades: number;
  rebalances: number;
  skippedRebalances: number;
  stopExits: number;
  carriedFills: number;
  untradedEndPending: number;
  turnover: number;
  annualizedTurnover: number;
  meanCostBps: number;
  totalCostFraction: number;
  activeBarFraction: number;
  meanInvestedWeight: number;
  embargoBars: number;
}

function dailyCompound(d: CryptoColumnar, fromBar: number, r: Float64Array): number[] {
  const out: number[] = [];
  let day = -1;
  for (let k = 0; k < r.length; k += 1) {
    const dd = Math.floor(barTimeMs(d, fromBar + k) / 86_400_000);
    if (dd !== day) {
      out.push(0);
      day = dd;
    }
    out[out.length - 1] = (1 + out.at(-1)!) * (1 + r[k]!) - 1;
  }
  return out;
}

const mean = (xs: readonly number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : Number.NaN);
const sdev = (xs: readonly number[]): number => {
  if (xs.length < 2) return Number.NaN;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
};
const sharpeAnn = (xs: readonly number[]): number => {
  const s = sdev(xs);
  return s > 0 ? (mean(xs) / s) * Math.sqrt(DAYS_PER_YEAR) : 0;
};
function moments(xs: readonly number[]): { skew: number; kurt: number } {
  const m = mean(xs);
  const n = xs.length;
  const m2 = xs.reduce((a, b) => a + (b - m) ** 2, 0) / n;
  if (!(m2 > 0)) return { skew: 0, kurt: 3 };
  const m3 = xs.reduce((a, b) => a + (b - m) ** 3, 0) / n;
  const m4 = xs.reduce((a, b) => a + (b - m) ** 4, 0) / n;
  return { skew: m3 / m2 ** 1.5, kurt: m4 / m2 ** 2 };
}
export function maxDrawdownOf(rs: readonly number[]): number {
  let eq = 1;
  let pk = 1;
  let dd = 0;
  for (const r of rs) {
    eq *= 1 + r;
    pk = Math.max(pk, eq);
    dd = Math.max(dd, 1 - eq / pk);
  }
  return dd;
}
const compound = (rs: readonly number[]): number => rs.reduce((a, r) => a * (1 + r), 1) - 1;

/** Chronological folds over [0, barCount): fold k trades [segStart + embargo, segEnd] (purge/embargo). */
export function cryptoFolds(barCount: number, embargoBars: number, folds = CRYPTO_FOLDS): SimWindow[] {
  if (!(Number.isInteger(embargoBars) && embargoBars >= 1)) throw new Error(`${CRYPTO_SIM}:embargo`);
  const seg = Math.floor(barCount / folds);
  const out: SimWindow[] = [];
  for (let k = 0; k < folds; k += 1) {
    const s = k * seg;
    const e = k === folds - 1 ? barCount - 1 : (k + 1) * seg - 1;
    const fromBar = s + embargoBars;
    if (!(e - fromBar >= 48)) throw new Error(`${CRYPTO_SIM}:fold-too-short`);
    out.push({ fromBar, toBar: e });
  }
  return out;
}

export interface CryptoEvaluation {
  metrics: CryptoMetrics;
}

/** 5-fold chronological walk-forward evaluation with purge/embargo >= maxLookbackBars + delay. */
export function evaluateCryptoSpec(d: CryptoColumnar, f: CryptoFeatureSet, spec: CryptoStrategySpec, cfgIn: Partial<CryptoEvalConfig>): CryptoEvaluation {
  assertCryptoColumnar(d);
  const cfg = resolveCryptoEvalConfig({ ...cfgIn, granularity: cfgIn.granularity ?? d.granularity });
  const embargoBars = f.maxLookbackBars + cfg.executionDelayBars;
  const windows = cryptoFolds(d.barCount, embargoBars);
  const netD: number[] = [];
  const btcD: number[] = [];
  const ewD: number[] = [];
  const foldExcess: number[] = [];
  let foldsPositive = 0;
  let trades = 0;
  let reb = 0;
  let skipped = 0;
  let stops = 0;
  let carried = 0;
  let pending = 0;
  let traded = 0;
  let cost = 0;
  let bars = 0;
  let active = 0;
  let investedSum = 0;
  for (const w of windows) {
    const tr = simulateCryptoWindow(d, f, spec, cfg, w);
    const n = dailyCompound(d, w.fromBar, tr.net);
    const b = dailyCompound(d, w.fromBar, tr.btc);
    const e = dailyCompound(d, w.fromBar, tr.ew);
    const ex = n.map((x, k) => x - b[k]!);
    foldExcess.push(sharpeAnn(ex));
    if (mean(ex) > 0) foldsPositive += 1;
    netD.push(...n);
    btcD.push(...b);
    ewD.push(...e);
    trades += tr.trades;
    reb += tr.rebalances;
    skipped += tr.skippedRebalances;
    stops += tr.stopExits;
    carried += tr.carriedFills;
    pending += tr.untradedEndPending;
    traded += tr.tradedNotional;
    cost += tr.costPaid;
    bars += tr.net.length;
    for (const x of tr.invested) {
      investedSum += x;
      if (x > ACTIVE_INVESTED_THRESHOLD) active += 1;
    }
  }
  const exB = netD.map((x, k) => x - btcD[k]!);
  const exE = netD.map((x, k) => x - ewD[k]!);
  const sdB = sdev(exB);
  const tStat = sdB > 0 ? mean(exB) / (sdB / Math.sqrt(exB.length)) : 0;
  const mom = moments(exB);
  const years = netD.length / DAYS_PER_YEAR;
  const metrics: CryptoMetrics = {
    folds: windows.length,
    foldsPositive,
    foldExcessBtcSharpe: foldExcess,
    days: netD.length,
    barsEvaluated: bars,
    netSharpe: sharpeAnn(netD),
    excessBtcSharpe: sharpeAnn(exB),
    excessEwSharpe: sharpeAnn(exE),
    excessBtcSharpePerDay: sdB > 0 ? mean(exB) / sdB : 0,
    excessBtcSkew: mom.skew,
    excessBtcKurtosis: mom.kurt,
    rawP: 1 - normalCdf(tStat),
    totalReturnNet: compound(netD),
    btcBenchmarkTotalReturn: compound(btcD),
    ewBenchmarkTotalReturn: compound(ewD),
    maxDrawdown: maxDrawdownOf(netD),
    btcBenchmarkMaxDrawdown: maxDrawdownOf(btcD),
    ewBenchmarkMaxDrawdown: maxDrawdownOf(ewD),
    totalTrades: trades,
    rebalances: reb,
    skippedRebalances: skipped,
    stopExits: stops,
    carriedFills: carried,
    untradedEndPending: pending,
    turnover: traded,
    annualizedTurnover: years > 0 ? traded / years : 0,
    meanCostBps: traded > 0 ? (cost / traded) * 1e4 : 0,
    totalCostFraction: cost,
    activeBarFraction: bars ? active / bars : 0,
    meanInvestedWeight: bars ? investedSum / bars : 0,
    embargoBars,
  };
  return { metrics };
}
