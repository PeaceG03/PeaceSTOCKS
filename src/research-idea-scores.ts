/**
 * Cross-sectional scores for the 13 pre-registered research ideas
 * (`config/research-preregistration-v1.json`).
 *
 * Each idea is ranked from already-extracted development-cache features (no new
 * price reads). Winsorized (1% / 99%) cross-sectional z-scores, then a documented
 * blend or filter. Hysteresis is applied in session order so a name enters at
 * rank <= enter and stays held until rank > exit. Lists contain security IDs only
 * in memory for turnover accounting; callers must not write them to logs or artifacts.
 */
import type { HarnessSession } from "./research-costs";
import {
  streamDevFeatureCache,
  type DevCacheCandidate,
  type DevCacheManifest,
  type DevCacheMeta,
  type DevCacheSession,
} from "./research-dev-cache";
import {
  applyRound2Weights,
  createRound2WeightState,
  HYST25_ENTER,
  HYST25_EXIT,
  HYST25_REBALANCE_RULE,
  HYST25_SOURCE_ID,
  isRound2IdeaId,
  VOLATILITY_FEATURE,
} from "./research-round2";
import {
  applyRound3Weights,
  isRound3IdeaId,
  ROUND3_HELD_KEY,
  ROUND3_SELECTION_BY_ID,
  round3PoolScores,
  type Round3Row,
} from "./research-round3";

export const IDEA_WINSORIZE = 0.01;

export const ZSCORE_BASELINE_WEIGHTS = {
  MOMENTUM_60D: 0.25,
  RETURN_20D: 0.2,
  RELATIVE_STRENGTH_MARKET_20D: 0.2,
  VOLATILITY_20D: 0.2,
  AVG_DOLLAR_VOLUME_20D: 0.15,
} as const;

export const PREREGISTERED_IDEA_IDS = [
  "zscore_baseline_top15",
  "zscore_baseline_top30",
  "hysteresis_hold_top15",
  "hysteresis_hold_top25",
  "short_term_rev_1d_top20",
  "short_term_rev_5d_top20",
  "intraday_fade_top20",
  "mom60_skip5_top20",
  "vol_scaled_mom60_top20",
  "vol_scaled_mom60_hyst_top20",
  "consistent_trend_top20",
  "pullback_in_uptrend_top20",
  "fastest_improving_damped_top20",
] as const;

export type PreregisteredIdeaId = (typeof PREREGISTERED_IDEA_IDS)[number];

const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** Linear-interpolated quantile; `sorted` must already be ascending. */
export function quantile(sorted: readonly number[], q: number): number {
  if (!sorted.length) throw new Error("QUANTILE_EMPTY");
  if (!(q >= 0 && q <= 1)) throw new Error("QUANTILE_Q");
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

/** Winsorized cross-sectional z-scores (population stdev; zero stdev => z = 0). */
export function crossSectionalZ(
  items: readonly { id: string; value: number }[],
  winsorize = IDEA_WINSORIZE,
): Map<string, number> {
  const usable = items.filter((item) => isFiniteNumber(item.value));
  const out = new Map<string, number>();
  if (!usable.length) return out;
  const sorted = usable.map((item) => item.value).sort((a, b) => a - b);
  const lo = quantile(sorted, winsorize);
  const hi = quantile(sorted, 1 - winsorize);
  const clipped = usable.map((item) => ({ id: item.id, value: Math.min(hi, Math.max(lo, item.value)) }));
  const mean = clipped.reduce((sum, item) => sum + item.value, 0) / clipped.length;
  const variance = clipped.reduce((sum, item) => sum + (item.value - mean) ** 2, 0) / clipped.length;
  const stdev = Math.sqrt(variance);
  for (const item of clipped) out.set(item.id, stdev === 0 ? 0 : (item.value - mean) / stdev);
  return out;
}

export function featureValue(candidate: DevCacheCandidate, name: string): number | null {
  if (name === "improvement") return isFiniteNumber(candidate.improvement) ? candidate.improvement : null;
  if (Object.hasOwn(candidate.extra, name)) {
    const value = candidate.extra[name as keyof typeof candidate.extra];
    return isFiniteNumber(value) ? value : null;
  }
  const value = candidate.features[name];
  return isFiniteNumber(value) ? value : null;
}

function zByFeature(
  candidates: readonly DevCacheCandidate[],
  name: string,
  sign = 1,
): Map<string, number> {
  const items: Array<{ id: string; value: number }> = [];
  for (const candidate of candidates) {
    const value = featureValue(candidate, name);
    if (value === null) continue;
    items.push({ id: candidate.securityId, value: sign * value });
  }
  return crossSectionalZ(items);
}

function zByComputed(
  candidates: readonly DevCacheCandidate[],
  compute: (candidate: DevCacheCandidate) => number | null,
): Map<string, number> {
  const items: Array<{ id: string; value: number }> = [];
  for (const candidate of candidates) {
    const value = compute(candidate);
    if (value === null) continue;
    items.push({ id: candidate.securityId, value });
  }
  return crossSectionalZ(items);
}

function ratio(numerator: number | null, denominator: number | null): number | null {
  if (numerator === null || denominator === null || !(denominator > 0)) return null;
  const value = numerator / denominator;
  return Number.isFinite(value) ? value : null;
}

function mapToScores(z: Map<string, number>): Array<{ id: string; score: number }> {
  return [...z].map(([id, score]) => ({ id, score }));
}

function blend(
  candidates: readonly DevCacheCandidate[],
  parts: readonly { z: Map<string, number>; weight: number }[],
): Array<{ id: string; score: number }> {
  const out: Array<{ id: string; score: number }> = [];
  for (const candidate of candidates) {
    let score = 0;
    let ok = true;
    for (const part of parts) {
      const z = part.z.get(candidate.securityId);
      if (z === undefined) {
        ok = false;
        break;
      }
      score += part.weight * z;
    }
    if (ok) out.push({ id: candidate.securityId, score });
  }
  return out;
}

function topHalfByAdv(candidates: readonly DevCacheCandidate[]): DevCacheCandidate[] {
  const adv = candidates
    .map((candidate) => ({ candidate, value: featureValue(candidate, "AVG_DOLLAR_VOLUME_20D") }))
    .filter((row): row is { candidate: DevCacheCandidate; value: number } => row.value !== null);
  if (!adv.length) return [];
  const median = quantile(
    adv.map((row) => row.value).sort((a, b) => a - b),
    0.5,
  );
  return adv.filter((row) => row.value >= median).map((row) => row.candidate);
}

/** Raw idea scores for one session (higher is better). Names with missing inputs are omitted. */
export function scoreIdea(id: string, candidates: readonly DevCacheCandidate[]): Array<{ id: string; score: number }> {
  switch (id) {
    case "zscore_baseline_top15":
    case "zscore_baseline_top30":
    case "hysteresis_hold_top15":
    case "hysteresis_hold_top25":
      return blend(candidates, [
        { z: zByFeature(candidates, "MOMENTUM_60D"), weight: ZSCORE_BASELINE_WEIGHTS.MOMENTUM_60D },
        { z: zByFeature(candidates, "RETURN_20D"), weight: ZSCORE_BASELINE_WEIGHTS.RETURN_20D },
        { z: zByFeature(candidates, "RELATIVE_STRENGTH_MARKET_20D"), weight: ZSCORE_BASELINE_WEIGHTS.RELATIVE_STRENGTH_MARKET_20D },
        { z: zByFeature(candidates, "VOLATILITY_20D", -1), weight: ZSCORE_BASELINE_WEIGHTS.VOLATILITY_20D },
        { z: zByFeature(candidates, "AVG_DOLLAR_VOLUME_20D"), weight: ZSCORE_BASELINE_WEIGHTS.AVG_DOLLAR_VOLUME_20D },
      ]);
    case "short_term_rev_1d_top20":
      return mapToScores(zByComputed(topHalfByAdv(candidates), (candidate) => {
        const value = featureValue(candidate, "return1d");
        return value === null ? null : -value;
      }));
    case "short_term_rev_5d_top20":
      return mapToScores(zByComputed(candidates, (candidate) => {
        const value = ratio(featureValue(candidate, "RETURN_5D"), featureValue(candidate, "VOLATILITY_20D"));
        return value === null ? null : -value;
      }));
    case "intraday_fade_top20":
      return blend(candidates, [
        {
          z: zByComputed(candidates, (candidate) => {
            const value = ratio(featureValue(candidate, "intradayReturn1d"), featureValue(candidate, "VOLATILITY_20D"));
            return value === null ? null : -value;
          }),
          weight: 1,
        },
        { z: zByFeature(candidates, "volumeRatio5v20"), weight: 1 },
      ]);
    case "mom60_skip5_top20":
      return blend(candidates, [
        { z: zByFeature(candidates, "MOMENTUM_60D"), weight: 1 },
        { z: zByFeature(candidates, "RETURN_5D"), weight: -1 },
      ]);
    case "vol_scaled_mom60_top20":
    case "vol_scaled_mom60_hyst_top20":
      return blend(candidates, [
        {
          z: zByComputed(candidates, (candidate) =>
            ratio(featureValue(candidate, "MOMENTUM_60D"), featureValue(candidate, "VOLATILITY_20D")),
          ),
          weight: 1,
        },
        { z: zByFeature(candidates, "DRAWDOWN_60D"), weight: 1 },
      ]);
    case "consistent_trend_top20":
      return blend(candidates, [
        { z: zByFeature(candidates, "upDays20d"), weight: 1 },
        { z: zByFeature(candidates, "RETURN_20D"), weight: 1 },
        { z: zByFeature(candidates, "VOLATILITY_20D", -1), weight: 1 },
      ]);
    case "pullback_in_uptrend_top20":
      return mapToScores(zByComputed(
        candidates.filter((candidate) => {
          const momentum = featureValue(candidate, "MOMENTUM_60D");
          return momentum !== null && momentum > 0;
        }),
        (candidate) => {
          const value = ratio(featureValue(candidate, "RETURN_5D"), featureValue(candidate, "VOLATILITY_20D"));
          return value === null ? null : -value;
        },
      ));
    case "fastest_improving_damped_top20":
      return mapToScores(zByComputed(candidates, (candidate) =>
        ratio(featureValue(candidate, "improvement"), featureValue(candidate, "VOLATILITY_20D")),
      ));
    default:
      throw new Error(`UNKNOWN_PREREGISTERED_IDEA:${id}`);
  }
}

export function parseHysteresis(rule: string): { enter: number; exit: number } | undefined {
  const match = /^rank_hysteresis_enter_(\d+)_exit_(\d+)$/u.exec(rule);
  if (!match) return undefined;
  const enter = Number(match[1]);
  const exit = Number(match[2]);
  if (!(enter >= 1 && exit >= enter)) throw new Error(`INVALID_HYSTERESIS:${rule}`);
  return { enter, exit };
}

/** Held set: enter at rank <= enter, keep while rank <= exit, drop when rank > exit. Rank is 1-based. */
export function applyHysteresis(
  rankedIds: readonly string[],
  previousHeld: ReadonlySet<string>,
  enter: number,
  exit: number,
): string[] {
  const rank = new Map(rankedIds.map((id, index) => [id, index + 1]));
  const held: string[] = [];
  for (const id of rankedIds) {
    const r = rank.get(id)!;
    if (r <= enter || (previousHeld.has(id) && r <= exit)) held.push(id);
  }
  return held;
}

export function rankScores(scores: readonly { id: string; score: number }[]): string[] {
  return [...scores].sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).map((row) => row.id);
}

export interface IdeaSpec {
  id: string;
  topN: number;
  rebalanceRule: string;
}

/**
 * Score one development session into a compact {@link HarnessSession}.
 * Only the selected top-N / hysteresis lists are kept; the large `candidates[]`
 * array is not copied. `held` carries previous-day IDs (<= 30 per idea) across calls.
 */
function hyst25PickedIds(session: DevCacheSession, held: Map<string, Set<string>>): string[] {
  const ranked = rankScores(scoreIdea(HYST25_SOURCE_ID, session.candidates));
  const picked = applyHysteresis(ranked, held.get(HYST25_SOURCE_ID) ?? new Set(), HYST25_ENTER, HYST25_EXIT);
  held.set(HYST25_SOURCE_ID, new Set(picked));
  return picked;
}

/**
 * Round 3 pool at session D: composite (`hysteresis_hold_top25` score) and `VOLATILITY_20D`, both from session
 * D only, then the selection pool, ranked and run through enter<=25 / exit>60 hysteresis. A held name that is
 * not in today's pool exits (it can never be retained on a missing / invalid vol).
 */
function round3PickedIds(
  selection: keyof typeof ROUND3_HELD_KEY,
  session: DevCacheSession,
  composite: Map<string, number>,
  held: Map<string, Set<string>>,
  cache: Map<string, string[]>,
): string[] {
  const hit = cache.get(selection);
  if (hit) return hit;
  const rows: Round3Row[] = session.candidates.map((candidate) => ({
    id: candidate.securityId,
    vol: featureValue(candidate, VOLATILITY_FEATURE),
    composite: composite.get(candidate.securityId) ?? null,
  }));
  const ranked = rankScores(round3PoolScores(selection, rows));
  const key = ROUND3_HELD_KEY[selection];
  const picked = applyHysteresis(ranked, held.get(key) ?? new Set(), HYST25_ENTER, HYST25_EXIT);
  held.set(key, new Set(picked));
  cache.set(selection, picked);
  return picked;
}

export function ideaListsForSession(
  session: DevCacheSession,
  ideas: readonly IdeaSpec[],
  held: Map<string, Set<string>>,
): HarnessSession {
  const outcomeById = new Map(session.candidates.map((candidate) => [candidate.securityId, candidate.outcome]));
  const byId = new Map(session.candidates.map((candidate) => [candidate.securityId, candidate]));
  const lists: HarnessSession["lists"] = {};
  if (session.candidates.length) {
    const needsHyst25 = ideas.some((idea) => idea.id === HYST25_SOURCE_ID || isRound2IdeaId(idea.id));
    const hyst25 = needsHyst25 ? hyst25PickedIds(session, held) : undefined;
    const needsRound3 = ideas.some((idea) => isRound3IdeaId(idea.id));
    const composite = needsRound3
      ? new Map(scoreIdea(HYST25_SOURCE_ID, session.candidates).map((row) => [row.id, row.score] as const))
      : new Map<string, number>();
    const round3Cache = new Map<string, string[]>();
    for (const idea of ideas) {
      if (isRound3IdeaId(idea.id)) {
        const hysteresis = parseHysteresis(idea.rebalanceRule);
        if (idea.rebalanceRule !== HYST25_REBALANCE_RULE || !hysteresis || hysteresis.enter !== HYST25_ENTER || hysteresis.exit !== HYST25_EXIT) {
          throw new Error(`INVALID_HYSTERESIS:${idea.rebalanceRule}`);
        }
        const picked = round3PickedIds(ROUND3_SELECTION_BY_ID[idea.id], session, composite, held, round3Cache);
        lists[idea.id] = {
          ids: picked,
          returns: picked.map((id) => outcomeById.get(id) ?? null),
          vols: picked.map((id) => {
            const candidate = byId.get(id);
            return candidate ? featureValue(candidate, VOLATILITY_FEATURE) : null;
          }),
        };
        continue;
      }
      if (isRound2IdeaId(idea.id)) {
        if (idea.rebalanceRule !== HYST25_REBALANCE_RULE) throw new Error(`INVALID_HYSTERESIS:${idea.rebalanceRule}`);
        const hysteresis = parseHysteresis(idea.rebalanceRule);
        if (!hysteresis || hysteresis.enter !== HYST25_ENTER || hysteresis.exit !== HYST25_EXIT) {
          throw new Error(`INVALID_HYSTERESIS:${idea.rebalanceRule}`);
        }
        const picked = hyst25!;
        lists[idea.id] = {
          ids: picked,
          returns: picked.map((id) => outcomeById.get(id) ?? null),
          vols: picked.map((id) => {
            const candidate = byId.get(id);
            return candidate ? featureValue(candidate, VOLATILITY_FEATURE) : null;
          }),
        };
        continue;
      }
      if (idea.id === HYST25_SOURCE_ID) {
        const hysteresis = parseHysteresis(idea.rebalanceRule);
        if (!hysteresis || hysteresis.enter !== HYST25_ENTER || hysteresis.exit !== HYST25_EXIT) {
          throw new Error(`INVALID_HYSTERESIS:${idea.rebalanceRule}`);
        }
        const picked = hyst25!;
        lists[idea.id] = { ids: picked, returns: picked.map((id) => outcomeById.get(id) ?? null) };
        continue;
      }
      const ranked = rankScores(scoreIdea(idea.id, session.candidates));
      const hysteresis = parseHysteresis(idea.rebalanceRule);
      const picked = hysteresis
        ? applyHysteresis(ranked, held.get(idea.id)!, hysteresis.enter, hysteresis.exit)
        : ranked.slice(0, idea.topN);
      held.set(idea.id, new Set(picked));
      lists[idea.id] = { ids: picked, returns: picked.map((id) => outcomeById.get(id) ?? null) };
    }
  }
  return {
    sessionDate: session.sessionDate,
    universeSize: session.universeSize,
    universeMean: session.universeMean,
    ...(session.exitDate === undefined ? {} : { exitDate: session.exitDate }),
    ...(session.spy === undefined ? {} : { spy: session.spy }),
    lists,
  };
}

/**
 * Walk sessions in order, score each idea, apply daily top-N or hysteresis, and
 * attach equal-weight outcomes already stored on the cache candidates.
 */
export function ideaListsForSessions(
  sessions: readonly DevCacheSession[],
  ideas: readonly IdeaSpec[],
): HarnessSession[] {
  const held = new Map<string, Set<string>>(ideas.map((idea) => [idea.id, new Set()]));
  const round2 = createRound2WeightState();
  return sessions.map((session) => {
    const row = ideaListsForSession(session, ideas, held);
    applyRound2Weights(row, round2);
    applyRound3Weights(row);
    return row;
  });
}

/**
 * Stream a DevCacheMeta v3 `features.jsonl`, score each session, and keep only the
 * compact list outcomes. Candidates are not retained after the session is scored.
 */
export async function ideaListsFromDevFeatureCache(
  cachePath: string,
  expectedHeldOutStart: string,
  expectedManifest: DevCacheManifest | string,
  ideas: readonly IdeaSpec[],
): Promise<{ meta: DevCacheMeta; sessions: HarnessSession[] }> {
  const held = new Map<string, Set<string>>(ideas.map((idea) => [idea.id, new Set()]));
  const round2 = createRound2WeightState();
  const sessions: HarnessSession[] = [];
  const meta = await streamDevFeatureCache(cachePath, expectedHeldOutStart, expectedManifest, (session) => {
    const row = ideaListsForSession(session, ideas, held);
    applyRound2Weights(row, round2);
    applyRound3Weights(row);
    sessions.push(row);
  });
  return { meta, sessions };
}
