/**
 * Deterministic bounded mutator: exactly ONE atomic, bounded change per trial.
 *
 * PRNG: mulberry32, seeded per trial from sha256(`${seed}:${trialSeq}`) so a resumed run proposes
 * exactly what an uninterrupted run would have proposed at the same trialSeq. Every child is
 * validated by `validateStrategySpec` (the hard bounds, including topK * maxSingleWeight >= 1, cannot be
 * mutated around) and canonicalized (terms sorted) and any
 * `strategyHash` already in `seenHashes` (every trial ever logged) is skipped.
 */
import { createHash } from "node:crypto";
import {
  canonicalizeSpec,
  cloneSpec,
  EXIT_RANK_MAX,
  hashStrategySpec,
  PIT_FEATURES,
  REBALANCE_CADENCES,
  TERM_WEIGHT_MAX,
  TERM_WEIGHT_MIN,
  TOP_K_MAX,
  TOP_K_MIN,
  validateStrategySpec,
  VOL_QUANTILE_MAX,
  VOL_QUANTILE_MIN,
  VOL_TARGET_MAX,
  VOL_TARGET_MIN,
  WEIGHTING_MODES,
  MAX_TERMS,
  type StrategySpec,
} from "./spec";

export const MUTATION_OPS = [
  "adjust_feature_weight",
  "add_or_drop_feature",
  "adjust_top_k",
  "adjust_exit_rank",
  "adjust_rebalance_cadence",
  "adjust_weighting_mode",
  "adjust_vol_quantile",
  "adjust_vol_target",
] as const;
export type MutationOp = (typeof MUTATION_OPS)[number];
export const MAX_PROPOSAL_ATTEMPTS = 64;

export type Rng = () => number;

export function mulberry32(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function trialRng(seed: number, trialSeq: number): Rng {
  const h = createHash("sha256").update(`${seed}:${trialSeq}`).digest();
  return mulberry32(h.readUInt32BE(0));
}

const pick = <T>(rng: Rng, xs: readonly T[]): T => xs[Math.floor(rng() * xs.length) % xs.length]!;
const round = (x: number, d = 4): number => Math.round(x * 10 ** d) / 10 ** d;
const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));

/** Apply one bounded atomic mutation. The result may be invalid or a no-op; callers validate. */
export function applyMutation(parent: StrategySpec, op: MutationOp, rng: Rng): StrategySpec {
  const s = cloneSpec(parent);
  switch (op) {
    case "adjust_feature_weight": {
      const t = pick(rng, s.signal.terms);
      t.weight = round(clamp(t.weight * pick(rng, [0.5, 0.75, 1.25, 1.5]), TERM_WEIGHT_MIN, TERM_WEIGHT_MAX));
      break;
    }
    case "add_or_drop_feature": {
      const present = new Set(s.signal.terms.map((t) => t.feature));
      const absent = PIT_FEATURES.filter((f) => !present.has(f));
      const add = s.signal.terms.length < MAX_TERMS && absent.length > 0 && (s.signal.terms.length <= 1 || rng() < 0.5);
      if (add) s.signal.terms.push({ feature: pick(rng, absent), direction: rng() < 0.5 ? 1 : -1, weight: 0.1, transform: pick(rng, ["z", "rank"] as const) });
      else if (s.signal.terms.length > 1) s.signal.terms.splice(Math.floor(rng() * s.signal.terms.length) % s.signal.terms.length, 1);
      break;
    }
    case "adjust_top_k": {
      s.selection.topK = clamp(s.selection.topK + pick(rng, [-5, 5]), TOP_K_MIN, TOP_K_MAX);
      if (s.selection.exitRank < s.selection.topK) s.selection.exitRank = s.selection.topK;
      break;
    }
    case "adjust_exit_rank": {
      s.selection.exitRank = clamp(s.selection.exitRank + pick(rng, [-10, 10]), s.selection.topK, EXIT_RANK_MAX);
      break;
    }
    case "adjust_rebalance_cadence": {
      s.rebalanceCadence = pick(rng, REBALANCE_CADENCES.filter((c) => c !== s.rebalanceCadence));
      break;
    }
    case "adjust_weighting_mode": {
      s.weighting.mode = pick(rng, WEIGHTING_MODES.filter((m) => m !== s.weighting.mode));
      break;
    }
    case "adjust_vol_quantile": {
      const q = s.eligibility.maxVolQuantile;
      if (q === undefined) s.eligibility.maxVolQuantile = pick(rng, [0.5, 0.6, 0.7, 0.8]);
      else if (rng() < 0.2) delete s.eligibility.maxVolQuantile;
      else s.eligibility.maxVolQuantile = round(clamp(q + pick(rng, [-0.1, 0.1]), VOL_QUANTILE_MIN, VOL_QUANTILE_MAX), 2);
      break;
    }
    case "adjust_vol_target": {
      const v = s.weighting.volTargetAnnualized;
      if (v === undefined) s.weighting.volTargetAnnualized = pick(rng, [0.12, 0.15, 0.2]);
      else if (rng() < 0.3) delete s.weighting.volTargetAnnualized;
      else s.weighting.volTargetAnnualized = round(clamp(v + pick(rng, [-0.02, 0.02]), VOL_TARGET_MIN, VOL_TARGET_MAX), 2);
      break;
    }
  }
  return s;
}

export interface Proposal {
  spec: StrategySpec;
  strategyHash: string;
  mutationOp: MutationOp;
}

/** Propose one valid, unseen child of `parent` (undefined when the bounded neighbourhood is exhausted). */
export function proposeChild(parent: StrategySpec, rng: Rng, seenHashes: ReadonlySet<string>): Proposal | undefined {
  const parentHash = hashStrategySpec(parent);
  for (let attempt = 0; attempt < MAX_PROPOSAL_ATTEMPTS; attempt += 1) {
    const op = pick(rng, MUTATION_OPS);
    const child = applyMutation(parent, op, rng);
    let valid: StrategySpec;
    try {
      valid = canonicalizeSpec(validateStrategySpec(child)); // also refuses topK * maxSingleWeight < 1
    } catch {
      continue;
    }
    const h = hashStrategySpec(valid);
    if (h === parentHash || seenHashes.has(h)) continue;
    return { spec: valid, strategyHash: h, mutationOp: op };
  }
  return undefined;
}
