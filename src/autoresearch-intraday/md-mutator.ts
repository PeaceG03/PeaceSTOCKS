/**
 * Bounded mutator for multi-day (v2) specs. One op per child, or a genuine two-step compound
 * (`compound:<opA>+<opB>`, A != B, every step really changes the spec). A child is always valid,
 * canonical, different from its parent and never seen before; ops that are inert in the parent's state
 * (regime ops while the filter is off, stop-size while there is no stop) are ineligible, so a mutation
 * can never be a silent no-op. The PRNG is the shared per-trial `trialRng(seed, trialSeq)`.
 */
import { trialRng, type Rng } from "../autoresearch/mutator";
import { MD_FEATURES, MD_REGIME_FEATURES, type MdRegimeFeature } from "./md-features";
import {
  canonicalizeMdSpec,
  cloneMdSpec,
  hashMdSpec,
  MD_BREADTH_MAX,
  MD_BREADTH_MIN,
  MD_DECISION_BARS,
  MD_MIN_HOLD_SESSIONS,
  MD_RANK_HYSTERESIS,
  MD_REBALANCE_EVERY_SESSIONS,
  MD_REGIME_THRESHOLD_BOUNDS,
  MD_STOP_MODES,
  validateMdSpec,
  type MdStrategySpec,
} from "./md-spec";
import { CAP_EPSILON, MAX_SINGLE_WEIGHT_CAP, MAX_TERMS, TERM_WEIGHT_MAX, TERM_WEIGHT_MIN, TOP_K_MAX, TOP_K_MIN } from "./spec";

export { trialRng, type Rng };

export const MD_MUTATION_OPS = [
  "adjust_feature_weight",
  "add_or_drop_feature",
  "swap_feature",
  "flip_direction",
  "toggle_positive_signal",
  "adjust_top_k",
  "adjust_max_single_weight",
  "adjust_weighting_mode",
  "adjust_decision_bar",
  "adjust_rebalance_every",
  "adjust_min_rebalance_delta",
  "adjust_rank_hysteresis",
  "adjust_min_hold",
  "toggle_regime_filter",
  "adjust_regime",
  "adjust_breadth_filter",
  "adjust_stop_mode",
  "adjust_stop_pct",
] as const;
export type MdMutationOp = (typeof MD_MUTATION_OPS)[number];
export const MD_MAX_PROPOSAL_ATTEMPTS = 64;
export const MD_MAX_COMPOUND_ATTEMPTS = 192;
export const MD_MUTATOR = "INTRADAY_MD_MUTATOR";

export const MD_CAP_GRID = [0.04, 0.05, 0.06, 0.08, 0.1, 0.12, 0.15, 0.2] as const;
export const MD_DELTA_GRID = [0, 0.02, 0.05, 0.1, 0.15, 0.2, 0.3, 0.4] as const;
export const MD_STOP_GRID = [0.02, 0.03, 0.05, 0.08, 0.1, 0.15, 0.2] as const;
export const MD_TREND_GRID = [-0.05, -0.03, -0.02, -0.01, -0.005, 0, 0.005, 0.01, 0.02, 0.03, 0.05] as const;
export const MD_DD_GRID = [-0.2, -0.15, -0.1, -0.08, -0.05, -0.03, -0.02, -0.01] as const;
export const MD_BREADTH_GRID = [0.2, 0.3, 0.4, 0.45, 0.5, 0.55, 0.6, 0.7, 0.8] as const;

/** True when `op` can change a spec in this state. */
export function isMdOpEligible(spec: MdStrategySpec, op: MdMutationOp): boolean {
  if (op === "adjust_regime" || op === "adjust_breadth_filter") return spec.regime.enabled;
  if (op === "adjust_stop_pct") return spec.exits.stopMode !== "none";
  if (op === "add_or_drop_feature") return true;
  if (op === "swap_feature") return spec.signal.terms.length < MD_FEATURES.length;
  return true;
}

/** Every op a v2 ledger line may carry: seed markers, one op, or `compound:<opA>+<opB>` (A != B). */
export function isValidMdMutationOp(op: unknown): boolean {
  if (typeof op !== "string") return false;
  if (op === "seed" || op === "seed_restart") return true;
  const ops: readonly string[] = MD_MUTATION_OPS;
  if (ops.includes(op)) return true;
  const m = /^compound:([a-z_]+)\+([a-z_]+)$/u.exec(op);
  return !!m && m[1] !== m[2] && ops.includes(m[1]!) && ops.includes(m[2]!);
}

const pick = <T>(rng: Rng, xs: readonly T[]): T => {
  if (!xs.length) throw new Error(`${MD_MUTATOR}:empty-choice`);
  return xs[Math.floor(rng() * xs.length) % xs.length]!;
};
/** A grid value different from `cur` (neighbour-biased: one step up or down, else any other value). */
function gridStep<T extends number>(rng: Rng, grid: readonly T[], cur: number): T {
  const i = grid.findIndex((g) => Math.abs(g - cur) < 1e-12);
  if (i < 0) return pick(rng, grid);
  const nb = [i - 1, i + 1].filter((j) => j >= 0 && j < grid.length);
  return grid[pick(rng, nb)]!;
}
const round2 = (x: number): number => Math.round(x * 100) / 100;
const minCapFor = (topK: number): number => MD_CAP_GRID.find((c) => topK * c >= 1 - CAP_EPSILON) ?? MAX_SINGLE_WEIGHT_CAP;

export function applyMdMutation(parent: MdStrategySpec, op: MdMutationOp, rng: Rng): MdStrategySpec {
  if (!isMdOpEligible(parent, op)) throw new Error(`${MD_MUTATOR}:ineligible-op:${op}`);
  const s = cloneMdSpec(parent);
  const terms = s.signal.terms;
  switch (op) {
    case "adjust_feature_weight": {
      const t = pick(rng, terms);
      const f = rng() < 0.5 ? 0.75 : 1.25;
      t.weight = Math.min(TERM_WEIGHT_MAX, Math.max(TERM_WEIGHT_MIN, round2(t.weight * f)));
      break;
    }
    case "add_or_drop_feature": {
      const used = new Set(terms.map((t) => t.feature));
      const free = MD_FEATURES.filter((f) => !used.has(f));
      const canAdd = terms.length < MAX_TERMS && free.length > 0;
      const canDrop = terms.length > 1;
      if (canAdd && (!canDrop || rng() < 0.5)) terms.push({ feature: pick(rng, free), direction: rng() < 0.5 ? 1 : -1, weight: 0.5 });
      else if (canDrop) terms.splice(Math.floor(rng() * terms.length) % terms.length, 1);
      break;
    }
    case "swap_feature": {
      const used = new Set(terms.map((t) => t.feature));
      const t = pick(rng, terms);
      t.feature = pick(rng, MD_FEATURES.filter((f) => !used.has(f)));
      break;
    }
    case "flip_direction": {
      const t = pick(rng, terms);
      t.direction = t.direction === 1 ? -1 : 1;
      break;
    }
    case "toggle_positive_signal":
      s.signal.requirePositiveSignal = !s.signal.requirePositiveSignal;
      break;
    case "adjust_top_k": {
      const by = 1 + Math.floor(rng() * 3);
      const k = Math.min(TOP_K_MAX, Math.max(TOP_K_MIN, s.selection.topK + (rng() < 0.5 ? -by : by)));
      s.selection.topK = k;
      // keep the cap rule satisfiable: raise the cap to the smallest grid value that fills the book
      if (k * s.weighting.maxSingleWeight < 1 - CAP_EPSILON) s.weighting.maxSingleWeight = minCapFor(k);
      break;
    }
    case "adjust_max_single_weight": {
      const ok = MD_CAP_GRID.filter((c) => s.selection.topK * c >= 1 - CAP_EPSILON && Math.abs(c - s.weighting.maxSingleWeight) > 1e-12);
      s.weighting.maxSingleWeight = pick(rng, ok);
      break;
    }
    case "adjust_weighting_mode":
      s.weighting.mode = s.weighting.mode === "equal" ? "inverse_vol" : "equal";
      break;
    case "adjust_decision_bar":
      s.schedule.decisionBar = gridStep(rng, MD_DECISION_BARS, s.schedule.decisionBar);
      break;
    case "adjust_rebalance_every":
      s.schedule.rebalanceEverySessions = gridStep(rng, MD_REBALANCE_EVERY_SESSIONS, s.schedule.rebalanceEverySessions);
      break;
    case "adjust_min_rebalance_delta":
      s.schedule.minRebalanceDelta = gridStep(rng, MD_DELTA_GRID, s.schedule.minRebalanceDelta);
      break;
    case "adjust_rank_hysteresis":
      s.selection.rankHysteresis = gridStep(rng, MD_RANK_HYSTERESIS, s.selection.rankHysteresis);
      break;
    case "adjust_min_hold":
      s.schedule.minHoldSessions = gridStep(rng, MD_MIN_HOLD_SESSIONS, s.schedule.minHoldSessions);
      break;
    case "toggle_regime_filter":
      s.regime = s.regime.enabled ? { enabled: false, feature: null, threshold: null, breadthMin: null } : { enabled: true, feature: "mkt_trend_10d", threshold: 0, breadthMin: null };
      break;
    case "adjust_regime": {
      const r = s.regime;
      if (rng() < 0.3) {
        const f = pick(rng, MD_REGIME_FEATURES.filter((x) => x !== r.feature)) as MdRegimeFeature;
        r.feature = f;
        const [lo, hi] = MD_REGIME_THRESHOLD_BOUNDS[f];
        r.threshold = Math.min(hi, Math.max(lo, f === "mkt_dd_10d" ? -0.08 : 0));
      } else r.threshold = gridStep(rng, r.feature === "mkt_dd_10d" ? MD_DD_GRID : MD_TREND_GRID, r.threshold!);
      break;
    }
    case "adjust_breadth_filter": {
      const r = s.regime;
      if (r.breadthMin === null) r.breadthMin = 0.5;
      else if (rng() < 0.25) r.breadthMin = null;
      else r.breadthMin = Math.min(MD_BREADTH_MAX, Math.max(MD_BREADTH_MIN, gridStep(rng, MD_BREADTH_GRID, r.breadthMin)));
      break;
    }
    case "adjust_stop_mode": {
      const mode = pick(rng, MD_STOP_MODES.filter((m) => m !== s.exits.stopMode));
      s.exits = mode === "none" ? { stopMode: "none", stopPct: null } : { stopMode: mode, stopPct: s.exits.stopPct ?? 0.08 };
      break;
    }
    case "adjust_stop_pct":
      s.exits.stopPct = gridStep(rng, MD_STOP_GRID, s.exits.stopPct!);
      break;
  }
  return s;
}

const eligibleOps = (spec: MdStrategySpec): MdMutationOp[] => MD_MUTATION_OPS.filter((op) => isMdOpEligible(spec, op));

export interface MdProposal {
  spec: MdStrategySpec;
  mutationOp: string;
}

/** One valid, canonical, never-seen child (always != parent), or undefined when the space looks exhausted. */
export function proposeMdChild(parent: MdStrategySpec, rng: Rng, seen: ReadonlySet<string>): MdProposal | undefined {
  const parentHash = hashMdSpec(parent);
  const ops = eligibleOps(parent);
  for (let a = 0; a < MD_MAX_PROPOSAL_ATTEMPTS; a += 1) {
    const op = pick(rng, ops);
    let child: MdStrategySpec;
    try {
      child = canonicalizeMdSpec(validateMdSpec(applyMdMutation(parent, op, rng)));
    } catch {
      continue;
    }
    const h = hashMdSpec(child);
    if (h !== parentHash && !seen.has(h)) return { spec: child, mutationOp: op };
  }
  return undefined;
}

/** A compound is genuine only when step 1 changed the parent, step 2 changed the intermediate, and the child is not the parent. */
export const isGenuineCompound = (parentHash: string, midHash: string, childHash: string): boolean => midHash !== parentHash && childHash !== midHash && childHash !== parentHash;

export function attemptMdCompoundChild(parent: MdStrategySpec, rng: Rng): MdProposal | undefined {
  const parentHash = hashMdSpec(parent);
  try {
    const first = pick(rng, eligibleOps(parent));
    const mid = canonicalizeMdSpec(validateMdSpec(applyMdMutation(parent, first, rng)));
    const second = pick(rng, eligibleOps(mid).filter((op) => op !== first));
    const child = canonicalizeMdSpec(validateMdSpec(applyMdMutation(mid, second, rng)));
    if (!isGenuineCompound(parentHash, hashMdSpec(mid), hashMdSpec(child))) return undefined;
    return { spec: child, mutationOp: `compound:${first}+${second}` };
  } catch {
    return undefined;
  }
}

export function proposeMdCompoundChild(parent: MdStrategySpec, rng: Rng, seen: ReadonlySet<string>): MdProposal | undefined {
  for (let a = 0; a < MD_MAX_COMPOUND_ATTEMPTS; a += 1) {
    const c = attemptMdCompoundChild(parent, rng);
    if (c && !seen.has(hashMdSpec(c.spec))) return c;
  }
  return undefined;
}
