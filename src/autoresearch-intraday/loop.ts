/**
 * The intraday autoresearch loop: propose (1 bounded mutation) -> evaluate (columnar, dev sessions
 * only, delayed fills) -> judge (gates, keep / revert) -> log (append-only, hash-chained, separate
 * autoresearch-intraday-ledger/). Deterministic and resumable: the Champion, seen hashes, and
 * cumulativeSearchTrials are rebuilt from trials.jsonl on start; each trial's PRNG is derived from
 * (seed, trialSeq). Budget-capped by maxTrials / maxSeconds (checked before each trial).
 */
import { assertIntradayDevDate, DELISTED_COVERAGE, resolveEvalConfig, SURVIVORSHIP_DISCLOSURE, type IntradayEvalConfig } from "./constants";
import { assertIntradayColumnar, deriveIntradayFeatures, type IntradayColumnar } from "./columnar";
import { evaluateIntradaySpec } from "./evaluator";
import { judgeIntradayTrial, type TrialStatus } from "./judge";
import { IntradayLedger, TRACK, type IntradayTrialRecord } from "./ledger";
import { proposeIntradayChild, trialRng } from "./mutator";
import { canonicalizeIntradaySpec, DEFAULT_INTRADAY_SEED_SPEC, hashIntradaySpec, type IntradayStrategySpec } from "./spec";

export interface IntradayLoopOptions {
  data: IntradayColumnar;
  ledgerDir: string;
  seed: number;
  maxTrials: number;
  maxSeconds: number;
  evalConfig: Partial<IntradayEvalConfig>;
  runId: string;
  seedSpec?: IntradayStrategySpec;
  now?: () => string;
  clockMs?: () => number;
}

export interface IntradayLoopSummary {
  track: typeof TRACK;
  runId: string;
  trialsThisRun: number;
  startTrialSeq: number;
  cumulativeSearchTrials: number;
  decisions: Record<TrialStatus, number>;
  championStrategyHash: string | null;
  championScore: number | null;
  championTrialSeq: number | null;
  stopReason: "max-trials" | "max-seconds" | "mutation-space-exhausted";
  evalConfig: IntradayEvalConfig;
  heldOutEvaluated: false;
  delistedCoverage: typeof DELISTED_COVERAGE;
  survivorshipDisclosure: true;
  devWindow: { from: string; to: string };
}

/** Latest EXPLORATORY_KEEP of the v1 (flat-by-close) engine; multi-day (v2) trials are ignored here. */
export function intradayChampionOf(records: readonly IntradayTrialRecord[]): IntradayTrialRecord | undefined {
  return [...records].reverse().find((r) => r.decision === "EXPLORATORY_KEEP" && (r.spec as { version?: unknown }).version === 1);
}

export function runIntradayLoop(options: IntradayLoopOptions): IntradayLoopSummary {
  const evalConfig = resolveEvalConfig(options.evalConfig);
  if (!(Number.isInteger(options.maxTrials) && options.maxTrials >= 0)) throw new Error("INTRADAY_MAX_TRIALS");
  if (!(Number.isFinite(options.maxSeconds) && options.maxSeconds > 0)) throw new Error("INTRADAY_MAX_SECONDS");
  if (!(Number.isInteger(options.seed) && options.seed >= 0)) throw new Error("INTRADAY_SEED");
  const data = assertIntradayColumnar(options.data);
  for (const d of data.dates) assertIntradayDevDate(d, "loop-session");
  if (data.sessionCount < 5) throw new Error("INTRADAY_INSUFFICIENT_DEV_DATA");
  const devWindow = { from: data.dates[0]!, to: data.dates.at(-1)! };
  const now = options.now ?? (() => new Date().toISOString());
  const clock = options.clockMs ?? (() => Date.now());
  const started = clock();
  const ledger = new IntradayLedger(options.ledgerDir);
  const derived = deriveIntradayFeatures(data);
  const seedSpec = canonicalizeIntradaySpec(options.seedSpec ?? DEFAULT_INTRADAY_SEED_SPEC);
  let records = ledger.read();
  const startTrialSeq = records.length;
  const seen = new Set(records.map((r) => r.strategyHash));
  let champion = intradayChampionOf(records);
  const decisions: Record<TrialStatus, number> = { EXPLORATORY_KEEP: 0, EXPLORATORY_REVERT: 0, EXPLORATORY_REJECT_GATE: 0 };
  let stopReason: IntradayLoopSummary["stopReason"] = "max-trials";
  let ran = 0;
  while (ran < options.maxTrials) {
    if ((clock() - started) / 1000 >= options.maxSeconds) {
      stopReason = "max-seconds";
      break;
    }
    const trialSeq = records.length;
    const seedHash = hashIntradaySpec(seedSpec);
    let spec: IntradayStrategySpec;
    let mutationOp: string;
    let parentStrategyHash: string | null;
    if (!seen.has(seedHash)) {
      spec = seedSpec;
      mutationOp = trialSeq === 0 ? "seed" : "seed_restart";
      parentStrategyHash = null;
    } else {
      const parent = champion ? (champion.spec as IntradayStrategySpec) : seedSpec;
      const proposal = proposeIntradayChild(parent, trialRng(options.seed, trialSeq), seen);
      if (!proposal) {
        stopReason = "mutation-space-exhausted";
        break;
      }
      spec = proposal.spec;
      mutationOp = proposal.mutationOp;
      parentStrategyHash = hashIntradaySpec(parent);
    }
    const strategyHash = hashIntradaySpec(spec);
    const cumulativeSearchTrials = trialSeq + 1;
    const evaluation = evaluateIntradaySpec(data, spec, evalConfig, derived);
    const championScoreBefore = champion?.objective ?? null;
    const verdict = judgeIntradayTrial({
      metrics: evaluation.metrics,
      evalConfig,
      heldOutEvaluated: false,
      delistedCoverage: data.delistedCoverage,
      survivorshipDisclosure: data.survivorshipDisclosure,
      championScore: championScoreBefore,
      cumulativeSearchTrials,
    });
    const rec = ledger.append({
      track: TRACK,
      timestamp: now(),
      runId: options.runId,
      parentStrategyHash,
      mutationOp,
      strategyHash,
      spec,
      evalConfig,
      devWindow,
      devMetrics: evaluation.metrics,
      objective: verdict.objective,
      championScoreBefore,
      decision: verdict.decision,
      gateFailures: verdict.gateFailures,
      cumulativeSearchTrials,
      rawP: evaluation.metrics.rawP,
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
    if (verdict.decision === "EXPLORATORY_KEEP") champion = rec;
    ran += 1;
  }
  return {
    track: TRACK,
    runId: options.runId,
    trialsThisRun: ran,
    startTrialSeq,
    cumulativeSearchTrials: records.length,
    decisions,
    championStrategyHash: champion?.strategyHash ?? null,
    championScore: champion?.objective ?? null,
    championTrialSeq: champion?.trialSeq ?? null,
    stopReason,
    evalConfig,
    heldOutEvaluated: false,
    delistedCoverage: DELISTED_COVERAGE,
    survivorshipDisclosure: true,
    devWindow,
  };
}
