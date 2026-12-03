/**
 * Diverse low-turnover seed templates for the crypto search. Each one is a distinct hypothesis and is
 * validated + canonicalized at load; the loop evaluates every unseen template before it mutates, so the
 * search does not depend on one starting point. Template 0 is the original default seed.
 */
import { assertDefensiveSpec, type SearchProfile } from "./defensive";
import { canonicalizeCryptoSpec, DEFAULT_CRYPTO_SEED_SPEC, hashCryptoSpec, validateCryptoSpec, type CryptoStrategySpec } from "./spec";

export interface CryptoSeedTemplate {
  name: string;
  hypothesis: string;
  spec: CryptoStrategySpec;
}

const regime = (feature: CryptoStrategySpec["regimeFilter"]["feature"], breadthThreshold: number | null = null, threshold = 0): CryptoStrategySpec["regimeFilter"] => ({ enabled: true, feature, threshold, breadthThreshold });

const RAW_TEMPLATES: readonly CryptoSeedTemplate[] = [
  { name: "voladj_mom_30d_60d", hypothesis: "30d vol-adjusted + 60d momentum, inverse-vol, 30d BTC regime, 20% trailing stop (the v2 default)", spec: DEFAULT_CRYPTO_SEED_SPEC },
  {
    name: "trend_concentrated",
    hypothesis: "pure 30d SMA trend + 60d momentum, concentrated in 2 names, no stop",
    spec: {
      version: 1,
      terms: [
        { feature: "trend_sma_720h", weight: 1 },
        { feature: "mom_1440h", weight: 0.5 },
      ],
      topK: 2,
      weighting: "equal",
      maxSingleWeight: 0.5,
      positiveScoreOnly: true,
      rebalanceEveryBars: 336,
      minRebalanceDelta: 0.2,
      rankHysteresis: 1,
      minHoldBars: 168,
      regimeFilter: regime("btc_trend_720h"),
      stop: { mode: "none", pct: 0.2 },
    },
  },
  {
    name: "defensive_breadth_trend",
    hypothesis: "30d momentum + trend, equal weight, risk-off unless BTC 30d trend AND universe breadth are positive",
    spec: {
      version: 1,
      terms: [
        { feature: "mom_720h", weight: 1 },
        { feature: "trend_sma_720h", weight: 0.5 },
      ],
      topK: 3,
      weighting: "equal",
      maxSingleWeight: 0.4,
      positiveScoreOnly: true,
      rebalanceEveryBars: 336,
      minRebalanceDelta: 0.2,
      rankHysteresis: 2,
      minHoldBars: 168,
      regimeFilter: regime("btc_trend_720h", 0.5),
      stop: { mode: "trailing", pct: 0.25 },
    },
  },
  {
    name: "voladj_mom_7d",
    hypothesis: "medium-cadence 7d vol-adjusted momentum, inverse-vol, no stop, wide turnover band",
    spec: {
      version: 1,
      terms: [{ feature: "vol_adj_mom_336h", weight: 1 }],
      topK: 3,
      weighting: "inverse_vol",
      maxSingleWeight: 0.5,
      positiveScoreOnly: true,
      rebalanceEveryBars: 168,
      minRebalanceDelta: 0.15,
      rankHysteresis: 1,
      minHoldBars: 72,
      regimeFilter: regime("btc_trend_336h"),
      stop: { mode: "none", pct: 0.2 },
    },
  },
  {
    name: "slow_trend_equal",
    hypothesis: "slow 30d trend + momentum, broad equal-weight basket (4 names), monthly cadence, 2-week minimum hold",
    spec: {
      version: 1,
      terms: [
        { feature: "trend_sma_720h", weight: 1 },
        { feature: "mom_720h", weight: 0.5 },
      ],
      topK: 4,
      weighting: "equal",
      maxSingleWeight: 0.5,
      positiveScoreOnly: true,
      rebalanceEveryBars: 720,
      minRebalanceDelta: 0.15,
      rankHysteresis: 1,
      minHoldBars: 336,
      regimeFilter: regime("btc_trend_1440h"),
      stop: { mode: "trailing", pct: 0.25 },
    },
  },
  {
    name: "pullback_mean_reversion",
    hypothesis: "short-term pullback / RSI mean reversion, only while the 60d BTC trend is up",
    spec: {
      version: 1,
      terms: [
        { feature: "rsi_rev_24h", weight: 1 },
        { feature: "mom_24h", weight: -0.5 },
      ],
      topK: 3,
      weighting: "equal",
      maxSingleWeight: 0.5,
      positiveScoreOnly: true,
      rebalanceEveryBars: 72,
      minRebalanceDelta: 0.2,
      rankHysteresis: 1,
      minHoldBars: 72,
      regimeFilter: regime("btc_trend_1440h"),
      stop: { mode: "trailing", pct: 0.2 },
    },
  },
  {
    name: "relative_strength_vs_btc",
    hypothesis: "60d momentum + 7d strength relative to BTC, slow cadence, wide band, breadth-gated regime, fixed stop",
    spec: {
      version: 1,
      terms: [
        { feature: "mom_1440h", weight: 1 },
        { feature: "rel_btc_168h", weight: 0.5 },
      ],
      topK: 3,
      weighting: "inverse_vol",
      maxSingleWeight: 0.5,
      positiveScoreOnly: true,
      rebalanceEveryBars: 504,
      minRebalanceDelta: 0.3,
      rankHysteresis: 3,
      minHoldBars: 336,
      regimeFilter: regime("btc_trend_720h", 0.4),
      stop: { mode: "fixed", pct: 0.25 },
    },
  },
  {
    name: "low_vol_quality",
    hypothesis: "prefer low realized volatility among names with positive 30d momentum, 4-name inverse-vol basket",
    spec: {
      version: 1,
      terms: [
        { feature: "vol_168h", weight: -1 },
        { feature: "mom_720h", weight: 0.5 },
      ],
      topK: 4,
      weighting: "inverse_vol",
      maxSingleWeight: 0.4,
      positiveScoreOnly: false,
      rebalanceEveryBars: 504,
      minRebalanceDelta: 0.2,
      rankHysteresis: 2,
      minHoldBars: 168,
      regimeFilter: regime("btc_trend_720h"),
      stop: { mode: "trailing", pct: 0.2 },
    },
  },
  {
    name: "residual_mom_vs_btc",
    hypothesis: "BTC-beta-neutral momentum: 30d + 7d residual returns (pair minus beta x BTC) under the 30d BTC trend regime, 3-name inverse-vol basket",
    spec: {
      version: 1,
      terms: [
        { feature: "resid_mom_720h", weight: 1 },
        { feature: "resid_mom_168h", weight: 0.5 },
      ],
      topK: 3,
      weighting: "inverse_vol",
      maxSingleWeight: 0.5,
      positiveScoreOnly: true,
      rebalanceEveryBars: 336,
      minRebalanceDelta: 0.2,
      rankHysteresis: 2,
      minHoldBars: 168,
      regimeFilter: regime("btc_trend_720h"),
      stop: { mode: "trailing", pct: 0.25 },
    },
  },
  {
    name: "atr_pullback_uptrend",
    hypothesis: "buy 3d pullbacks (measured in ATRs) with 24h RSI reversion, only while BTC is >= 2% above its 60d mean (builds on the best Run 3 cluster)",
    spec: {
      version: 1,
      terms: [
        { feature: "atr_pullback_72h", weight: 1 },
        { feature: "rsi_rev_24h", weight: 0.5 },
      ],
      topK: 4,
      weighting: "equal",
      maxSingleWeight: 0.4,
      positiveScoreOnly: false,
      rebalanceEveryBars: 72,
      minRebalanceDelta: 0.2,
      rankHysteresis: 3,
      minHoldBars: 72,
      regimeFilter: regime("btc_trend_1440h", null, 0.02),
      stop: { mode: "trailing", pct: 0.2 },
    },
  },
  {
    name: "breakout_dvol_trend",
    hypothesis: "14d range breakouts confirmed by a dollar-volume surge, risk-off when BTC is more than 15% below its 30d high",
    spec: {
      version: 1,
      terms: [
        { feature: "breakout_336h", weight: 1 },
        { feature: "dvol_surge_24h_168h", weight: 0.5 },
      ],
      topK: 3,
      weighting: "inverse_vol",
      maxSingleWeight: 0.5,
      positiveScoreOnly: false,
      rebalanceEveryBars: 168,
      minRebalanceDelta: 0.2,
      rankHysteresis: 2,
      minHoldBars: 168,
      regimeFilter: regime("btc_dd_720h", null, -0.15),
      stop: { mode: "trailing", pct: 0.25 },
    },
  },
  {
    name: "vol_compress_breakout",
    hypothesis: "volatility compression (24h vs 14d) plus 30d vol-adjusted momentum, risk-off when BTC is more than 15% below its 30d high",
    spec: {
      version: 1,
      terms: [
        { feature: "vol_compress_24h_336h", weight: 1 },
        { feature: "vol_adj_mom_720h", weight: 0.5 },
      ],
      topK: 4,
      weighting: "equal",
      maxSingleWeight: 0.4,
      positiveScoreOnly: false,
      rebalanceEveryBars: 336,
      minRebalanceDelta: 0.2,
      rankHysteresis: 2,
      minHoldBars: 168,
      regimeFilter: regime("btc_dd_720h", null, -0.15),
      stop: { mode: "trailing", pct: 0.2 },
    },
  },
  {
    name: "btc_core_slow_pullback",
    hypothesis: "30% BTC core plus a slow (10-day cadence, wide hysteresis) ATR-pullback / RSI-reversion sleeve; partial risk-off keeps 20% BTC instead of all cash",
    spec: {
      version: 1,
      terms: [
        { feature: "atr_pullback_72h", weight: 0.75 },
        { feature: "rsi_rev_24h", weight: 0.5 },
      ],
      topK: 4,
      weighting: "equal",
      maxSingleWeight: 0.4,
      positiveScoreOnly: false,
      rebalanceEveryBars: 240,
      minRebalanceDelta: 0.2,
      rankHysteresis: 4,
      minHoldBars: 168,
      regimeFilter: regime("btc_trend_168h", null, 0.02),
      stop: { mode: "fixed", pct: 0.2 },
      btcCoreWeight: 0.3,
      riskOffBtcWeight: 0.2,
    },
  },
  {
    name: "btc_core_slow_trend",
    hypothesis: "20% BTC core plus a 2-week, hysteresis-6 vol-adjusted momentum sleeve; partial risk-off holds 30% BTC when the 60d BTC trend breaks",
    spec: {
      version: 1,
      terms: [
        { feature: "vol_adj_mom_720h", weight: 1 },
        { feature: "rsi_rev_24h", weight: 0.25 },
      ],
      topK: 4,
      weighting: "inverse_vol",
      maxSingleWeight: 0.4,
      positiveScoreOnly: false,
      rebalanceEveryBars: 336,
      minRebalanceDelta: 0.2,
      rankHysteresis: 6,
      minHoldBars: 336,
      regimeFilter: regime("btc_trend_1440h", null, 0.02),
      stop: { mode: "trailing", pct: 0.25 },
      btcCoreWeight: 0.2,
      riskOffBtcWeight: 0.3,
    },
  },
];

/** Validated, canonical, pairwise-distinct templates (fails closed at module load). */
export const CRYPTO_SEED_TEMPLATES: readonly CryptoSeedTemplate[] = RAW_TEMPLATES.map((t) => ({ ...t, spec: canonicalizeCryptoSpec(validateCryptoSpec(t.spec)) }));

/** Templates must be pairwise distinct strategies with unique names (a duplicate would waste a trial slot). */
export function assertDistinctSeedTemplates(templates: readonly CryptoSeedTemplate[]): void {
  if (new Set(templates.map((t) => hashCryptoSpec(t.spec))).size !== templates.length) throw new Error("CRYPTO_SEEDS:duplicate-template");
  if (new Set(templates.map((t) => t.name)).size !== templates.length) throw new Error("CRYPTO_SEEDS:duplicate-name");
}
assertDistinctSeedTemplates(CRYPTO_SEED_TEMPLATES);

/**
 * Defensive-profile seed templates (opt-in `--profile defensive`; the standard catalog above is untouched). Every one is a
 * bear-market-safe hypothesis: low downside risk is PREFERRED (negative weights on vol_168h / downside_vol_168h), shallow recent
 * drawdown is preferred, risk-off is 100% cash (no BTC sleeve), a trailing / fixed stop is always on, the BTC 720h drawdown circuit
 * breaker overrides a trend bounce, and a risk-off bar exits at the next open (`exitOnRegimeOff`). Each is validated against
 * `assertDefensiveSpec` at module load. They also exercise the anti-whipsaw controls (re-entry buffer, regime cooldown, per-pair stop cooldown) and
 * the slower, fee-lighter cadences (weekly / 10-day / 2-week) with 12-18% stops.
 */
const defensiveRegime = (
  feature: CryptoStrategySpec["regimeFilter"]["feature"],
  threshold: number,
  maxBtcDrawdown720h: number,
  breadthThreshold: number | null = null,
  whipsaw: { regimeExitBuffer?: number; regimeCooldownBars?: number } = {},
): CryptoStrategySpec["regimeFilter"] => ({ enabled: true, feature, threshold, breadthThreshold, maxBtcDrawdown720h, exitOnRegimeOff: true, ...whipsaw });

const RAW_DEFENSIVE_TEMPLATES: readonly CryptoSeedTemplate[] = [
  {
    name: "def_resid168_trend_lowvol",
    hypothesis: "BTC-residual 7d momentum (idiosyncratic strength) with a 30d SMA-trend confirmation and a low-realized-vol tilt, inverse-vol over 3 names, 10-day cadence, 7-day minimum hold, 30d BTC trend + -15% breaker with a 2% re-entry buffer and 2-day cooldown, 15% trailing stop with a 3-day per-pair cooldown — a principled defensive book, not a re-seeded prior dev winner",
    spec: {
      version: 1,
      terms: [
        { feature: "resid_mom_168h", weight: 0.75 },
        { feature: "trend_sma_720h", weight: 0.5 },
        { feature: "vol_168h", weight: -0.5 },
      ],
      topK: 3,
      weighting: "inverse_vol",
      maxSingleWeight: 0.4,
      positiveScoreOnly: true,
      rebalanceEveryBars: 240,
      minRebalanceDelta: 0.2,
      rankHysteresis: 2,
      minHoldBars: 168,
      regimeFilter: defensiveRegime("btc_trend_720h", 0, -0.15, null, { regimeExitBuffer: 0.02, regimeCooldownBars: 48 }),
      stop: { mode: "trailing", pct: 0.15 },
      stopCooldownBars: 72,
    },
  },
  {
    name: "def_slow_breakout720_relbtc336_lowdownvol",
    hypothesis: "30d breakout position and 14d strength vs BTC among low-downside-vol pairs, slow 2-week cadence, 10-day minimum hold, 30d BTC trend + -15% breaker with a 4% re-entry buffer and 3-day cooldown, 15% trailing stop with a 3-day per-pair cooldown",
    spec: {
      version: 1,
      terms: [
        { feature: "breakout_720h", weight: 0.75 },
        { feature: "rel_btc_336h", weight: 0.5 },
        { feature: "downside_vol_168h", weight: -0.5 },
      ],
      topK: 3,
      weighting: "equal",
      maxSingleWeight: 0.4,
      positiveScoreOnly: false,
      rebalanceEveryBars: 336,
      minRebalanceDelta: 0.2,
      rankHysteresis: 2,
      minHoldBars: 240,
      regimeFilter: defensiveRegime("btc_trend_720h", 0, -0.15, null, { regimeExitBuffer: 0.04, regimeCooldownBars: 72 }),
      stop: { mode: "trailing", pct: 0.15 },
      stopCooldownBars: 72,
    },
  },
  {
    name: "def_downside_adj_mom_drawdown_relbtc720_breadth",
    hypothesis: "14d momentum per unit of downside risk, shallow 14d drawdown and 30d strength vs BTC, inverse-vol over 4 names, 10-day cadence, risk-off unless BTC 7d trend AND breadth >= 40% and BTC drawdown above -12% (2% re-entry buffer, 2-day cooldown), 12% trailing stop with a 2-day per-pair cooldown",
    spec: {
      version: 1,
      terms: [
        { feature: "downside_adj_mom_336h", weight: 0.75 },
        { feature: "drawdown_336h", weight: 0.5 },
        { feature: "rel_btc_720h", weight: 0.5 },
      ],
      topK: 4,
      weighting: "inverse_vol",
      maxSingleWeight: 0.4,
      positiveScoreOnly: true,
      rebalanceEveryBars: 240,
      minRebalanceDelta: 0.2,
      rankHysteresis: 2,
      minHoldBars: 168,
      regimeFilter: defensiveRegime("btc_trend_168h", 0.02, -0.12, 0.4, { regimeExitBuffer: 0.02, regimeCooldownBars: 48 }),
      stop: { mode: "trailing", pct: 0.12 },
      stopCooldownBars: 48,
    },
  },
  {
    name: "def_concentrated_breakout_relbtc720",
    hypothesis: "two-name concentrated book on 14d breakout position and 30d strength vs BTC with a low-downside-vol tilt, equal weight, 10-day cadence, 5-day minimum hold, 30d BTC trend + -12% breaker with a 2% buffer and 1-day cooldown, 10% fixed stop with a 3-day per-pair cooldown",
    spec: {
      version: 1,
      terms: [
        { feature: "breakout_336h", weight: 0.75 },
        { feature: "rel_btc_720h", weight: 0.5 },
        { feature: "downside_vol_168h", weight: -0.5 },
      ],
      topK: 2,
      weighting: "equal",
      maxSingleWeight: 0.5,
      positiveScoreOnly: true,
      rebalanceEveryBars: 240,
      minRebalanceDelta: 0.25,
      rankHysteresis: 1,
      minHoldBars: 120,
      regimeFilter: defensiveRegime("btc_trend_720h", 0.02, -0.12, null, { regimeExitBuffer: 0.02, regimeCooldownBars: 24 }),
      stop: { mode: "fixed", pct: 0.1 },
      stopCooldownBars: 72,
    },
  },
  {
    name: "def_lowdownvol_voladj_mom",
    hypothesis: "vol-adjusted 30d momentum penalised by 7d downside semideviation, inverse-vol, slow 10-day cadence, 30d BTC trend + -15% drawdown breaker with a 2% re-entry buffer and 2-day cash cooldown, 15% trailing stop with a 3-day per-pair cooldown",
    spec: {
      version: 1,
      terms: [
        { feature: "vol_adj_mom_720h", weight: 1 },
        { feature: "downside_vol_168h", weight: -0.5 },
      ],
      topK: 4,
      weighting: "inverse_vol",
      maxSingleWeight: 0.4,
      positiveScoreOnly: true,
      rebalanceEveryBars: 240,
      minRebalanceDelta: 0.2,
      rankHysteresis: 2,
      minHoldBars: 168,
      regimeFilter: defensiveRegime("btc_trend_720h", 0, -0.15, null, { regimeExitBuffer: 0.02, regimeCooldownBars: 48 }),
      stop: { mode: "trailing", pct: 0.15 },
      stopCooldownBars: 72,
    },
  },
  {
    name: "def_shallow_drawdown_momentum",
    hypothesis: "prefer pairs close to their 14d high (shallow drawdown) with positive vol-adjusted 14d momentum and low downside vol, 10-day cadence, 5-day minimum hold, -10% breaker with 2% buffer and 3-day cooldown, 12% trailing stop",
    spec: {
      version: 1,
      terms: [
        { feature: "drawdown_336h", weight: 0.75 },
        { feature: "vol_adj_mom_336h", weight: 0.75 },
        { feature: "downside_vol_168h", weight: -0.5 },
      ],
      topK: 3,
      weighting: "inverse_vol",
      maxSingleWeight: 0.4,
      positiveScoreOnly: true,
      rebalanceEveryBars: 240,
      minRebalanceDelta: 0.2,
      rankHysteresis: 2,
      minHoldBars: 120,
      regimeFilter: defensiveRegime("btc_trend_168h", 0.02, -0.1, null, { regimeExitBuffer: 0.02, regimeCooldownBars: 72 }),
      stop: { mode: "trailing", pct: 0.12 },
      stopCooldownBars: 48,
    },
  },
  {
    name: "def_relative_strength_lowvol",
    hypothesis: "one-week strength vs BTC among low-vol pairs, equal weight, 10-day cadence with a 25% band, drawdown regime on BTC itself (-12% threshold, 4% re-entry buffer) plus a -10% breaker, 12% fixed stop with a 3-day per-pair cooldown",
    spec: {
      version: 1,
      terms: [
        { feature: "rel_btc_168h", weight: 0.75 },
        { feature: "vol_168h", weight: -0.5 },
      ],
      topK: 4,
      weighting: "equal",
      maxSingleWeight: 0.4,
      positiveScoreOnly: false,
      rebalanceEveryBars: 240,
      minRebalanceDelta: 0.25,
      rankHysteresis: 3,
      minHoldBars: 120,
      regimeFilter: defensiveRegime("btc_dd_720h", -0.12, -0.1, null, { regimeExitBuffer: 0.04, regimeCooldownBars: 48 }),
      stop: { mode: "fixed", pct: 0.12 },
      stopCooldownBars: 72,
    },
  },
  {
    name: "def_residual_quality_wide",
    hypothesis: "BTC-residual 30d momentum (idiosyncratic strength) with a downside-vol penalty, inverse-vol over 5 names, 2-week cadence, 30d BTC trend + -18% breaker with 5-day cooldown, 18% trailing stop with a 5-day per-pair cooldown",
    spec: {
      version: 1,
      terms: [
        { feature: "resid_mom_720h", weight: 1 },
        { feature: "downside_vol_168h", weight: -0.5 },
      ],
      topK: 5,
      weighting: "inverse_vol",
      maxSingleWeight: 0.4,
      positiveScoreOnly: true,
      rebalanceEveryBars: 336,
      minRebalanceDelta: 0.2,
      rankHysteresis: 2,
      minHoldBars: 168,
      regimeFilter: defensiveRegime("btc_trend_720h", 0.02, -0.18, null, { regimeExitBuffer: 0.02, regimeCooldownBars: 120 }),
      stop: { mode: "trailing", pct: 0.18 },
      stopCooldownBars: 120,
    },
  },
];

/** Validated, canonical, pairwise-distinct defensive templates (fails closed at module load, including `assertDefensiveSpec`). */
export const DEFENSIVE_SEED_TEMPLATES: readonly CryptoSeedTemplate[] = RAW_DEFENSIVE_TEMPLATES.map((t) => {
  const spec = canonicalizeCryptoSpec(validateCryptoSpec(t.spec));
  assertDefensiveSpec(spec);
  return { ...t, spec };
});
assertDistinctSeedTemplates(DEFENSIVE_SEED_TEMPLATES);

/** The seed catalog of a search profile (standard = the original catalog, unchanged). */
export const seedCatalogFor = (profile: SearchProfile): readonly CryptoSeedTemplate[] => (profile === "defensive" ? DEFENSIVE_SEED_TEMPLATES : CRYPTO_SEED_TEMPLATES);
