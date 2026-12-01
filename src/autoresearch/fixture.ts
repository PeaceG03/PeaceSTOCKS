/**
 * Deterministic synthetic DevCacheMeta v3 sessions for autoresearch tests (no real data, no
 * network). IDs are synthetic placeholders that exist only in memory inside tests.
 */
import type { DevCacheCandidate, DevCacheSession } from "../research-dev-cache";
import type { DevMetrics } from "./evaluator";
import { mulberry32 } from "./mutator";

export interface FixtureOptions {
  sessions?: number;
  securities?: number;
  start?: string;
  seed?: number;
  missingFeatureRate?: number;
  missingOutcomeRate?: number;
  absentRate?: number;
  emptySessionIndexes?: number[];
}

export function weekdays(start: string, n: number): string[] {
  const out: string[] = [];
  let t = Date.parse(`${start}T00:00:00Z`);
  while (out.length < n) {
    const d = new Date(t);
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) out.push(d.toISOString().slice(0, 10));
    t += 86_400_000;
  }
  return out;
}

export function syntheticSessions(options: FixtureOptions = {}): DevCacheSession[] {
  const n = options.sessions ?? 385;
  const m = options.securities ?? 90;
  const rng = mulberry32(options.seed ?? 7);
  const gauss = (): number => {
    const u = Math.max(rng(), 1e-12);
    const v = rng();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
  const dates = weekdays(options.start ?? "2024-06-03", n);
  const missF = options.missingFeatureRate ?? 0.03;
  const missO = options.missingOutcomeRate ?? 0.03;
  const absent = options.absentRate ?? 0.04;
  const empty = new Set(options.emptySessionIndexes ?? [150]);
  const ids = Array.from({ length: m }, (_, i) => `SYN${String(i).padStart(4, "0")}`);
  const state = ids.map(() => ({ mom: gauss() * 0.1, r20: gauss() * 0.05, vol: 0.15 + rng() * 0.45, adv: Math.exp(15 + gauss()), dd: -rng() * 0.2, beta: 0.3 + rng() * 0.9 }));
  const maybe = (v: number): number | null => (rng() < missF ? null : v);
  const out: DevCacheSession[] = [];
  for (let t = 0; t < n; t += 1) {
    const sessionDate = dates[t]!;
    const trailing = t >= n - 2;
    const spyR = 0.0003 + 0.012 * gauss();
    const candidates: DevCacheCandidate[] = [];
    if (!trailing && !empty.has(t)) {
      for (const [i, id] of ids.entries()) {
        const s = state[i]!;
        s.mom = 0.92 * s.mom + 0.03 * gauss();
        s.r20 = 0.85 * s.r20 + 0.02 * gauss();
        s.vol = Math.min(0.9, Math.max(0.12, s.vol + 0.01 * gauss()));
        s.adv = s.adv * Math.exp(0.05 * gauss());
        s.dd = Math.min(0, 0.9 * s.dd + 0.02 * gauss());
        if (rng() < absent) continue;
        const outcome = s.beta * spyR + 0.0002 + 0.004 * s.mom + (s.vol / Math.sqrt(252)) * gauss();
        candidates.push({
          securityId: id,
          features: {
            RETURN_5D: maybe(0.02 * gauss()),
            RETURN_20D: maybe(s.r20),
            MOMENTUM_60D: maybe(s.mom),
            VOLATILITY_20D: maybe(s.vol),
            DRAWDOWN_60D: maybe(s.dd),
            AVG_DOLLAR_VOLUME_20D: maybe(s.adv),
            RELATIVE_STRENGTH_MARKET_20D: maybe(s.r20 - 0.01),
          },
          improvement: maybe(gauss()),
          extra: {
            return1d: maybe(0.02 * gauss()),
            return10d: maybe(0.04 * gauss()),
            overnightGap1d: maybe(0.005 * gauss()),
            intradayReturn1d: maybe(0.01 * gauss()),
            volumeRatio5v20: maybe(Math.exp(0.2 * gauss())),
            volatility60d: maybe(s.vol * (0.9 + 0.2 * rng())),
            upDays20d: maybe(Math.round(rng() * 20) / 20),
            spyReturn5d: 0.01,
            spyReturn20d: 0.02,
            spyVolatility20d: 0.15,
          },
          outcome: rng() < missO ? null : outcome,
        });
      }
    }
    const outs = candidates.map((c) => c.outcome).filter((v): v is number => v !== null);
    out.push({
      sessionDate,
      entryDate: trailing ? sessionDate : dates[t + 1]!,
      exitDate: trailing ? sessionDate : dates[t + 2]!,
      universeSize: outs.length,
      universeMean: outs.length ? outs.reduce((a, b) => a + b, 0) / outs.length : 0,
      ...(trailing ? {} : { spy: spyR }),
      candidates,
    });
  }
  return out;
}

/** Aggregate metrics that pass every Judge gate (tests only). */
export function passingMetrics(over: Partial<DevMetrics> = {}): DevMetrics {
  return {
    sessions: 307, folds: 5, foldsPositive: 3, meanNet: 0.0006, meanGross: 0.0008, excessSpyMean: 0.0002, excessUniverseMean: 0.0001,
    excessSpyT: 1.1, excessUniverseT: 0.8, excessSpySharpe: 0.9, excessUniverseSharpe: 0.7, rawP: 0.2, sharpeNet: 1.4,
    maxDrawdownNet: 0.08, maxDrawdownSpy: 0.083, meanTurnover: 0.1, meanCost: 0.0001, activeSessionFraction: 1,
    meanHoldingsOnActiveDays: 30, meanInvestedWeight: 1, excessSpySkew: 0.1, excessSpyKurtosis: 4, excessSpySessions: 307,
    excessSpySharpePerSession: 0.05, perFold: [], ...over,
  };
}
