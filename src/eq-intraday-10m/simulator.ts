/** Causal single-day signal and execution for eq_intraday_10m_v1 (all times America/New_York, bars named by start time). */
import { FROZEN_SPEC } from "./spec";

export interface Bar {
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}
export interface DayInput {
  date: string;
  /** Regular-session bars keyed by start time "HH:MM" (ET). */
  bars: ReadonlyMap<string, Bar>;
  /** Unadjusted prior regular-session close. */
  priorClose: number;
  /** Cash ex-dividend amount with ex-date == date (0 if none). */
  exDividend: number;
  /** New shares per old share for a split effective on `date` (1 if none). */
  splitRatio: number;
}
export type ExitKind = "CLOSE_1550" | "STOP_AT_1540_OPEN" | "STOP_AT_1550_OPEN";
export interface DayResult {
  date: string;
  r1: number;
  rp: number;
  signal: boolean;
  entry: number;
  exit: number;
  exitKind: ExitKind;
  /** Gross entry-to-exit return. */
  r: number;
  perSide: number;
  roundTrip: number;
  net: number;
  net2x: number;
}

const bar = (d: DayInput, name: string): Bar => {
  const b = d.bars.get(name);
  if (!b) throw new Error(`EQ_INTRADAY_REFUSED:missing-bar:${d.date}:${name}`);
  return b;
};

/** Per-side cost fraction: max(1 bp, 0.10 x (H - L) / O) of the 15:30 entry bar. */
export const perSideCost = (entryBar: Pick<Bar, "o" | "h" | "l">): number => Math.max(FROZEN_SPEC.costs.floorFraction, FROZEN_SPEC.costs.rangeFraction * ((entryBar.h - entryBar.l) / entryBar.o));

/** r1 = close(09:50) / (priorClose / splitRatio - exDividend) - 1. */
export function r1Of(d: DayInput): number {
  const base = d.priorClose / d.splitRatio - d.exDividend;
  return bar(d, "09:50").c / base - 1;
}
export const rpOf = (d: DayInput): number => bar(d, "15:20").c / bar(d, "14:50").c - 1;

export function simulateDay(d: DayInput): DayResult {
  const r1 = r1Of(d);
  const rp = rpOf(d);
  const e = bar(d, "15:30");
  const entry = e.o;
  const m = FROZEN_SPEC.execution.stopCloseMultiple;
  let exit: number;
  let kind: ExitKind;
  if (e.c <= m * entry) {
    exit = bar(d, "15:40").o;
    kind = "STOP_AT_1540_OPEN";
  } else if (bar(d, "15:40").c <= m * entry) {
    exit = bar(d, "15:50").o;
    kind = "STOP_AT_1550_OPEN";
  } else {
    exit = bar(d, "15:50").c;
    kind = "CLOSE_1550";
  }
  const r = exit / entry - 1;
  const perSide = perSideCost(e);
  const roundTrip = 2 * perSide;
  return { date: d.date, r1, rp, signal: r1 + rp > 0, entry, exit, exitKind: kind, r, perSide, roundTrip, net: r - roundTrip, net2x: r - 2 * roundTrip };
}
