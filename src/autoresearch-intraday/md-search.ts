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
 *     The loop tries candidates in order and takes the first that yields an unseen child; nothing left ->
 *     mutation-space-exhausted.
 *  3. Compound cadence: every MD_COMPOUND_EVERY-th mutation slot (m % 3 === 2, ~1/3 of the mutation budget) is a
 *     COMPOUND-FIRST slot: a genuine two-step compound child (`compound:<opA>+<opB>`, A != B, mid != parent,
 *     child != mid, child != parent; see md-mutator isGenuineCompound) is tried before a single op, and a single op
 *     is the fallback. Every other slot tries a single op first with the compound as the fallback. The cadence is
 *     deterministic from the ledger (no extra state), independent of the global / family slot kind, and does not
 *     change which parent or family is chosen, so the balance bound below is unaffected.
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
import { proposeMdChild, proposeMdCompoundChild, type MdProposal, type Rng } from "./md-mutator";
import { hashMdSpec, isMdSpec, type MdStrategySpec } from "./md-spec";

export const MD_GLOBAL_SLOT_EVERY = 4;
/** Every 3rd mutation slot (m % 3 === 2) tries a genuine two-step compound first (~33% of mutation trials). */
export const MD_COMPOUND_EVERY = 3;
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
  | { kind: "mutate"; slot: "global" | "family"; compoundFirst: boolean; candidates: Array<{ family: string; spec: MdStrategySpec; strategyHash: string }> };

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
  return { kind: "mutate", slot, compoundFirst: mutationTrials % MD_COMPOUND_EVERY === MD_COMPOUND_EVERY - 1, candidates };
}

/**
 * Turns a mutate plan into one child: candidates in order; on each, a compound-first slot tries a genuine
 * compound before a single op (otherwise single first, compound as fallback). Returns the child, its parent hash
 * and family, or undefined when every candidate is exhausted. Deterministic for (rng, seen).
 */
export function proposeMdFromPlan(
  plan: Extract<MdPlan, { kind: "mutate" }>,
  rng: Rng,
  seen: ReadonlySet<string>,
): { proposal: MdProposal; parentHash: string; family: string } | undefined {
  for (const c of plan.candidates) {
    const proposal = plan.compoundFirst ? (proposeMdCompoundChild(c.spec, rng, seen) ?? proposeMdChild(c.spec, rng, seen)) : (proposeMdChild(c.spec, rng, seen) ?? proposeMdCompoundChild(c.spec, rng, seen));
    if (proposal) return { proposal, parentHash: c.strategyHash, family: c.family };
  }
  return undefined;
}
