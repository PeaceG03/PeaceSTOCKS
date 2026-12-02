/**
 * The mutable strategy spec of the crypto track. It describes ONLY the signal and portfolio policy;
 * cost, execution delay, the untraded-end penalty, the granularity, the universe, and the dev window
 * are engine-level (config.ts) and a spec carrying any of them is invalid (exact key set).
 */
import { createHash } from "node:crypto";
import { stableJson } from "../append-only-log";
import { CRYPTO_FEATURES, REGIME_FEATURES, type CryptoFeature, type RegimeFeature } from "./features";

export const CRYPTO_SPEC_INVALID = "CRYPTO_SPEC_INVALID";
export const REBALANCE_EVERY_BARS = [12, 24, 48, 72, 168] as const;
export const WEIGHTING_MODES = ["equal", "inverse_vol"] as const;
export const STOP_MODES = ["none", "fixed", "trailing"] as const;
export const TOP_K_MIN = 1;
export const TOP_K_MAX = 6;
export const MAX_SINGLE_WEIGHT_MIN = 0.2;
export const MAX_SINGLE_WEIGHT_CAP = 1;
export const MIN_REBALANCE_DELTA_MAX = 0.3;
export const REGIME_THRESHOLD_ABS_MAX = 0.1;
export const STOP_PCT_MIN = 0.03;
export const STOP_PCT_MAX = 0.3;
export const TERM_WEIGHT_MIN = 0.05;
export const TERM_WEIGHT_MAX = 1;
export const MAX_TERMS = 4;

export interface CryptoTerm {
  feature: CryptoFeature;
  weight: number;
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
  regimeFilter: { enabled: boolean; feature: RegimeFeature; threshold: number };
  stop: { mode: (typeof STOP_MODES)[number]; pct: number };
}

export const DEFAULT_CRYPTO_SEED_SPEC: CryptoStrategySpec = {
  version: 1,
  terms: [
    { feature: "mom_168h", weight: 1 },
    { feature: "mom_24h", weight: 0.5 },
  ],
  topK: 3,
  weighting: "inverse_vol",
  maxSingleWeight: 0.5,
  positiveScoreOnly: true,
  rebalanceEveryBars: 24,
  minRebalanceDelta: 0.1,
  regimeFilter: { enabled: true, feature: "btc_trend_168h", threshold: 0 },
  stop: { mode: "trailing", pct: 0.15 },
};

const SPEC_KEYS = ["maxSingleWeight", "minRebalanceDelta", "positiveScoreOnly", "rebalanceEveryBars", "regimeFilter", "stop", "terms", "topK", "version", "weighting"];
const exactKeys = (o: unknown, keys: readonly string[]): boolean =>
  !!o && typeof o === "object" && !Array.isArray(o) && JSON.stringify(Object.keys(o).sort()) === JSON.stringify([...keys].sort());
const num = (x: unknown, lo: number, hi: number): boolean => typeof x === "number" && Number.isFinite(x) && x >= lo && x <= hi;
const bad = (why: string): never => {
  throw new Error(`${CRYPTO_SPEC_INVALID}:${why}`);
};

export function validateCryptoSpec(input: unknown): CryptoStrategySpec {
  if (!exactKeys(input, SPEC_KEYS)) bad("keys");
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
  const r = s.regimeFilter;
  if (!exactKeys(r, ["enabled", "feature", "threshold"]) || typeof r.enabled !== "boolean") bad("regimeFilter");
  if (!(REGIME_FEATURES as readonly string[]).includes(r.feature)) bad("regimeFilter-feature");
  if (!num(r.threshold, -REGIME_THRESHOLD_ABS_MAX, REGIME_THRESHOLD_ABS_MAX)) bad("regimeFilter-threshold");
  const st = s.stop;
  if (!exactKeys(st, ["mode", "pct"]) || !(STOP_MODES as readonly string[]).includes(st.mode)) bad("stop");
  if (!num(st.pct, STOP_PCT_MIN, STOP_PCT_MAX)) bad("stop-pct");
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
    regimeFilter: { enabled: s.regimeFilter.enabled, feature: s.regimeFilter.feature, threshold: r4(s.regimeFilter.threshold) },
    stop: { mode: s.stop.mode, pct: r4(s.stop.pct) },
  });
}

export const cloneCryptoSpec = (s: CryptoStrategySpec): CryptoStrategySpec => JSON.parse(JSON.stringify(s)) as CryptoStrategySpec;

export function hashCryptoSpec(s: CryptoStrategySpec): string {
  return createHash("sha256").update(stableJson(canonicalizeCryptoSpec(s))).digest("hex");
}
