/**
 * Frozen crypto paper candidates. The specs are copied VERBATIM from the dev-ledger artifacts of the crypto autoresearch
 * runs (trialSeq 364: run 46812960974; trialSeq 100: run 46801470339; trialSeq 387: run 46986859000), and their strategy
 * hashes are re-verified with `hashCryptoSpec` at module load: any drift fails closed. All were EXPLORATORY_REJECT_GATE in dev
 * (they did not clear the DSR / Holm gates); they are tracked on paper as exploratory hypotheses only. Not proven; delisted
 * coverage MISSING. `crypto_seq387` (hash e29c602a...) adds the BTC risk-off sleeve (`riskOffBtcWeight` 0.5) and defaults to the v1
 * universe (`defaultUniverse`), with the opt-in `--universe v2` still allowed.
 */
import { readFileSync } from "node:fs";
import { DEFAULT_COST_BPS_PER_SIDE, DELISTED_COVERAGE, SURVIVORSHIP_DISCLOSURE, VENUE } from "../autoresearch-crypto/config";
import { canonicalizeCryptoSpec, hashCryptoSpec, validateCryptoSpec, type CryptoStrategySpec } from "../autoresearch-crypto/spec";
import { UNIVERSE_IDS, type UniverseId } from "../autoresearch-crypto/universe";
import { refuse } from "./stamps";

export const CANDIDATE_IDS = ["crypto_seq364", "crypto_seq100", "crypto_seq387"] as const;
export type CandidateId = (typeof CANDIDATE_IDS)[number];
export const DEFAULT_CANDIDATE: CandidateId = "crypto_seq364";

export interface FrozenCandidate {
  id: CandidateId;
  trialSeq: number;
  sourceRunId: string;
  strategyHash: string;
  spec: CryptoStrategySpec;
  /** The universe the candidate was researched on (v1 = the 12-pair dev universe). */
  universe: UniverseId;
  /** The universe a run uses unless `--universe` says otherwise (always "v1"; v2 is opt-in only). */
  defaultUniverse: UniverseId;
  devEvalConfig: { granularity: 3600; costBpsPerSide: number; executionDelayBars: number; untradedEndPenaltyBps: number };
  devDecision: "EXPLORATORY_REJECT_GATE";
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
];

/** Every frozen spec must already be canonical and hash to its recorded hash (fails closed at load). */
export function assertFrozenCandidates(list: readonly FrozenCandidate[]): void {
  for (const c of list) {
    const canon = canonicalizeCryptoSpec(validateCryptoSpec(JSON.parse(JSON.stringify(c.spec))));
    if (JSON.stringify(canon) !== JSON.stringify(c.spec)) refuse(`candidate:${c.id}:not-canonical`);
    if (hashCryptoSpec(c.spec) !== c.strategyHash) refuse(`candidate:${c.id}:hash-mismatch`);
    if (c.defaultUniverse !== "v1" || c.universe !== c.defaultUniverse) refuse(`candidate:${c.id}:default-universe`);
    if (c.exploratory !== true || c.proven !== false || c.delistedCoverage !== "MISSING" || c.survivorshipDisclosure !== true) refuse(`candidate:${c.id}:stamps`);
  }
}
export const FROZEN_CANDIDATES: readonly FrozenCandidate[] = RAW;
assertFrozenCandidates(FROZEN_CANDIDATES);

export interface ResolvedCandidate {
  candidateId: string;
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
 * hashes to the caller's `expectedHash` (fails closed otherwise). `universe` overrides the candidate's research universe
 * (v2 is exploratory and opt-in only).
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
    return { candidateId: frozen ? frozen.id : `custom_${strategyHash.slice(0, 12)}`, strategyHash, spec, universe: (input.universe as UniverseId | undefined) ?? "v1", frozen: !!frozen };
  }
  const c = frozenCandidate(input.candidate ?? DEFAULT_CANDIDATE);
  if (input.expectedHash !== undefined && input.expectedHash !== c.strategyHash) refuse("expected-hash-mismatch");
  return { candidateId: c.id, strategyHash: c.strategyHash, spec: JSON.parse(JSON.stringify(c.spec)) as CryptoStrategySpec, universe: (input.universe as UniverseId | undefined) ?? c.universe, frozen: true };
}

/** One-shot holdout unseal token for a strategy: `UNSEAL-CRYPTO-<first 8 hex of the hash, upper case>`. */
export const unsealTokenFor = (strategyHash: string): string => `UNSEAL-CRYPTO-${strategyHash.slice(0, 8).toUpperCase()}`;
