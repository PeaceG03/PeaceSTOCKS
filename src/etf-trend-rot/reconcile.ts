// Two-source reconciliation: reconstruct a total-return index from raw close + dividends and compare CAGR with the adjclose series; fail closed.
import type { ChartData } from "./sources";
import { cagr } from "./stats";

export const MAX_CAGR_DIFF_BPS = 25;
export const MAX_DATE_SYM_DIFF = 5;

/** Total-return index from raw split-adjusted closes and cash dividends reinvested at the ex-date close. A dividend dated on a non-trading day applies at the next trading day. */
export function reconstructTotalReturn(data: Pick<ChartData, "rows" | "dividends">): Map<string, number> {
  const out = new Map<string, number>();
  const rows = data.rows;
  if (rows.length === 0) return out;
  const divByDate = new Map<string, number>();
  const dates = rows.map((r) => r.date);
  for (const d of data.dividends) {
    const target = dates.find((x) => x >= d.date);
    if (target) divByDate.set(target, (divByDate.get(target) ?? 0) + d.amount);
  }
  let idx = 1;
  out.set(rows[0]!.date, idx);
  for (let i = 1; i < rows.length; i += 1) {
    idx *= (rows[i]!.close + (divByDate.get(rows[i]!.date) ?? 0)) / rows[i - 1]!.close;
    out.set(rows[i]!.date, idx);
  }
  return out;
}

export interface EtfReconcile {
  symbol: string;
  datesA: number;
  datesB: number;
  dateSymmetricDifference: number;
  cagrA: number;
  cagrB: number;
  diffBpsPerYear: number;
  ok: boolean;
}

export const calendarDaysBetween = (from: string, to: string): number => (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;

/** CAGR of both sources over [from, to] (both dates must exist in both series). Fails closed (ok false) on NaN, missing endpoints, a date-set mismatch above MAX_DATE_SYM_DIFF or a CAGR gap above MAX_CAGR_DIFF_BPS. */
export function reconcileSymbol(symbol: string, a: ChartData, b: ChartData, from: string, to: string): EtfReconcile {
  const adjA = new Map(a.rows.map((r) => [r.date, r.adjclose] as const));
  const trB = reconstructTotalReturn(b);
  const setA = new Set(adjA.keys());
  const setB = new Set(trB.keys());
  let sym = 0;
  for (const d of setA) if (!setB.has(d)) sym += 1;
  for (const d of setB) if (!setA.has(d)) sym += 1;
  const days = calendarDaysBetween(from, to);
  const a0 = adjA.get(from);
  const a1 = adjA.get(to);
  const b0 = trB.get(from);
  const b1 = trB.get(to);
  const cagrA = a0 && a1 ? cagr(a1 / a0, days) : Number.NaN;
  const cagrB = b0 && b1 ? cagr(b1 / b0, days) : Number.NaN;
  const diff = Math.abs(cagrA - cagrB) * 1e4;
  return { symbol, datesA: setA.size, datesB: setB.size, dateSymmetricDifference: sym, cagrA, cagrB, diffBpsPerYear: diff, ok: Number.isFinite(diff) && diff <= MAX_CAGR_DIFF_BPS && sym <= MAX_DATE_SYM_DIFF };
}
