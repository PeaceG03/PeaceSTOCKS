/**
 * ONE-SHOT sealed-holdout evaluation of ONE frozen crypto candidate (docs/CRYPTO_PAPER_PICKER.md).
 *
 * Window: 2026-08-27T00:00:00Z .. 2026-11-20T23:00:00Z (the sealed crypto holdout), with a 1442h feature warm-up before
 * it; candles are fetched read-only from PUBLIC Coinbase only (no R2, no dev cache, no key). The run is refused BEFORE any
 * fetch unless `confirmUnseal` equals `UNSEAL-CRYPTO-<first 8 hex of the strategy hash, upper case>`. Floors: cost >= 35 bps
 * per side (default 50; below 50 only as `costSensitivityOnly`), execution delay >= 1 bar, untraded-end penalty >= 50 bps.
 * The engine is the unchanged production simulator over the window (fresh USD cash at the first holdout bar).
 *
 * Output: an aggregate-only report (no pair names, prices, or per-bar series) stamped `oneShot`, `proven: false`,
 * `exploratory`, delisted coverage MISSING and survivorship disclosed. The shared artifact gates require any
 * `heldOutEvaluated` key to be false, so the report instead names the window it evaluated (`sealedWindowEvaluated`).
 * A positive result is a hypothesis for continued paper tracking only; no status is ever upgraded.
 */
import { DAYS_PER_YEAR, DELISTED_COVERAGE, HOLDOUT_END, HOLDOUT_END_MS, HOLDOUT_START, HOLDOUT_START_MS, isoOf, SURVIVORSHIP_DISCLOSURE, VENUE } from "../autoresearch-crypto/config";
import type { FetchLike } from "../autoresearch-crypto/coinbase-client";
import { computeCryptoFeatures } from "../autoresearch-crypto/features";
import { assertCryptoAggregateOnly } from "../autoresearch-crypto/ledger";
import { maxDrawdownOf, simulateCryptoWindow } from "../autoresearch-crypto/simulator";
import { resolveUniverse } from "../autoresearch-crypto/universe";
import { assertAutoresearchArtifactAggregateOnly } from "../autoresearch/ledger";
import { deflatedSharpeRatio, normalCdf } from "../autoresearch/stats";
import { frozenCandidate, unsealTokenFor } from "./candidates";
import { assertFreshSnapshot, buildWindowColumnar, holdoutWindow, scanPublicCandles, type ScanOptions } from "./scanner";
import { HOUR_MS, refuse, resolveCost, resolveEngine, WARMUP_HOURS } from "./stamps";

export const HOLDOUT_REPORT_KIND = "crypto-holdout-report";
export const HOLDOUT_REPORT_VERSION = 1;

export interface HoldoutRequest {
  candidate?: string;
  confirmUnseal: string;
  costBpsPerSide?: number;
  costSensitivityOnly?: boolean;
  executionDelayBars?: number;
  universe?: string;
}

export interface HoldoutReport {
  kind: typeof HOLDOUT_REPORT_KIND;
  version: typeof HOLDOUT_REPORT_VERSION;
  track: "crypto";
  venue: typeof VENUE;
  oneShot: true;
  sealedWindowEvaluated: true;
  exploratory: true;
  proven: false;
  delistedCoverage: typeof DELISTED_COVERAGE;
  survivorshipDisclosure: typeof SURVIVORSHIP_DISCLOSURE;
  candidateId: string;
  strategyHash: string;
  universeId: string;
  universeSize: number;
  window: { from: string; to: string };
  warmupHours: number;
  barCount: number;
  dayCount: number;
  evalConfig: { granularity: number; costBpsPerSide: number; executionDelayBars: number; untradedEndPenaltyBps: number };
  costSensitivityOnly: boolean;
  metrics: {
    netSharpe: number;
    excessBtcSharpe: number;
    excessEwSharpe: number;
    totalReturn: number;
    btcTotalReturn: number;
    ewTotalReturn: number;
    maxDrawdown: number;
    btcMaxDrawdown: number;
    meanInvestedWeight: number;
    tradeCount: number;
    rebalanceCount: number;
    stopExitCount: number;
    turnover: number;
    totalCostFraction: number;
    untradedEndPenalty: number;
    excessBtcPValueOneSided: number;
    excessBtcPsr: number;
    positiveExcessBtcMonths: number;
    totalMonths: number;
  };
  dataCoverage: { pairsWithData: number; minValidFraction: number; validAtLastBar: number };
  decision: "EXPLORATORY_HOLDOUT_SUPPORT" | "EXPLORATORY_HOLDOUT_NO_SUPPORT";
  note: string;
}

export const HOLDOUT_NOTE =
  "One-shot evaluation of one frozen exploratory candidate on the sealed crypto window. Delisted coverage is MISSING and survivorship is disclosed, so a positive result is only a hypothesis for continued paper tracking; it is not proof and no status is upgraded.";

/** Validates the request and the unseal token; runs BEFORE any network access. */
export function assertHoldoutRequest(req: HoldoutRequest): { candidateId: string; strategyHash: string } {
  const c = frozenCandidate(req.candidate ?? "crypto_seq364");
  if (c.holdoutEligible === false) refuse(`holdout:candidate-not-eligible:${c.id}(the sealed window is spent; paper-forward tracking only)`);
  if (typeof req.confirmUnseal !== "string" || req.confirmUnseal !== unsealTokenFor(c.strategyHash)) refuse("holdout:confirm-unseal-mismatch");
  resolveCost(req.costBpsPerSide, req.costSensitivityOnly === true);
  resolveEngine(resolveCost(req.costBpsPerSide, req.costSensitivityOnly === true), req.executionDelayBars ?? 1);
  return { candidateId: c.id, strategyHash: c.strategyHash };
}

const mean = (xs: readonly number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : Number.NaN);
const sdev = (xs: readonly number[]): number => {
  if (xs.length < 2) return Number.NaN;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
};
const sharpeDaily = (xs: readonly number[]): number => {
  const s = sdev(xs);
  return s > 0 ? mean(xs) / s : 0;
};
const compound = (rs: ArrayLike<number>): number => Array.from(rs).reduce((a, r) => a * (1 + r), 1) - 1;
const r6 = (x: number): number => (Number.isFinite(x) ? Math.round(x * 1e6) / 1e6 : 0);

function daily(startMs: number, fromBar: number, r: Float64Array): { days: number[]; keys: string[] } {
  const days: number[] = [];
  const keys: string[] = [];
  for (let k = 0; k < r.length; k += 1) {
    const key = isoOf(startMs + (fromBar + k) * HOUR_MS).slice(0, 10);
    if (keys.at(-1) !== key) {
      keys.push(key);
      days.push(0);
    }
    days[days.length - 1] = (1 + days.at(-1)!) * (1 + r[k]!) - 1;
  }
  return { days, keys };
}

export async function runCryptoHoldout(req: HoldoutRequest, scan: ScanOptions = {}): Promise<HoldoutReport> {
  const { candidateId, strategyHash } = assertHoldoutRequest(req); // refused before any fetch
  const c = frozenCandidate(candidateId);
  const universeId = (req.universe ?? c.defaultUniverse) as "v1" | "v2";
  const pairs = resolveUniverse(universeId);
  const cost = resolveCost(req.costBpsPerSide, req.costSensitivityOnly === true);
  const engine = resolveEngine(cost, req.executionDelayBars ?? 1);
  const { startMs, endMs } = holdoutWindow();
  const { candlesByPair } = await scanPublicCandles("holdout", pairs, startMs, endMs, scan);
  const d = buildWindowColumnar({ startMs, endMs, candlesByPair });
  const fromBar = (HOLDOUT_START_MS - startMs) / HOUR_MS;
  const toBar = (HOLDOUT_END_MS - startMs) / HOUR_MS;
  if (fromBar !== WARMUP_HOURS || toBar !== d.barCount - 1) refuse("holdout:window");
  const health = assertFreshSnapshot(d, toBar, c.spec.topK + 1);
  const f = computeCryptoFeatures(d);
  const tr = simulateCryptoWindow(d, f, c.spec, engine, { fromBar, toBar });
  const s = daily(startMs, fromBar, tr.net);
  const btc = daily(startMs, fromBar, tr.btc).days;
  const ew = daily(startMs, fromBar, tr.ew).days;
  const exB = s.days.map((x, i) => x - btc[i]!);
  const exE = s.days.map((x, i) => x - ew[i]!);
  const ann = Math.sqrt(DAYS_PER_YEAR);
  const srB = sharpeDaily(exB);
  const m = mean(exB);
  const m2 = exB.reduce((a, x) => a + (x - m) ** 2, 0) / exB.length;
  const skew = m2 > 0 ? exB.reduce((a, x) => a + (x - m) ** 3, 0) / exB.length / m2 ** 1.5 : 0;
  const kurt = m2 > 0 ? exB.reduce((a, x) => a + (x - m) ** 4, 0) / exB.length / m2 ** 2 : 3;
  const psr = deflatedSharpeRatio({ sharpePerSession: srB, sessions: exB.length, skew, kurtosis: kurt, trials: 1 });
  const months = new Map<string, number[]>();
  s.keys.forEach((k, i) => months.set(k.slice(0, 7), [...(months.get(k.slice(0, 7)) ?? []), exB[i]!]));
  const positiveMonths = [...months.values()].filter((xs) => compound(xs) > 0).length;
  const minValid = Math.min(...d.columns.map((col) => {
    let v = 0;
    for (let t = fromBar; t <= toBar; t += 1) v += col.validMask[t]!;
    return v / (toBar - fromBar + 1);
  }));
  const excessBtcSharpe = r6(srB * ann);
  const report: HoldoutReport = {
    kind: HOLDOUT_REPORT_KIND,
    version: HOLDOUT_REPORT_VERSION,
    track: "crypto",
    venue: VENUE,
    oneShot: true,
    sealedWindowEvaluated: true,
    exploratory: true,
    proven: false,
    delistedCoverage: DELISTED_COVERAGE,
    survivorshipDisclosure: SURVIVORSHIP_DISCLOSURE,
    candidateId,
    strategyHash,
    universeId,
    universeSize: d.pairs.length,
    window: { from: HOLDOUT_START, to: HOLDOUT_END },
    warmupHours: WARMUP_HOURS,
    barCount: toBar - fromBar + 1,
    dayCount: s.days.length,
    evalConfig: { granularity: engine.granularity, costBpsPerSide: engine.costBpsPerSide, executionDelayBars: engine.executionDelayBars, untradedEndPenaltyBps: engine.untradedEndPenaltyBps },
    costSensitivityOnly: cost.costSensitivityOnly,
    metrics: {
      netSharpe: r6(sharpeDaily(s.days) * ann),
      excessBtcSharpe,
      excessEwSharpe: r6(sharpeDaily(exE) * ann),
      totalReturn: r6(compound(tr.net)),
      btcTotalReturn: r6(compound(tr.btc)),
      ewTotalReturn: r6(compound(tr.ew)),
      maxDrawdown: r6(maxDrawdownOf(Array.from(tr.net))),
      btcMaxDrawdown: r6(maxDrawdownOf(Array.from(tr.btc))),
      meanInvestedWeight: r6(mean(Array.from(tr.invested))),
      tradeCount: tr.trades,
      rebalanceCount: tr.rebalances,
      stopExitCount: tr.stopExits,
      turnover: r6(tr.tradedNotional),
      totalCostFraction: r6(tr.costPaid),
      untradedEndPenalty: r6(tr.untradedEndPenalty),
      excessBtcPValueOneSided: r6(1 - normalCdf(srB * Math.sqrt(exB.length))),
      excessBtcPsr: r6(psr),
      positiveExcessBtcMonths: positiveMonths,
      totalMonths: months.size,
    },
    dataCoverage: { pairsWithData: d.pairs.length, minValidFraction: r6(minValid), validAtLastBar: health.validAtAsOf },
    decision: excessBtcSharpe > 0 && psr >= 0.5 ? "EXPLORATORY_HOLDOUT_SUPPORT" : "EXPLORATORY_HOLDOUT_NO_SUPPORT",
    note: HOLDOUT_NOTE,
  };
  assertHoldoutReport(report);
  return report;
}

/** Stamps + aggregate-only (shared and crypto gates); refuses any `heldOutEvaluated` other than false and PROVEN. */
export function assertHoldoutReport(value: unknown): HoldoutReport {
  const r = value as HoldoutReport;
  if (
    !r ||
    r.kind !== HOLDOUT_REPORT_KIND ||
    r.version !== HOLDOUT_REPORT_VERSION ||
    r.oneShot !== true ||
    r.sealedWindowEvaluated !== true ||
    r.exploratory !== true ||
    r.proven !== false ||
    r.delistedCoverage !== "MISSING" ||
    r.survivorshipDisclosure !== true ||
    r.venue !== VENUE ||
    r.window?.from !== HOLDOUT_START ||
    r.window?.to !== HOLDOUT_END ||
    r.warmupHours < WARMUP_HOURS
  )
    refuse("holdout-report:stamps");
  if (!(r.evalConfig.costBpsPerSide >= 35 && r.evalConfig.executionDelayBars >= 1 && r.evalConfig.untradedEndPenaltyBps >= 50)) refuse("holdout-report:floors");
  if ((r.evalConfig.costBpsPerSide < 50) !== r.costSensitivityOnly) refuse("holdout-report:cost-sensitivity-stamp");
  if (r.strategyHash !== frozenCandidate(r.candidateId).strategyHash) refuse("holdout-report:candidate");
  assertAutoresearchArtifactAggregateOnly(value);
  assertCryptoAggregateOnly(value, "holdout-report");
  if (/"heldOutEvaluated":(?!false)/u.test(JSON.stringify(value))) refuse("holdout-report:heldOutEvaluated");
  return r;
}

export type { FetchLike };
