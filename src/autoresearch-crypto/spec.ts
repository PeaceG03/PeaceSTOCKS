/**
 * The mutable strategy spec of the crypto track. It describes ONLY the signal and portfolio policy;
 * cost, execution delay, the untraded-end penalty, the granularity, the universe, and the dev window
 * are engine-level (config.ts) and a spec carrying any of them is invalid (exact key set).
 */
import { createHash } from "node:crypto";
import { stableJson } from "../append-only-log";
import { CRYPTO_FEATURES, REGIME_FEATURES, type CryptoFeature, type RegimeFeature } from "./features";

export const CRYPTO_SPEC_INVALID = "CRYPTO_SPEC_INVALID";
export const REBALANCE_EVERY_BARS = [24, 72, 168, 240, 336, 504, 720] as const;
/** Turnover-band values the mutator steps through (validation accepts any value in [0, MIN_REBALANCE_DELTA_MAX]). */
export const MIN_REBALANCE_DELTA_STEPS = [0.05, 0.1, 0.15, 0.2, 0.3, 0.4] as const;
export const RANK_HYSTERESIS_VALUES = [0, 1, 2, 3, 4, 6] as const;
export const MIN_HOLD_BARS_VALUES = [0, 72, 168, 336] as const;
/** Every minHoldBars a spec may carry. The standard search keeps stepping through MIN_HOLD_BARS_VALUES only; 120 and 240 are reachable by the defensive profile. */
export const MIN_HOLD_BARS_EXTENDED = [0, 72, 120, 168, 240, 336] as const;
export const BREADTH_THRESHOLD_MIN = 0.2;
export const BREADTH_THRESHOLD_MAX = 0.8;
export const WEIGHTING_MODES = ["equal", "inverse_vol"] as const;
export const STOP_MODES = ["none", "fixed", "trailing"] as const;
export const TOP_K_MIN = 1;
export const TOP_K_MAX = 6;
export const MAX_SINGLE_WEIGHT_MIN = 0.2;
export const MAX_SINGLE_WEIGHT_CAP = 1;
export const MIN_REBALANCE_DELTA_MAX = 0.4;
/** btc_trend_* thresholds are in [-0.1, 0.1]. */
export const REGIME_THRESHOLD_ABS_MAX = 0.1;
/** btc_dd_720h (a drawdown in [-1, 0]) thresholds are negative: in [-0.30, -0.02]. */
export const DD_REGIME_THRESHOLD_MIN = -0.3;
export const DD_REGIME_THRESHOLD_MAX = -0.02;
export const DD_REGIME_THRESHOLD_STEPS = [-0.25, -0.15, -0.1, -0.05] as const;
export const DD_REGIME_DEFAULT_THRESHOLD = -0.15;
export const isDrawdownRegimeFeature = (feature: string): boolean => feature === "btc_dd_720h";
/** Valid [lo, hi] threshold range for a regime feature. */
export const regimeThresholdRange = (feature: string): readonly [number, number] =>
  isDrawdownRegimeFeature(feature) ? [DD_REGIME_THRESHOLD_MIN, DD_REGIME_THRESHOLD_MAX] : [-REGIME_THRESHOLD_ABS_MAX, REGIME_THRESHOLD_ABS_MAX];
/** Anti-whipsaw controls (all optional, 0 / omitted = off and hash-compatible). */
export const REGIME_EXIT_BUFFER_MAX = 0.1;
export const REGIME_COOLDOWN_BARS_MAX = 720;
export const STOP_COOLDOWN_BARS_MAX = 720;
export const STOP_PCT_MIN = 0.03;
export const STOP_PCT_MAX = 0.3;
export const TERM_WEIGHT_MIN = 0.05;
export const TERM_WEIGHT_MAX = 1;
export const MAX_TERMS = 4;
/** BTC core sleeve / partial risk-off BTC weight: optional, in [0, BTC_SLEEVE_MAX]; 0 (= omitted) keeps the original all-sleeve / all-cash behaviour. */
export const BTC_SLEEVE_MAX = 0.5;
/**
 * Opt-in "BTC-only risk-on" core: `btcCoreWeight` may be EXACTLY 1 (100% of the risk-on book in the benchmark pair, 0 in the ranked sleeve; cash when the
 * regime gate is off). Nothing in (BTC_SLEEVE_MAX, 1) is valid and `riskOffBtcWeight` stays capped at BTC_SLEEVE_MAX, so every pre-existing spec,
 * hash and simulation is unchanged (the search mutator still steps within [0, BTC_SLEEVE_MAX]).
 */
export const BTC_ONLY_CORE_WEIGHT = 1;
export const BTC_SLEEVE_STEPS = [0, 0.1, 0.2, 0.3, 0.4, 0.5] as const;

export interface CryptoTerm {
  feature: CryptoFeature;
  weight: number;
}

/**
 * `maxBtcDrawdown720h` (optional circuit breaker, in [DD_REGIME_THRESHOLD_MIN, DD_REGIME_THRESHOLD_MAX]): AND-gate on top of the
 * trend / breadth gate: whenever btc_dd_720h < it (or is missing) the regime is strictly risk-off, even if the trend feature bounces.
 * `exitOnRegimeOff` (optional): a risk-off bar triggers an immediate exit to the risk-off target on the next-open fill (same delay and
 * fee as every order), overriding rebalanceEveryBars and minHoldBars. Both are omitted from the canonical form when null / false /
 * undefined, so every pre-existing spec keeps its exact canonical JSON and hash.
 *
 * Anti-whipsaw controls (optional; 0 / omitted / null = off, canonically omitted, bit-identical to a spec without them):
 *  - `regimeExitBuffer` (Schmitt trigger, in [0, 0.1]): turning risk-OFF is instant (indicator < threshold, or btc_dd_720h <
 *    maxBtcDrawdown720h, or the breadth gate), but turning back risk-ON from a risk-off prior bar needs indicator >= threshold + buffer
 *    and, when the breaker is set, btc_dd_720h >= maxBtcDrawdown720h + buffer.
 *  - `regimeCooldownBars` (integer in [0, 720]): after the regime flips OFF at bar t it stays OFF for bars t .. t + N - 1 (strictly causal).
 */
export interface CryptoRegimeFilter {
  enabled: boolean;
  feature: RegimeFeature;
  threshold: number;
  breadthThreshold: number | null;
  maxBtcDrawdown720h?: number | null;
  exitOnRegimeOff?: boolean;
  regimeExitBuffer?: number | null;
  regimeCooldownBars?: number | null;
}

export interface CryptoStrategySpec {
  version: 1;
  terms: CryptoTerm[];
  topK: number;
  weighting: (typeof WEIGHTING_MODES)[number];
  maxSingleWeight: number;
  positiveScoreOnly: boolean;
  rebalanceEveryBars: (typeof REBALANCE_EVERY_BARS)[number];
  minRebalanceDelta: number;
  /** Routine rebalances keep a held pair while its rank is <= topK + rankHysteresis. */
  rankHysteresis: (typeof RANK_HYSTERESIS_VALUES)[number];
  /** Routine rebalances never rotate out a pair held for fewer than minHoldBars bars. */
  minHoldBars: (typeof MIN_HOLD_BARS_EXTENDED)[number];
  /** Risk-off (all cash) unless BTC trend >= threshold and (breadthThreshold null or breadth_720h >= it). */
  regimeFilter: CryptoRegimeFilter;
  stop: { mode: (typeof STOP_MODES)[number]; pct: number };
  /**
   * Optional BTC core sleeve (risk-on): this fraction of equity is held in the benchmark pair (when it is valid, past its
   * listing warm-up and not in a stop exit); the ranked sleeve shares the rest. Omitted / 0 = no core (hash-compatible).
   */
  btcCoreWeight?: number;
  /** Optional partial risk-off: when the regime gate is off, hold this fraction in the benchmark pair instead of all cash. Omitted / 0 = all cash. */
  riskOffBtcWeight?: number;
  /**
   * Optional per-asset post-stop cooldown (integer in [0, 720]): a pair stopped out at bar t is never re-bought on a rebalance signal at
   * bars t .. t + N - 1 (other pairs are unaffected). Omitted / 0 = off (hash-compatible). Needs a stop (mode != "none").
   */
  stopCooldownBars?: number;
}

/** Low-turnover baseline: 2-week cadence, 20% band, rank hysteresis 2, 1-week minimum hold, 30d BTC regime. */
export const DEFAULT_CRYPTO_SEED_SPEC: CryptoStrategySpec = {
  version: 1,
  terms: [
    { feature: "vol_adj_mom_720h", weight: 1 },
    { feature: "mom_1440h", weight: 0.5 },
  ],
  topK: 3,
  weighting: "inverse_vol",
  maxSingleWeight: 0.5,
  positiveScoreOnly: true,
  rebalanceEveryBars: 336,
  minRebalanceDelta: 0.2,
  rankHysteresis: 2,
  minHoldBars: 168,
  regimeFilter: { enabled: true, feature: "btc_trend_720h", threshold: 0, breadthThreshold: null },
  stop: { mode: "trailing", pct: 0.2 },
};
const OPTIONAL_SPEC_KEYS = ["btcCoreWeight", "riskOffBtcWeight", "stopCooldownBars"];
const REGIME_KEYS = ["breadthThreshold", "enabled", "feature", "threshold"];
const OPTIONAL_REGIME_KEYS = ["exitOnRegimeOff", "maxBtcDrawdown720h", "regimeCooldownBars", "regimeExitBuffer"];
const SPEC_KEYS = ["maxSingleWeight", "minHoldBars", "minRebalanceDelta", "positiveScoreOnly", "rankHysteresis", "rebalanceEveryBars", "regimeFilter", "stop", "terms", "topK", "version", "weighting"];
const exactKeys = (o: unknown, keys: readonly string[]): boolean =>
  !!o && typeof o === "object" && !Array.isArray(o) && JSON.stringify(Object.keys(o).sort()) === JSON.stringify([...keys].sort());
const num = (x: unknown, lo: number, hi: number): boolean => typeof x === "number" && Number.isFinite(x) && x >= lo && x <= hi;
/** Float slack for the unreachable-re-entry guard (every real is a 4-dp value, so any genuine excess is >= 1e-4). */
const UNREACHABLE_EPS = 1e-12;
const bad = (why: string): never => {
  throw new Error(`${CRYPTO_SPEC_INVALID}:${why}`);
};

export function validateCryptoSpec(input: unknown): CryptoStrategySpec {
  if (!input || typeof input !== "object" || Array.isArray(input)) bad("keys");
  const present = Object.keys(input as object);
  if (!SPEC_KEYS.every((k) => present.includes(k)) || !present.every((k) => SPEC_KEYS.includes(k) || OPTIONAL_SPEC_KEYS.includes(k))) bad("keys");
  const s = input as CryptoStrategySpec;
  if (s.version !== 1) bad("version");
  if (!Array.isArray(s.terms) || s.terms.length < 1 || s.terms.length > MAX_TERMS) bad("terms");
  const seen = new Set<string>();
  for (const t of s.terms) {
    if (!exactKeys(t, ["feature", "weight"])) bad("term-keys");
    if (!(CRYPTO_FEATURES as readonly string[]).includes(t.feature)) bad("term-feature");
    if (seen.has(t.feature)) bad("term-duplicate");
    seen.add(t.feature);
    if (!(num(Math.abs(t.weight), TERM_WEIGHT_MIN, TERM_WEIGHT_MAX) && typeof t.weight === "number")) bad("term-weight");
  }
  if (!(Number.isInteger(s.topK) && s.topK >= TOP_K_MIN && s.topK <= TOP_K_MAX)) bad("topK");
  if (!(WEIGHTING_MODES as readonly string[]).includes(s.weighting)) bad("weighting");
  if (!num(s.maxSingleWeight, MAX_SINGLE_WEIGHT_MIN, MAX_SINGLE_WEIGHT_CAP)) bad("maxSingleWeight");
  if (s.topK * s.maxSingleWeight < 1 - 1e-12) bad("topK-x-maxSingleWeight-below-1");
  if (typeof s.positiveScoreOnly !== "boolean") bad("positiveScoreOnly");
  if (!(REBALANCE_EVERY_BARS as readonly number[]).includes(s.rebalanceEveryBars)) bad("rebalanceEveryBars");
  if (!num(s.minRebalanceDelta, 0, MIN_REBALANCE_DELTA_MAX)) bad("minRebalanceDelta");
  if (!(RANK_HYSTERESIS_VALUES as readonly number[]).includes(s.rankHysteresis)) bad("rankHysteresis");
  if (!(MIN_HOLD_BARS_EXTENDED as readonly number[]).includes(s.minHoldBars)) bad("minHoldBars");
  const r = s.regimeFilter;
  const rKeys = r && typeof r === "object" && !Array.isArray(r) ? Object.keys(r) : [];
  if (!rKeys.length || !REGIME_KEYS.every((k) => rKeys.includes(k)) || !rKeys.every((k) => REGIME_KEYS.includes(k) || OPTIONAL_REGIME_KEYS.includes(k)) || typeof r.enabled !== "boolean") bad("regimeFilter");
  if (r.maxBtcDrawdown720h !== undefined && r.maxBtcDrawdown720h !== null && !num(r.maxBtcDrawdown720h, DD_REGIME_THRESHOLD_MIN, DD_REGIME_THRESHOLD_MAX)) bad("regimeFilter-maxBtcDrawdown720h");
  if (r.exitOnRegimeOff !== undefined && typeof r.exitOnRegimeOff !== "boolean") bad("regimeFilter-exitOnRegimeOff");
  if (r.regimeExitBuffer !== undefined && r.regimeExitBuffer !== null && !num(r.regimeExitBuffer, 0, REGIME_EXIT_BUFFER_MAX)) bad("regimeFilter-regimeExitBuffer");
  if (r.regimeCooldownBars !== undefined && r.regimeCooldownBars !== null && !(Number.isInteger(r.regimeCooldownBars) && num(r.regimeCooldownBars, 0, REGIME_COOLDOWN_BARS_MAX))) bad("regimeFilter-regimeCooldownBars");
  // All of them are inert without the regime gate: refuse them so equivalent strategies never get two hashes.
  if (!r.enabled && ((r.maxBtcDrawdown720h ?? null) !== null || r.exitOnRegimeOff === true || (r.regimeExitBuffer ?? 0) > 0 || (r.regimeCooldownBars ?? 0) > 0)) bad("regimeFilter-extras-need-enabled");
  // The re-entry buffer raises the risk-on bar to (level + buffer). btc_dd_720h <= 0 always, so a level + buffer above 0 can never be reached
  // again once the regime has gone risk-off (the strategy would sit in cash forever): refuse it outright instead of burning a search slot.
  const buf = r.regimeExitBuffer ?? 0;
  if (buf > 0) {
    if (typeof r.maxBtcDrawdown720h === "number" && r.maxBtcDrawdown720h + buf > UNREACHABLE_EPS) bad(`regimeFilter-unreachable-reentry(maxBtcDrawdown720h ${r.maxBtcDrawdown720h} + regimeExitBuffer ${buf} > 0; btc_dd_720h is never above 0)`);
    if (isDrawdownRegimeFeature(r.feature) && r.threshold + buf > UNREACHABLE_EPS) bad(`regimeFilter-unreachable-reentry(btc_dd_720h threshold ${r.threshold} + regimeExitBuffer ${buf} > 0; btc_dd_720h is never above 0)`);
  }
  if (r.breadthThreshold !== null && !num(r.breadthThreshold, BREADTH_THRESHOLD_MIN, BREADTH_THRESHOLD_MAX)) bad("regimeFilter-breadthThreshold");
  if (!(REGIME_FEATURES as readonly string[]).includes(r.feature)) bad("regimeFilter-feature");
  const [thLo, thHi] = regimeThresholdRange(r.feature);
  if (!num(r.threshold, thLo, thHi)) bad("regimeFilter-threshold");
  const st = s.stop;
  if (!exactKeys(st, ["mode", "pct"]) || !(STOP_MODES as readonly string[]).includes(st.mode)) bad("stop");
  if (!num(st.pct, STOP_PCT_MIN, STOP_PCT_MAX)) bad("stop-pct");
  if (s.btcCoreWeight !== undefined && s.btcCoreWeight !== BTC_ONLY_CORE_WEIGHT && !num(s.btcCoreWeight, 0, BTC_SLEEVE_MAX)) bad("btcCoreWeight");
  if (s.riskOffBtcWeight !== undefined && !num(s.riskOffBtcWeight, 0, BTC_SLEEVE_MAX)) bad("riskOffBtcWeight");
  // A partial risk-off weight is inert without the regime gate: refuse it so equivalent strategies never get two hashes.
  if ((s.riskOffBtcWeight ?? 0) > 0 && !r.enabled) bad("riskOffBtcWeight-needs-regimeFilter");
  // exitOnRegimeOff sells to the risk-off target on every risk-off bar; with a partial BTC sleeve that target keeps changing the book, so every
  // risk-off bar would churn (and pay fees). Refuse the combination outright instead of letting a custom spec bleed fees.
  if (r.exitOnRegimeOff === true && (s.riskOffBtcWeight ?? 0) > 0) bad("exitOnRegimeOff-incompatible-with-riskOffBtcWeight(a partial risk-off BTC sleeve would churn every risk-off bar; use 100% cash)");
  if (s.stopCooldownBars !== undefined && !(Number.isInteger(s.stopCooldownBars) && num(s.stopCooldownBars, 0, STOP_COOLDOWN_BARS_MAX))) bad("stopCooldownBars");
  if ((s.stopCooldownBars ?? 0) > 0 && s.stop.mode === "none") bad("stopCooldownBars-needs-stop");
  return s;
}

const r4 = (x: number): number => Math.round(x * 1e4) / 1e4;

/** Canonical form: terms sorted by feature, every real rounded to 4 dp (hash-stable). */
export function canonicalizeCryptoSpec(input: CryptoStrategySpec): CryptoStrategySpec {
  const s = validateCryptoSpec(input);
  return validateCryptoSpec({
    version: 1,
    terms: [...s.terms].map((t) => ({ feature: t.feature, weight: r4(t.weight) })).sort((a, b) => (a.feature < b.feature ? -1 : a.feature > b.feature ? 1 : 0)),
    topK: s.topK,
    weighting: s.weighting,
    maxSingleWeight: r4(s.maxSingleWeight),
    positiveScoreOnly: s.positiveScoreOnly,
    rebalanceEveryBars: s.rebalanceEveryBars,
    minRebalanceDelta: r4(s.minRebalanceDelta),
    rankHysteresis: s.rankHysteresis,
    minHoldBars: s.minHoldBars,
    regimeFilter: {
      enabled: s.regimeFilter.enabled,
      feature: s.regimeFilter.feature,
      threshold: r4(s.regimeFilter.threshold),
      breadthThreshold: s.regimeFilter.breadthThreshold === null ? null : r4(s.regimeFilter.breadthThreshold),
      // Optional defensive keys are emitted only when set (non-null / true): every pre-existing spec keeps its exact canonical form and hash.
      ...((s.regimeFilter.maxBtcDrawdown720h ?? null) !== null ? { maxBtcDrawdown720h: r4(s.regimeFilter.maxBtcDrawdown720h!) } : {}),
      ...(s.regimeFilter.exitOnRegimeOff === true ? { exitOnRegimeOff: true } : {}),
      ...(r4(s.regimeFilter.regimeExitBuffer ?? 0) > 0 ? { regimeExitBuffer: r4(s.regimeFilter.regimeExitBuffer!) } : {}),
      ...((s.regimeFilter.regimeCooldownBars ?? 0) > 0 ? { regimeCooldownBars: s.regimeFilter.regimeCooldownBars! } : {}),
    },
    stop: { mode: s.stop.mode, pct: r4(s.stop.pct) },
    // Optional BTC sleeve keys are emitted only when > 0, so every pre-existing spec keeps its exact canonical form and hash.
    ...(r4(s.btcCoreWeight ?? 0) > 0 ? { btcCoreWeight: r4(s.btcCoreWeight!) } : {}),
    ...(r4(s.riskOffBtcWeight ?? 0) > 0 ? { riskOffBtcWeight: r4(s.riskOffBtcWeight!) } : {}),
    ...((s.stopCooldownBars ?? 0) > 0 ? { stopCooldownBars: s.stopCooldownBars! } : {}),
  });
}

export const cloneCryptoSpec = (s: CryptoStrategySpec): CryptoStrategySpec => JSON.parse(JSON.stringify(s)) as CryptoStrategySpec;

export function hashCryptoSpec(s: CryptoStrategySpec): string {
  return createHash("sha256").update(stableJson(canonicalizeCryptoSpec(s))).digest("hex");
}
