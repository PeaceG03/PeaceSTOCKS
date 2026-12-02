/**
 * Multi-day seed catalog (12 diverse, low-turnover starting points). Each seed is a distinct mutation
 * FAMILY root for the anti-lock-in search. Every seed validates, satisfies topK * maxSingleWeight >= 1
 * (cap rule) and has a distinct hash (pinned by tests). Hypotheses are documented, not claimed: every
 * outcome is EXPLORATORY_* only.
 */
import { validateMdSpec, type MdStrategySpec } from "./md-spec";

export interface MdSeedTemplate {
  name: string;
  hypothesis: string;
  spec: MdStrategySpec;
}

type Partial2 = {
  terms: MdStrategySpec["signal"]["terms"];
  positive?: boolean;
  topK?: number;
  hysteresis?: MdStrategySpec["selection"]["rankHysteresis"];
  mode?: MdStrategySpec["weighting"]["mode"];
  cap?: number;
  bar?: MdStrategySpec["schedule"]["decisionBar"];
  every?: MdStrategySpec["schedule"]["rebalanceEverySessions"];
  minHold?: MdStrategySpec["schedule"]["minHoldSessions"];
  delta?: number;
  regime?: MdStrategySpec["regime"];
  exits?: MdStrategySpec["exits"];
};

const OFF: MdStrategySpec["regime"] = { enabled: false, feature: null, threshold: null, breadthMin: null };
const NOSTOP: MdStrategySpec["exits"] = { stopMode: "none", stopPct: null };

function seed(p: Partial2): MdStrategySpec {
  return validateMdSpec({
    version: 2,
    holding: "multi_day",
    signal: { terms: p.terms, requirePositiveSignal: p.positive ?? false },
    selection: { topK: p.topK ?? 20, rankHysteresis: p.hysteresis ?? 5 },
    weighting: { mode: p.mode ?? "equal", maxSingleWeight: p.cap ?? 0.1 },
    schedule: { decisionBar: p.bar ?? 12, rebalanceEverySessions: p.every ?? 5, minHoldSessions: p.minHold ?? 2, minRebalanceDelta: p.delta ?? 0.1 },
    regime: p.regime ?? OFF,
    exits: p.exits ?? NOSTOP,
  });
}

export const MD_SEED_TEMPLATES: readonly MdSeedTemplate[] = [
  {
    name: "mom_5d_10d_weekly",
    hypothesis: "Multi-day momentum persists over a week; weekly rebalance with hysteresis keeps turnover low.",
    spec: seed({ terms: [{ feature: "mom_5d", direction: 1, weight: 0.5 }, { feature: "mom_10d", direction: 1, weight: 0.5 }] }),
  },
  {
    name: "voladj_mom_10d",
    hypothesis: "Risk-adjusted 10-day momentum ranks steadier winners above noisy ones.",
    spec: seed({ terms: [{ feature: "vol_adj_mom_10d", direction: 1, weight: 1 }], mode: "inverse_vol", every: 5, minHold: 3 }),
  },
  {
    name: "resid_mom_vs_mkt",
    hypothesis: "Idiosyncratic (beta-stripped) momentum is less exposed to market reversals.",
    spec: seed({ terms: [{ feature: "resid_mom_10d", direction: 1, weight: 0.7 }, { feature: "resid_mom_5d", direction: 1, weight: 0.3 }], every: 5, hysteresis: 10 }),
  },
  {
    name: "short_term_reversal",
    hypothesis: "One-day losers mean-revert over the next few sessions.",
    spec: seed({ terms: [{ feature: "mom_1d", direction: -1, weight: 1 }], every: 2, minHold: 1, hysteresis: 2, bar: 18 }),
  },
  {
    name: "atr_pullback_uptrend",
    hypothesis: "Buy ATR-scaled pullbacks within a 10-day uptrend.",
    spec: seed({ terms: [{ feature: "atr_pullback_1d", direction: 1, weight: 0.6 }, { feature: "mom_10d", direction: 1, weight: 0.4 }], every: 3 }),
  },
  {
    name: "breakout_dvol",
    hypothesis: "Names near their 10-day high on rising dollar volume continue.",
    spec: seed({ terms: [{ feature: "breakout_10d", direction: 1, weight: 0.6 }, { feature: "dvol_surge_1d_10d", direction: 1, weight: 0.4 }], topK: 15, cap: 0.1, every: 3 }),
  },
  {
    name: "vol_compress_breakout",
    hypothesis: "Volatility compression followed by a range breakout precedes expansion moves.",
    spec: seed({ terms: [{ feature: "vol_compress_1d_10d", direction: 1, weight: 0.5 }, { feature: "breakout_10d", direction: 1, weight: 0.5 }], every: 3, exits: { stopMode: "trailing", stopPct: 0.08 } }),
  },
  {
    name: "breadth_trend",
    hypothesis: "Momentum only while the market trend and breadth are supportive; cash otherwise.",
    spec: seed({
      terms: [{ feature: "mom_10d", direction: 1, weight: 1 }],
      regime: { enabled: true, feature: "mkt_trend_10d", threshold: 0, breadthMin: 0.5 },
      every: 5,
    }),
  },
  {
    name: "low_vol_defensive",
    hypothesis: "Low-volatility names deliver better risk-adjusted returns (low-vol anomaly).",
    spec: seed({ terms: [{ feature: "vol_10d", direction: -1, weight: 1 }], topK: 25, cap: 0.06, mode: "inverse_vol", every: 10, minHold: 5, hysteresis: 10 }),
  },
  {
    name: "pullback_mean_reversion",
    hypothesis: "Deep ATR pullbacks revert; a fixed stop bounds the tail.",
    spec: seed({ terms: [{ feature: "atr_pullback_1d", direction: 1, weight: 1 }], every: 2, minHold: 1, exits: { stopMode: "fixed", stopPct: 0.1 } }),
  },
  {
    name: "resid_reversal",
    hypothesis: "Short-horizon idiosyncratic losers revert once market moves are removed.",
    spec: seed({ terms: [{ feature: "resid_mom_5d", direction: -1, weight: 1 }], every: 3, minHold: 2, regime: { enabled: true, feature: "mkt_dd_10d", threshold: -0.08, breadthMin: null } }),
  },
  {
    name: "dvol_momentum",
    hypothesis: "Momentum confirmed by a dollar-volume surge (attention) persists.",
    spec: seed({ terms: [{ feature: "mom_5d", direction: 1, weight: 0.6 }, { feature: "dvol_surge_1d_10d", direction: 1, weight: 0.4 }], topK: 10, cap: 0.12, every: 5 }),
  },
];

export const MD_SEED_NAMES = MD_SEED_TEMPLATES.map((t) => t.name);
