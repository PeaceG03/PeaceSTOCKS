/**
 * Search schedule for the crypto loop (pure, deterministic, rebuilt from the ledger on every trial so a
 * resumed run plans exactly what an uninterrupted run would have).
 *
 *  - `champion`        = the last EXPLORATORY_KEEP (passed EVERY judge gate and beat the prior champion). Only the
 *                        judge can create one; nothing here weakens a gate.
 *  - `bestExploratory` = the best trial seen so far, gate-passing or not, ranked by excess Sharpe vs BTC and
 *                        preferring trials that clear the activity / invested-weight / trade-count floors, so the
 *                        search climbs toward gate-passing regions. It is NOT a champion and never enters the judge.
 *
 * Plan for trial k: (1) the first seed template whose hash was never logged (`seed` for k = 0, then
 * `seed_restart`); (2) otherwise mutate the champion if one exists, else bestExploratory - every 4th trial
 * without a champion starts from a runner-up elite for diversity; a parent whose 1-step neighbours are all
 * logged tries a 2-step `compound:` child, then the next elite parent.
 */
import { GATE_MIN_ACTIVE_BAR_FRACTION, GATE_MIN_MEAN_INVESTED_WEIGHT, GATE_MIN_TOTAL_TRADES } from "./judge";
import type { CryptoTrialRecord } from "./ledger";
import { defensiveSpecProblems, type SearchProfile } from "./defensive";
import { proposeCompoundChild, proposeCryptoChild, trialRng } from "./mutator";
import { seedCatalogFor, type CryptoSeedTemplate } from "./seeds";
import { hashCryptoSpec, type CryptoStrategySpec } from "./spec";

export const MAX_ELITE_PARENTS = 24;
export const ELITE_RESTART_PERIOD = 4;
export const RUNNER_UP_POOL = 3;

export interface CryptoTrialPlan {
  spec: CryptoStrategySpec;
  mutationOp: string;
  parentStrategyHash: string | null;
}

export const clearsActivityFloors = (r: CryptoTrialRecord): boolean =>
  r.devMetrics.totalTrades >= GATE_MIN_TOTAL_TRADES && r.devMetrics.activeBarFraction >= GATE_MIN_ACTIVE_BAR_FRACTION && r.devMetrics.meanInvestedWeight >= GATE_MIN_MEAN_INVESTED_WEIGHT;

/** Deterministic exploratory ranking: floors-clearing first, then excess Sharpe vs BTC (desc), then earliest trial. */
export function rankExploratory(records: readonly CryptoTrialRecord[]): CryptoTrialRecord[] {
  const score = (r: CryptoTrialRecord): number => (Number.isFinite(r.devMetrics.excessBtcSharpe) ? r.devMetrics.excessBtcSharpe : Number.NEGATIVE_INFINITY);
  return [...records].sort((a, b) => Number(clearsActivityFloors(b)) - Number(clearsActivityFloors(a)) || score(b) - score(a) || a.trialSeq - b.trialSeq);
}

export const bestExploratoryOf = (records: readonly CryptoTrialRecord[]): CryptoTrialRecord | undefined => rankExploratory(records)[0];

export function planCryptoTrial(args: {
  records: readonly CryptoTrialRecord[];
  seen: ReadonlySet<string>;
  seed: number;
  catalog?: readonly CryptoSeedTemplate[];
  /** Search profile (default "standard" = unchanged behaviour). "defensive" seeds from the defensive catalog and only breeds defensive-compliant parents / children. */
  profile?: SearchProfile;
}): CryptoTrialPlan | undefined {
  const profile = args.profile ?? "standard";
  const { seen } = args;
  const trialSeq = args.records.length;
  // Defensive: parents are drawn only from defensive-compliant records (a ledger may also hold earlier standard-profile trials).
  const records = profile === "defensive" ? args.records.filter((r) => defensiveSpecProblems(r.spec).length === 0) : args.records;
  const catalog = args.catalog ?? seedCatalogFor(profile);
  const template = catalog.find((t) => !seen.has(hashCryptoSpec(t.spec)));
  if (template) return { spec: template.spec, mutationOp: trialSeq === 0 ? "seed" : "seed_restart", parentStrategyHash: null };
  const champion = [...records].reverse().find((r) => r.decision === "EXPLORATORY_KEEP");
  const ranked = rankExploratory(records);
  const rng = trialRng(args.seed, trialSeq);
  const order: CryptoTrialRecord[] = [];
  if (champion) order.push(champion);
  else if (ranked.length > 1 && trialSeq % ELITE_RESTART_PERIOD === ELITE_RESTART_PERIOD - 1) {
    const pool = ranked.slice(1, 1 + RUNNER_UP_POOL);
    order.push(pool[Math.floor(rng() * pool.length) % pool.length]!);
  }
  for (const r of ranked.slice(0, MAX_ELITE_PARENTS)) if (!order.includes(r)) order.push(r);
  for (const parent of order) {
    const child = proposeCryptoChild(parent.spec, rng, seen, profile) ?? proposeCompoundChild(parent.spec, rng, seen, profile);
    if (child) return { spec: child.spec, mutationOp: child.mutationOp, parentStrategyHash: parent.strategyHash };
  }
  return undefined;
}
