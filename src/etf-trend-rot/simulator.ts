// Causal monthly trend rotation, costs, FIFO tax stat, benchmarks, exact circular-shift timing null and the dev gate.
import { ASSETS, CASH, RISKY, type Asset } from "./spec";
import { annualizedSharpe, cagr, excessSharpe, finalValue, maxDrawdown, mean, percentileNearestRank } from "./stats";

export type Prices = Record<Asset, Map<string, number>>;
const N = ASSETS.length;
const IDX = Object.fromEntries(ASSETS.map((a, i) => [a, i])) as Record<Asset, number>;
const SHY = IDX[CASH];

export interface Calendar {
  /** dates present for all six ETFs, ascending */
  dates: string[];
  months: string[];
  monthEnd: string[];
  firstDay: string[];
}

/** Intersection calendar over all six ETFs (every date must carry a price for every asset). */
export function buildCalendar(prices: Prices): Calendar {
  let common: Set<string> | undefined;
  for (const a of ASSETS) {
    const keys = new Set(prices[a].keys());
    common = common ? new Set([...common].filter((d) => keys.has(d))) : keys;
  }
  const dates = [...(common ?? [])].sort();
  const months: string[] = [];
  const monthEnd: string[] = [];
  const firstDay: string[] = [];
  for (const d of dates) {
    const m = d.slice(0, 7);
    if (months.at(-1) !== m) {
      months.push(m);
      firstDay.push(d);
      monthEnd.push(d);
    } else monthEnd[monthEnd.length - 1] = d;
  }
  return { dates, months, monthEnd, firstDay };
}

const nextMonth = (m: string): string => {
  const [y, mo] = m.split("-").map(Number) as [number, number];
  return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, "0")}`;
};

export interface Decision {
  month: string;
  decisionDate: string;
  execDate: string;
  /** ON flags for SPY, EFA, IEF, VNQ, GLD */
  on: boolean[];
}

export const LOOKBACK = 10;

/** ON iff the close at t_end(m) is strictly above the mean of the last 10 month-end closes including t_end(m). Uses only data up to t_end(m). */
export function signalOn(monthEndCloses: readonly number[]): boolean {
  if (monthEndCloses.length !== LOOKBACK) return false;
  const last = monthEndCloses[LOOKBACK - 1]!;
  return last > mean(monthEndCloses);
}

/** One decision per month from the first month with 10 month-end closes; each executes at the first trading day of the next calendar month (decisions without such a day are not built). */
export function buildDecisions(prices: Prices, cal: Calendar): Decision[] {
  const out: Decision[] = [];
  for (let k = LOOKBACK - 1; k < cal.months.length; k += 1) {
    const nm = nextMonth(cal.months[k]!);
    if (cal.months[k + 1] !== nm) break;
    const on = RISKY.map((a) => {
      const closes: number[] = [];
      for (let j = k - LOOKBACK + 1; j <= k; j += 1) closes.push(prices[a].get(cal.monthEnd[j]!)!);
      return signalOn(closes);
    });
    out.push({ month: cal.months[k]!, decisionDate: cal.monthEnd[k]!, execDate: cal.firstDay[k + 1]!, on });
  }
  return out;
}

export interface Period {
  label: string;
  start: string;
  end: string;
}
export function buildPeriods(decisions: readonly Decision[], cal: Calendar): Period[] {
  const lastDate = cal.dates.at(-1)!;
  return decisions.map((d, j) => ({ label: d.execDate.slice(0, 7), start: d.execDate, end: decisions[j + 1]?.execDate ?? lastDate }));
}

export const weightsFromSignal = (on: readonly boolean[]): number[] => {
  const w = new Array<number>(N).fill(0);
  let off = 0;
  on.forEach((o, i) => {
    if (o) w[i] = 0.2;
    else off += 1;
  });
  w[SHY] = 0.2 * off;
  return w;
};
export const SIXTY_FORTY = (() => {
  const w = new Array<number>(N).fill(0);
  w[IDX.SPY] = 0.6;
  w[IDX.IEF] = 0.4;
  return w;
})();
export const EW5 = (() => {
  const w = new Array<number>(N).fill(0);
  for (const a of RISKY) w[IDX[a]] = 0.2;
  return w;
})();
export const SPY_ONLY = (() => {
  const w = new Array<number>(N).fill(0);
  w[IDX.SPY] = 1;
  return w;
})();

export interface TaxStat {
  shortTermPositiveGains: number;
  longTermPositiveGains: number;
  shortTermShareOfPositiveGains: number;
  netRealizedShortTerm: number;
  netRealizedLongTerm: number;
}
export interface SimResult {
  net: number[];
  gross: number[];
  cost: number[];
  turnover: number[];
  tax: TaxStat;
}

const daysBetween = (a: string, b: string): number => (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000;

interface Lot {
  units: number;
  px: number;
  date: string;
}

/**
 * Rebalance to `targets[j]` at the close of each period start. cost = bps/1e4 x sum |target - drifted pre-trade weight| (first period drifts from all cash).
 * buyAndHold keeps drifted weights after the first period. Net period return = (1 - cost)(1 + sum target_i r_i) - 1. FIFO lots track the < 365 day share.
 */
export function simulate(targets: readonly (readonly number[])[], periods: readonly Period[], prices: Prices, bpsPerSide: number, buyAndHold = false): SimResult {
  const lots: Lot[][] = ASSETS.map(() => []);
  const net: number[] = [];
  const gross: number[] = [];
  const cost: number[] = [];
  const turnover: number[] = [];
  let wPre = new Array<number>(N).fill(0);
  let v = 1;
  const tax = { stPos: 0, ltPos: 0, stNet: 0, ltNet: 0 };
  periods.forEach((p, j) => {
    const px0 = ASSETS.map((a) => prices[a].get(p.start)!);
    const px1 = ASSETS.map((a) => prices[a].get(p.end)!);
    const r = px1.map((x, i) => x / px0[i]! - 1);
    const target = buyAndHold && j > 0 ? wPre : (targets[j] as number[]);
    const delta = target.reduce((s, w, i) => s + Math.abs(w - wPre[i]!), 0);
    const c = (bpsPerSide / 1e4) * delta;
    // FIFO lot accounting at the start-of-period close, before cost scaling
    for (let i = 0; i < N; i += 1) {
      const hv = wPre[i]! * v;
      const t = target[i]! * v;
      if (t < hv - 1e-15) {
        let sellUnits = (hv - t) / px0[i]!;
        const q = lots[i]!;
        while (sellUnits > 1e-15 && q.length > 0) {
          const lot = q[0]!;
          const take = Math.min(lot.units, sellUnits);
          const gain = take * (px0[i]! - lot.px);
          const short = daysBetween(lot.date, p.start) < 365;
          if (short) {
            tax.stNet += gain;
            if (gain > 0) tax.stPos += gain;
          } else {
            tax.ltNet += gain;
            if (gain > 0) tax.ltPos += gain;
          }
          lot.units -= take;
          sellUnits -= take;
          if (lot.units <= 1e-15) q.shift();
        }
      } else if (t > hv + 1e-15) lots[i]!.push({ units: (t - hv) / px0[i]!, px: px0[i]!, date: p.start });
    }
    if (c > 0) for (const q of lots) for (const lot of q) lot.units *= 1 - c;
    const g = target.reduce((s, w, i) => s + w * r[i]!, 0);
    const n = (1 - c) * (1 + g) - 1;
    v *= 1 - c;
    v *= 1 + g;
    gross.push(g);
    net.push(n);
    cost.push(c);
    turnover.push(delta);
    wPre = target.map((w, i) => (w * (1 + r[i]!)) / (1 + g));
  });
  const posTotal = tax.stPos + tax.ltPos;
  return {
    net,
    gross,
    cost,
    turnover,
    tax: { shortTermPositiveGains: tax.stPos, longTermPositiveGains: tax.ltPos, shortTermShareOfPositiveGains: posTotal > 0 ? tax.stPos / posTotal : Number.NaN, netRealizedShortTerm: tax.stNet, netRealizedLongTerm: tax.ltNet },
  };
}

export const shyReturns = (periods: readonly Period[], prices: Prices): number[] => periods.map((p) => prices[CASH].get(p.end)! / prices[CASH].get(p.start)! - 1);

export interface PathMetrics {
  cagr: number;
  totalReturn: number;
  sharpe: number;
  sharpeRaw: number;
  mdd: number;
  periodCount: number;
}
export function pathMetrics(net: readonly number[], shy: readonly number[], calendarDays: number): PathMetrics {
  const fv = finalValue(net);
  return { cagr: cagr(fv, calendarDays), totalReturn: fv - 1, sharpe: excessSharpe(net, shy), sharpeRaw: annualizedSharpe(net), mdd: maxDrawdown(net), periodCount: net.length };
}

/** Exact timing null: for every s = 1..M-1 the signal row of period j is row (j+s) mod M. Returns the net excess Sharpe of every shift. */
export function circularShiftSharpes(decisions: readonly Decision[], periods: readonly Period[], prices: Prices, bps: number, shy: readonly number[]): number[] {
  const M = decisions.length;
  const out: number[] = [];
  for (let s = 1; s < M; s += 1) {
    const targets = decisions.map((_, j) => weightsFromSignal(decisions[(j + s) % M]!.on));
    out.push(excessSharpe(simulate(targets, periods, prices, bps).net, shy));
  }
  return out;
}

export interface CostCase {
  strat: PathMetrics;
  spy: PathMetrics;
  sixty: PathMetrics;
  ew: PathMetrics;
  nullP90: number;
  nullP: number;
  nullShifts: number;
}
export interface GateInput {
  x1: CostCase;
  x2: CostCase;
  ex2008: { strat: number; sixty: number };
}
export interface Gates {
  g1: boolean;
  g2: boolean;
  g3: boolean;
  g4: boolean;
  g5: boolean;
}

const f = Number.isFinite;
export function gatesOneToThree(c: CostCase): { g1: boolean; g2: boolean; g3: boolean } {
  const g1 = f(c.strat.cagr) && f(c.sixty.cagr) && f(c.strat.sharpe) && f(c.sixty.sharpe) && f(c.ew.sharpe) && c.strat.cagr >= c.sixty.cagr && c.strat.sharpe >= c.sixty.sharpe && c.strat.sharpe >= c.ew.sharpe;
  const g2 = f(c.strat.mdd) && f(c.spy.mdd) && f(c.sixty.mdd) && c.strat.mdd <= 0.6 * c.spy.mdd && c.strat.mdd <= 0.8 * c.sixty.mdd;
  const g3 = f(c.strat.sharpe) && f(c.nullP90) && c.strat.sharpe > c.nullP90;
  return { g1, g2, g3 };
}

export function decideGates(i: GateInput): { status: "DEV_PASS" | "DEV_KILL"; gates: Gates; reasons: string[] } {
  const a = gatesOneToThree(i.x1);
  const b = gatesOneToThree(i.x2);
  const g5 = f(i.ex2008.strat) && f(i.ex2008.sixty) && i.ex2008.strat >= i.ex2008.sixty;
  const gates: Gates = { g1: a.g1, g2: a.g2, g3: a.g3, g4: b.g1 && b.g2 && b.g3, g5 };
  const reasons = (Object.entries(gates) as Array<[string, boolean]>).filter(([, ok]) => !ok).map(([k]) => `gate ${k.slice(1)} failed`);
  return { status: reasons.length === 0 ? "DEV_PASS" : "DEV_KILL", gates, reasons };
}

export interface FullEvaluation {
  decisionsCount: number;
  firstDecisionMonth: string;
  firstExecDate: string;
  finalMarkDate: string;
  calendarDays: number;
  firstCommonDate: string;
  commonTradingDays: number;
  cases: { x1: CaseDetail; x2: CaseDetail };
  ex2008: { strat: number; sixty: number; periodsRemoved: number };
  tax: TaxStat;
  avgMonthlyTurnover: number;
  onShare: Record<string, number>;
  gateInput: GateInput;
}
export interface CaseDetail extends CostCase {
  shy: PathMetrics;
  nullShiftSharpes: { min: number; median: number; max: number; mean: number };
}

export function evaluateAll(prices: Prices, cal: Calendar): FullEvaluation {
  const decisions = buildDecisions(prices, cal);
  const periods = buildPeriods(decisions, cal);
  const shy = shyReturns(periods, prices);
  const days = daysBetween(periods[0]!.start, periods.at(-1)!.end);
  const stratTargets = decisions.map((d) => weightsFromSignal(d.on));
  const caseFor = (bps: number): { detail: CaseDetail; strat: SimResult; sixty: SimResult } => {
    const strat = simulate(stratTargets, periods, prices, bps);
    const spy = simulate(periods.map(() => SPY_ONLY), periods, prices, bps, true);
    const sixty = simulate(periods.map(() => SIXTY_FORTY), periods, prices, bps);
    const ew = simulate(periods.map(() => EW5), periods, prices, bps);
    const shifts = circularShiftSharpes(decisions, periods, prices, bps, shy);
    const actual = excessSharpe(strat.net, shy);
    const sorted = [...shifts].sort((x, y) => x - y);
    const detail: CaseDetail = {
      strat: pathMetrics(strat.net, shy, days),
      spy: pathMetrics(spy.net, shy, days),
      sixty: pathMetrics(sixty.net, shy, days),
      ew: pathMetrics(ew.net, shy, days),
      shy: pathMetrics(shy, shy, days),
      nullP90: percentileNearestRank(shifts, 0.9),
      nullP: shifts.length > 0 && shifts.every(f) && f(actual) ? shifts.filter((x) => x >= actual).length / shifts.length : Number.NaN,
      nullShifts: shifts.length,
      nullShiftSharpes: { min: sorted[0] ?? Number.NaN, median: sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)]! : Number.NaN, max: sorted.at(-1) ?? Number.NaN, mean: mean(shifts) },
    };
    return { detail, strat, sixty };
  };
  const one = caseFor(3);
  const two = caseFor(6);
  const keep = periods.map((p) => !p.label.startsWith("2008-"));
  const sel = (xs: readonly number[]): number[] => xs.filter((_, i) => keep[i]);
  const ex2008 = { strat: excessSharpe(sel(one.strat.net), sel(shy)), sixty: excessSharpe(sel(one.sixty.net), sel(shy)), periodsRemoved: keep.filter((k) => !k).length };
  const onShare: Record<string, number> = {};
  RISKY.forEach((a, i) => (onShare[a] = decisions.filter((d) => d.on[i]).length / decisions.length));
  return {
    decisionsCount: decisions.length,
    firstDecisionMonth: decisions[0]!.month,
    firstExecDate: periods[0]!.start,
    finalMarkDate: periods.at(-1)!.end,
    calendarDays: days,
    firstCommonDate: cal.dates[0]!,
    commonTradingDays: cal.dates.length,
    cases: { x1: one.detail, x2: two.detail },
    ex2008,
    tax: one.strat.tax,
    avgMonthlyTurnover: mean(one.strat.turnover.slice(1)),
    onShare,
    gateInput: { x1: one.detail, x2: two.detail, ex2008: { strat: ex2008.strat, sixty: ex2008.sixty } },
  };
}
