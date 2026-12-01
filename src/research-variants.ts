/**
 * Variant evaluation and the variant log.
 *
 * A strategy is a list of candidate configurations. In each walk-forward fold the candidate with the
 * highest train-window mean net excess over the equal-weight universe is chosen (ties: the first),
 * and only that choice is scored on the fold's test window. Every evaluation appends one record to
 * the append-only variant log: the strategy hash, every candidate hash, each fold's dates, choice
 * and test metrics, the pooled test metrics and the pooled p-value. Every result reports how many
 * distinct variants the log holds and the Holm-adjusted pooled p-value over all of them.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { AppendOnlyLog, configHash, gitCommittedHead } from "./append-only-log";
import { simulateList, type CostConfig, type DailyResult, type HarnessSession } from "./research-costs";
import type { Fold, FoldConfig } from "./research-folds";
import { holmAdjusted, mean, seriesMetrics, type SeriesMetrics } from "./research-stats";

export interface CandidateConfig {
  kind: "scanner-list";
  list: string;
  topN?: number;
  /** Scanner/ranking code the lists came from (part of the hash: new code = new variant). */
  scanner: string;
}

export interface StrategyConfig {
  name: string;
  candidates: CandidateConfig[];
  costs: CostConfig;
  folds: FoldConfig;
  /** How outcomes are measured; part of the hash. */
  outcome: "open-to-next-open";
  splits: "as-known";
}

export interface FoldResult {
  index: number;
  train: { from: string; to: string };
  testWindow: { from: string; to: string };
  /** Hash of the candidate chosen on the train window. */
  chosen: string;
  trainScore: number;
  test: SeriesMetrics;
  positive: boolean;
}

export interface VariantRecord {
  strategyHash: string;
  name: string;
  candidateHashes: string[];
  folds: FoldResult[];
  pooled: SeriesMetrics;
  /** max(p vs universe, p vs SPY): both must hold (intersection-union test). */
  pooledP: number;
}

export interface StrategyEvaluation {
  record: VariantRecord;
  daily: DailyResult[];
  /** Distinct variants (candidate hashes) in the log after this record. */
  variantsTried: number;
  /** Holm family size: max(distinct candidate variants in the log, strategies in the log). */
  familySize: number;
  /** Holm-adjusted pooledP over the latest record of every strategy in the log. */
  adjustedP: number;
  foldsPositive: number;
  /** Slippage charged, bps per side (the verdict's cost floor reads it). */
  costBpsPerSide: number;
}

/** A fold counts as positive when net beats both benchmarks on its test window. */
export const foldPositive = (m: SeriesMetrics): boolean => m.excessUniverse.mean > 0 && m.excessSpy.mean > 0;

/**
 * The Holm family over a whole variant log: the latest record of every strategy, the distinct
 * candidate variants ever tried, family size max(variants, strategies) and each strategy's
 * adjusted p. Used by evaluateStrategy and by the research CLI (one definition, one set of tests).
 */
export interface PreregistrationLedgerEntry {
  type: "PEEK_DISCLOSURE" | "PREREGISTER";
  version?: string;
  baselineVariantsCount?: number;
  candidateIds?: string[];
  candidateCount?: number;
  holmFamilySize?: number;
}

/**
 * Total hypothesis pool implied by preregistration.jsonl in `ledgerDir` (baseline variants present
 * when registered + distinct pre-registered candidate IDs). Returns 0 when no preregistration log exists.
 */
export function preregisteredPoolSize(ledgerDir: string): number {
  const path = join(ledgerDir, "preregistration.jsonl");
  if (!existsSync(path)) return 0;
  const entries = new AppendOnlyLog<PreregistrationLedgerEntry>(path, undefined, { anchor: () => gitCommittedHead(path) }).entries();
  let baseline = 0;
  const ids = new Set<string>();
  let holm = 0;
  for (const e of entries) {
    if (e.type !== "PREREGISTER") continue;
    if (typeof e.baselineVariantsCount === "number" && e.baselineVariantsCount > baseline) baseline = e.baselineVariantsCount;
    for (const id of e.candidateIds ?? []) ids.add(id);
    if (typeof e.holmFamilySize === "number" && e.holmFamilySize > holm) holm = e.holmFamilySize;
  }
  // Once a PREREGISTER pins holmFamilySize, that (the max across records) is the
  // cumulative family. Do not add baseline + union(ids) on top of a baseline that
  // already includes earlier ideas (Round 2: baseline 28 + 4 new ids, m = 32).
  if (holm > 0) return holm;
  return baseline + ids.size;
}

export function holmFamily(
  all: readonly VariantRecord[],
  preregisteredCount = 0,
): { strategies: VariantRecord[]; variantsTried: number; familySize: number; adjustedP: (strategyHash: string) => number } {
  const latest = new Map<string, VariantRecord>();
  for (const entry of all) latest.set(entry.strategyHash, entry);
  const strategies = [...latest.values()];
  const variantsTried = new Set(all.flatMap((e) => e.candidateHashes)).size;
  const familySize = Math.max(variantsTried, strategies.length, preregisteredCount);
  const adjusted = holmAdjusted(strategies.map((x) => x.pooledP), familySize);
  return { strategies, variantsTried, familySize, adjustedP: (hash) => adjusted[strategies.findIndex((x) => x.strategyHash === hash)]! };
}

export function evaluateStrategy(
  sessions: readonly HarnessSession[],
  folds: readonly Fold[],
  strategy: StrategyConfig,
  log: AppendOnlyLog<VariantRecord>,
  preregisteredCount = 0,
): StrategyEvaluation {
  if (!strategy.candidates.length) throw new Error("STRATEGY_HAS_NO_CANDIDATES");
  const candidateHashes = strategy.candidates.map((c) => configHash(c));
  const date = (i: number) => sessions[i]!.sessionDate;
  const results: FoldResult[] = [];
  const daily: DailyResult[] = [];
  for (const fold of folds) {
    let best = 0;
    let bestScore = -Infinity;
    for (const [k, candidate] of strategy.candidates.entries()) {
      const train = simulateList(sessions, fold.train, candidate.list, strategy.costs, candidate.topN);
      const score = mean(train.map((d) => d.net - d.universe));
      if (score > bestScore) [best, bestScore] = [k, score];
    }
    const chosen = strategy.candidates[best]!;
    const test = simulateList(sessions, fold.test, chosen.list, strategy.costs, chosen.topN);
    daily.push(...test);
    const metrics = seriesMetrics(test);
    results.push({
      index: fold.index,
      train: { from: date(fold.train.start), to: date(fold.train.end) },
      testWindow: { from: date(fold.test.start), to: date(fold.test.end) },
      chosen: candidateHashes[best]!,
      trainScore: bestScore,
      test: metrics,
      positive: foldPositive(metrics),
    });
  }
  const pooled = seriesMetrics(daily);
  const record: VariantRecord = {
    strategyHash: configHash(strategy),
    name: strategy.name,
    candidateHashes,
    folds: results,
    pooled,
    pooledP: Math.max(pooled.excessUniverse.p, pooled.excessSpy.p),
  };
  log.append(record);
  const family = holmFamily(log.entries(), preregisteredCount);
  const { variantsTried, familySize } = family;
  const adjustedP = family.adjustedP(record.strategyHash);
  return { record, daily, variantsTried, familySize, adjustedP, foldsPositive: results.filter((r) => r.positive).length, costBpsPerSide: strategy.costs.slippageBpsPerSide };
}
