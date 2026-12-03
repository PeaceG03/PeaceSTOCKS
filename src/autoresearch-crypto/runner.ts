/**
 * The crypto autoresearch loop: propose (a seed template, a 1-step mutation, or a 2-step compound; see search.ts) -> evaluate (5-fold chronological
 * walk-forward with purge/embargo, dev bars only, delayed fills, Coinbase fee floor) -> judge
 * (gates, keep / revert) -> log (append-only, hash-chained autoresearch-crypto-ledger/).
 * Deterministic and resumable: the Champion, bestExploratory, seen hashes, and cumulativeSearchTrials are rebuilt from
 * trials.jsonl on start; each trial's PRNG is derived from (seed, trialSeq). Budget-capped by
 * maxTrials / maxSeconds (checked before each trial). heldOutEvaluated is false unconditionally.
 */
import { assertCryptoColumnar, barTimeMs, type CryptoColumnar } from "./columnar-cache";
import { DELISTED_COVERAGE, isoOf, resolveCryptoEvalConfig, assertDevMs, SURVIVORSHIP_DISCLOSURE, TRACK, UNIVERSE, VENUE, type CryptoEvalConfig } from "./config";
import { assertDefensiveSpec, isSearchProfile, type SearchProfile } from "./defensive";
import { computeCryptoFeatures } from "./features";
import { judgeCryptoTrial, type TrialStatus } from "./judge";
import { assertCryptoAggregateOnly, CryptoLedger, type CryptoLedgerProfile, type CryptoTrialRecord } from "./ledger";
import { bestExploratoryOf, planCryptoTrial } from "./search";
import { seedCatalogFor, type CryptoSeedTemplate } from "./seeds";
import { evaluateCryptoSpec } from "./simulator";
import { canonicalizeCryptoSpec, hashCryptoSpec, type CryptoStrategySpec } from "./spec";

export const CRYPTO_LOOP = "CRYPTO_LOOP";

/** Refuse anything that is not a finite non-negative integer; omitted / undefined => 0 (bit-identical default). */
export function resolvePriorTrials(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isInteger(value) || !Number.isFinite(value) || value < 0) throw new Error(`${CRYPTO_LOOP}:prior-trials`);
  return value;
}

/** `max(existing ledger length, requested floor)`: a fresh ledger honours the floor; a longer persisted ledger is not double-counted. */
export const effectivePriorTrialsOf = (existingLedgerCount: number, priorTrials: number): number => Math.max(existingLedgerCount, priorTrials);

/**
 * Next `cumulativeSearchTrials` (the N used for DSR / Holm). Also never goes backwards relative to the last recorded cumulative
 * (so a resumed run on a ledger that already used the floor continues 1601, 1602, … rather than resetting).
 */
export const nextCumulativeSearchTrials = (existingLedgerCount: number, priorTrials: number, lastCumulative = 0): number =>
  Math.max(effectivePriorTrialsOf(existingLedgerCount, priorTrials), lastCumulative) + 1;

export interface CryptoLoopOptions {
  data: CryptoColumnar;
  ledgerDir: string;
  seed: number;
  maxTrials: number;
  maxSeconds: number;
  evalConfig: Partial<CryptoEvalConfig>;
  runId: string;
  /** Single-template override (tests); defaults to the full seed catalog. */
  seedSpec?: CryptoStrategySpec;
  seedCatalog?: readonly CryptoSeedTemplate[];
  /** Opt-in alternative universe (v2) and its ledger profile; both default to the committed v1 12-pair universe / ledger. */
  universe?: readonly string[];
  ledgerProfile?: CryptoLedgerProfile;
  /** Search profile (default "standard" = unchanged). "defensive" asserts `assertDefensiveSpec` on every seed and every generated candidate. */
  profile?: SearchProfile;
  /**
   * Independent trials already counted for DSR / Holm (non-negative integer, default 0).
   * `effectivePriorTrials = max(existingLedgerCount, priorTrials)` so a fresh temp ledger (L=0) starts
   * `cumulativeSearchTrials` at `priorTrials + 1` (never 1), and a persisted ledger with L >= priorTrials is not double-counted.
   * Default 0 keeps existing direct unit tests bit-identical.
   */
  priorTrials?: number;
  now?: () => string;
  clockMs?: () => number;
}

export interface CryptoLoopSummary {
  track: typeof TRACK;
  venue: typeof VENUE;
  runId: string;
  trialsThisRun: number;
  startTrialSeq: number;
  cumulativeSearchTrials: number;
  decisions: Record<TrialStatus, number>;
  championStrategyHash: string | null;
  championScore: number | null;
  championTrialSeq: number | null;
  /** Best-scoring trial so far by excess Sharpe vs BTC (floors-clearing preferred); NOT a champion. */
  bestExploratoryStrategyHash: string | null;
  bestExploratoryTrialSeq: number | null;
  bestExploratoryExcessBtcSharpe: number | null;
  seedTrials: number;
  compoundTrials: number;
  stopReason: "max-trials" | "max-seconds" | "mutation-space-exhausted";
  evalConfig: CryptoEvalConfig;
  universeSize: number;
  devWindow: { from: string; to: string };
  dataContentSha256: string;
  heldOutEvaluated: false;
  delistedCoverage: typeof DELISTED_COVERAGE;
  survivorshipDisclosure: true;
  /** Present only for a non-default profile (a standard run's summary is byte-identical to before). */
  searchProfile?: SearchProfile;
  /**
   * The requested DSR / Holm prior-trials floor (omitted when `priorTrials` is 0 so default summaries stay byte-identical).
   * `effectivePriorTrials` is `max(existingLedgerCount, priorTrials)` at the start of the run.
   */
  priorTrialsFloor?: number;
  effectivePriorTrials?: number;
}

export const cryptoChampionOf = (records: readonly CryptoTrialRecord[]): CryptoTrialRecord | undefined => [...records].reverse().find((r) => r.decision === "EXPLORATORY_KEEP");

export function runCryptoLoop(options: CryptoLoopOptions): CryptoLoopSummary {
  const data = assertCryptoColumnar(options.data);
  const evalConfig = resolveCryptoEvalConfig({ ...options.evalConfig, granularity: options.evalConfig.granularity ?? data.granularity });
  if (evalConfig.granularity !== data.granularity) throw new Error(`${CRYPTO_LOOP}:granularity-mismatch`);
  if (!(Number.isInteger(options.maxTrials) && options.maxTrials >= 0)) throw new Error(`${CRYPTO_LOOP}:max-trials`);
  if (!(Number.isFinite(options.maxSeconds) && options.maxSeconds > 0)) throw new Error(`${CRYPTO_LOOP}:max-seconds`);
  if (!(Number.isInteger(options.seed) && options.seed >= 0)) throw new Error(`${CRYPTO_LOOP}:seed`);
  if (JSON.stringify(data.pairs) !== JSON.stringify([...(options.universe ?? UNIVERSE)].sort())) throw new Error(`${CRYPTO_LOOP}:universe-mismatch`);
  assertDevMs(data.startMs, "loop-start");
  assertDevMs(barTimeMs(data, data.barCount - 1), "loop-end");
  const devWindow = { from: isoOf(data.startMs), to: isoOf(barTimeMs(data, data.barCount - 1)) };
  const profile = options.profile ?? "standard";
  if (!isSearchProfile(profile)) throw new Error(`${CRYPTO_LOOP}:profile`);
  const priorTrials = resolvePriorTrials(options.priorTrials);
  const now = options.now ?? (() => new Date().toISOString());
  const clock = options.clockMs ?? (() => Date.now());
  const started = clock();
  const ledger = new CryptoLedger(options.ledgerDir, options.ledgerProfile);
  const features = computeCryptoFeatures(data);
  const catalog: readonly CryptoSeedTemplate[] = options.seedCatalog ?? (options.seedSpec ? [{ name: "custom", hypothesis: "caller-supplied seed", spec: canonicalizeCryptoSpec(options.seedSpec) }] : seedCatalogFor(profile));
  if (profile === "defensive") for (const t of catalog) assertDefensiveSpec(t.spec);
  let records = ledger.read();
  const startTrialSeq = records.length;
  const effectivePriorTrials = effectivePriorTrialsOf(startTrialSeq, priorTrials);
  const seen = new Set(records.map((r) => r.strategyHash));
  let champion = cryptoChampionOf(records);
  const decisions: Record<TrialStatus, number> = { EXPLORATORY_KEEP: 0, EXPLORATORY_REVERT: 0, EXPLORATORY_REJECT_GATE: 0 };
  let stopReason: CryptoLoopSummary["stopReason"] = "max-trials";
  let ran = 0;
  let seedTrials = 0;
  let compoundTrials = 0;
  while (ran < options.maxTrials) {
    if ((clock() - started) / 1000 >= options.maxSeconds) {
      stopReason = "max-seconds";
      break;
    }
    const trialSeq = records.length;
    const plan = planCryptoTrial({ records, seen, seed: options.seed, catalog, profile });
    if (!plan) {
      stopReason = "mutation-space-exhausted";
      break;
    }
    const { spec, mutationOp, parentStrategyHash } = plan;
    if (profile === "defensive") assertDefensiveSpec(spec);
    const strategyHash = hashCryptoSpec(spec);
    const cumulativeSearchTrials = nextCumulativeSearchTrials(records.length, priorTrials, records.at(-1)?.cumulativeSearchTrials ?? 0);
    const { metrics } = evaluateCryptoSpec(data, features, spec, evalConfig);
    const championScoreBefore = champion?.objective ?? null;
    const verdict = judgeCryptoTrial({
      metrics,
      evalConfig,
      heldOutEvaluated: false,
      delistedCoverage: data.delistedCoverage,
      survivorshipDisclosure: data.survivorshipDisclosure,
      championScore: championScoreBefore,
      cumulativeSearchTrials,
    });
    const rec = ledger.append({
      track: TRACK,
      venue: VENUE,
      timestamp: now(),
      runId: options.runId,
      parentStrategyHash,
      mutationOp,
      strategyHash,
      spec,
      evalConfig,
      devWindow,
      universeSize: data.pairs.length,
      dataContentSha256: data.contentSha256,
      devMetrics: metrics,
      objective: verdict.objective,
      championScoreBefore,
      decision: verdict.decision,
      gateFailures: verdict.gateFailures,
      cumulativeSearchTrials,
      rawP: metrics.rawP,
      deflatedSharpe: verdict.deflatedSharpe,
      holmAdjustedP: verdict.holmAdjustedP,
      zone: "dev",
      heldOutEvaluated: false,
      delistedCoverage: DELISTED_COVERAGE,
      survivorshipDisclosure: SURVIVORSHIP_DISCLOSURE,
    });
    records = [...records, rec];
    seen.add(strategyHash);
    decisions[verdict.decision] += 1;
    if (mutationOp === "seed" || mutationOp === "seed_restart") seedTrials += 1;
    if (mutationOp.startsWith("compound:")) compoundTrials += 1;
    if (verdict.decision === "EXPLORATORY_KEEP") champion = rec;
    ran += 1;
  }
  const best = bestExploratoryOf(records);
  const summary: CryptoLoopSummary = {
    track: TRACK,
    venue: VENUE,
    runId: options.runId,
    trialsThisRun: ran,
    startTrialSeq,
    cumulativeSearchTrials: records.at(-1)?.cumulativeSearchTrials ?? (priorTrials === 0 ? 0 : effectivePriorTrials),
    decisions,
    championStrategyHash: champion?.strategyHash ?? null,
    championScore: champion?.objective ?? null,
    championTrialSeq: champion?.trialSeq ?? null,
    bestExploratoryStrategyHash: best?.strategyHash ?? null,
    bestExploratoryTrialSeq: best?.trialSeq ?? null,
    bestExploratoryExcessBtcSharpe: best?.devMetrics.excessBtcSharpe ?? null,
    seedTrials,
    compoundTrials,
    stopReason,
    evalConfig,
    universeSize: data.pairs.length,
    devWindow,
    dataContentSha256: data.contentSha256,
    heldOutEvaluated: false,
    delistedCoverage: DELISTED_COVERAGE,
    survivorshipDisclosure: true,
    ...(profile === "standard" ? {} : { searchProfile: profile }),
    ...(priorTrials === 0 ? {} : { priorTrialsFloor: priorTrials, effectivePriorTrials }),
  };
  assertCryptoAggregateOnly(summary, "summary");
  return summary;
}
