/**
 * Frozen crypto paper candidates. The specs are copied VERBATIM from the dev-ledger artifacts of the crypto autoresearch
 * runs (trialSeq 364: run 46812960974; trialSeq 100: run 46801470339; trialSeq 387: run 46986859000; trialSeq 390: v2 run
 * 46990942110), and their strategy hashes are re-verified with `hashCryptoSpec` at module load: any drift fails closed. All were
 * EXPLORATORY_REJECT_GATE in dev (they did not clear the DSR / Holm gates); they are tracked on paper as exploratory hypotheses
 * only. Not proven; delisted coverage MISSING. `crypto_seq387` (hash e29c602a...) defaults to the v1 universe. `crypto_v2_seq390`
 * (hash ae471fa3..., `riskOffBtcWeight` 0.5) was researched on the 26-pair v2 universe and defaults to `defaultUniverse: "v2"`.
 * `--universe` may still override the default. `crypto_v2_def_seq308` (hash 77b6f920..., run 47007048557 trialSeq 308) is the best trial of the first
 * post-whipsaw-controls `profile=defensive` v2 dev search: 100% cash risk-off (no BTC sleeve), mandatory stop, drawdown regime; it defaults to v2,
 * is paper-forward-only (inception >= 2026-11-21) and is NOT eligible for the already-spent 2026-08-27..2026-11-20 sealed holdout.
 * `crypto_btc_trend_cash`, `crypto_btc_core_def_alts` and `crypto_dual_mom_majors` are fixed a-priori specifications (`origin: "PRINCIPLED_PRIOR"`,
 * `devDecision: "NOT_DEV_TUNED"`, no trialSeq / source run): no dev search ever scored or selected them. Same v2 / paper-only / not-holdout-eligible stamps.
 * `crypto_v2_def_seq308_weekly` is `crypto_v2_def_seq308` with only the rebalance cadence changed (168 instead of 336 bars): `PRINCIPLED_CADENCE_VARIANT`, own forward clock 2026-12-03.
 */
import { readFileSync } from "node:fs";
import { DEFAULT_COST_BPS_PER_SIDE, DELISTED_COVERAGE, SURVIVORSHIP_DISCLOSURE, VENUE } from "../autoresearch-crypto/config";
import { canonicalizeCryptoSpec, hashCryptoSpec, validateCryptoSpec, type CryptoStrategySpec } from "../autoresearch-crypto/spec";
import { UNIVERSE_IDS, type UniverseId } from "../autoresearch-crypto/universe";
import { refuse } from "./stamps";

export const CANDIDATE_IDS = [
  "crypto_seq364",
  "crypto_seq100",
  "crypto_seq387",
  "crypto_v2_seq390",
  "crypto_v2_def_seq308",
  "crypto_btc_trend_cash",
  "crypto_btc_core_def_alts",
  "crypto_dual_mom_majors",
  "crypto_v2_def_seq308_weekly",
] as const;
export type CandidateId = (typeof CANDIDATE_IDS)[number];
export const DEFAULT_CANDIDATE: CandidateId = "crypto_seq364";

export interface FrozenCandidate {
  id: CandidateId;
  /** The dev-search trial this spec was copied from; `null` for the principled-prior candidates (never dev-searched, zero dev tuning). */
  trialSeq: number | null;
  sourceRunId: string | null;
  strategyHash: string;
  spec: CryptoStrategySpec;
  /** The universe the candidate was researched on (v1 = the 12-pair dev universe). */
  universe: UniverseId;
  /** The universe a run uses unless `--universe` says otherwise (v1 candidates: "v1"; the v2 candidates: "v2"). */
  defaultUniverse: UniverseId;
  /** `false`: the sealed 2026-08-27..2026-11-20 holdout is spent and this candidate may never be evaluated on it (paper-forward tracking only). Omitted = as before. */
  holdoutEligible?: false;
  devEvalConfig: { granularity: 3600; costBpsPerSide: number; executionDelayBars: number; untradedEndPenaltyBps: number };
  /** `NOT_DEV_TUNED`: a fixed a-priori specification that no dev search ever scored or selected. */
  devDecision: "EXPLORATORY_REJECT_GATE" | "NOT_DEV_TUNED";
  /** Only the principled-prior candidates set this; omitted = a frozen dev-search winner (as before). */
  origin?: "PRINCIPLED_PRIOR" | "PRINCIPLED_CADENCE_VARIANT";
  /** Cadence variants only: the frozen candidate whose spec this is a copy of, with ONLY `rebalanceEveryBars` changed (zero sweep). */
  cadenceVariantOf?: CandidateId;
  /** Arena forward clock start (UTC). Omitted = the paper inception (`2026-11-21T00:00:00Z`) as before. Any spec edit needs a NEW id and a new clock. */
  forwardStartUtc?: string;
  paperOnly: true;
  exploratory: true;
  proven: false;
  delistedCoverage: typeof DELISTED_COVERAGE;
  survivorshipDisclosure: typeof SURVIVORSHIP_DISCLOSURE;
  venue: typeof VENUE;
  mode: "PAPER_SHADOW_ONLY";
}

const STAMPS = { paperOnly: true, exploratory: true, proven: false, delistedCoverage: DELISTED_COVERAGE, survivorshipDisclosure: SURVIVORSHIP_DISCLOSURE, venue: VENUE, mode: "PAPER_SHADOW_ONLY" } as const;
const DEV_CFG = { granularity: 3600, costBpsPerSide: DEFAULT_COST_BPS_PER_SIDE, executionDelayBars: 1, untradedEndPenaltyBps: 50 } as const;

const RAW: readonly FrozenCandidate[] = [
  {
    id: "crypto_seq364",
    trialSeq: 364,
    sourceRunId: "46812960974",
    strategyHash: "08ad3ce7fba6e05428c0299882961c4811079f3ed2b72cf252ca4fe0e8fb3678",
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
      rebalanceEveryBars: 168,
      minRebalanceDelta: 0.2,
      rankHysteresis: 3,
      minHoldBars: 72,
      regimeFilter: { enabled: true, feature: "btc_trend_168h", threshold: 0.02, breadthThreshold: null },
      stop: { mode: "fixed", pct: 0.2 },
    },
    universe: "v1",
    defaultUniverse: "v1",
    devEvalConfig: DEV_CFG,
    devDecision: "EXPLORATORY_REJECT_GATE",
    ...STAMPS,
  },
  {
    id: "crypto_seq100",
    trialSeq: 100,
    sourceRunId: "46801470339",
    strategyHash: "bc184b4d8359b5c5ea9496db8fabb04dd4c02596c6e3a8c4ed004d22b536e64f",
    spec: {
      version: 1,
      terms: [
        { feature: "mom_24h", weight: -0.5 },
        { feature: "rsi_rev_24h", weight: 1 },
        { feature: "vol_adj_mom_720h", weight: -0.5 },
      ],
      topK: 4,
      weighting: "equal",
      maxSingleWeight: 0.4,
      positiveScoreOnly: false,
      rebalanceEveryBars: 72,
      minRebalanceDelta: 0.15,
      rankHysteresis: 3,
      minHoldBars: 72,
      regimeFilter: { enabled: true, feature: "btc_trend_1440h", threshold: 0.02, breadthThreshold: null },
      stop: { mode: "trailing", pct: 0.2 },
    },
    universe: "v1",
    defaultUniverse: "v1",
    devEvalConfig: DEV_CFG,
    devDecision: "EXPLORATORY_REJECT_GATE",
    ...STAMPS,
  },
  {
    id: "crypto_seq387",
    trialSeq: 387,
    sourceRunId: "46986859000",
    strategyHash: "e29c602a0f31ace179d46533ee401b75f5717ff614edec2fb5663ddb8ef90835",
    spec: {
      version: 1,
      terms: [
        { feature: "atr_pullback_72h", weight: 0.5 },
        { feature: "mom_720h", weight: 0.75 },
      ],
      topK: 3,
      weighting: "equal",
      maxSingleWeight: 0.4,
      positiveScoreOnly: true,
      rebalanceEveryBars: 240,
      minRebalanceDelta: 0.2,
      rankHysteresis: 1,
      minHoldBars: 336,
      regimeFilter: { enabled: true, feature: "btc_trend_168h", threshold: 0.04, breadthThreshold: 0.4 },
      stop: { mode: "none", pct: 0.29 },
      riskOffBtcWeight: 0.5,
    },
    universe: "v1",
    defaultUniverse: "v1",
    devEvalConfig: DEV_CFG,
    devDecision: "EXPLORATORY_REJECT_GATE",
    ...STAMPS,
  },
  {
    id: "crypto_v2_seq390",
    trialSeq: 390,
    sourceRunId: "46990942110",
    strategyHash: "ae471fa37eea7f5d9a773dad9e17fa51fef4067cfbdcb5f951ee5b7e812415e4",
    spec: {
      version: 1,
      terms: [
        { feature: "dvol_surge_24h_168h", weight: -0.25 },
        { feature: "trend_sma_720h", weight: 0.75 },
        { feature: "vol_168h", weight: 1 },
        { feature: "vol_adj_mom_336h", weight: 0.5 },
      ],
      topK: 3,
      weighting: "equal",
      maxSingleWeight: 0.4,
      positiveScoreOnly: true,
      rebalanceEveryBars: 240,
      minRebalanceDelta: 0.3,
      rankHysteresis: 6,
      minHoldBars: 336,
      regimeFilter: { enabled: true, feature: "btc_trend_168h", threshold: 0.02, breadthThreshold: null },
      stop: { mode: "none", pct: 0.29 },
      riskOffBtcWeight: 0.5,
    },
    universe: "v2",
    defaultUniverse: "v2",
    devEvalConfig: DEV_CFG,
    devDecision: "EXPLORATORY_REJECT_GATE",
    ...STAMPS,
  },
  {
    id: "crypto_v2_def_seq308",
    trialSeq: 308,
    sourceRunId: "47007048557",
    strategyHash: "77b6f9203681d45d2d1c70560277ea61977e740211446d4cd6af3ebd1f7057a8",
    spec: {
      version: 1,
      terms: [
        { feature: "breakout_336h", weight: 0.75 },
        { feature: "rel_btc_168h", weight: -0.5 },
        { feature: "vol_168h", weight: -0.5 },
      ],
      topK: 3,
      weighting: "equal",
      maxSingleWeight: 0.4,
      positiveScoreOnly: false,
      rebalanceEveryBars: 336,
      minRebalanceDelta: 0.2,
      rankHysteresis: 0,
      minHoldBars: 240,
      regimeFilter: {
        enabled: true,
        feature: "btc_dd_720h",
        threshold: -0.12,
        breadthThreshold: null,
        maxBtcDrawdown720h: -0.1,
        exitOnRegimeOff: true,
        regimeExitBuffer: 0.04,
        regimeCooldownBars: 48,
      },
      stop: { mode: "trailing", pct: 0.1 },
      stopCooldownBars: 72,
    },
    universe: "v2",
    defaultUniverse: "v2",
    holdoutEligible: false,
    devEvalConfig: DEV_CFG,
    devDecision: "EXPLORATORY_REJECT_GATE",
    ...STAMPS,
  },
  {
    id: "crypto_btc_trend_cash",
    trialSeq: null,
    sourceRunId: null,
    strategyHash: "be8dae3d92865c64a41ae0e21eb6f07bee1eef8936a1c31bc5a947c695c5d9d0",
    spec: {
      version: 1,
      terms: [{ feature: "mom_720h", weight: 1 }],
      topK: 3,
      weighting: "equal",
      maxSingleWeight: 0.4,
      positiveScoreOnly: false,
      rebalanceEveryBars: 336,
      minRebalanceDelta: 0.2,
      rankHysteresis: 0,
      minHoldBars: 240,
      regimeFilter: {
        enabled: true,
        feature: "btc_dd_720h",
        threshold: -0.15,
        breadthThreshold: null,
        maxBtcDrawdown720h: -0.15,
        exitOnRegimeOff: true,
        regimeExitBuffer: 0.05,
        regimeCooldownBars: 72,
      },
      stop: { mode: "trailing", pct: 0.15 },
      btcCoreWeight: 1,
      stopCooldownBars: 72,
    },
    universe: "v2",
    defaultUniverse: "v2",
    holdoutEligible: false,
    devEvalConfig: DEV_CFG,
    devDecision: "NOT_DEV_TUNED",
    origin: "PRINCIPLED_PRIOR",
    ...STAMPS,
  },
  {
    id: "crypto_btc_core_def_alts",
    trialSeq: null,
    sourceRunId: null,
    strategyHash: "2c2151f49885b850d51db611a6dce466d097c5a71b83d2a375cae95402bb39a1",
    spec: {
      version: 1,
      terms: [
        { feature: "breakout_336h", weight: 0.75 },
        { feature: "vol_168h", weight: -0.5 },
      ],
      topK: 3,
      weighting: "inverse_vol",
      maxSingleWeight: 0.4,
      positiveScoreOnly: false,
      rebalanceEveryBars: 336,
      minRebalanceDelta: 0.2,
      rankHysteresis: 0,
      minHoldBars: 240,
      regimeFilter: {
        enabled: true,
        feature: "btc_dd_720h",
        threshold: -0.12,
        breadthThreshold: null,
        maxBtcDrawdown720h: -0.12,
        exitOnRegimeOff: true,
        regimeExitBuffer: 0.04,
        regimeCooldownBars: 48,
      },
      stop: { mode: "trailing", pct: 0.12 },
      btcCoreWeight: 0.5,
      stopCooldownBars: 72,
    },
    universe: "v2",
    defaultUniverse: "v2",
    holdoutEligible: false,
    devEvalConfig: DEV_CFG,
    devDecision: "NOT_DEV_TUNED",
    origin: "PRINCIPLED_PRIOR",
    ...STAMPS,
  },
  {
    id: "crypto_dual_mom_majors",
    trialSeq: null,
    sourceRunId: null,
    strategyHash: "2fb96eae16e78c4ea81cefd09578517b7d11c2576d083557a1e70627b2f342c3",
    spec: {
      version: 1,
      terms: [
        { feature: "breakout_720h", weight: 0.5 },
        { feature: "downside_vol_168h", weight: -0.5 },
        { feature: "rel_btc_720h", weight: 0.5 },
      ],
      topK: 3,
      weighting: "inverse_vol",
      maxSingleWeight: 0.4,
      positiveScoreOnly: true,
      rebalanceEveryBars: 336,
      minRebalanceDelta: 0.2,
      rankHysteresis: 0,
      minHoldBars: 240,
      regimeFilter: {
        enabled: true,
        feature: "btc_dd_720h",
        threshold: -0.15,
        breadthThreshold: 0.4,
        maxBtcDrawdown720h: -0.15,
        exitOnRegimeOff: true,
        regimeExitBuffer: 0.05,
        regimeCooldownBars: 72,
      },
      stop: { mode: "trailing", pct: 0.15 },
      stopCooldownBars: 72,
    },
    universe: "v2",
    defaultUniverse: "v2",
    holdoutEligible: false,
    devEvalConfig: DEV_CFG,
    devDecision: "NOT_DEV_TUNED",
    origin: "PRINCIPLED_PRIOR",
    ...STAMPS,
  },
];

/** Every frozen spec must already be canonical and hash to its recorded hash (fails closed at load). */
export function assertFrozenCandidates(list: readonly FrozenCandidate[]): void {
  for (const c of list) {
    const canon = canonicalizeCryptoSpec(validateCryptoSpec(JSON.parse(JSON.stringify(c.spec))));
    if (JSON.stringify(canon) !== JSON.stringify(c.spec)) refuse(`candidate:${c.id}:not-canonical`);
    if (hashCryptoSpec(c.spec) !== c.strategyHash) refuse(`candidate:${c.id}:hash-mismatch`);
    if (!(UNIVERSE_IDS as readonly string[]).includes(c.defaultUniverse) || c.universe !== c.defaultUniverse) refuse(`candidate:${c.id}:default-universe`);
    if (c.exploratory !== true || c.proven !== false || c.delistedCoverage !== "MISSING" || c.survivorshipDisclosure !== true) refuse(`candidate:${c.id}:stamps`);
  }
}
/**
 * Cadence variants (`origin: "PRINCIPLED_CADENCE_VARIANT"`): a structural copy of a frozen candidate with ONLY `rebalanceEveryBars` changed. No sweep, no
 * dev scoring: a single a-priori value each, new strategy id, own forward clock, own hash (verified at load by `assertFrozenCandidates`).
 * `crypto_v2_def_seq308` already rebalances every 336 bars (14 days), so a 336-bar copy would be spec-identical (same hash) and is NOT registered.
 */
function cadenceVariant(baseId: CandidateId, id: CandidateId, rebalanceEveryBars: CryptoStrategySpec["rebalanceEveryBars"], strategyHash: string, forwardStartUtc: string): FrozenCandidate {
  const base = RAW.find((c) => c.id === baseId);
  if (!base) return refuse(`cadence-base:${baseId}`);
  const spec = JSON.parse(JSON.stringify(base.spec)) as CryptoStrategySpec;
  spec.rebalanceEveryBars = rebalanceEveryBars;
  return { ...base, id, trialSeq: null, sourceRunId: null, strategyHash, spec, devDecision: "NOT_DEV_TUNED", origin: "PRINCIPLED_CADENCE_VARIANT", cadenceVariantOf: baseId, forwardStartUtc, holdoutEligible: false };
}
const VARIANTS: readonly FrozenCandidate[] = [cadenceVariant("crypto_v2_def_seq308", "crypto_v2_def_seq308_weekly", 168, "655c20b4bb60888f2fc5375f31303009a60d6d87715ba1683060add2c5c15fe4", "2026-12-03T00:00:00Z")];

export const FROZEN_CANDIDATES: readonly FrozenCandidate[] = [...RAW, ...VARIANTS];
assertFrozenCandidates(FROZEN_CANDIDATES);

export interface ResolvedCandidate {
  candidateId: string;
  /** Arena forward clock start; omitted = the paper inception. */
  forwardStartUtc?: string;
  strategyHash: string;
  spec: CryptoStrategySpec;
  universe: UniverseId;
  frozen: boolean;
}

export function frozenCandidate(id: unknown): FrozenCandidate {
  const c = FROZEN_CANDIDATES.find((x) => x.id === id);
  if (!c) return refuse(`unknown-candidate:${String(id).slice(0, 32)}`);
  return c;
}

/**
 * The strategy for a run: a frozen candidate by id (default `crypto_seq364`), or a spec JSON file that validates AND
 * hashes to the caller's `expectedHash` (fails closed otherwise). `universe` overrides the candidate's `defaultUniverse`
 * (v1 candidates default to the 12-pair universe; `crypto_v2_seq390` defaults to the 26-pair v2 universe).
 */
export function resolveCandidate(input: { candidate?: string; specFile?: string; expectedHash?: string; universe?: string } = {}): ResolvedCandidate {
  if (input.universe !== undefined && !(UNIVERSE_IDS as readonly string[]).includes(input.universe)) refuse("universe");
  if (input.specFile !== undefined) {
    if (input.candidate !== undefined) refuse("candidate-and-spec-file");
    if (typeof input.expectedHash !== "string" || !/^[0-9a-f]{64}$/u.test(input.expectedHash)) refuse("spec-file-needs-expected-hash");
    let spec: CryptoStrategySpec;
    try {
      spec = canonicalizeCryptoSpec(validateCryptoSpec(JSON.parse(readFileSync(input.specFile, "utf8")) as unknown));
    } catch (e) {
      return refuse(`invalid-spec-file:${(e as Error).message.slice(0, 120)}`);
    }
    const strategyHash = hashCryptoSpec(spec);
    if (strategyHash !== input.expectedHash) refuse("spec-file-hash-mismatch");
    const frozen = FROZEN_CANDIDATES.find((c) => c.strategyHash === strategyHash);
    return { candidateId: frozen ? frozen.id : `custom_${strategyHash.slice(0, 12)}`, strategyHash, spec, universe: (input.universe as UniverseId | undefined) ?? (frozen ? frozen.defaultUniverse : "v1"), frozen: !!frozen };
  }
  const c = frozenCandidate(input.candidate ?? DEFAULT_CANDIDATE);
  if (input.expectedHash !== undefined && input.expectedHash !== c.strategyHash) refuse("expected-hash-mismatch");
  return { candidateId: c.id, ...(c.forwardStartUtc ? { forwardStartUtc: c.forwardStartUtc } : {}), strategyHash: c.strategyHash, spec: JSON.parse(JSON.stringify(c.spec)) as CryptoStrategySpec, universe: (input.universe as UniverseId | undefined) ?? c.defaultUniverse, frozen: true };
}

/** One-shot holdout unseal token for a strategy: `UNSEAL-CRYPTO-<first 8 hex of the hash, upper case>`. */
export const unsealTokenFor = (strategyHash: string): string => `UNSEAL-CRYPTO-${strategyHash.slice(0, 8).toUpperCase()}`;
