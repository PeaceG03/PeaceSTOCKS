/** Scan loop, matched-random Control A, equal-weight universe Control B and date-clustered summary for eq_dip_rebound_v1. */
import { FROZEN_SPEC, SPEC_ID } from "./spec";
import { netReturn, simulateTrade, type PortfolioTrade, type RawTrade } from "./simulator";
import { blockBootstrap, clustered, decideVerdict, fnv1a, mde, mean, mulberry32, neweyWest, type ClusteredStat, type Verdict } from "./stats";
import { eligibleAt, selectSignals, sma200At, type Candidate, type Market, type Series, type Tier, type UniverseCounts } from "./universe";

export interface DateRecord {
  gi: number;
  date: string;
  year: number;
  /** Position among scan dates (dates with a non-empty eligible universe and an entry/exit window). */
  scanPos: number;
  poolSize: number;
  k: number;
  qualifying: number;
  earningsProxySkipped: number;
  tier1Picks: number;
  /** Net returns at 1x / 2x costs: signal, Control A, Control B. */
  sig: [number, number];
  a: [number, number];
  b: [number, number];
  spyAboveSma: boolean | undefined;
}

export interface ScanResult {
  records: DateRecord[];
  portfolioTrades: PortfolioTrade[];
  tradeReasons: Record<string, number>;
  universe: { scanDates: number; firstScanDate: string | undefined; lastScanDate: string | undefined; avgEligible: number; avgTier1: number; avgTier2: number; everEligible: number; everEligibleIds: Set<string>; counts: UniverseCounts };
  earningsProxySkippedCount: number;
  signalsQualifying: number;
  signalsTaken: number;
}

const yearOf = (d: string): number => Number(d.slice(0, 4));

/** Matched random Control A: `draws` deterministic draws of k stocks without replacement from the pool; the per-date value is the mean over draws of the equal-weight mean. */
export function controlA(pool: readonly [number, number][], k: number, seedKey: string, draws: number = FROZEN_SPEC.controls.draws): [number, number] {
  if (k <= 0 || pool.length === 0) return [Number.NaN, Number.NaN];
  const kk = Math.min(k, pool.length);
  const rnd = mulberry32(fnv1a(seedKey));
  const idx = pool.map((_, i) => i);
  let s1 = 0;
  let s2 = 0;
  for (let d = 0; d < draws; d += 1) {
    let a1 = 0;
    let a2 = 0;
    for (let i = 0; i < kk; i += 1) {
      const j = i + Math.floor(rnd() * (idx.length - i));
      const tmp = idx[i]!;
      idx[i] = idx[j]!;
      idx[j] = tmp;
      a1 += pool[idx[i]!]![0];
      a2 += pool[idx[i]!]![1];
    }
    s1 += a1 / kk;
    s2 += a2 / kk;
  }
  return [s1 / draws, s2 / draws];
}

export const controlB = (pool: readonly [number, number][]): [number, number] => (pool.length ? [mean(pool.map((p) => p[0])), mean(pool.map((p) => p[1]))] : [Number.NaN, Number.NaN]);

export function scanMarket(m: Market, range?: { firstGi?: number; lastGi?: number }): ScanResult {
  const hold = FROZEN_SPEC.exits.holdDays;
  const lastGi = Math.min(range?.lastGi ?? m.sessions.length - 1 - hold, m.sessions.length - 1 - hold);
  const records: DateRecord[] = [];
  const portfolioTrades: PortfolioTrade[] = [];
  const reasons: Record<string, number> = {};
  const everEligibleIds = new Set<string>();
  const counts: UniverseCounts = { withBarOnT: 0, notAllowedType: 0, tooFewBars: 0, priceBelowMin: 0, liquidityBelowMin: 0, eligible: 0, tier1: 0, tier2: 0 };
  let scanPos = 0;
  let epSkipped = 0;
  let qualifyingTotal = 0;
  let takenTotal = 0;
  for (let gi = range?.firstGi ?? 0; gi <= lastGi; gi += 1) {
    const { candidates, counts: c } = eligibleAt(m, gi);
    if (candidates.length === 0) continue;
    for (const key of Object.keys(counts) as Array<keyof UniverseCounts>) counts[key] += c[key];
    const raw = new Map<Candidate, RawTrade>();
    const pool: [number, number][] = [];
    for (const cand of candidates) {
      everEligibleIds.add(cand.s.id);
      const t = simulateTrade(cand.s, gi);
      if (!t) continue;
      raw.set(cand, t);
      pool.push([netReturn(t, cand.tier, 1), netReturn(t, cand.tier, 2)]);
    }
    const sel = selectSignals(candidates, (cand) => raw.has(cand));
    epSkipped += sel.earningsProxySkipped;
    qualifyingTotal += sel.qualifying;
    const date = m.sessions[gi]!;
    const k = sel.picks.length;
    takenTotal += k;
    let sig: [number, number] = [Number.NaN, Number.NaN];
    let tier1Picks = 0;
    if (k > 0) {
      const n1: number[] = [];
      const n2: number[] = [];
      for (const p of sel.picks) {
        const t = raw.get(p)!;
        n1.push(netReturn(t, p.tier, 1));
        n2.push(netReturn(t, p.tier, 2));
        if (p.tier === 1) tier1Picks += 1;
        reasons[t.reason] = (reasons[t.reason] ?? 0) + 1;
        portfolioTrades.push({ scanIdx: gi, entryIdx: t.entryIdx, exitIdx: t.exitIdx, exitAtOpen: t.exitAtOpen, net: netReturn(t, p.tier, 1), tier: p.tier as Tier });
      }
      sig = [mean(n1), mean(n2)];
    }
    let spyAbove: boolean | undefined;
    if (m.spy) {
      const r = m.spy.rowAt[gi] ?? -1;
      const sma = r >= 0 ? sma200At(m.spy, r) : undefined;
      if (r >= 0 && sma !== undefined) spyAbove = m.spy.c[r]! > sma;
    }
    records.push({
      gi,
      date,
      year: yearOf(date),
      scanPos,
      poolSize: pool.length,
      k,
      qualifying: sel.qualifying,
      earningsProxySkipped: sel.earningsProxySkipped,
      tier1Picks,
      sig,
      a: k > 0 ? controlA(pool, k, `${SPEC_ID}|A|${date}`) : [Number.NaN, Number.NaN],
      b: controlB(pool),
      spyAboveSma: spyAbove,
    });
    scanPos += 1;
  }
  const n = records.length;
  return {
    records,
    portfolioTrades,
    tradeReasons: reasons,
    universe: {
      scanDates: n,
      firstScanDate: records[0]?.date,
      lastScanDate: records[n - 1]?.date,
      avgEligible: n ? counts.eligible / n : 0,
      avgTier1: n ? counts.tier1 / n : 0,
      avgTier2: n ? counts.tier2 / n : 0,
      everEligible: everEligibleIds.size,
      everEligibleIds,
      counts,
    },
    earningsProxySkippedCount: epSkipped,
    signalsQualifying: qualifyingTotal,
    signalsTaken: takenTotal,
  };
}

export interface ExcessSeries {
  dates: string[];
  vsA: number[];
  vsB: number[];
}

const excessOf = (recs: readonly DateRecord[], cost: 0 | 1): ExcessSeries => ({
  dates: recs.map((r) => r.date),
  vsA: recs.map((r) => r.sig[cost] - r.a[cost]),
  vsB: recs.map((r) => r.sig[cost] - r.b[cost]),
});

export interface Summary {
  nonOverlappingDateCount: number;
  allSignalDateCount: number;
  primary: { vsA: ClusteredStat; vsB: ClusteredStat; mdeVsA: number; mdeVsB: number; meanSignalNet: number; meanControlANet: number; meanControlBNet: number };
  primaryTwoX: { vsA: ClusteredStat; vsB: ClusteredStat };
  secondary: { neweyWestVsA: ReturnType<typeof neweyWest>; neweyWestVsB: ReturnType<typeof neweyWest>; bootstrapVsA: ReturnType<typeof blockBootstrap>; bootstrapVsB: ReturnType<typeof blockBootstrap> };
  perYear: Array<{ year: number; n: number; vsA: number; vsB: number }>;
  devYears: number;
  positiveYears: { vsA: number; vsB: number };
  regime: Record<"spyAboveSma200" | "spyAtOrBelowSma200" | "unknown", { primaryN: number; allN: number; primaryVsA: number; primaryVsB: number; allVsA: number; allVsB: number }>;
  verdict: Verdict;
}

export function summarize(scan: ScanResult, delistedCoverage: string): Summary {
  const sp = FROZEN_SPEC.stats.primarySample;
  const withSignal = scan.records.filter((r) => r.k > 0);
  const primary = withSignal.filter((r) => r.scanPos % sp.everyNthTradingDate === sp.phase);
  const p1 = excessOf(primary, 0);
  const p2 = excessOf(primary, 1);
  const all1 = excessOf(withSignal, 0);
  const vsA = clustered(p1.vsA);
  const vsB = clustered(p1.vsB);
  const years = [...new Set(primary.map((r) => r.year))].sort((a, b) => a - b);
  const perYear = years.map((y) => {
    const rs = primary.filter((r) => r.year === y);
    const e = excessOf(rs, 0);
    return { year: y, n: rs.length, vsA: mean(e.vsA), vsB: mean(e.vsB) };
  });
  const pos = { vsA: perYear.filter((y) => y.vsA > 0).length, vsB: perYear.filter((y) => y.vsB > 0).length };
  const twoA = clustered(p2.vsA);
  const twoB = clustered(p2.vsB);
  const regime = (pred: (r: DateRecord) => boolean) => {
    const pr = primary.filter(pred);
    const al = withSignal.filter(pred);
    const e1 = excessOf(pr, 0);
    const e2 = excessOf(al, 0);
    return { primaryN: pr.length, allN: al.length, primaryVsA: mean(e1.vsA), primaryVsB: mean(e1.vsB), allVsA: mean(e2.vsA), allVsB: mean(e2.vsB) };
  };
  const verdict = decideVerdict({ primary: [vsA, vsB], twoX: [twoA.mean, twoB.mean], positiveYears: [pos.vsA, pos.vsB], devYears: years.length, delistedCoverage });
  return {
    nonOverlappingDateCount: primary.length,
    allSignalDateCount: withSignal.length,
    primary: { vsA, vsB, mdeVsA: mde(vsA.se), mdeVsB: mde(vsB.se), meanSignalNet: mean(primary.map((r) => r.sig[0])), meanControlANet: mean(primary.map((r) => r.a[0])), meanControlBNet: mean(primary.map((r) => r.b[0])) },
    primaryTwoX: { vsA: twoA, vsB: twoB },
    secondary: {
      neweyWestVsA: neweyWest(all1.vsA),
      neweyWestVsB: neweyWest(all1.vsB),
      bootstrapVsA: blockBootstrap(all1.vsA, `${SPEC_ID}|bootstrap|A`),
      bootstrapVsB: blockBootstrap(all1.vsB, `${SPEC_ID}|bootstrap|B`),
    },
    perYear,
    devYears: years.length,
    positiveYears: pos,
    regime: {
      spyAboveSma200: regime((r) => r.spyAboveSma === true),
      spyAtOrBelowSma200: regime((r) => r.spyAboveSma === false),
      unknown: regime((r) => r.spyAboveSma === undefined),
    },
    verdict,
  };
}

export type { Series };
