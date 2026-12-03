/**
 * Deterministic bounded mutator for the crypto track: exactly ONE atomic, bounded change per trial.
 * PRNG: mulberry32 seeded per trial from sha256(`${seed}:${trialSeq}`) (shared helper), so a resumed
 * run proposes exactly what an uninterrupted run would have. Every child is validated, canonicalized,
 * and skipped when its hash was ever logged. Cost, execution delay, the untraded-end penalty, the
 * granularity, and the universe are engine-level (config.ts) and unreachable from any op here.
 *
 * Eligibility (M2): an op that could not change the strategy is never proposed, so it never burns a
 * cumulativeSearchTrials slot: the breadth / regime-parameter ops need `regimeFilter.enabled`, and a
 * stop with mode "none" can only change mode. `applyCryptoMutation` fails closed on an ineligible op.
 * When every 1-step neighbour of a parent was already logged, `proposeCompoundChild` applies two
 * distinct eligible ops in sequence (label `compound:<opA>+<opB>`).
 */
import { trialRng, type Rng } from "../autoresearch/mutator";
import { CRYPTO_FEATURES, REGIME_FEATURES, STANDARD_SEARCH_FEATURES } from "./features";
import {
  DEFENSIVE_BREADTH_THRESHOLD_VALUES,
  DEFENSIVE_COOLDOWN_BARS_STEPS,
  DEFENSIVE_MAX_DD_STEPS,
  DEFENSIVE_MIN_HOLD_VALUES,
  DEFENSIVE_MIN_REBALANCE_DELTA_STEPS,
  DEFENSIVE_REBALANCE_VALUES,
  DEFENSIVE_REGIME_EXIT_BUFFER_STEPS,
  DEFENSIVE_STOP_PCT_STEPS,
  DEFENSIVE_TOP_K_MAX,
  DEFENSIVE_TOP_K_MIN,
  DEFENSIVE_REGIME_FEATURES,
  defensiveSpecProblems,
  NEGATIVE_ONLY_FEATURES,
  type SearchProfile,
} from "./defensive";
import {
  canonicalizeCryptoSpec,
  cloneCryptoSpec,
  hashCryptoSpec,
  MAX_SINGLE_WEIGHT_CAP,
  MAX_SINGLE_WEIGHT_MIN,
  BREADTH_THRESHOLD_MAX,
  BTC_SLEEVE_STEPS,
  BREADTH_THRESHOLD_MIN,
  MAX_TERMS,
  MIN_HOLD_BARS_VALUES,
  MIN_REBALANCE_DELTA_STEPS,
  RANK_HYSTERESIS_VALUES,
  REBALANCE_EVERY_BARS,
  DD_REGIME_DEFAULT_THRESHOLD,
  DD_REGIME_THRESHOLD_STEPS,
  isDrawdownRegimeFeature,
  regimeThresholdRange,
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
  "adjust_btc_core",
  "adjust_risk_off_btc",
] as const;
/** Op that exists only in the defensive profile (never proposed by the standard one, so its RNG stream is unchanged). */
export const DEFENSIVE_ONLY_MUTATION_OPS = ["adjust_max_btc_drawdown", "adjust_regime_exit_buffer", "adjust_regime_cooldown", "adjust_stop_cooldown"] as const;
/** Ops the defensive profile never proposes: it keeps the regime filter on and never adds a BTC sleeve. */
const DEFENSIVE_EXCLUDED_OPS: readonly string[] = ["toggle_regime_filter", "adjust_btc_core", "adjust_risk_off_btc"];
export type CryptoMutationOp = (typeof CRYPTO_MUTATION_OPS)[number] | (typeof DEFENSIVE_ONLY_MUTATION_OPS)[number];
/** The ordered op list of a profile. */
export const mutationOpsFor = (profile: SearchProfile): readonly CryptoMutationOp[] =>
  profile === "defensive" ? [...CRYPTO_MUTATION_OPS.filter((op) => !DEFENSIVE_EXCLUDED_OPS.includes(op)), ...DEFENSIVE_ONLY_MUTATION_OPS] : CRYPTO_MUTATION_OPS;
export const MAX_PROPOSAL_ATTEMPTS = 64;
export const MAX_COMPOUND_ATTEMPTS = 192;
export const CRYPTO_MUTATOR = "CRYPTO_MUTATOR";

/** True when `op` can change a spec in this state (regime-dependent ops are inert while the filter is off). */
export function isCryptoOpEligible(spec: CryptoStrategySpec, op: CryptoMutationOp, profile: SearchProfile = "standard"): boolean {
  if (profile === "defensive" ? !mutationOpsFor("defensive").includes(op) : (DEFENSIVE_ONLY_MUTATION_OPS as readonly string[]).includes(op)) return false;
  if (op === "adjust_breadth_filter" || op === "adjust_regime" || op === "adjust_risk_off_btc" || op === "adjust_max_btc_drawdown" || op === "adjust_regime_exit_buffer" || op === "adjust_regime_cooldown") return spec.regimeFilter.enabled;
  if (op === "adjust_stop_cooldown") return spec.stop.mode !== "none";
  return true;
}

/** Every op string a ledger line may carry: seed markers, one op, or `compound:<opA>+<opB>` (A != B). */
export function isValidCryptoMutationOp(op: unknown): boolean {
  if (typeof op !== "string") return false;
  if (op === "seed" || op === "seed_restart") return true;
  const ops: readonly string[] = [...CRYPTO_MUTATION_OPS, ...DEFENSIVE_ONLY_MUTATION_OPS];
  if (ops.includes(op)) return true;
  const m = /^compound:([a-z_]+)\+([a-z_]+)$/u.exec(op);
  return !!m && m[1] !== m[2] && ops.includes(m[1]!) && ops.includes(m[2]!);
}

const pick = <T>(rng: Rng, xs: readonly T[]): T => xs[Math.floor(rng() * xs.length) % xs.length]!;
const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));
const step = (rng: Rng, x: number, by: number, lo: number, hi: number): number => clamp(x + (rng() < 0.5 ? -by : by), lo, hi);

/** One step along an ascending grid from the nearest grid value (clamped at both ends). */
function stepGrid(rng: Rng, x: number, grid: readonly number[]): number {
  let at = 0;
  for (let i = 1; i < grid.length; i += 1) if (Math.abs(grid[i]! - x) < Math.abs(grid[at]! - x)) at = i;
  return grid[clamp(at + (rng() < 0.5 ? -1 : 1), 0, grid.length - 1)]!;
}

/** One step along BTC_SLEEVE_STEPS from the nearest step (0 <-> 0.1 <-> ... <-> 0.5). */
function stepSleeve(rng: Rng, x: number): number {
  const steps: readonly number[] = BTC_SLEEVE_STEPS;
  let at = 0;
  for (let i = 1; i < steps.length; i += 1) if (Math.abs(steps[i]! - x) < Math.abs(steps[at]! - x)) at = i;
  return steps[clamp(at + (rng() < 0.5 ? -1 : 1), 0, steps.length - 1)]!;
}

export function applyCryptoMutation(parent: CryptoStrategySpec, op: CryptoMutationOp, rng: Rng, profile: SearchProfile = "standard"): CryptoStrategySpec {
  if (!isCryptoOpEligible(parent, op, profile)) throw new Error(`${CRYPTO_MUTATOR}:ineligible-op:${op}`);
  const s = cloneCryptoSpec(parent);
  switch (op) {
    case "adjust_feature_weight": {
      const t = pick(rng, s.terms);
      const sign = Math.sign(t.weight) || 1;
      t.weight = sign * step(rng, Math.abs(t.weight), 0.25, TERM_WEIGHT_MIN, TERM_WEIGHT_MAX);
      break;
    }
    case "add_or_drop_feature": {
      const unused = (profile === "defensive" ? CRYPTO_FEATURES : STANDARD_SEARCH_FEATURES).filter((f) => !s.terms.some((t) => t.feature === f));
      if ((rng() < 0.5 && s.terms.length > 1) || s.terms.length >= MAX_TERMS || !unused.length) s.terms.splice(Math.floor(rng() * s.terms.length) % s.terms.length, 1);
      else {
        const feature = pick(rng, unused);
        // Defensive: a raw-risk feature is only ever added as a penalty (negative weight).
        const negative = rng() < 0.5 || (profile === "defensive" && (NEGATIVE_ONLY_FEATURES as readonly string[]).includes(feature));
        s.terms.push({ feature, weight: negative ? -0.5 : 0.5 });
      }
      break;
    }
    case "flip_direction": {
      const t = pick(rng, s.terms);
      t.weight = -t.weight;
      break;
    }
    case "adjust_top_k":
      if (profile === "defensive") {
        // Defensive: 2..5 names; a narrower book lifts the per-name cap just enough to stay fully investable (topK x cap >= 1).
        s.topK = Math.round(step(rng, s.topK, 1, DEFENSIVE_TOP_K_MIN, DEFENSIVE_TOP_K_MAX));
        if (s.topK * s.maxSingleWeight < 1 - 1e-12) s.maxSingleWeight = Math.min(MAX_SINGLE_WEIGHT_CAP, Math.ceil((1 / s.topK) * 10 - 1e-9) / 10);
      } else s.topK = Math.round(step(rng, s.topK, 1, TOP_K_MIN, TOP_K_MAX));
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
      if (profile === "defensive") {
        s.rebalanceEveryBars = stepGrid(rng, s.rebalanceEveryBars, DEFENSIVE_REBALANCE_VALUES) as CryptoStrategySpec["rebalanceEveryBars"];
        break;
      }
      const k = REBALANCE_EVERY_BARS.indexOf(s.rebalanceEveryBars);
      s.rebalanceEveryBars = REBALANCE_EVERY_BARS[clamp(k + (rng() < 0.5 ? -1 : 1), 0, REBALANCE_EVERY_BARS.length - 1)]!;
      break;
    }
    case "adjust_min_rebalance_delta": {
      if (profile === "defensive") {
        s.minRebalanceDelta = stepGrid(rng, s.minRebalanceDelta, DEFENSIVE_MIN_REBALANCE_DELTA_STEPS);
        break;
      }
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
      s.minHoldBars = profile === "defensive" ? pick(rng, DEFENSIVE_MIN_HOLD_VALUES.filter((x) => x !== s.minHoldBars)) : pick(rng, MIN_HOLD_BARS_VALUES.filter((x) => x !== s.minHoldBars));
      break;
    case "adjust_breadth_filter":
      if (profile === "defensive") {
        // Defensive: breadth gate in {off, 30%, 40%, 50%, 60%} of pairs with positive 30d momentum; always moves to a different value.
        s.regimeFilter.breadthThreshold = pick(rng, DEFENSIVE_BREADTH_THRESHOLD_VALUES.filter((x) => x !== s.regimeFilter.breadthThreshold));
      } else if (s.regimeFilter.breadthThreshold === null) s.regimeFilter.breadthThreshold = 0.5;
      else if (rng() < 0.3) s.regimeFilter.breadthThreshold = null;
      else s.regimeFilter.breadthThreshold = step(rng, s.regimeFilter.breadthThreshold, 0.1, BREADTH_THRESHOLD_MIN, BREADTH_THRESHOLD_MAX);
      break;
    case "toggle_regime_filter":
      s.regimeFilter.enabled = !s.regimeFilter.enabled;
      break;
    case "adjust_regime":
      if (rng() < 0.3) {
        const was = s.regimeFilter.feature;
        s.regimeFilter.feature = pick(rng, (profile === "defensive" ? DEFENSIVE_REGIME_FEATURES : REGIME_FEATURES).filter((f) => f !== was));
        // The drawdown regime lives on a different (negative) threshold scale: reset it when crossing scales.
        if (isDrawdownRegimeFeature(s.regimeFilter.feature) && !isDrawdownRegimeFeature(was)) s.regimeFilter.threshold = DD_REGIME_DEFAULT_THRESHOLD;
        else if (!isDrawdownRegimeFeature(s.regimeFilter.feature) && isDrawdownRegimeFeature(was)) s.regimeFilter.threshold = 0;
      } else if (isDrawdownRegimeFeature(s.regimeFilter.feature)) {
        const steps: readonly number[] = DD_REGIME_THRESHOLD_STEPS;
        let at = 0;
        for (let i = 1; i < steps.length; i += 1) if (Math.abs(steps[i]! - s.regimeFilter.threshold) < Math.abs(steps[at]! - s.regimeFilter.threshold)) at = i;
        s.regimeFilter.threshold = steps[clamp(at + (rng() < 0.5 ? -1 : 1), 0, steps.length - 1)]!;
      } else {
        const [lo, hi] = regimeThresholdRange(s.regimeFilter.feature);
        s.regimeFilter.threshold = step(rng, s.regimeFilter.threshold, 0.02, lo, hi);
      }
      break;
    case "adjust_btc_core":
      s.btcCoreWeight = stepSleeve(rng, s.btcCoreWeight ?? 0);
      break;
    case "adjust_risk_off_btc":
      s.riskOffBtcWeight = stepSleeve(rng, s.riskOffBtcWeight ?? 0);
      break;
    case "adjust_stop":
      if (profile === "defensive") {
        // Defensive: the stop is never switched off and stays inside its band.
        if (s.stop.mode === "none" || rng() < 0.3) s.stop.mode = s.stop.mode === "fixed" ? "trailing" : "fixed";
        else s.stop.pct = stepGrid(rng, s.stop.pct, DEFENSIVE_STOP_PCT_STEPS);
      } else if (s.stop.mode === "none" || rng() < 0.3) s.stop.mode = pick(rng, STOP_MODES.filter((m) => m !== s.stop.mode));
      else s.stop.pct = step(rng, s.stop.pct, 0.03, STOP_PCT_MIN, STOP_PCT_MAX);
      break;
    case "adjust_regime_exit_buffer":
      s.regimeFilter.regimeExitBuffer = stepGrid(rng, s.regimeFilter.regimeExitBuffer ?? 0, DEFENSIVE_REGIME_EXIT_BUFFER_STEPS);
      break;
    case "adjust_regime_cooldown":
      s.regimeFilter.regimeCooldownBars = stepGrid(rng, s.regimeFilter.regimeCooldownBars ?? 0, DEFENSIVE_COOLDOWN_BARS_STEPS);
      break;
    case "adjust_stop_cooldown":
      s.stopCooldownBars = stepGrid(rng, s.stopCooldownBars ?? 0, DEFENSIVE_COOLDOWN_BARS_STEPS);
      break;
    case "adjust_max_btc_drawdown": {
      const steps: readonly number[] = DEFENSIVE_MAX_DD_STEPS;
      const cur = s.regimeFilter.maxBtcDrawdown720h ?? steps[2]!;
      let at = 0;
      for (let i = 1; i < steps.length; i += 1) if (Math.abs(steps[i]! - cur) < Math.abs(steps[at]! - cur)) at = i;
      s.regimeFilter.maxBtcDrawdown720h = steps[clamp(at + (rng() < 0.5 ? -1 : 1), 0, steps.length - 1)]!;
      break;
    }
  }
  return s;
}

const eligibleOps = (spec: CryptoStrategySpec, profile: SearchProfile = "standard"): CryptoMutationOp[] => mutationOpsFor(profile).filter((op) => isCryptoOpEligible(spec, op, profile));

/** Profile gate on a canonical child: the standard profile accepts anything valid; the defensive one only spec-compliant candidates. */
const profileOk = (child: CryptoStrategySpec, profile: SearchProfile): boolean => profile !== "defensive" || defensiveSpecProblems(child).length === 0;

/** One valid, canonical, never-seen child of `parent` (always different from it), or undefined when the space looks exhausted. */
export function proposeCryptoChild(parent: CryptoStrategySpec, rng: Rng, seen: ReadonlySet<string>, profile: SearchProfile = "standard"): { spec: CryptoStrategySpec; mutationOp: CryptoMutationOp } | undefined {
  const parentHash = hashCryptoSpec(parent);
  const ops = eligibleOps(parent, profile);
  if (!ops.length) return undefined;
  for (let a = 0; a < MAX_PROPOSAL_ATTEMPTS; a += 1) {
    const op = pick(rng, ops);
    let child: CryptoStrategySpec;
    try {
      child = canonicalizeCryptoSpec(validateCryptoSpec(applyCryptoMutation(parent, op, rng, profile)));
    } catch {
      continue;
    }
    if (!profileOk(child, profile)) continue;
    const h = hashCryptoSpec(child);
    if (h !== parentHash && !seen.has(h)) return { spec: child, mutationOp: op };
  }
  return undefined;
}

/** A compound is genuine only when step 1 changed the parent, step 2 changed the intermediate, and the child is not the parent. */
export const isGenuineCompound = (parentHash: string, midHash: string, childHash: string): boolean => midHash !== parentHash && childHash !== midHash && childHash !== parentHash;

/**
 * One attempt at a compound child: two distinct eligible ops applied in sequence, label `compound:<opA>+<opB>`.
 * Every step must really change the strategy: a first step that is a no-op (`mid === parent`, e.g. a bound-clamped
 * step) would mislabel a 1-step `<opB>` child as a compound, and a no-op second step (`child === mid`) a 1-step `<opA>`.
 */
export function attemptCompoundChild(parent: CryptoStrategySpec, rng: Rng, profile: SearchProfile = "standard"): { spec: CryptoStrategySpec; mutationOp: string } | undefined {
  const parentHash = hashCryptoSpec(parent);
  const firstOps = eligibleOps(parent, profile);
  if (!firstOps.length) return undefined;
  const first = pick(rng, firstOps);
  let mid: CryptoStrategySpec;
  let child: CryptoStrategySpec;
  let second: CryptoMutationOp;
  try {
    mid = canonicalizeCryptoSpec(validateCryptoSpec(applyCryptoMutation(parent, first, rng, profile)));
    second = pick(rng, eligibleOps(mid, profile).filter((op) => op !== first));
    child = canonicalizeCryptoSpec(validateCryptoSpec(applyCryptoMutation(mid, second, rng, profile)));
  } catch {
    return undefined;
  }
  // Defensive: neither the intermediate nor the final candidate may leave the profile.
  if (!profileOk(mid, profile) || !profileOk(child, profile)) return undefined;
  if (!isGenuineCompound(parentHash, hashCryptoSpec(mid), hashCryptoSpec(child))) return undefined;
  return { spec: child, mutationOp: `compound:${first}+${second}` };
}

/** A valid, canonical, never-seen compound child of `parent`, or undefined when no attempt found one. */
export function proposeCompoundChild(parent: CryptoStrategySpec, rng: Rng, seen: ReadonlySet<string>, profile: SearchProfile = "standard"): { spec: CryptoStrategySpec; mutationOp: string } | undefined {
  for (let a = 0; a < MAX_COMPOUND_ATTEMPTS; a += 1) {
    const c = attemptCompoundChild(parent, rng, profile);
    if (c && !seen.has(hashCryptoSpec(c.spec))) return c;
  }
  return undefined;
}
