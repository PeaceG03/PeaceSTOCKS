/**
 * Multi-seed, anti-lock-in parent selection for the multi-day search (pure; rebuilt from the ledger, so
 * resumable and deterministic).
 *
 * Family = the seed template a trial descends from (follow parentStrategyHash to the root seed).
 *
 * Rule (documented, pinned by tests):
 *  1. Seeds first: while a catalog seed has never been evaluated, the next trial evaluates it (catalog
 *     order). Label `seed` at trialSeq 0, `seed_restart` at trialSeq > 0.
 *  2. Mutation slot m (= number of v2 mutation trials already in the ledger):
 *     - m % MD_GLOBAL_SLOT_EVERY === 0 -> GLOBAL slot: parent = the champion (latest EXPLORATORY_KEEP v2 trial)
 *       or, when there is none, bestExploratory; then fall through to the family order below.
 *     - otherwise -> FAMILY slot: families ordered by fewest mutation trials so far (ties: catalog order);
 *       each family offers its leader (best by mdRankExploratory) then up to MD_FAMILY_ELITES - 1 more elites.
 *     The loop tries candidates in order (single op, then compound) and takes the first that yields an
 *     unseen child; nothing left -> mutation-space-exhausted.
 *  Effect: 3 of every 4 mutation trials rotate over the least-explored family, so with F active families
 *  no family exceeds roughly 1/4 + 3/(4F) of the mutation budget (~31% with 12 families) - a strong early
 *  family can't starve the others, while the global slot still exploits the best strategy.
 *
 * bestExploratory: floors-clearing (meanInvestedWeight >= 0.80 and activeSessionFraction >= 0.80) first,
 * then higher excessEwSharpe, then earliest trialSeq. It is reporting / parent selection only; the champion
 * remains EXPLORATORY_KEEP-only.
 */
import { GATE_MIN_ACTIVE_FRACTION, GATE_MIN_MEAN_INVESTED_WEIGHT, type TrialStatus } from "./judge";
import { MD_SEED_TEMPLATES } from "./md-seeds";
import { hashMdSpec, isMdSpec, type MdStrategySpec } from "./md-spec";

export const MD_GLOBAL_SLOT_EVERY = 4;
export const MD_FAMILY_ELITES = 8;

export interface MdTrialView {
  trialSeq: number;
  strategyHash: string;
  parentStrategyHash: string | null;
  mutationOp: string;
  decision: TrialStatus;
  spec: unknown;
  devMetrics: { meanInvestedWeight: number; activeSessionFraction: number; excessEwSharpe: number };
}

export const isSeedMarker = (op: string): boolean => op === "seed" || op === "seed_restart";
export const clearsFloors = (m: MdTrialView["devMetrics"]): boolean => m.meanInvestedWeight >= GATE_MIN_MEAN_INVESTED_WEIGHT && m.activeSessionFraction >= GATE_MIN_ACTIVE_FRACTION;

/** Sort comparator: better first. */
export function mdRankExploratory(a: MdTrialView, b: MdTrialView): number {
  const fa = clearsFloors(a.devMetrics) ? 1 : 0;
  const fb = clearsFloors(b.devMetrics) ? 1 : 0;
  if (fa !== fb) return fb - fa;
  const sa = Number.isFinite(a.devMetrics.excessEwSharpe) ? a.devMetrics.excessEwSharpe : Number.NEGATIVE_INFINITY;
  const sb = Number.isFinite(b.devMetrics.excessEwSharpe) ? b.devMetrics.excessEwSharpe : Number.NEGATIVE_INFINITY;
  if (sa !== sb) return sb - sa;
  return a.trialSeq - b.trialSeq;
}

const seedHashToName = (): Map<string, string> => new Map(MD_SEED_TEMPLATES.map((t) => [hashMdSpec(t.spec), t.name] as const));

/** strategyHash -> family name (root seed template), for v2 trials only. */
export function mdFamilies(records: readonly MdTrialView[]): Map<string, string> {
  const roots = seedHashToName();
  const out = new Map<string, string>();
  for (const r of records) {
    if (!isMdSpec(r.spec)) continue;
    const fam = r.parentStrategyHash === null ? roots.get(r.strategyHash) : out.get(r.parentStrategyHash);
    if (fam) out.set(r.strategyHash, fam);
  }
  return out;
}

export const mdChampionOf = (records: readonly MdTrialView[]): MdTrialView | undefined => [...records].reverse().find((r) => isMdSpec(r.spec) && r.decision === "EXPLORATORY_KEEP");

export function mdBestExploratory(records: readonly MdTrialView[]): MdTrialView | undefined {
  return records.filter((r) => isMdSpec(r.spec)).sort(mdRankExploratory)[0];
}

export function mdFamilyMutationCounts(records: readonly MdTrialView[]): Record<string, number> {
  const fam = mdFamilies(records);
  const out: Record<string, number> = Object.fromEntries(MD_SEED_TEMPLATES.map((t) => [t.name, 0]));
  for (const r of records) {
    const f = fam.get(r.strategyHash);
    if (f && !isSeedMarker(r.mutationOp)) out[f] = (out[f] ?? 0) + 1;
  }
  return out;
}

export type MdPlan =
  | { kind: "seed"; name: string; spec: MdStrategySpec; mutationOp: "seed" | "seed_restart" }
  | { kind: "mutate"; slot: "global" | "family"; candidates: Array<{ family: string; spec: MdStrategySpec; strategyHash: string }> };

export function planMdTrial(records: readonly MdTrialView[]): MdPlan {
  const seen = new Set(records.map((r) => r.strategyHash));
  const trialSeq = records.length;
  for (const t of MD_SEED_TEMPLATES)
    if (!seen.has(hashMdSpec(t.spec))) return { kind: "seed", name: t.name, spec: t.spec, mutationOp: trialSeq === 0 ? "seed" : "seed_restart" };
  const fam = mdFamilies(records);
  const v2 = records.filter((r) => fam.has(r.strategyHash));
  const mutationTrials = v2.filter((r) => !isSeedMarker(r.mutationOp)).length;
  const counts = mdFamilyMutationCounts(records);
  const candidates: Array<{ family: string; spec: MdStrategySpec; strategyHash: string }> = [];
  const pushed = new Set<string>();
  const push = (r: MdTrialView | undefined): void => {
    if (!r || pushed.has(r.strategyHash)) return;
    pushed.add(r.strategyHash);
    candidates.push({ family: fam.get(r.strategyHash)!, spec: r.spec as MdStrategySpec, strategyHash: r.strategyHash });
  };
  const slot: "global" | "family" = mutationTrials % MD_GLOBAL_SLOT_EVERY === 0 ? "global" : "family";
  if (slot === "global") push(mdChampionOf(v2) ?? mdBestExploratory(v2));
  const order = MD_SEED_TEMPLATES.map((t, i) => ({ name: t.name, i })).sort((a, b) => counts[a.name]! - counts[b.name]! || a.i - b.i);
  for (const { name } of order) {
    const members = v2.filter((r) => fam.get(r.strategyHash) === name).sort(mdRankExploratory).slice(0, MD_FAMILY_ELITES);
    for (const r of members) push(r);
  }
  return { kind: "mutate", slot, candidates };
}
