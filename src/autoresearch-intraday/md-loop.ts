/**
 * Multi-day, multi-seed intraday loop: seeds (catalog order) -> anti-lock-in parent selection
 * (md-search.ts) -> bounded mutation (single op, then a genuine compound) -> multi-day evaluation with
 * embargoed folds -> the UNCHANGED intraday judge -> append-only hash-chained ledger. Deterministic and
 * resumable (state rebuilt from trials.jsonl; per-trial PRNG = trialRng(seed, trialSeq)). Champion =
 * latest EXPLORATORY_KEEP v2 trial only; bestExploratory is reported and used for parent selection only.
 */
import { assertIntradayDevDate, DELISTED_COVERAGE, resolveEvalConfig, SURVIVORSHIP_DISCLOSURE } from "./constants";
import { assertIntradayColumnar } from "./columnar";
import { judgeIntradayTrial, type TrialStatus } from "./judge";
import { IntradayLedger, TRACK, type IntradayTrialRecord } from "./ledger";
import type { IntradayLoopOptions, IntradayLoopSummary } from "./loop";
import { evaluateMdSpec, mdEmbargoBars, mdFolds } from "./md-evaluator";
import { computeMdFeatures } from "./md-features";
import { proposeMdChild, proposeMdCompoundChild, trialRng, type MdProposal } from "./md-mutator";
import { clearsFloors, isSeedMarker, mdBestExploratory, mdChampionOf, mdFamilies, mdFamilyMutationCounts, planMdTrial, type MdTrialView } from "./md-search";
import { canonicalizeMdSpec, hashMdSpec, type MdStrategySpec } from "./md-spec";

export interface MdLoopSummary extends IntradayLoopSummary {
  engine: "multi-day-v2";
  seedTrials: number;
  seedRestartTrials: number;
  compoundTrials: number;
  globalSlotTrials: number;
  familySlotTrials: number;
  familyMutationTrials: Record<string, number>;
  maxFamilyMutationShare: number;
  bestExploratoryStrategyHash: string | null;
  bestExploratoryTrialSeq: number | null;
  bestExploratoryFamily: string | null;
  bestExploratoryExcessEwSharpe: number | null;
  bestExploratoryClearsFloors: boolean | null;
  bestExploratoryDecision: TrialStatus | null;
  embargoBars: number;
  evaluatedSessions: number;
}

const view = (r: IntradayTrialRecord): MdTrialView => r as unknown as MdTrialView;

export function runIntradayMdLoop(options: Omit<IntradayLoopOptions, "seedSpec">): MdLoopSummary {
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
  const features = computeMdFeatures(data);
  const embargoBars = mdEmbargoBars(evalConfig.executionDelayBars);
  const folds = mdFolds(features, data.sessionCount, embargoBars);
  let records = ledger.read();
  const startTrialSeq = records.length;
  const seen = new Set(records.map((r) => r.strategyHash));
  const decisions: Record<TrialStatus, number> = { EXPLORATORY_KEEP: 0, EXPLORATORY_REVERT: 0, EXPLORATORY_REJECT_GATE: 0 };
  const counters = { seedTrials: 0, seedRestartTrials: 0, compoundTrials: 0, globalSlotTrials: 0, familySlotTrials: 0 };
  let stopReason: IntradayLoopSummary["stopReason"] = "max-trials";
  let ran = 0;
  while (ran < options.maxTrials) {
    if ((clock() - started) / 1000 >= options.maxSeconds) {
      stopReason = "max-seconds";
      break;
    }
    const trialSeq = records.length;
    const views = records.map(view);
    const plan = planMdTrial(views);
    let spec: MdStrategySpec;
    let mutationOp: string;
    let parentStrategyHash: string | null;
    if (plan.kind === "seed") {
      spec = canonicalizeMdSpec(plan.spec);
      mutationOp = plan.mutationOp;
      parentStrategyHash = null;
      if (mutationOp === "seed") counters.seedTrials += 1;
      else counters.seedRestartTrials += 1;
    } else {
      const rng = trialRng(options.seed, trialSeq);
      let found: { proposal: MdProposal; parentHash: string } | undefined;
      for (const c of plan.candidates) {
        const proposal = proposeMdChild(c.spec, rng, seen) ?? proposeMdCompoundChild(c.spec, rng, seen);
        if (proposal) {
          found = { proposal, parentHash: c.strategyHash };
          break;
        }
      }
      if (!found) {
        stopReason = "mutation-space-exhausted";
        break;
      }
      spec = found.proposal.spec;
      mutationOp = found.proposal.mutationOp;
      parentStrategyHash = found.parentHash;
      if (mutationOp.startsWith("compound:")) counters.compoundTrials += 1;
      if (plan.slot === "global") counters.globalSlotTrials += 1;
      else counters.familySlotTrials += 1;
    }
    const strategyHash = hashMdSpec(spec);
    const cumulativeSearchTrials = trialSeq + 1;
    const evaluation = evaluateMdSpec(data, spec, evalConfig, features);
    const champion = mdChampionOf(views);
    const championScoreBefore = champion ? ((champion as unknown as IntradayTrialRecord).objective ?? null) : null;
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
    ran += 1;
  }
  const views = records.map(view);
  const champion = mdChampionOf(views) as unknown as IntradayTrialRecord | undefined;
  const best = mdBestExploratory(views);
  const fam = mdFamilies(views);
  const familyMutationTrials = mdFamilyMutationCounts(views);
  const totalMut = views.filter((r) => fam.has(r.strategyHash) && !isSeedMarker(r.mutationOp)).length;
  const maxFam = Math.max(0, ...Object.values(familyMutationTrials));
  const evaluatedSessions = folds.reduce((a, w) => a + w.toSession - w.fromSession + 1, 0);
  return {
    track: TRACK,
    engine: "multi-day-v2",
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
    survivorshipDisclosure: SURVIVORSHIP_DISCLOSURE,
    devWindow,
    ...counters,
    familyMutationTrials,
    maxFamilyMutationShare: totalMut ? maxFam / totalMut : 0,
    bestExploratoryStrategyHash: best?.strategyHash ?? null,
    bestExploratoryTrialSeq: best?.trialSeq ?? null,
    bestExploratoryFamily: best ? (fam.get(best.strategyHash) ?? null) : null,
    bestExploratoryExcessEwSharpe: best ? best.devMetrics.excessEwSharpe : null,
    bestExploratoryClearsFloors: best ? clearsFloors(best.devMetrics) : null,
    bestExploratoryDecision: best?.decision ?? null,
    embargoBars,
    evaluatedSessions,
  };
}
