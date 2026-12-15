/**
 * bakeoff500_v2 engine (PAPER / RESEARCH ONLY, zero orders). One generic long-only weight-target engine used by every variant, every control and the live
 * paper code path, so every number compares like with like. A decision uses only bars up to the completed close of day i; the fill is the OPEN of day i+1.
 */
import { BASKET, COSTS, PERIODS_PER_YEAR, START_CAPITAL_USD, refuse, type Market, type Variant } from "./spec";

export interface LaneData {
  /** Calendar dates (YYYY-MM-DD), strictly increasing, identical for every asset. */
  dates: string[];
  assets: string[];
  o: Record<string, number[]>;
  c: Record<string, number[]>;
  /** Optional daily high / low (crypto, used by the limit-order fill model only). */
  h?: Record<string, number[]>;
  l?: Record<string, number[]>;
  /** Cash dividend per share on the ex-date (0 when none). All-zero when o/c are already total-return adjusted. */
  div: Record<string, number[]>;
}
export interface TrIndex {
  Ro: Record<string, number[]>;
  Rc: Record<string, number[]>;
}

export function assertLaneData(d: LaneData): void {
  if (!d.dates.length || !d.assets.length) refuse("lane-data-empty");
  for (let i = 1; i < d.dates.length; i += 1) if (!(d.dates[i]! > d.dates[i - 1]!)) refuse("lane-data-dates-not-increasing");
  for (const a of d.assets) {
    for (const k of ["o", "c", "div"] as const) if (d[k][a]?.length !== d.dates.length) refuse("lane-data-length:" + a + ":" + k);
    for (const k of ["h", "l"] as const) if (d[k] && d[k]![a]?.length !== d.dates.length) refuse("lane-data-length:" + a + ":" + k);
    for (let i = 0; i < d.dates.length; i += 1) {
      const o = d.o[a]![i]!, c = d.c[a]![i]!, v = d.div[a]![i]!;
      if (!(Number.isFinite(o) && o > 0 && Number.isFinite(c) && c > 0 && Number.isFinite(v) && v >= 0)) refuse("lane-data-value:" + a + ":" + i);
    }
  }
}

export function buildTr(d: LaneData): TrIndex {
  assertLaneData(d);
  const Ro: Record<string, number[]> = {};
  const Rc: Record<string, number[]> = {};
  for (const a of d.assets) {
    const o = d.o[a]!, c = d.c[a]!, v = d.div[a]!;
    const ro: number[] = [];
    const rc: number[] = [];
    for (let i = 0; i < o.length; i += 1) {
      const prevRc = i === 0 ? 1 : rc[i - 1]!;
      const prevC = i === 0 ? c[0]! : c[i - 1]!;
      ro.push((prevRc * o[i]!) / prevC);
      rc.push((prevRc * (c[i]! + v[i]!)) / prevC);
    }
    Ro[a] = ro;
    Rc[a] = rc;
  }
  return { Ro, Rc };
}

/** Rewrites prices as a total-return index (dividends folded in) so rules can use plain closes; the result has all-zero dividends. */
export function normalizeToTr(d: LaneData): LaneData {
  const tr = buildTr(d);
  const out: LaneData = { dates: [...d.dates], assets: [...d.assets], o: {}, c: {}, div: {} };
  for (const a of d.assets) {
    out.o[a] = [...tr.Ro[a]!];
    out.c[a] = [...tr.Rc[a]!];
    out.div[a] = d.dates.map(() => 0);
    if (d.h) (out.h ??= {})[a] = [...d.h[a]!];
    if (d.l) (out.l ??= {})[a] = [...d.l[a]!];
  }
  return out;
}

export function truncate(d: LaneData, endIdx: number): LaneData {
  const cut = (m: Record<string, number[]> | undefined): Record<string, number[]> | undefined => {
    if (!m) return undefined;
    const o: Record<string, number[]> = {};
    for (const a of d.assets) o[a] = m[a]!.slice(0, endIdx + 1);
    return o;
  };
  const out: LaneData = { dates: d.dates.slice(0, endIdx + 1), assets: [...d.assets], o: cut(d.o)!, c: cut(d.c)!, div: cut(d.div)! };
  const h = cut(d.h);
  const l = cut(d.l);
  if (h) out.h = h;
  if (l) out.l = l;
  return out;
}

/* ------------------------------- calendar + indicators ------------------------------- */
const DAY_MS = 86_400_000;
export const dowOf = (date: string): number => new Date(date + "T00:00:00Z").getUTCDay();
const epochWeek = (date: string): number => Math.floor(Date.parse(date + "T00:00:00Z") / (7 * DAY_MS));
const sma = (c: readonly number[], i: number, n: number): number => {
  if (i < n - 1) return Number.NaN;
  let s = 0;
  for (let k = i - n + 1; k <= i; k += 1) s += c[k]!;
  return s / n;
};
const ret = (c: readonly number[], i: number, n: number): number => (i < n ? Number.NaN : c[i]! / c[i - n]! - 1);
const rvol = (c: readonly number[], i: number, n: number, p: number): number => {
  if (i < n) return Number.NaN;
  let s = 0, s2 = 0;
  for (let k = i - n + 1; k <= i; k += 1) {
    const x = Math.log(c[k]! / c[k - 1]!);
    s += x;
    s2 += x * x;
  }
  const m = s / n;
  return Math.sqrt(Math.max(0, (s2 - n * m * m) / (n - 1))) * Math.sqrt(p);
};
const quant = (w: number): number => Math.floor(Math.min(1, Math.max(0, w)) * 4 + 1e-9) / 4;

/** Weekdays (Mon-Fri) in a month up to and including this date. */
function weekdayIndex(date: string): number {
  const [y, m, dd] = date.split("-").map(Number) as [number, number, number];
  let n = 0;
  for (let k = 1; k <= dd; k += 1) {
    const w = new Date(Date.UTC(y, m - 1, k)).getUTCDay();
    if (w !== 0 && w !== 6) n += 1;
  }
  return n;
}
function weekdaysInMonth(date: string): number {
  const [y, m] = date.split("-").map(Number) as [number, number];
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return weekdayIndex(y + "-" + String(m).padStart(2, "0") + "-" + String(last).padStart(2, "0"));
}
/** Turn-of-month window: second-to-last weekday of a month through the 2nd weekday of the next (the decision to HOLD is taken at those closes). */
export const inTurnOfMonth = (date: string): boolean => weekdayIndex(date) >= weekdaysInMonth(date) - 1 || weekdayIndex(date) <= 2;

export interface Eval {
  /** Raw signal values (compared in the replay check, not just positions). */
  signals: number[];
  /** Target weights aligned with LaneData.assets; undefined = no decision today. */
  target?: number[];
}
export type Evaluator = (i: number, d: LaneData) => Eval;

export function evaluatorFor(v: Variant): Evaluator {
  const market: Market = v.market;
  const P = PERIODS_PER_YEAR[market];
  const decisionDow = market === "STOCKS" ? 5 : 0;
  const every = Number(v.params.every ?? 1);
  const universe = v.universe;
  const nU = universe.length;
  const isDecision = (d: LaneData, i: number): boolean => dowOf(d.dates[i]!) === decisionDow && epochWeek(d.dates[i]!) % every === 0;
  const mk = (d: LaneData, w: Record<string, number>): number[] => d.assets.map((a) => w[a] ?? 0);
  const bad = (xs: number[]): boolean => xs.some((x) => !Number.isFinite(x));
  switch (v.kind) {
    case "trend":
    case "tsmom":
      return (i, d) => {
        const sig = universe.map((a) => (v.kind === "trend" ? d.c[a]![i]! / sma(d.c[a]!, i, Number(v.params.sma)) - 1 : ret(d.c[a]!, i, Number(v.params.lookback))));
        if (bad(sig) || !isDecision(d, i)) return { signals: sig };
        const w: Record<string, number> = {};
        universe.forEach((a, k) => (w[a] = sig[k]! > 0 ? 1 / nU : 0));
        return { signals: sig, target: mk(d, w) };
      };
    case "voltarget":
      return (i, d) => {
        const a = universe[0]!;
        const vol = rvol(d.c[a]!, i, Number(v.params.volDays), P);
        const wt = quant(Number(v.params.targetVol) / vol);
        if (bad([vol])) return { signals: [vol] };
        return isDecision(d, i) ? { signals: [vol, wt], target: mk(d, { [a]: wt }) } : { signals: [vol, wt] };
      };
    case "trendvol":
      return (i, d) => {
        const a = universe[0]!;
        const tr = d.c[a]![i]! / sma(d.c[a]!, i, Number(v.params.sma)) - 1;
        const vol = rvol(d.c[a]!, i, Number(v.params.volDays), P);
        const wt = tr > 0 ? quant(Number(v.params.targetVol) / vol) : 0;
        if (bad([tr, vol])) return { signals: [tr, vol] };
        return isDecision(d, i) ? { signals: [tr, vol, wt], target: mk(d, { [a]: wt }) } : { signals: [tr, vol, wt] };
      };
    case "rotation":
      return (i, d) => {
        const sig = universe.map((a) => ret(d.c[a]!, i, Number(v.params.lookback)));
        if (bad(sig) || !isDecision(d, i)) return { signals: sig };
        const order = sig.map((s, k) => ({ s, k })).sort((x, y) => y.s - x.s || x.k - y.k).slice(0, Number(v.params.top));
        const w: Record<string, number> = {};
        for (const { s, k } of order) if (s > 0) w[universe[k]!] = 1 / Number(v.params.top);
        return { signals: sig, target: mk(d, w) };
      };
    case "tom":
      return (i, d) => {
        const a = universe[0]!;
        const flag = inTurnOfMonth(d.dates[i]!) ? 1 : 0;
        return { signals: [flag, weekdayIndex(d.dates[i]!)], target: mk(d, { [a]: flag }) };
      };
    case "mom5":
    case "gated":
      return (i, d) => {
        const dow = dowOf(d.dates[i]!);
        let k = -1;
        for (let j = i; j >= Math.max(0, i - 3); j -= 1) if (dowOf(d.dates[j]!) === 1) { k = j; break; }
        const scoreAt = (j: number): number[] => (v.kind === "mom5" ? universe.map((a) => ret(d.c[a]!, j, Number(v.params.lookback))) : [d.c[universe[0]!]![j]! / sma(d.c[universe[0]!]!, j, Number(v.params.sma)) - 1]);
        const sigNow = scoreAt(i);
        if (bad(sigNow)) return { signals: sigNow };
        if (k < 0 || dow > 3 || dow === 0 || dow === 6) return { signals: sigNow, target: mk(d, {}) };
        const sig = scoreAt(k);
        const w: Record<string, number> = {};
        if (v.kind === "mom5") {
          const best = sig.map((s, q) => ({ s, q })).sort((x, y) => y.s - x.s || x.q - y.q)[0]!;
          if (best.s > 0) w[universe[best.q]!] = 1;
        } else if (sig[0]! > 0) w[universe[0]!] = 1;
        return { signals: sigNow, target: mk(d, w) };
      };
    case "weekend":
      return (i, d) => {
        const dow = dowOf(d.dates[i]!);
        return { signals: [dow], target: mk(d, { [universe[0]!]: dow === 5 || dow === 6 || dow === 0 ? 1 : 0 }) };
      };
    case "mom3":
      return (i, d) => {
        const a = universe[0]!;
        const r3 = ret(d.c[a]!, i, 3);
        const r1 = ret(d.c[a]!, i, 1);
        if (bad([r3, r1])) return { signals: [r3, r1] };
        return { signals: [r3, r1], target: mk(d, { [a]: r3 > Number(v.params.threshold) && r1 > 0 ? 1 : 0 }) };
      };
    default:
      return refuse("unknown-kind:" + v.kind);
  }
}

/* ------------------------------- book + simulation ------------------------------- */
export type FillMode = "MARKET" | "LIMIT";

/** The paper execution code path: sizing, fees and fills for one rebalance at the open of day i. Used by the backtest, the live paper stepper and the synthetic round trip. */
export class Book {
  cash: number;
  units: number[];
  held: number[];
  basis: number[];
  fees = 0;
  fills = 0;
  sells = 0;
  realizedNet = 0;
  constructor(readonly assets: readonly string[], startCash: number = START_CAPITAL_USD) {
    this.cash = startCash;
    this.units = assets.map(() => 0);
    this.held = assets.map(() => 0);
    this.basis = assets.map(() => 0);
  }
  value(px: (a: string) => number): number {
    return this.cash + this.assets.reduce((s, a, k) => s + this.units[k]! * px(a), 0);
  }
  rebalance(pending: readonly number[], i: number, d: LaneData, tr: TrIndex, costBps: number, mode: FillMode): void {
    const cost = costBps / 10_000;
    const A = this.assets;
    const V = this.value((a) => tr.Ro[a]![i]!);
    const buys: Array<{ k: number; spend: number; price: number }> = [];
    for (let k = 0; k < A.length; k += 1) {
      const a = A[k]!;
      if (Math.abs(pending[k]! - this.held[k]!) <= 1e-9) continue;
      const ro = tr.Ro[a]![i]!;
      const delta = pending[k]! * V - this.units[k]! * ro;
      const limit = mode === "LIMIT" ? d.c[a]![i - 1]! : Number.NaN; // raw level, used only for the trade-through test
      const limitPx = mode === "LIMIT" ? tr.Rc[a]![i - 1]! : Number.NaN; // the same price in total-return-index units (crypto has no dividends)
      if (delta < 0) {
        const q = pending[k]! === 0 ? this.units[k]! : Math.min(this.units[k]!, -delta / ro);
        let price = ro;
        if (mode === "LIMIT") {
          if (!(d.h && d.h[a]![i]! > limit)) continue;
          price = limitPx;
        }
        const gross = q * price;
        const proceeds = gross * (1 - cost);
        const basisSold = this.units[k]! > 0 ? this.basis[k]! * (q / this.units[k]!) : 0;
        this.cash += proceeds;
        this.fees += gross * cost;
        this.realizedNet += proceeds - basisSold;
        this.basis[k] = this.basis[k]! - basisSold;
        this.units[k] = this.units[k]! - q;
        this.held[k] = pending[k]!;
        this.fills += 1;
        this.sells += 1;
      } else if (delta > 0) {
        let price = ro;
        if (mode === "LIMIT") {
          if (!(d.l && d.l[a]![i]! < limit)) continue;
          price = limitPx;
        }
        buys.push({ k, spend: delta, price });
      }
    }
    const need = buys.reduce((s, b) => s + b.spend, 0);
    const scale = need > this.cash ? this.cash / need : 1;
    for (const b of buys) {
      const spend = b.spend * scale;
      const q = spend / (1 + cost) / b.price;
      this.cash -= spend;
      this.fees += spend - spend / (1 + cost);
      this.units[b.k] = this.units[b.k]! + q;
      this.basis[b.k] = this.basis[b.k]! + spend;
      this.held[b.k] = pending[b.k]!;
      this.fills += 1;
    }
  }
}

export interface SimOpts {
  costBps: number;
  mode?: FillMode;
  startIdx: number;
  endIdx?: number;
  /** Per-strategy halt: stop at the close once drawdown from peak equity reaches this fraction; the position is sold at the next open and tracking continues. */
  haltDrawdown?: number;
  /** Portfolio-cap halt: stop at this index (close) regardless of drawdown. */
  haltAtIdx?: number;
  startCash?: number;
}
export interface SimResult {
  startIdx: number;
  endIdx: number;
  equity: number[];
  rets: number[];
  exposure: number[];
  path: number[][];
  evals: Eval[];
  fills: number;
  sells: number;
  fees: number;
  realizedNet: number;
  finalNetUsd: number;
  maxDrawdown: number;
  haltedAtIdx: number | null;
  pendingTarget: number[] | undefined;
  heldAtEnd: number[];
}

export const maxDrawdownOf = (eq: readonly number[]): number => {
  let peak = eq[0] ?? 0;
  let dd = 0;
  for (const v of eq) {
    peak = Math.max(peak, v);
    if (peak > 0) dd = Math.max(dd, (peak - v) / peak);
  }
  return dd;
};

/** Incremental paper state. The backtest, the live paper stepper and the replay check all advance it through liveStep, so there is one execution path. */
export interface LiveState {
  book: Book;
  pending: number[] | undefined;
  peak: number;
  halted: number | null;
  equity: number[];
  rets: number[];
  exposure: number[];
  path: number[][];
  evals: Eval[];
  startCash: number;
}
export function newLive(assets: readonly string[], startCash: number = START_CAPITAL_USD): LiveState {
  return { book: new Book(assets, startCash), pending: undefined, peak: startCash, halted: null, equity: [], rets: [], exposure: [], path: [], evals: [], startCash };
}

/** Advances the state by exactly one completed daily bar i: fill yesterday's pending target at the OPEN of i, mark the CLOSE, apply halts, then decide for tomorrow. */
export function liveStep(st: LiveState, d: LaneData, tr: TrIndex, ev: Evaluator, i: number, o: SimOpts): void {
  const mode = o.mode ?? "MARKET";
  const zero = d.assets.map(() => 0);
  const first = st.equity.length === 0;
  if (st.pending && !first) st.book.rebalance(st.pending, i, d, tr, o.costBps, mode);
  const vClose = st.book.value((a) => tr.Rc[a]![i]!);
  st.rets.push(vClose / (first ? st.startCash : st.equity[st.equity.length - 1]!) - 1);
  st.equity.push(vClose);
  st.exposure.push(vClose > 0 ? (vClose - st.book.cash) / vClose : 0);
  st.path.push([...st.book.held]);
  st.peak = Math.max(st.peak, vClose);
  if (st.halted === null && ((o.haltDrawdown !== undefined && st.peak > 0 && (st.peak - vClose) / st.peak >= o.haltDrawdown) || (o.haltAtIdx !== undefined && i >= o.haltAtIdx))) st.halted = i;
  if (st.halted !== null) {
    st.pending = zero;
    st.evals.push({ signals: [] });
    return;
  }
  const e = ev(i, d);
  st.evals.push(e);
  st.pending = e.target ? [...e.target] : undefined;
}

export function simulate(d: LaneData, tr: TrIndex, ev: Evaluator, o: SimOpts): SimResult {
  const n = d.dates.length;
  const endIdx = o.endIdx ?? n - 1;
  const startCash = o.startCash ?? START_CAPITAL_USD;
  if (!(o.startIdx >= 0 && o.startIdx <= endIdx && endIdx < n)) refuse("sim-window");
  const st = newLive(d.assets, startCash);
  for (let i = o.startIdx; i <= endIdx; i += 1) liveStep(st, d, tr, ev, i, o);
  const book = st.book;
  const finalNetUsd = book.cash + book.assets.reduce((s, a, k) => s + book.units[k]! * tr.Rc[a]![endIdx]! * (1 - o.costBps / 10_000), 0);
  return { startIdx: o.startIdx, endIdx, equity: st.equity, rets: st.rets, exposure: st.exposure, path: st.path, evals: st.evals, fills: book.fills, sells: book.sells, fees: book.fees, realizedNet: book.realizedNet, finalNetUsd, maxDrawdown: maxDrawdownOf([startCash, ...st.equity]), haltedAtIdx: st.halted, pendingTarget: st.pending, heldAtEnd: [...book.held] };
}

/** Daily returns of a held-target path (market fills at the open of any day the path changes): the random-timing null engine. */
export function runPath(d: LaneData, tr: TrIndex, path: readonly number[][], shift: number, costBps: number, startIdx: number): number[] {
  const n = path.length;
  const book = new Book(d.assets);
  const rets: number[] = [];
  let prev: number = START_CAPITAL_USD;
  for (let k = 0; k < n; k += 1) {
    const i = startIdx + k;
    const tgt = path[(k + shift) % n]!;
    let changed = false;
    for (let q = 0; q < tgt.length; q += 1) if (Math.abs(tgt[q]! - book.held[q]!) > 1e-9) { changed = true; break; }
    if (changed) book.rebalance(tgt, i, d, tr, costBps, "MARKET");
    const v = book.value((a) => tr.Rc[a]![i]!);
    rets.push(v / prev - 1);
    prev = v;
  }
  return rets;
}

export interface BhResult {
  equity: number[];
  rets: number[];
  finalNetUsd: number;
  maxDrawdown: number;
}
/** Static buy and hold of the equal-weighted basket at fraction x (rest cash), filled at the open of fillIdx, same costs. */
export function buyHold(d: LaneData, tr: TrIndex, basket: readonly string[], x: number, costBps: number, startIdx: number, endIdx: number): BhResult {
  const cost = costBps / 10_000;
  const fillIdx = startIdx + 1;
  const spend = (START_CAPITAL_USD * x) / basket.length;
  const units = basket.map((a) => spend / (1 + cost) / tr.Ro[a]![fillIdx]!);
  const cash = START_CAPITAL_USD * (1 - x) - 0;
  const equity: number[] = [];
  const rets: number[] = [];
  let prev: number = START_CAPITAL_USD;
  for (let i = startIdx; i <= endIdx; i += 1) {
    const v = i < fillIdx ? START_CAPITAL_USD : cash + basket.reduce((s, a, k) => s + units[k]! * tr.Rc[a]![i]!, 0);
    equity.push(v);
    rets.push(v / prev - 1);
    prev = v;
  }
  const finalNetUsd = cash + basket.reduce((s, a, k) => s + units[k]! * tr.Rc[a]![endIdx]! * (1 - cost), 0);
  return { equity, rets, finalNetUsd, maxDrawdown: maxDrawdownOf([START_CAPITAL_USD, ...equity]) };
}

/* ------------------------------- stats ------------------------------- */
export const mean = (xs: readonly number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : Number.NaN);
export const sd = (xs: readonly number[]): number => {
  if (xs.length < 2) return Number.NaN;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
};
export const sharpe = (rets: readonly number[], p: number): number => {
  const s = sd(rets);
  return s > 0 ? (mean(rets) / s) * Math.sqrt(p) : 0;
};
export const nearestRank = (sorted: readonly number[], q: number): number => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))]! : Number.NaN);
export function cagrOf(finalOverStart: number, days: number): number {
  return finalOverStart > 0 && days > 0 ? finalOverStart ** (365.25 / days) - 1 : -1;
}
export const marketCosts = (m: Market): { marketBps: number; limitBps: number | null } => COSTS[m];
export const basketOf = (m: Market): readonly string[] => BASKET[m];
export const calDays = (a: string, b: string): number => (Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / DAY_MS;

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface NullResult {
  shifts: number;
  sharpeP50: number;
  sharpeP90: number;
  finalP50: number;
  finalP90: number;
  /** Share of null shifts with Sharpe >= the strategy's. */
  pValueSharpe: number;
}
/** Circular-shift random-timing null: keeps exposure, trade count and holding times exactly (sampled to at most maxShifts, seeded). */
export function randomTimingNull(d: LaneData, tr: TrIndex, path: readonly number[][], costBps: number, startIdx: number, p: number, strategySharpe: number, seed: number, maxShifts = 500): NullResult {
  const n = path.length;
  const all = Array.from({ length: Math.max(0, n - 1) }, (_, k) => k + 1);
  const rng = mulberry32(seed);
  const pick = all.length <= maxShifts ? all : (() => {
    const a = [...all];
    for (let k = a.length - 1; k > 0; k -= 1) {
      const j = Math.floor(rng() * (k + 1));
      [a[k], a[j]] = [a[j]!, a[k]!];
    }
    return a.slice(0, maxShifts).sort((x, y) => x - y);
  })();
  const sh: number[] = [];
  const fin: number[] = [];
  for (const s of pick) {
    const r = runPath(d, tr, path, s, costBps, startIdx);
    sh.push(sharpe(r, p));
    fin.push(START_CAPITAL_USD * r.reduce((v, x) => v * (1 + x), 1));
  }
  sh.sort((a, b) => a - b);
  fin.sort((a, b) => a - b);
  return { shifts: pick.length, sharpeP50: nearestRank(sh, 0.5), sharpeP90: nearestRank(sh, 0.9), finalP50: nearestRank(fin, 0.5), finalP90: nearestRank(fin, 0.9), pValueSharpe: sh.length ? sh.filter((x) => x >= strategySharpe).length / sh.length : Number.NaN };
}
