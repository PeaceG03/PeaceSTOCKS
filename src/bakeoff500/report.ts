/**
 * bakeoff500_v1 reports (PAPER / RESEARCH ONLY, aggregate-only, zero orders): the dev backtest report, the forward replay report (one line per lane for the
 * existing daily paper report), and the locked decision rule. Everything is a deterministic replay from frozen specs; there is no ledger, no order and no state.
 */
import { buildTr, buyAndHold, holdSessions, randomTiming, ruleFor, simulate, warmupOf, type BuyHoldResult, type LaneData, type RandomControl, type SimResult } from "./engine";
import { COST_MULTIPLIERS, FORWARD_FINAL_DAYS, FORWARD_MIN_DAYS, FORWARD_MIN_ROUND_TRIPS, LANE_SPECS, MONTHLY_TARGET_USD, PAPER_HEADER, RANDOM_RESAMPLES, SPEC_HASHES, START_CAPITAL_USD, STAMPS, DEV_END_DATE, SEALED_FROM_DATE, refuse, type LaneId } from "./spec";
import { dataSha256 } from "./data";

export const DEV_REPORT_SCHEMA = "bakeoff500-dev-report-v1" as const;
export const FORWARD_REPORT_SCHEMA = "bakeoff500-forward-report-v1" as const;

const r2 = (x: number): number => Math.round(x * 100) / 100;
const r4 = (x: number): number => Math.round(x * 10_000) / 10_000;
export const seedOf = (lane: LaneId): number => parseInt(SPEC_HASHES[lane].slice(0, 8), 16);
const REF_ASSET: Record<LaneId, string> = { STOCKS: "SPY", CRYPTO: "BTC-USD" };

export interface LaneRun {
  lane: LaneId;
  costBpsPerSide: number;
  multiplier: number;
  strategy: SimResult;
  buyHoldEw: BuyHoldResult;
  buyHoldRef: BuyHoldResult;
  random: RandomControl | null;
}

export function runLane(lane: LaneId, d: LaneData, startIdx: number, multiplier: number): LaneRun {
  const spec = LANE_SPECS[lane];
  const costBpsPerSide = spec.costBpsPerSide * multiplier;
  const tr = buildTr(d);
  const strategy = simulate({ d, tr, rule: ruleFor(lane), costBpsPerSide, startIdx });
  const fillIdx = startIdx + 1;
  const buyHoldEw = buyAndHold({ d, tr, assets: spec.universe, costBpsPerSide, startIdx, fillIdx });
  const buyHoldRef = buyAndHold({ d, tr, assets: [REF_ASSET[lane]], costBpsPerSide, startIdx, fillIdx });
  const holds = holdSessions(strategy.roundTrips, d.dates.length);
  const random = holds.length
    ? randomTiming({ d, tr, universe: spec.universe, holds, costBpsPerSide, fillIdx, seed: seedOf(lane), resamples: RANDOM_RESAMPLES, strategyFinalUsd: strategy.finalNetUsd })
    : null;
  return { lane, costBpsPerSide, multiplier, strategy, buyHoldEw, buyHoldRef, random };
}

export interface MonthRow {
  month: string;
  usd: number;
}
/** Calendar-month P&L in USD from a close-marked equity series that starts at `startCash` (first and last months may be partial). */
export function monthlyUsd(dates: readonly string[], startIdx: number, equityClose: readonly number[], startCash: number = START_CAPITAL_USD): MonthRow[] {
  const rows: MonthRow[] = [];
  let prevEnd = startCash;
  let cur: string | undefined;
  let curEnd = startCash;
  equityClose.forEach((eq, k) => {
    const m = dates[startIdx + k]!.slice(0, 7);
    if (cur !== undefined && m !== cur) {
      rows.push({ month: cur, usd: curEnd - prevEnd });
      prevEnd = curEnd;
    }
    cur = m;
    curEnd = eq;
  });
  if (cur !== undefined) rows.push({ month: cur, usd: curEnd - prevEnd });
  return rows;
}

const median = (xs: number[]): number => {
  if (!xs.length) return Number.NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

export interface CostView {
  costBpsPerSide: number;
  multiplier: number;
  strategy: {
    finalNetUsd: number;
    netPnlUsd: number;
    returnPct: number;
    maxDrawdownPct: number;
    roundTrips: number;
    winRatePct: number | null;
    avgHoldSessions: number | null;
    roundTripsPerMonth: number;
    months: number;
    meanMonthlyUsd: number;
    medianMonthlyUsd: number;
    monthsAtOrAboveTargetMin: number;
    monthsPositive: number;
    monthlyUsd: MonthRow[];
  };
  buyHoldEwFinalNetUsd: number;
  buyHoldRefFinalNetUsd: number;
  random: { resamples: number; p10Usd: number; p50Usd: number; p90Usd: number; pValueGeStrategy: number } | null;
  beatsBuyHoldEw: boolean;
  beatsRandomP90: boolean;
}

export function costView(run: LaneRun, d: LaneData, startIdx: number): CostView {
  const s = run.strategy;
  const monthly = monthlyUsd(d.dates, startIdx, s.equityClose).map((m) => ({ month: m.month, usd: r2(m.usd) }));
  const calMonths = Math.max(1e-9, (Date.parse(d.dates.at(-1)! + "T00:00:00Z") - Date.parse(d.dates[startIdx]! + "T00:00:00Z")) / (86_400_000 * 30.4375));
  const holds = holdSessions(s.roundTrips, d.dates.length);
  const wins = s.roundTrips.filter((t) => t.netReturn > 0).length;
  const usd = monthly.map((m) => m.usd);
  return {
    costBpsPerSide: run.costBpsPerSide,
    multiplier: run.multiplier,
    strategy: {
      finalNetUsd: r2(s.finalNetUsd),
      netPnlUsd: r2(s.finalNetUsd - START_CAPITAL_USD),
      returnPct: r2((s.finalNetUsd / START_CAPITAL_USD - 1) * 100),
      maxDrawdownPct: r2(s.maxDrawdown * 100),
      roundTrips: s.roundTrips.length,
      winRatePct: s.roundTrips.length ? r2((wins / s.roundTrips.length) * 100) : null,
      avgHoldSessions: holds.length ? r2(holds.reduce((a, b) => a + b, 0) / holds.length) : null,
      roundTripsPerMonth: r2(s.roundTrips.length / calMonths),
      months: monthly.length,
      meanMonthlyUsd: r2(usd.reduce((a, b) => a + b, 0) / Math.max(1, usd.length)),
      medianMonthlyUsd: r2(median(usd)),
      monthsAtOrAboveTargetMin: usd.filter((v) => v >= MONTHLY_TARGET_USD.min).length,
      monthsPositive: usd.filter((v) => v > 0).length,
      monthlyUsd: monthly,
    },
    buyHoldEwFinalNetUsd: r2(run.buyHoldEw.finalNetUsd),
    buyHoldRefFinalNetUsd: r2(run.buyHoldRef.finalNetUsd),
    random: run.random ? { resamples: run.random.resamples, p10Usd: r2(run.random.p10), p50Usd: r2(run.random.p50), p90Usd: r2(run.random.p90), pValueGeStrategy: r4(run.random.pValue) } : null,
    beatsBuyHoldEw: s.finalNetUsd > run.buyHoldEw.finalNetUsd,
    beatsRandomP90: run.random ? run.random.beatsP90 : false,
  };
}

export interface DevReport {
  schema: typeof DEV_REPORT_SCHEMA;
  laneId: string;
  lane: LaneId;
  specHash: string;
  proven: false;
  liveReady: false;
  paperOnly: true;
  liveOrders: 0;
  sealedHoldoutTouched: false;
  window: { devEnd: string; sealedHoldoutFrom: string; dataFirstDate: string; dataLastDate: string; evalStartDate: string; sessions: number; evalSessions: number };
  dataSha256: string;
  dataSource: string;
  results: CostView[];
  devGate: { beatsBuyHoldEwAtAllCosts: boolean; beatsRandomP90AtAllCosts: boolean; verdict: "DEV_PASS" | "DEV_KILL"; informationalOnly: true };
  caveats: string[];
}

export function buildDevReport(lane: LaneId, d: LaneData, dataSource: string): DevReport {
  const spec = LANE_SPECS[lane];
  const last = d.dates.at(-1)!;
  if (last > DEV_END_DATE) return refuse("dev-data-past-dev-end");
  const startIdx = lane === "STOCKS" ? warmupOf(lane) : d.dates.indexOf(spec.data.evalStart);
  if (startIdx < 0) return refuse("dev-eval-start-not-in-data");
  const needed = warmupOf(lane);
  if (startIdx < needed) return refuse("dev-insufficient-warmup");
  const results = COST_MULTIPLIERS.map((m) => costView(runLane(lane, d, startIdx, m), d, startIdx));
  const beatsBh = results.every((r) => r.beatsBuyHoldEw);
  const beatsRnd = results.every((r) => r.beatsRandomP90);
  const caveats = [
    "Dev backtest only: informational, never a proof and never blocks the forward clock. The sealed holdout (" + SEALED_FROM_DATE + " onwards) was not fetched or scored.",
    "Single all-in position, cash earns 0, fills at the next daily open, dividends credited open-to-close on the ex-date (total-return index).",
    "Random-timing control matches round-trip count and hold lengths; the strategy must beat its 90th percentile at 1x and 2x costs.",
    lane === "STOCKS" ? "Massive plan history is about two years, so the stock dev window is short (one regime, few round trips): low statistical power." : "Crypto universe is two survivors (BTC, ETH): survivorship-biased by construction, delisted coverage MISSING.",
  ];
  return {
    schema: DEV_REPORT_SCHEMA,
    laneId: spec.id,
    lane,
    specHash: SPEC_HASHES[lane],
    ...STAMPS,
    sealedHoldoutTouched: false,
    window: { devEnd: DEV_END_DATE, sealedHoldoutFrom: SEALED_FROM_DATE, dataFirstDate: d.dates[0]!, dataLastDate: last, evalStartDate: d.dates[startIdx]!, sessions: d.dates.length, evalSessions: d.dates.length - startIdx },
    dataSha256: dataSha256(d),
    dataSource,
    results,
    devGate: { beatsBuyHoldEwAtAllCosts: beatsBh, beatsRandomP90AtAllCosts: beatsRnd, verdict: beatsBh && beatsRnd ? "DEV_PASS" : "DEV_KILL", informationalOnly: true },
    caveats,
  } as DevReport;
}

/* ------------------------------ forward ------------------------------ */
export type ForwardStage = "PENDING" | "INTERIM" | "FINAL";
export type LaneVerdict = "QUALIFIES" | "FAILS" | "INSUFFICIENT_ROUND_TRIPS" | "PENDING";

export interface ForwardLane {
  laneId: string;
  lane: LaneId;
  specHash: string;
  startDate: string;
  asOfDate: string;
  forwardDays: number;
  stage: ForwardStage;
  equityUsd: number;
  dayPnlUsd: number;
  mtdPnlUsd: number;
  mtdMonth: string;
  totalPnlUsd: number;
  held: string | null;
  nextAction: string;
  roundTrips: number;
  netUsd1x: number;
  netUsd2x: number;
  buyHoldEwNetUsd1x: number;
  buyHoldEwNetUsd2x: number;
  vsBuyHoldEwUsd1x: number;
  vsBuyHoldEwUsd2x: number;
  randomP50Usd1x: number | null;
  randomP90Usd1x: number | null;
  randomP90Usd2x: number | null;
  vsRandomP90Usd1x: number | null;
  vsRandomP90Usd2x: number | null;
  verdict: LaneVerdict;
  line: string;
}

export function stageOf(forwardDays: number): ForwardStage {
  return forwardDays >= FORWARD_FINAL_DAYS ? "FINAL" : forwardDays >= FORWARD_MIN_DAYS ? "INTERIM" : "PENDING";
}

export function laneVerdict(input: { stage: ForwardStage; roundTrips: number; netUsd2x: number; buyHoldEw2x: number; randomP90Usd2x: number | null }): LaneVerdict {
  if (input.stage === "PENDING") return "PENDING";
  if (!(input.roundTrips >= FORWARD_MIN_ROUND_TRIPS) || input.randomP90Usd2x === null) return "INSUFFICIENT_ROUND_TRIPS";
  return input.netUsd2x > input.buyHoldEw2x && input.netUsd2x > input.randomP90Usd2x ? "QUALIFIES" : "FAILS";
}

const sgn = (x: number): string => (x < 0 ? "-" : "+") + "$" + Math.abs(x).toFixed(2);

export function forwardLane(lane: LaneId, d: LaneData, startDate: string): ForwardLane {
  const spec = LANE_SPECS[lane];
  const startIdx = d.dates.findIndex((x) => x >= startDate);
  if (startIdx < 0) return refuse("forward-clock-has-not-reached-start-date");
  const warm = warmupOf(lane);
  if (startIdx < warm) return refuse("forward-insufficient-warmup");
  const run1 = runLane(lane, d, startIdx, 1);
  const run2 = runLane(lane, d, startIdx, 2);
  const eq = run1.strategy.equityClose;
  const n = eq.length;
  const asOfDate = d.dates.at(-1)!;
  const equityUsd = eq[n - 1]!;
  const dayPnlUsd = equityUsd - (n >= 2 ? eq[n - 2]! : START_CAPITAL_USD);
  const month = asOfDate.slice(0, 7);
  let monthBase: number = START_CAPITAL_USD;
  for (let k = n - 1; k >= 0; k -= 1) {
    if (d.dates[startIdx + k]!.slice(0, 7) < month) {
      monthBase = eq[k]!;
      break;
    }
  }
  const mtdPnlUsd = equityUsd - monthBase;
  const forwardDays = Math.round((Date.parse(asOfDate + "T00:00:00Z") - Date.parse(startDate + "T00:00:00Z")) / 86_400_000) + 1;
  const stage = stageOf(forwardDays);
  const pt = run1.strategy.pendingTarget;
  const held = run1.strategy.held;
  const nextAction = pt === undefined || pt === held ? (held ? "HOLD " + held : "STAY IN CASH") : pt === null ? "SELL " + held + " at next open" : (held ? "SWITCH " + held + " -> " : "BUY ") + pt + " at next open";
  const p90a = run1.random?.p90 ?? null;
  const p90b = run2.random?.p90 ?? null;
  const verdict = laneVerdict({ stage, roundTrips: run1.strategy.roundTrips.length, netUsd2x: run2.strategy.finalNetUsd, buyHoldEw2x: run2.buyHoldEw.finalNetUsd, randomP90Usd2x: p90b });
  const out: ForwardLane = {
    laneId: spec.id,
    lane,
    specHash: SPEC_HASHES[lane],
    startDate,
    asOfDate,
    forwardDays,
    stage,
    equityUsd: r2(equityUsd),
    dayPnlUsd: r2(dayPnlUsd),
    mtdPnlUsd: r2(mtdPnlUsd),
    mtdMonth: month,
    totalPnlUsd: r2(equityUsd - START_CAPITAL_USD),
    held,
    nextAction,
    roundTrips: run1.strategy.roundTrips.length,
    netUsd1x: r2(run1.strategy.finalNetUsd),
    netUsd2x: r2(run2.strategy.finalNetUsd),
    buyHoldEwNetUsd1x: r2(run1.buyHoldEw.finalNetUsd),
    buyHoldEwNetUsd2x: r2(run2.buyHoldEw.finalNetUsd),
    vsBuyHoldEwUsd1x: r2(run1.strategy.finalNetUsd - run1.buyHoldEw.finalNetUsd),
    vsBuyHoldEwUsd2x: r2(run2.strategy.finalNetUsd - run2.buyHoldEw.finalNetUsd),
    randomP50Usd1x: run1.random ? r2(run1.random.p50) : null,
    randomP90Usd1x: p90a === null ? null : r2(p90a),
    randomP90Usd2x: p90b === null ? null : r2(p90b),
    vsRandomP90Usd1x: p90a === null ? null : r2(run1.strategy.finalNetUsd - p90a),
    vsRandomP90Usd2x: p90b === null ? null : r2(run2.strategy.finalNetUsd - p90b),
    verdict,
    line: "",
  };
  out.line = forwardLine(out);
  return out;
}

export function forwardLine(l: ForwardLane): string {
  const band = l.mtdPnlUsd >= MONTHLY_TARGET_USD.min ? (l.mtdPnlUsd > MONTHLY_TARGET_USD.max ? "above" : "in") : "below";
  const rnd = l.vsRandomP90Usd1x === null ? "n/a (no round trips yet)" : sgn(l.vsRandomP90Usd1x) + " (2x " + sgn(l.vsRandomP90Usd2x!) + ")";
  return [
    l.lane + " " + l.laneId,
    l.asOfDate,
    "day " + sgn(l.dayPnlUsd),
    "equity $" + l.equityUsd.toFixed(2) + " (" + sgn(l.totalPnlUsd) + " since start)",
    "MTD " + sgn(l.mtdPnlUsd) + " vs $" + MONTHLY_TARGET_USD.min + "-" + MONTHLY_TARGET_USD.max + "/mo target (" + band + ")",
    "vs buy&hold " + sgn(l.vsBuyHoldEwUsd1x) + " (2x " + sgn(l.vsBuyHoldEwUsd2x) + ")",
    "vs random p90 " + rnd,
    "RT " + l.roundTrips,
    "next: " + l.nextAction,
    "fwd day " + l.forwardDays + "/" + FORWARD_FINAL_DAYS + " " + l.stage + (l.stage === "PENDING" ? "" : " " + l.verdict),
    "PAPER",
  ].join(" | ");
}

export type Decision = { status: "PENDING" | "INTERIM" | "FINAL"; winner: LaneId | "NO_WINNER" | null; text: string };

/** The locked decision rule (frozen in the protocol): evaluated for real only at FINAL; INTERIM is a non-binding preview. */
export function decide(lanes: readonly ForwardLane[]): Decision {
  const stage = lanes.reduce<ForwardStage>((s, l) => (l.stage === "PENDING" || s === "PENDING" ? "PENDING" : l.stage === "INTERIM" || s === "INTERIM" ? "INTERIM" : "FINAL"), "FINAL");
  if (stage === "PENDING") return { status: "PENDING", winner: null, text: "Bake-off pending: fewer than " + FORWARD_MIN_DAYS + " forward days." };
  const q = lanes.filter((l) => l.verdict === "QUALIFIES");
  let winner: LaneId | "NO_WINNER";
  if (q.length === 1) winner = q[0]!.lane;
  else if (q.length === 2) winner = q[0]!.netUsd2x >= q[1]!.netUsd2x ? q[0]!.lane : q[1]!.lane;
  else winner = "NO_WINNER";
  const text = winner === "NO_WINNER" ? "No lane beat both its buy-and-hold and its random-timing p90 net of 2x costs (with at least " + FORWARD_MIN_ROUND_TRIPS + " round trips): no winner." : "Winner: " + winner + " (beat buy-and-hold and random-timing p90 net of 2x costs).";
  return { status: stage, winner, text: (stage === "INTERIM" ? "INTERIM, non-binding: " : "FINAL: ") + text };
}

export const REPORT_HEADER = PAPER_HEADER;
