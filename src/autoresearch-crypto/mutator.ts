/**
 * Deterministic bounded mutator for the crypto track: exactly ONE atomic, bounded change per trial.
 * PRNG: mulberry32 seeded per trial from sha256(`${seed}:${trialSeq}`) (shared helper), so a resumed
 * run proposes exactly what an uninterrupted run would have. Every child is validated, canonicalized,
 * and skipped when its hash was ever logged. Cost, execution delay, the untraded-end penalty, the
 * granularity, and the universe are engine-level (config.ts) and unreachable from any op here.
 */
import { trialRng, type Rng } from "../autoresearch/mutator";
import { CRYPTO_FEATURES, REGIME_FEATURES } from "./features";
import {
  canonicalizeCryptoSpec,
  cloneCryptoSpec,
  hashCryptoSpec,
  MAX_SINGLE_WEIGHT_CAP,
  MAX_SINGLE_WEIGHT_MIN,
  BREADTH_THRESHOLD_MAX,
  BREADTH_THRESHOLD_MIN,
  MAX_TERMS,
  MIN_HOLD_BARS_VALUES,
  MIN_REBALANCE_DELTA_STEPS,
  RANK_HYSTERESIS_VALUES,
  REBALANCE_EVERY_BARS,
  REGIME_THRESHOLD_ABS_MAX,
  STOP_MODES,
  STOP_PCT_MAX,
  STOP_PCT_MIN,
  TERM_WEIGHT_MAX,
  TERM_WEIGHT_MIN,
  TOP_K_MAX,
  TOP_K_MIN,
  validateCryptoSpec,
  WEIGHTING_MODES,
  type CryptoStrategySpec,
} from "./spec";

export { trialRng, type Rng };

export const CRYPTO_MUTATION_OPS = [
  "adjust_feature_weight",
  "add_or_drop_feature",
  "flip_direction",
  "adjust_top_k",
  "adjust_max_single_weight",
  "adjust_weighting_mode",
  "toggle_positive_score_only",
  "adjust_rebalance_every",
  "adjust_min_rebalance_delta",
  "toggle_regime_filter",
  "adjust_regime",
  "adjust_stop",
  "adjust_rank_hysteresis",
  "adjust_min_hold",
  "adjust_breadth_filter",
] as const;
export type CryptoMutationOp = (typeof CRYPTO_MUTATION_OPS)[number];
export const MAX_PROPOSAL_ATTEMPTS = 64;

const pick = <T>(rng: Rng, xs: readonly T[]): T => xs[Math.floor(rng() * xs.length) % xs.length]!;
const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));
const step = (rng: Rng, x: number, by: number, lo: number, hi: number): number => clamp(x + (rng() < 0.5 ? -by : by), lo, hi);

export function applyCryptoMutation(parent: CryptoStrategySpec, op: CryptoMutationOp, rng: Rng): CryptoStrategySpec {
  const s = cloneCryptoSpec(parent);
  switch (op) {
    case "adjust_feature_weight": {
      const t = pick(rng, s.terms);
      const sign = Math.sign(t.weight) || 1;
      t.weight = sign * step(rng, Math.abs(t.weight), 0.25, TERM_WEIGHT_MIN, TERM_WEIGHT_MAX);
      break;
    }
    case "add_or_drop_feature": {
      const unused = CRYPTO_FEATURES.filter((f) => !s.terms.some((t) => t.feature === f));
      if ((rng() < 0.5 && s.terms.length > 1) || s.terms.length >= MAX_TERMS || !unused.length) s.terms.splice(Math.floor(rng() * s.terms.length) % s.terms.length, 1);
      else s.terms.push({ feature: pick(rng, unused), weight: rng() < 0.5 ? -0.5 : 0.5 });
      break;
    }
    case "flip_direction": {
      const t = pick(rng, s.terms);
      t.weight = -t.weight;
      break;
    }
    case "adjust_top_k":
      s.topK = Math.round(step(rng, s.topK, 1, TOP_K_MIN, TOP_K_MAX));
      break;
    case "adjust_max_single_weight":
      s.maxSingleWeight = step(rng, s.maxSingleWeight, 0.1, MAX_SINGLE_WEIGHT_MIN, MAX_SINGLE_WEIGHT_CAP);
      break;
    case "adjust_weighting_mode":
      s.weighting = WEIGHTING_MODES.find((m) => m !== s.weighting)!;
      break;
    case "toggle_positive_score_only":
      s.positiveScoreOnly = !s.positiveScoreOnly;
      break;
    case "adjust_rebalance_every": {
      const k = REBALANCE_EVERY_BARS.indexOf(s.rebalanceEveryBars);
      s.rebalanceEveryBars = REBALANCE_EVERY_BARS[clamp(k + (rng() < 0.5 ? -1 : 1), 0, REBALANCE_EVERY_BARS.length - 1)]!;
      break;
    }
    case "adjust_min_rebalance_delta": {
      const steps: readonly number[] = MIN_REBALANCE_DELTA_STEPS;
      const k = steps.findIndex((x) => x >= s.minRebalanceDelta - 1e-9);
      const at = k < 0 ? steps.length - 1 : k;
      s.minRebalanceDelta = steps[clamp(at + (rng() < 0.5 ? -1 : 1), 0, steps.length - 1)]!;
      break;
    }
    case "adjust_rank_hysteresis":
      s.rankHysteresis = pick(rng, RANK_HYSTERESIS_VALUES.filter((x) => x !== s.rankHysteresis));
      break;
    case "adjust_min_hold":
      s.minHoldBars = pick(rng, MIN_HOLD_BARS_VALUES.filter((x) => x !== s.minHoldBars));
      break;
    case "adjust_breadth_filter":
      if (s.regimeFilter.breadthThreshold === null) s.regimeFilter.breadthThreshold = 0.5;
      else if (rng() < 0.3) s.regimeFilter.breadthThreshold = null;
      else s.regimeFilter.breadthThreshold = step(rng, s.regimeFilter.breadthThreshold, 0.1, BREADTH_THRESHOLD_MIN, BREADTH_THRESHOLD_MAX);
      break;
    case "toggle_regime_filter":
      s.regimeFilter.enabled = !s.regimeFilter.enabled;
      break;
    case "adjust_regime":
      if (rng() < 0.3) s.regimeFilter.feature = pick(rng, REGIME_FEATURES.filter((f) => f !== s.regimeFilter.feature));
      else s.regimeFilter.threshold = step(rng, s.regimeFilter.threshold, 0.02, -REGIME_THRESHOLD_ABS_MAX, REGIME_THRESHOLD_ABS_MAX);
      break;
    case "adjust_stop":
      if (rng() < 0.3) s.stop.mode = pick(rng, STOP_MODES.filter((m) => m !== s.stop.mode));
      else s.stop.pct = step(rng, s.stop.pct, 0.03, STOP_PCT_MIN, STOP_PCT_MAX);
      break;
  }
  return s;
}

/** One valid, canonical, never-seen child of `parent`, or undefined when the space looks exhausted. */
export function proposeCryptoChild(parent: CryptoStrategySpec, rng: Rng, seen: ReadonlySet<string>): { spec: CryptoStrategySpec; mutationOp: CryptoMutationOp } | undefined {
  for (let a = 0; a < MAX_PROPOSAL_ATTEMPTS; a += 1) {
    const op = pick(rng, CRYPTO_MUTATION_OPS);
    let child: CryptoStrategySpec;
    try {
      child = canonicalizeCryptoSpec(validateCryptoSpec(applyCryptoMutation(parent, op, rng)));
    } catch {
      continue;
    }
    if (!seen.has(hashCryptoSpec(child))) return { spec: child, mutationOp: op };
  }
  return undefined;
}
