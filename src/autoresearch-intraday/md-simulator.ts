/**
 * Multi-day intraday simulator (spec v2, `holding: "multi_day"`).
 *
 * Global bar timeline: session s bar b is global bar sessStart[s] + b; the overnight is the step from a
 * session's last bar to the next session's bar 0. Per global bar g (session s, bar b), in this order:
 *  0. Session boundary (b = 0, s > window start): holdings, pending orders and pending stops follow the
 *     anonymous `prevSlot` link; prices (mark / entry / peak) are put on the new share basis with
 *     `prevPriceFactor`. A held name with no link (left the universe) is exited at its last mark minus
 *     cost and `untradedClosePenaltyBps` (counted in untradedCloseExits / universeDropExits).
 *  1. Gap mark: a VALID_TRADED bar marks holdings to open(g) (overnight gap PnL lands here).
 *  2. Fills at open(g) of orders whose fill bar (decision bar + executionDelayBars, counted in GLOBAL bars,
 *     so a late decision fills next session) is <= g and whose name trades at g: pending stops first (a stop
 *     that gapped through is filled at THIS open, never at the stale stop level), then sells, then buys
 *     scaled to available cash. Every fill pays costBpsPerSide on its notional.
 *  3. Intrabar: mark to close(g).
 *  4. Stops on the COMPLETED close only (fixed: close <= entry (1 - pct); trailing: close <= peak (1 - pct)),
 *     scheduled for g + executionDelayBars. A pending stop is NEVER cancelled or overwritten by a later
 *     rebalance (B1): it lives in its own set, and stopped names get a zero target.
 *  5. Decision at bar `decisionBar` every `rebalanceEverySessions` sessions (counted from the window start),
 *     only when its fill bar is before the window's last bar: targets from features at bar g only.
 *     A rebalance whose L1 weight change is < minRebalanceDelta is skipped unless the target is all cash
 *     (risk-off or nothing selectable) - the M1 bypass. Pending (unfilled) orders are replaced by the new
 *     targets (`pend = next`); stops are untouched.
 *  End of window: everything is sold at the open of the window's last bar (untraded -> last mark minus
 *  cost and untradedClosePenaltyBps), so no position leaks into the next fold or the embargo.
 *
 * Returns are close-to-close per session (overnight included). The benchmark is the equal-weight
 * close-to-close return of linked names (also overnight-inclusive), so overnight drift is not alpha.
 */
import { cell, type IntradayColumnar } from "./columnar";
import type { IntradayEvalConfig } from "./constants";
import type { MdFeatureSet } from "./md-features";
import type { MdStrategySpec } from "./md-spec";

export interface MdSessionResult {
  net: number;
  gross: number;
  ew: number;
  investedMean: number;
  entries: number;
  exits: number;
  untradedCloseExits: number;
  stopExits: number;
  universeDropExits: number;
  turnover: number;
  cost: number;
}

export interface MdWindowTrace {
  fromSession: number;
  toSession: number;
  sessions: MdSessionResult[];
  rebalances: number;
  skippedRebalances: number;
  riskOffDecisions: number;
  investedSum: number;
  investedBars: number;
  overnightCarries: number;
}

export interface MdTarget {
  weights: Map<number, number>;
  riskOff: boolean;
  /** Composite cross-sectional signal score of every eligible slot (risk-on decisions only; informational, never used by the fill logic). */
  scores?: Map<number, number>;
}

interface Pending {
  w: number;
  at: number;
}

/**
 * Read-only state snapshot at a session's decision bar (after that bar's stop check and decision). Values are in portfolio
 * units (the window starts with cash = 1). Every array / map is a COPY: an observer can never change the simulation.
 */
export interface MdDecisionSnapshot {
  s: number;
  g: number;
  /** True when this bar was a rebalance decision bar of the window (cadence + fill-before-window-end). */
  rebalanceDay: boolean;
  /** The targets computed at this bar (rebalance days only). */
  target: MdTarget | null;
  /** True when the targets replaced the pending orders (false: skipped by minRebalanceDelta, or not a rebalance day). */
  applied: boolean;
  /** Weights (h / V) right before the decision. */
  weightsBefore: Float64Array;
  cash: number;
  holdings: Float64Array;
  mark: Float64Array;
  entry: Float64Array;
  peak: Float64Array;
  entrySession: Int32Array;
  /** Session of the last stop exit per slot (a name stopped this session is not re-eligible this session). */
  stoppedSession: Int32Array;
  /** slot -> global fill bar of a scheduled stop exit. */
  stopPending: Map<number, number>;
  /** slot -> pending rebalance order (target weight, global fill bar). */
  pending: Map<number, { w: number; at: number }>;
}

/** End-of-session state (after the session's last bar; for the window's last session this is after the end-of-window liquidation). */
export interface MdSessionEndSnapshot {
  s: number;
  cash: number;
  holdings: Float64Array;
  mark: Float64Array;
  value: number;
}

/**
 * Optional, passive observer (paper picker / ledger). It only receives copies; when it is absent nothing is copied and the
 * simulation is byte-for-byte the same code path (pinned by tests).
 */
export interface MdWindowObserver {
  decisionBar?(snapshot: MdDecisionSnapshot): void;
  sessionEnd?(snapshot: MdSessionEndSnapshot): void;
}

const finitePos = (x: number): boolean => Number.isFinite(x) && x > 0;

/** True when the regime filter allows risk (NaN anywhere -> risk-off, fail closed). */
export function mdRiskOn(f: MdFeatureSet, spec: MdStrategySpec, g: number): boolean {
  const r = spec.regime;
  if (!r.enabled) return true;
  const v = f.regime[r.feature!][g]!;
  if (!(Number.isFinite(v) && v >= r.threshold!)) return false;
  if (r.breadthMin !== null) {
    const br = f.breadth5d[g]!;
    if (!(Number.isFinite(br) && br >= r.breadthMin)) return false;
  }
  return true;
}

/**
 * Water-filling of `total` over `raw` (proportional) with a per-name cap: names whose share would exceed
 * `cap` are pinned at `cap` and the rest is re-spread; leftover (all capped) stays in cash.
 */
export function capFill(raw: readonly number[], total: number, cap: number): number[] {
  const w = raw.map(() => 0);
  if (!(total > 0)) return w;
  let active = raw.map((v, i) => (v > 0 && Number.isFinite(v) ? i : -1)).filter((i) => i >= 0);
  let remaining = total;
  for (let iter = 0; iter <= raw.length && active.length && remaining > 0; iter += 1) {
    const sum = active.reduce((a, i) => a + raw[i]!, 0);
    if (!(sum > 0)) break;
    const over = active.filter((i) => (remaining * raw[i]!) / sum >= cap);
    if (!over.length) {
      for (const i of active) w[i] = (remaining * raw[i]!) / sum;
      break;
    }
    for (const i of over) {
      w[i] = cap;
      remaining -= cap;
    }
    active = active.filter((i) => !over.includes(i));
  }
  return w;
}

/**
 * Target weights decided at the completed close of global bar g (session s, bar b). Reads only features
 * at (s, b, *), regime/breadth at g, and current holdings. Never reads bars > g.
 */
export function mdTargets(
  data: IntradayColumnar,
  f: MdFeatureSet,
  spec: MdStrategySpec,
  s: number,
  b: number,
  state: { weight: Float64Array; entrySession: Int32Array; blocked: (k: number) => boolean },
): MdTarget {
  const N = data.slots;
  const g = f.sessStart[s]! + b;
  if (!mdRiskOn(f, spec, g)) return { weights: new Map(), riskOff: true };
  const eligible: number[] = [];
  for (let k = 0; k < N; k += 1) {
    if (!data.slotFilled[s * N + k] || state.blocked(k)) continue;
    const i = cell(N, s, b, k);
    if (!data.valid[i]) continue;
    let ok = true;
    for (const t of spec.signal.terms) if (!Number.isFinite(f.values[t.feature][i]!)) ok = false;
    if (spec.weighting.mode === "inverse_vol" && !finitePos(f.values.vol_10d[i]!)) ok = false;
    if (ok) eligible.push(k);
  }
  const score = new Map<number, number>();
  for (const k of eligible) score.set(k, 0);
  for (const t of spec.signal.terms) {
    // Cross-sectional z-score (population sd; sd <= 1e-12 -> term contributes 0, never Inf).
    const xs = eligible.map((k) => t.direction * f.values[t.feature][cell(N, s, b, k)]!);
    const n = xs.length;
    if (!n) continue;
    const mean = xs.reduce((a, v) => a + v, 0) / n;
    const sd = Math.sqrt(Math.max(0, xs.reduce((a, v) => a + (v - mean) ** 2, 0) / n));
    if (!(sd > 1e-12)) continue;
    eligible.forEach((k, j) => score.set(k, score.get(k)! + t.weight * ((xs[j]! - mean) / sd)));
  }
  let ranked = [...eligible].sort((a, c) => score.get(c)! - score.get(a)! || a - c);
  if (spec.signal.requirePositiveSignal) ranked = ranked.filter((k) => score.get(k)! > 0);
  const rankOf = new Map(ranked.map((k, r) => [k, r] as const));
  const { topK, rankHysteresis } = spec.selection;
  const protectedSet: number[] = [];
  const minHold = spec.schedule.minHoldSessions;
  for (let k = 0; k < N; k += 1)
    if (state.weight[k]! > 0 && !state.blocked(k) && minHold > 0 && s - state.entrySession[k]! < minHold) protectedSet.push(k);
  const chosen = new Set<number>(protectedSet);
  // Hysteresis: held names stay while ranked inside topK + rankHysteresis (best ranks first).
  const band = ranked.filter((k) => state.weight[k]! > 0 && !chosen.has(k) && rankOf.get(k)! < topK + rankHysteresis);
  for (const k of band) if (chosen.size < topK) chosen.add(k);
  for (const k of ranked) {
    if (chosen.size >= topK) break;
    chosen.add(k);
  }
  const weights = new Map<number, number>();
  let protectedTotal = 0;
  for (const k of protectedSet) {
    const w = Math.min(spec.weighting.maxSingleWeight, state.weight[k]!);
    weights.set(k, w);
    protectedTotal += w;
  }
  const free = [...chosen].filter((k) => !protectedSet.includes(k)).sort((a, c) => (rankOf.get(a) ?? 1e9) - (rankOf.get(c) ?? 1e9) || a - c);
  const raw = free.map((k) => (spec.weighting.mode === "inverse_vol" ? 1 / f.values.vol_10d[cell(N, s, b, k)]! : 1));
  const filled = capFill(raw, Math.max(0, 1 - protectedTotal), spec.weighting.maxSingleWeight);
  free.forEach((k, j) => {
    if (filled[j]! > 0) weights.set(k, filled[j]!);
  });
  return { weights, riskOff: false, scores: score };
}

/** Simulates one evaluation window [fromSession, toSession] (inclusive) starting from cash = 1. */
export function simulateMdWindow(
  data: IntradayColumnar,
  f: MdFeatureSet,
  spec: MdStrategySpec,
  cfg: IntradayEvalConfig,
  fromSession: number,
  toSession: number,
  observer?: MdWindowObserver,
): MdWindowTrace {
  const N = data.slots;
  const fee = cfg.costBpsPerSide / 1e4;
  const pen = cfg.untradedClosePenaltyBps / 1e4;
  const delay = cfg.executionDelayBars;
  const finalG = f.sessStart[toSession]! + data.barCount[toSession]! - 1;
  let cash = 1;
  let h = new Float64Array(N); // value held at mark
  let mark = new Float64Array(N).fill(Number.NaN);
  let entry = new Float64Array(N).fill(Number.NaN);
  let peak = new Float64Array(N).fill(Number.NaN);
  let entrySession = new Int32Array(N).fill(-1);
  let stoppedSession = new Int32Array(N).fill(-1);
  let pend = new Map<number, Pending>();
  let stopPending = new Map<number, number>(); // slot -> fill-from global bar
  const trace: MdWindowTrace = { fromSession, toSession, sessions: [], rebalances: 0, skippedRebalances: 0, riskOffDecisions: 0, investedSum: 0, investedBars: 0, overnightCarries: 0 };
  let firstFillG = Number.POSITIVE_INFINITY;
  let Vprev = 1;
  const value = (): number => {
    let v = cash;
    for (let k = 0; k < N; k += 1) v += h[k]!;
    return v;
  };
  for (let s = fromSession; s <= toSession; s += 1) {
    const res: MdSessionResult = { net: 0, gross: 0, ew: s === fromSession ? 0 : f.ewCloseToClose[s]!, investedMean: 0, entries: 0, exits: 0, untradedCloseExits: 0, stopExits: 0, universeDropExits: 0, turnover: 0, cost: 0 };
    let costPaid = 0;
    let traded = 0;
    // 0. Session boundary remap along the anonymous link.
    if (s > fromSession) {
      const nh = new Float64Array(N);
      const nmark = new Float64Array(N).fill(Number.NaN);
      const nentry = new Float64Array(N).fill(Number.NaN);
      const npeak = new Float64Array(N).fill(Number.NaN);
      const nes = new Int32Array(N).fill(-1);
      const nss = new Int32Array(N).fill(-1);
      const npend = new Map<number, Pending>();
      const nstop = new Map<number, number>();
      const moved = new Uint8Array(N);
      for (let k = 0; k < N; k += 1) {
        if (!data.slotFilled[s * N + k]) continue;
        const p = data.prevSlot[s * N + k]!;
        if (p < 0) continue;
        const fac = data.prevPriceFactor[s * N + k]!;
        moved[p] = 1;
        nh[k] = h[p]!;
        nmark[k] = mark[p]! * fac;
        nentry[k] = entry[p]! * fac;
        npeak[k] = peak[p]! * fac;
        nes[k] = entrySession[p]!;
        nss[k] = stoppedSession[p]!;
        const pd = pend.get(p);
        if (pd) npend.set(k, pd);
        const st = stopPending.get(p);
        if (st !== undefined) nstop.set(k, st);
        if (h[p]! > 0) trace.overnightCarries += 1;
      }
      for (let p = 0; p < N; p += 1) {
        if (moved[p] || !(h[p]! > 0)) continue;
        const q = h[p]!;
        cash += q * (1 - fee - pen);
        costPaid += q * (fee + pen);
        traded += q;
        res.exits += 1;
        res.untradedCloseExits += 1;
        res.universeDropExits += 1;
      }
      h = nh;
      mark = nmark;
      entry = nentry;
      peak = npeak;
      entrySession = nes;
      stoppedSession = nss;
      pend = npend;
      stopPending = nstop;
    }
    const B = data.barCount[s]!;
    let invSum = 0;
    for (let b = 0; b < B; b += 1) {
      const g = f.sessStart[s]! + b;
      // 1. Gap mark to the open.
      for (let k = 0; k < N; k += 1) {
        if (!(h[k]! > 0)) continue;
        const i = cell(N, s, b, k);
        if (data.valid[i] && finitePos(data.open[i]!) && finitePos(mark[k]!)) {
          h[k] = h[k]! * (data.open[i]! / mark[k]!);
          mark[k] = data.open[i]!;
        }
      }
      if (g === finalG) {
        // End of window: liquidate everything at this open; untraded -> mark minus cost and penalty.
        for (let k = 0; k < N; k += 1) {
          if (!(h[k]! > 0)) continue;
          const q = h[k]!;
          const tradedHere = data.valid[cell(N, s, b, k)] === 1;
          const c = tradedHere ? fee : fee + pen;
          cash += q * (1 - c);
          costPaid += q * c;
          traded += q;
          res.exits += 1;
          if (!tradedHere) res.untradedCloseExits += 1;
          h[k] = 0;
        }
        pend = new Map();
        stopPending = new Map();
      } else {
        // 2a. Pending stops (gap-through: filled at this open, never at the stop level).
        for (const [k, at] of [...stopPending]) {
          if (at > g || !data.valid[cell(N, s, b, k)]) continue;
          stopPending.delete(k);
          pend.delete(k);
          if (!(h[k]! > 0)) continue;
          const q = h[k]!;
          cash += q * (1 - fee);
          costPaid += q * fee;
          traded += q;
          h[k] = 0;
          res.exits += 1;
          res.stopExits += 1;
          stoppedSession[k] = s;
        }
        // 2b. Rebalance fills: sells, then buys scaled to cash.
        const due = [...pend].filter(([k, p]) => p.at <= g && data.valid[cell(N, s, b, k)] === 1 && !stopPending.has(k));
        if (due.length) {
          const V = value();
          const buys: Array<[number, number]> = [];
          for (const [k, p] of due) {
            const want = p.w * V;
            const have = h[k]!;
            if (want < have) {
              const d = have - want;
              cash += d * (1 - fee);
              costPaid += d * fee;
              traded += d;
              h[k] = want;
              if (want <= 1e-12 * V) {
                h[k] = 0;
                cash += want;
                res.exits += 1;
              }
            } else if (want > have) buys.push([k, want - have]);
            pend.delete(k);
          }
          const need = buys.reduce((a, [, d]) => a + d, 0);
          const scale = need > 0 ? Math.min(1, cash / (need * (1 + fee))) : 0;
          for (const [k, d] of buys) {
            const amt = d * scale;
            if (!(amt > 0)) continue;
            const o = data.open[cell(N, s, b, k)]!;
            if (!(h[k]! > 0)) {
              res.entries += 1;
              entry[k] = o;
              peak[k] = o;
              entrySession[k] = s;
            }
            mark[k] = o;
            cash -= amt * (1 + fee);
            costPaid += amt * fee;
            traded += amt;
            h[k] = h[k]! + amt;
          }
          if (cash < 0 && cash > -1e-12) cash = 0;
        }
      }
      // 3. Intrabar: mark to the close.
      for (let k = 0; k < N; k += 1) {
        if (!(h[k]! > 0)) continue;
        const i = cell(N, s, b, k);
        if (data.valid[i] && finitePos(data.close[i]!) && finitePos(mark[k]!)) {
          h[k] = h[k]! * (data.close[i]! / mark[k]!);
          mark[k] = data.close[i]!;
        }
      }
      const V = value();
      let inv = 0;
      for (let k = 0; k < N; k += 1) inv += h[k]!;
      invSum += V > 0 ? inv / V : 0;
      if (g >= firstFillG) {
        trace.investedSum += V > 0 ? inv / V : 0;
        trace.investedBars += 1;
      }
      if (g === finalG) continue;
      // 4. Stops on the completed close.
      if (spec.exits.stopMode !== "none") {
        const pct = spec.exits.stopPct!;
        for (let k = 0; k < N; k += 1) {
          if (!(h[k]! > 0) || stopPending.has(k)) continue;
          const i = cell(N, s, b, k);
          if (!data.valid[i]) continue;
          const c = data.close[i]!;
          if (c > peak[k]!) peak[k] = c;
          const ref = spec.exits.stopMode === "fixed" ? entry[k]! : peak[k]!;
          if (c <= ref * (1 - pct)) stopPending.set(k, g + delay);
        }
      }
      // 5. Decision.
      let observed: { target: MdTarget; applied: boolean; wNow: Float64Array } | undefined;
      if (b === spec.schedule.decisionBar && (s - fromSession) % spec.schedule.rebalanceEverySessions === 0 && g + delay < finalG) {
        const wNow = new Float64Array(N);
        for (let k = 0; k < N; k += 1) wNow[k] = V > 0 ? h[k]! / V : 0;
        const target = mdTargets(data, f, spec, s, b, {
          weight: wNow,
          entrySession,
          blocked: (k) => stopPending.has(k) || stoppedSession[k] === s,
        });
        if (target.riskOff) trace.riskOffDecisions += 1;
        const exitToCash = target.riskOff || [...target.weights.values()].every((x) => x === 0);
        let l1 = 0;
        for (let k = 0; k < N; k += 1) l1 += Math.abs((target.weights.get(k) ?? 0) - wNow[k]!);
        if (observer?.decisionBar) observed = { target, applied: false, wNow };
        if (!exitToCash && l1 < spec.schedule.minRebalanceDelta) {
          trace.skippedRebalances += 1;
        } else {
          const next = new Map<number, Pending>();
          for (let k = 0; k < N; k += 1) {
            if (stopPending.has(k)) continue; // B1: a pending stop is never overwritten
            const w = target.weights.get(k) ?? 0;
            if (w > 0 || h[k]! > 0) next.set(k, { w, at: g + delay });
          }
          pend = next;
          trace.rebalances += 1;
          if (firstFillG === Number.POSITIVE_INFINITY) firstFillG = g + delay;
          if (observed) observed.applied = true;
        }
      }
      if (observer?.decisionBar && b === spec.schedule.decisionBar) {
        let wBefore = observed?.wNow;
        if (!wBefore) {
          wBefore = new Float64Array(N);
          for (let k = 0; k < N; k += 1) wBefore[k] = V > 0 ? h[k]! / V : 0;
        }
        observer.decisionBar({
          s,
          g,
          rebalanceDay: observed !== undefined,
          target: observed ? { weights: new Map(observed.target.weights), riskOff: observed.target.riskOff, ...(observed.target.scores ? { scores: new Map(observed.target.scores) } : {}) } : null,
          applied: observed?.applied ?? false,
          weightsBefore: Float64Array.from(wBefore),
          cash,
          holdings: Float64Array.from(h),
          mark: Float64Array.from(mark),
          entry: Float64Array.from(entry),
          peak: Float64Array.from(peak),
          entrySession: Int32Array.from(entrySession),
          stoppedSession: Int32Array.from(stoppedSession),
          stopPending: new Map(stopPending),
          pending: new Map([...pend].map(([k, p]) => [k, { w: p.w, at: p.at }] as const)),
        });
      }
    }
    const Vend = value();
    res.net = Vend / Vprev - 1;
    res.cost = costPaid / Vprev;
    res.gross = res.net + res.cost;
    res.turnover = traded / Vprev;
    res.investedMean = B ? invSum / B : 0;
    trace.sessions.push(res);
    if (observer?.sessionEnd) observer.sessionEnd({ s, cash, holdings: Float64Array.from(h), mark: Float64Array.from(mark), value: Vend });
    Vprev = Vend;
  }
  return trace;
}
