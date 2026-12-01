/**
 * The autoresearch loop: propose (1 bounded mutation) -> evaluate (columnar, dev folds only) ->
 * judge (gates, keep / revert) -> log (append-only, hash-chained). Deterministic and resumable:
 * the Champion, `seenHashes`, and `cumulativeSearchTrials` are rebuilt from trials.jsonl on start,
 * and each trial's PRNG is derived from (seed, trialSeq). Budget-capped by --max-trials and
 * --max-seconds (checked before each trial). Never reads the holdout; never writes research-ledger/.
 */
import type { FoldConfig } from "../research-folds";
import type { ColumnarDevData } from "./columnar";
import { assertDevDate, assertEngineCost } from "./constants";
import { DEFAULT_FOLDS, evaluateSpec, TransformCache } from "./evaluator";
import { judgeTrial, type TrialStatus } from "./judge";
import { AutoresearchLedger, type TrialRecord } from "./ledger";
import { proposeChild, trialRng } from "./mutator";
import { canonicalizeSpec, DEFAULT_SEED_SPEC, hashStrategySpec, type StrategySpec } from "./spec";

export interface LoopOptions {
  data: ColumnarDevData;
  ledgerDir: string;
  seed: number;
  maxTrials: number;
  maxSeconds: number;
  costBpsPerSide: number;
  runId: string;
  seedSpec?: StrategySpec;
  folds?: FoldConfig;
  now?: () => string;
  clockMs?: () => number;
}

export interface LoopSummary {
  runId: string;
  trialsThisRun: number;
  startTrialSeq: number;
  cumulativeSearchTrials: number;
  decisions: Record<TrialStatus, number>;
  championStrategyHash: string | null;
  championScore: number | null;
  championTrialSeq: number | null;
  stopReason: "max-trials" | "max-seconds" | "mutation-space-exhausted";
  heldOutEvaluated: false;
  devWindow: { from: string; to: string };
}

export function championOf(records: readonly TrialRecord[]): TrialRecord | undefined {
  return [...records].reverse().find((r) => r.decision === "EXPLORATORY_KEEP");
}

export function runAutoresearchLoop(options: LoopOptions): LoopSummary {
  const bps = assertEngineCost(options.costBpsPerSide);
  if (!(Number.isInteger(options.maxTrials) && options.maxTrials >= 0)) throw new Error("AUTORESEARCH_MAX_TRIALS");
  if (!(Number.isFinite(options.maxSeconds) && options.maxSeconds > 0)) throw new Error("AUTORESEARCH_MAX_SECONDS");
  if (!(Number.isInteger(options.seed) && options.seed >= 0)) throw new Error("AUTORESEARCH_SEED");
  const { data } = options;
  if (data.devCacheVersion !== 3) throw new Error("AUTORESEARCH_DEV_CACHE:version");
  if (data.zone !== "dev") throw new Error(`AUTORESEARCH_ZONE:loop-dev-only:${String(data.zone)}`);
  for (const d of data.dates) assertDevDate(d, "loop-session");
  for (const d of data.exitDates) assertDevDate(d, "loop-exit");
  const devWindow = { from: data.dates[0]!, to: data.dates.at(-1)! };
  const now = options.now ?? (() => new Date().toISOString());
  const clock = options.clockMs ?? (() => Date.now());
  const started = clock();
  const ledger = new AutoresearchLedger(options.ledgerDir);
  const cache = new TransformCache(data);
  const seedSpec = canonicalizeSpec(options.seedSpec ?? DEFAULT_SEED_SPEC);

  let records = ledger.read();
  const startTrialSeq = records.length;
  const seen = new Set(records.map((r) => r.strategyHash));
  let champion = championOf(records);
  const decisions: Record<TrialStatus, number> = { EXPLORATORY_KEEP: 0, EXPLORATORY_REVERT: 0, EXPLORATORY_REJECT_GATE: 0 };
  let stopReason: LoopSummary["stopReason"] = "max-trials";
  let ran = 0;
  while (ran < options.maxTrials) {
    if ((clock() - started) / 1000 >= options.maxSeconds) {
      stopReason = "max-seconds";
      break;
    }
    const trialSeq = records.length;
    const seedHash = hashStrategySpec(seedSpec);
    let spec: StrategySpec;
    let mutationOp: string;
    let parentStrategyHash: string | null;
    if (!seen.has(seedHash)) {
      spec = seedSpec;
      mutationOp = "seed";
      parentStrategyHash = null;
    } else {
      const parent = champion ? champion.spec : seedSpec;
      const proposal = proposeChild(parent, trialRng(options.seed, trialSeq), seen);
      if (!proposal) {
        stopReason = "mutation-space-exhausted";
        break;
      }
      spec = proposal.spec;
      mutationOp = proposal.mutationOp;
      parentStrategyHash = hashStrategySpec(parent);
    }
    const strategyHash = hashStrategySpec(spec);
    const cumulativeSearchTrials = trialSeq + 1;
    const evaluation = evaluateSpec(data, spec, { costBpsPerSide: bps, folds: options.folds ?? DEFAULT_FOLDS, cache });
    const championScoreBefore = champion?.objective ?? null;
    const verdict = judgeTrial({
      metrics: evaluation.metrics,
      costBpsPerSide: bps,
      heldOutEvaluated: false,
      championScore: championScoreBefore,
      cumulativeSearchTrials,
    });
    const rec = ledger.append({
      timestamp: now(),
      runId: options.runId,
      parentStrategyHash,
      mutationOp,
      strategyHash,
      spec,
      costBpsPerSide: bps,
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
      heldOutEvaluated: false,
    });
    records = [...records, rec];
    seen.add(strategyHash);
    decisions[verdict.decision] += 1;
    if (verdict.decision === "EXPLORATORY_KEEP") champion = rec;
    ran += 1;
  }
  return {
    runId: options.runId,
    trialsThisRun: ran,
    startTrialSeq,
    cumulativeSearchTrials: records.length,
    decisions,
    championStrategyHash: champion?.strategyHash ?? null,
    championScore: champion?.objective ?? null,
    championTrialSeq: champion?.trialSeq ?? null,
    stopReason,
    heldOutEvaluated: false,
    devWindow,
  };
}
