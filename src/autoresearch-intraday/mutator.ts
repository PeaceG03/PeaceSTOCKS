/**
 * Deterministic bounded mutator for the intraday track: exactly ONE atomic, bounded change per trial.
 * PRNG: mulberry32 seeded per trial from sha256(`${seed}:${trialSeq}`) (shared with the daily track),
 * so a resumed run proposes exactly what an uninterrupted run would have. Every child is validated by
 * `validateIntradaySpec` (topK * maxSingleWeight >= 1 - 1e-12 and every other hard bound cannot be
 * mutated around), canonicalized (terms sorted), and skipped when its hash was ever logged. Execution
 * delay, cost, and the untraded-close penalty are engine-level and cannot be reached from here.
 */
import { mulberry32, trialRng, type Rng } from "../autoresearch/mutator";
import {
  canonicalizeIntradaySpec,
  cloneIntradaySpec,
  ENTRY_INTERVAL_MAX,
  hashIntradaySpec,
  HOLD_BARS_MAX,
  HOLD_BARS_MIN,
  INTRADAY_FEATURES,
  MAX_SINGLE_WEIGHT_CAP,
  MAX_SINGLE_WEIGHT_MIN,
  MAX_TERMS,
  REBALANCE_EVERY_BARS,
  TERM_WEIGHT_MAX,
  TERM_WEIGHT_MIN,
  TOP_K_MAX,
  TOP_K_MIN,
  TRAILING_STOP_MAX,
  TRAILING_STOP_MIN,
  validateIntradaySpec,
  WEIGHTING_MODES,
  type IntradayStrategySpec,
} from "./spec";

export { mulberry32, trialRng, type Rng };

export const INTRADAY_MUTATION_OPS = [
  "adjust_feature_weight",
  "add_or_drop_feature",
  "flip_direction",
  "toggle_transform",
  "toggle_positive_signal",
  "adjust_top_k",
  "adjust_max_single_weight",
  "adjust_weighting_mode",
  "adjust_entry_window",
  "adjust_rebalance_every",
  "adjust_hold_bars",
  "adjust_trailing_stop",
] as const;
export type IntradayMutationOp = (typeof INTRADAY_MUTATION_OPS)[number];
export const MAX_PROPOSAL_ATTEMPTS = 64;

const pick = <T>(rng: Rng, xs: readonly T[]): T => xs[Math.floor(rng() * xs.length) % xs.length]!;
const round = (x: number, d = 4): number => Math.round(x * 10 ** d) / 10 ** d;
const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));

/** Apply one bounded atomic mutation. The result may be invalid or a no-op; callers validate. */
export function applyIntradayMutation(parent: IntradayStrategySpec, op: IntradayMutationOp, rng: Rng): IntradayStrategySpec {
  const s = cloneIntradaySpec(parent);
  const terms = s.signal.terms;
  switch (op) {
    case "adjust_feature_weight": {
      const t = pick(rng, terms);
      t.weight = round(clamp(t.weight * pick(rng, [0.5, 0.75, 1.25, 1.5]), TERM_WEIGHT_MIN, TERM_WEIGHT_MAX));
      break;
    }
    case "add_or_drop_feature": {
      const present = new Set(terms.map((t) => t.feature));
      const absent = INTRADAY_FEATURES.filter((f) => !present.has(f));
      const add = terms.length < MAX_TERMS && absent.length > 0 && (terms.length <= 1 || rng() < 0.5);
      if (add) terms.push({ feature: pick(rng, absent), direction: rng() < 0.5 ? 1 : -1, weight: 0.25, transform: pick(rng, ["z", "rank"] as const) });
      else if (terms.length > 1) terms.splice(Math.floor(rng() * terms.length) % terms.length, 1);
      break;
    }
    case "flip_direction": {
      const t = pick(rng, terms);
      t.direction = t.direction === 1 ? -1 : 1;
      break;
    }
    case "toggle_transform": {
      const t = pick(rng, terms);
      t.transform = t.transform === "z" ? "rank" : "z";
      break;
    }
    case "toggle_positive_signal":
      s.signal.requirePositiveSignal = !s.signal.requirePositiveSignal;
      break;
    case "adjust_top_k":
      s.selection.topK = clamp(s.selection.topK + pick(rng, [-5, 5]), TOP_K_MIN, TOP_K_MAX);
      break;
    case "adjust_max_single_weight":
      s.weighting.maxSingleWeight = round(clamp(s.weighting.maxSingleWeight + pick(rng, [-0.02, 0.02]), MAX_SINGLE_WEIGHT_MIN, MAX_SINGLE_WEIGHT_CAP), 2);
      break;
    case "adjust_weighting_mode":
      s.weighting.mode = pick(rng, WEIGHTING_MODES.filter((m) => m !== s.weighting.mode));
      break;
    case "adjust_entry_window": {
      const sc = s.schedule;
      if (rng() < 0.5) sc.entryMinInterval = clamp(sc.entryMinInterval + pick(rng, [-3, 3]), 0, sc.entryMaxInterval);
      else sc.entryMaxInterval = clamp(sc.entryMaxInterval + pick(rng, [-3, 3]), sc.entryMinInterval, ENTRY_INTERVAL_MAX);
      break;
    }
    case "adjust_rebalance_every":
      s.schedule.rebalanceEveryBars = pick(rng, REBALANCE_EVERY_BARS.filter((c) => c !== s.schedule.rebalanceEveryBars));
      break;
    case "adjust_hold_bars": {
      const h = s.schedule.holdBars;
      if (h === undefined) s.schedule.holdBars = pick(rng, [6, 12, 18]);
      else if (rng() < 0.3) delete s.schedule.holdBars;
      else s.schedule.holdBars = clamp(h + pick(rng, [-3, 3]), HOLD_BARS_MIN, HOLD_BARS_MAX);
      break;
    }
    case "adjust_trailing_stop": {
      const p = s.exits.trailingStopPct;
      if (p === undefined) s.exits.trailingStopPct = pick(rng, [0.01, 0.02, 0.03]);
      else if (rng() < 0.3) delete s.exits.trailingStopPct;
      else s.exits.trailingStopPct = round(clamp(p + pick(rng, [-0.005, 0.005]), TRAILING_STOP_MIN, TRAILING_STOP_MAX), 3);
      break;
    }
  }
  return s;
}

export interface IntradayProposal {
  spec: IntradayStrategySpec;
  strategyHash: string;
  mutationOp: IntradayMutationOp;
}

/** Propose one valid, unseen child (undefined when the bounded neighbourhood is exhausted). */
export function proposeIntradayChild(parent: IntradayStrategySpec, rng: Rng, seenHashes: ReadonlySet<string>): IntradayProposal | undefined {
  const parentHash = hashIntradaySpec(parent);
  for (let attempt = 0; attempt < MAX_PROPOSAL_ATTEMPTS; attempt += 1) {
    const op = pick(rng, INTRADAY_MUTATION_OPS);
    const child = applyIntradayMutation(parent, op, rng);
    let valid: IntradayStrategySpec;
    try {
      valid = canonicalizeIntradaySpec(validateIntradaySpec(child)); // refuses topK * maxSingleWeight < 1 - 1e-12
    } catch {
      continue;
    }
    const h = hashIntradaySpec(valid);
    if (h === parentHash || seenHashes.has(h)) continue;
    return { spec: valid, strategyHash: h, mutationOp: op };
  }
  return undefined;
}
