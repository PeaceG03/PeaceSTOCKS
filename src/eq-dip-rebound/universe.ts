/**
 * Point-in-time universe + causal signal inputs for eq_dip_rebound_v1. Every quantity for signal date `t` uses only rows with
 * session index <= t; split adjustments use only splits whose effective date is <= t.
 */
import { FROZEN_SPEC } from "./spec";

export interface Split {
  /** Session index of the first session priced after the split. */
  idx: number;
  /** New shares per old share (forward 1:5 = 5, reverse 2:1 = 0.5). */
  ratio: number;
}
export interface Dividend {
  idx: number;
  cash: number;
}

export interface Series {
  id: string;
  symbol: string;
  exchange: string;
  assetType: string;
  /** Own rows, sorted by session index, unique. */
  idx: Int32Array;
  o: Float64Array;
  h: Float64Array;
  l: Float64Array;
  c: Float64Array;
  v: Float64Array;
  splits: Split[];
  dividends: Dividend[];
  /** True when the final raw row of the security had no valid price (so a delisting has no final price). */
  terminalPriceMissing: boolean;
  /** rowAt[sessionIndex] = own row index or -1. */
  rowAt: Int32Array;
}

export interface Market {
  sessions: string[];
  series: Series[];
  spy?: Series;
}

export interface SeriesRows {
  id: string;
  symbol: string;
  exchange: string;
  assetType: string;
  rows: Array<{ idx: number; o: number; h: number; l: number; c: number; v: number }>;
  splits?: Split[];
  dividends?: Dividend[];
  terminalPriceMissing?: boolean;
}

export function buildSeries(input: SeriesRows, nSessions: number): Series {
  const rows = [...input.rows].sort((a, b) => a.idx - b.idx);
  const n = rows.length;
  const rowAt = new Int32Array(nSessions).fill(-1);
  const s: Series = {
    id: input.id,
    symbol: input.symbol,
    exchange: input.exchange,
    assetType: input.assetType,
    idx: new Int32Array(n),
    o: new Float64Array(n),
    h: new Float64Array(n),
    l: new Float64Array(n),
    c: new Float64Array(n),
    v: new Float64Array(n),
    splits: [...(input.splits ?? [])].sort((a, b) => a.idx - b.idx),
    dividends: [...(input.dividends ?? [])].sort((a, b) => a.idx - b.idx),
    terminalPriceMissing: input.terminalPriceMissing === true,
    rowAt,
  };
  rows.forEach((r, i) => {
    s.idx[i] = r.idx;
    s.o[i] = r.o;
    s.h[i] = r.h;
    s.l[i] = r.l;
    s.c[i] = r.c;
    s.v[i] = r.v;
    if (r.idx >= 0 && r.idx < nSessions) rowAt[r.idx] = i;
  });
  return s;
}

/** Price divisor taking a price observed at session `from` to the share basis known at session `to` (splits with from < idx <= to). */
export function splitDivisor(s: Series, from: number, to: number): number {
  let f = 1;
  for (const sp of s.splits) if (sp.idx > from && sp.idx <= to) f *= sp.ratio;
  return f;
}

export type Tier = 1 | 2;

export interface Candidate {
  s: Series;
  /** Own row index on t. */
  r: number;
  close: number;
  medianDollarVolume: number;
  tier: Tier;
  ret5: number;
  ret1: number;
  sma200: number;
}

export interface UniverseCounts {
  withBarOnT: number;
  notAllowedType: number;
  tooFewBars: number;
  priceBelowMin: number;
  liquidityBelowMin: number;
  eligible: number;
  tier1: number;
  tier2: number;
}

const median = (x: number[]): number => {
  const s = [...x].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

export const isAllowedListing = (s: Pick<Series, "exchange" | "assetType">): boolean =>
  (FROZEN_SPEC.universe.exchanges as readonly string[]).includes(s.exchange) && (FROZEN_SPEC.universe.assetTypes as readonly string[]).includes(s.assetType);

/** SMA(200) of split-adjusted closes ending on own row r (adjusted to the share basis at t = idx[r]); undefined if the window is not contiguous enough. */
export function sma200At(s: Series, r: number): number | undefined {
  const days = FROZEN_SPEC.signal.smaDays;
  if (r < days - 1) return undefined;
  const t = s.idx[r]!;
  if (s.idx[r - days + 1]! < t - (days + 60)) return undefined;
  let sum = 0;
  const hasSplit = s.splits.some((sp) => sp.idx > s.idx[r - days + 1]! && sp.idx <= t);
  for (let k = r - days + 1; k <= r; k += 1) sum += hasSplit ? s.c[k]! / splitDivisor(s, s.idx[k]!, t) : s.c[k]!;
  return sum / days;
}

/** Point-in-time eligible universe on session index `gi` (rebuilt on every signal date). */
export function eligibleAt(m: Market, gi: number): { candidates: Candidate[]; counts: UniverseCounts } {
  const u = FROZEN_SPEC.universe;
  const counts: UniverseCounts = { withBarOnT: 0, notAllowedType: 0, tooFewBars: 0, priceBelowMin: 0, liquidityBelowMin: 0, eligible: 0, tier1: 0, tier2: 0 };
  const candidates: Candidate[] = [];
  for (const s of m.series) {
    const r = s.rowAt[gi]!;
    if (r < 0) continue;
    counts.withBarOnT += 1;
    if (!isAllowedListing(s)) {
      counts.notAllowedType += 1;
      continue;
    }
    if (r < u.minPriorBars) {
      counts.tooFewBars += 1;
      continue;
    }
    const close = s.c[r]!;
    if (!(close >= u.minUnadjustedClose)) {
      counts.priceBelowMin += 1;
      continue;
    }
    if (s.idx[r - 19]! < gi - 30) {
      counts.liquidityBelowMin += 1;
      continue;
    }
    const dv: number[] = [];
    for (let k = r - 19; k <= r; k += 1) dv.push(s.c[k]! * s.v[k]!);
    const med = median(dv);
    if (!(med >= u.minMedianDollarVolume20d)) {
      counts.liquidityBelowMin += 1;
      continue;
    }
    const sma = sma200At(s, r);
    if (sma === undefined) {
      counts.tooFewBars += 1;
      continue;
    }
    const r5 = s.rowAt[gi - 5] ?? -1;
    const r1 = s.rowAt[gi - 1] ?? -1;
    const ret5 = gi >= 5 && r5 >= 0 ? close / (s.c[r5]! / splitDivisor(s, gi - 5, gi)) - 1 : Number.NaN;
    const ret1 = gi >= 1 && r1 >= 0 ? close / (s.c[r1]! / splitDivisor(s, gi - 1, gi)) - 1 : Number.NaN;
    const tier: Tier = med >= u.tier1MinMedianDollarVolume20d ? 1 : 2;
    counts.eligible += 1;
    if (tier === 1) counts.tier1 += 1;
    else counts.tier2 += 1;
    candidates.push({ s, r, close, medianDollarVolume: med, tier, ret5, ret1, sma200: sma });
  }
  return { candidates, counts };
}

export interface SignalSelection {
  picks: Candidate[];
  qualifying: number;
  earningsProxySkipped: number;
}

/** Signal at the close of t: 5-day return <= -8% AND close > SMA(200); earnings proxy skip; top 20 by the frozen ranking. */
export function selectSignals(candidates: readonly Candidate[], canEnter: (c: Candidate) => boolean = () => true): SignalSelection {
  const sg = FROZEN_SPEC.signal;
  const ep = FROZEN_SPEC.universe.earningsProxy.skipIfDay1ReturnBelow;
  let skipped = 0;
  const q: Candidate[] = [];
  for (const c of candidates) {
    if (!Number.isFinite(c.ret5) || !(c.ret5 <= sg.maxReturn5d) || !(c.close > c.sma200)) continue;
    if (Number.isFinite(c.ret1) && c.ret1 < ep) {
      skipped += 1;
      continue;
    }
    if (!canEnter(c)) continue;
    q.push(c);
  }
  q.sort((a, b) => a.ret5 - b.ret5 || b.medianDollarVolume - a.medianDollarVolume || (a.s.symbol < b.s.symbol ? -1 : a.s.symbol > b.s.symbol ? 1 : 0));
  return { picks: q.slice(0, sg.maxPicks), qualifying: q.length, earningsProxySkipped: skipped };
}
