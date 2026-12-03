/**
 * Crypto paper picker: a causal BUY / SELL / HOLD / STOP_EXIT pick sheet at the as-of bar (the latest completed hour),
 * computed with the UNCHANGED production crypto engine (docs/CRYPTO_PAPER_PICKER.md):
 *
 *  1. Replay: `simulateCryptoWindow` from fresh USD cash at the inception bar to the as-of bar with a passive observer;
 *     the current paper holdings (drifted weights, entry bars, in-flight stop exits, unfilled orders) are the engine's own
 *     state at the as-of close. No forked simulator; features are the production `computeCryptoFeatures`.
 *  2. Decision at the as-of bar = exactly the engine's step 5 (`targetWeightsAt` with the same context, the stop override,
 *     the turnover band and the risk-off bypass); the engine itself skips it only because the fill bar is in the future.
 *  3. Each pair gets an action and a reason; orders fill at open(as-of + executionDelayBars) on paper only.
 *
 * Outputs: a PRIVATE pick sheet (pair names, reference prices; never logged, committed, or uploaded) and an aggregate
 * summary (no pair names or prices) that passes the shared and crypto aggregate-only gates.
 */
import { createHash } from "node:crypto";
import { BENCHMARK_PAIR, isoOf, type CryptoEvalConfig } from "../autoresearch-crypto/config";
import type { CryptoColumnar } from "../autoresearch-crypto/columnar-cache";
import { computeCryptoFeatures, type CryptoFeatureSet } from "../autoresearch-crypto/features";
import { assertCryptoAggregateOnly } from "../autoresearch-crypto/ledger";
import { rankPairsAt, regimeRiskOff, simulateCryptoWindow, targetWeightsAt, type SimBarState } from "../autoresearch-crypto/simulator";
import type { CryptoStrategySpec } from "../autoresearch-crypto/spec";
import { stableJson } from "../append-only-log";
import type { ResolvedCandidate } from "./candidates";
import { CRYPTO_PAPER_STAMPS, HOUR_MS, PAPER_HEADER, PAPER_ZONE_FROM_MS, refuse, WARMUP_HOURS, type CostChoice, type CryptoPaperStamps } from "./stamps";

export const PICK_SHEET_KIND = "crypto-paper-pick-sheet";
export const SUMMARY_KIND = "crypto-paper-summary";
export const PICKER_VERSION = 1;
export const DEFAULT_NOTIONAL_USD = 10_000;
const EPS = 1e-9;

export type PaperAction = "BUY" | "SELL" | "HOLD" | "STOP_EXIT";
export type PaperReason =
  | "TOP_K_ENTRY"
  | "REBALANCE"
  | "STOP_EXIT"
  | "REGIME_RISK_OFF"
  | "REGIME_RISK_OFF_EXIT"
  | "HYSTERESIS_HOLD"
  | "MIN_HOLD_LOCK"
  | "BELOW_REBALANCE_BAND"
  | "NOT_REBALANCE_BAR"
  | "IN_TARGET"
  | "BTC_CORE"
  | "RISK_OFF_BTC"
  | "CARRIED_ORDER";
export type Regime = "RISK_ON" | "RISK_OFF_CASH";

export interface PaperPick {
  pair: string;
  action: PaperAction;
  reason: PaperReason;
  currentWeight: number;
  targetWeight: number;
  currentUsd: number;
  targetUsd: number;
  tradeUsd: number;
  estFeeUsd: number;
  referenceClose: number;
  estQuantity: number;
  rank: number | null;
  score: number | null;
  stopLevel: number | null;
  heldBars: number | null;
}

export interface PickSheet extends CryptoPaperStamps {
  kind: typeof PICK_SHEET_KIND;
  version: typeof PICKER_VERSION;
  header: typeof PAPER_HEADER;
  asOfBarUtc: string;
  fillBarUtc: string;
  inceptionBarUtc: string;
  candidateId: string;
  strategyHash: string;
  universeId: string;
  universeSize: number;
  regime: Regime;
  btcTrend: { feature: string; value: number | null; threshold: number };
  btcDrawdown720h: number | null;
  /** Only when the candidate sets `maxBtcDrawdown720h`: the circuit-breaker level and whether it is tripped at the as-of bar. */
  drawdownBreaker?: { maxBtcDrawdown720h: number; tripped: boolean };
  /** Only when the candidate sets `exitOnRegimeOff`: true when this bar queued an immediate risk-off exit (fills at the next open). */
  regimeExit?: boolean;
  rebalanceDue: boolean;
  rebalanceApplied: boolean;
  nextRebalanceBarUtc: string;
  notionalUsd: number;
  equityUsd: number;
  investedUsd: number;
  cashUsd: number;
  targetInvestedUsd: number;
  targetCashUsd: number;
  estFeesUsd: number;
  engine: { costBpsPerSide: number; costSensitivityOnly: boolean; executionDelayBars: number; untradedEndPenaltyBps: number };
  picks: PaperPick[];
}

export interface PaperSummary extends CryptoPaperStamps {
  kind: typeof SUMMARY_KIND;
  version: typeof PICKER_VERSION;
  asOfBarUtc: string;
  inceptionBarUtc: string;
  candidateId: string;
  strategyHash: string;
  universeId: string;
  universeSize: number;
  regime: Regime;
  btcTrendValue: number | null;
  btcDrawdown720h: number | null;
  rebalanceDue: boolean;
  rebalanceApplied: boolean;
  actionCounts: { buy: number; sell: number; hold: number; stopExit: number };
  heldCountBefore: number;
  heldCountAfter: number;
  investedWeightBefore: number;
  investedWeightAfter: number;
  cashWeightAfter: number;
  expectedTurnover: number;
  expectedFeeUsd: number;
  notionalUsd: number;
  equityUsd: number;
  equityMultiple: number;
  btcMultiple: number;
  ewMultiple: number;
  replayBarCount: number;
  tradeCount: number;
  stopExitCount: number;
  rebalanceCount: number;
  costBpsPerSide: number;
  costSensitivityOnly: boolean;
  executionDelayBars: number;
  holdingsSha256: string;
  pickSheetSha256: string;
  dryRun: boolean;
  note: string;
}

export const PAPER_NOTE =
  "Paper / research only. Exploratory candidate replayed on public Coinbase candles; not proven, zero live orders, delisted coverage MISSING (survivorship-biased universe). Costs >= 35 bps per side, fills delayed >= 1 bar.";

export interface PickerInput {
  data: CryptoColumnar;
  features?: CryptoFeatureSet;
  candidate: ResolvedCandidate;
  asOfMs: number;
  inceptionMs: number;
  notionalUsd?: number;
  cost: CostChoice;
  engine: CryptoEvalConfig;
  /** Prior ledger checkpoints of this (strategy, inception): the replay must reproduce their holdings digests. */
  checkpoints?: ReadonlyArray<{ asOfBarUtc: string; holdingsSha256: string }>;
  dryRun?: boolean;
}

export interface PickerRun {
  sheet: PickSheet;
  summary: PaperSummary;
}

const r = (x: number, d = 1e-6): number => Math.round(x / d) * d;
const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

/** Digest of the paper holdings at a bar (pair + weight to 1e-6, held pairs only): hides names, pins the replay. */
export function holdingsDigest(d: CryptoColumnar, weights: readonly number[]): string {
  const held = weights.map((w, i) => [d.pairs[i]!, Math.round(w * 1e6)] as const).filter(([, w]) => w > 0);
  return sha256(stableJson(held));
}

export function assertNotionalUsd(x: unknown): number {
  if (typeof x !== "number" || !Number.isFinite(x) || x < 100 || x > 10_000_000) return refuse("notional-usd");
  return x;
}

export function runCryptoPaperPicker(input: PickerInput): PickerRun {
  const { data: d, candidate, cost, engine } = input;
  const spec: CryptoStrategySpec = candidate.spec;
  const notional = assertNotionalUsd(input.notionalUsd ?? 10_000);
  if (engine.costBpsPerSide !== cost.costBpsPerSide) refuse("engine-cost-mismatch");
  // With a 1-bar delay the replay to the as-of bar reproduces every earlier decision exactly; a longer delay would leave
  // the last (delay - 1) signals unreplayed, so the paper picker pins it to 1 (the holdout evaluator accepts >= 1).
  if (engine.executionDelayBars !== 1) refuse("picker-execution-delay-must-be-1");
  if (input.inceptionMs < PAPER_ZONE_FROM_MS) refuse("inception-before-paper-zone");
  if (!(input.asOfMs > input.inceptionMs)) refuse("as-of-not-after-inception");
  const g = d.granularity * 1000;
  if (g !== HOUR_MS) refuse("granularity");
  const fromBar = (input.inceptionMs - d.startMs) / g;
  const toBar = (input.asOfMs - d.startMs) / g;
  if (!Number.isInteger(fromBar) || !Number.isInteger(toBar) || toBar >= d.barCount) refuse("as-of-or-inception-outside-window");
  if (fromBar < WARMUP_HOURS - 1) refuse("insufficient-warmup-before-inception");
  const f = input.features ?? computeCryptoFeatures(d);
  const checkpointBars = new Map<number, string>();
  for (const c of input.checkpoints ?? []) {
    const b = (Date.parse(c.asOfBarUtc) - d.startMs) / g;
    if (Number.isInteger(b) && b > fromBar && b < toBar) checkpointBars.set(b, c.holdingsSha256);
  }
  // 1. replay with the production engine (passive observer)
  let last: SimBarState | undefined;
  const mismatched: string[] = [];
  const trace = simulateCryptoWindow(d, f, spec, engine, { fromBar, toBar }, {
    observe: (s) => {
      const want = checkpointBars.get(s.t);
      if (want !== undefined && holdingsDigest(d, s.weights) !== want) mismatched.push(isoOf(d.startMs + s.t * g));
      if (s.t === toBar) last = s;
    },
  });
  if (mismatched.length) refuse(`replay-diverges-from-ledger:${mismatched.length}`);
  if (!last) return refuse("replay-no-state");
  const st: SimBarState = last;
  const t = toBar;
  const n = d.pairs.length;
  const b = d.benchmarkIndex;
  if (d.pairs[b] !== BENCHMARK_PAIR) refuse("benchmark");
  const drift = st.weights;
  // In-flight stop exits plus (stopCooldownBars) pairs inside their post-stop cooldown: neither is ever re-bought at the as-of bar.
  const stopped = new Set(st.stopPending);
  const blocked = new Set([...stopped, ...(st.stopCooldown ?? [])]);
  const ageBars = st.entryBar.map((e) => (Number.isFinite(e) ? t - e : Number.NaN));
  // 2. the engine's step-5 decision at the as-of bar
  const rebalanceDue = (t - fromBar) % spec.rebalanceEveryBars === 0;
  const riskOffNow = regimeRiskOff(f, spec, t);
  let rebalanceApplied = false;
  let belowBand = false;
  const pend = new Map<number, { target: number; execBar: number }>(st.pending.map(([i, x, e]) => [i, { target: x, execBar: e }]));
  let decided: number[] | undefined;
  if (rebalanceDue) {
    const { target, riskOff } = targetWeightsAt(d, f, spec, t, { drift, ageBars, stopped: blocked });
    for (const i of stopped) target[i] = 0;
    const delta = target.reduce((a, x, i) => a + (stopped.has(i) ? 0 : Math.abs(x - drift[i]!)), 0);
    const exitToCash = riskOff || target.every((x) => x === 0);
    if ((delta < spec.minRebalanceDelta && !exitToCash) || delta <= EPS) belowBand = delta > EPS;
    else {
      rebalanceApplied = true;
      decided = target;
      const next = new Map<number, { target: number; execBar: number }>();
      target.forEach((x, i) => {
        if (stopped.has(i)) next.set(i, pend.get(i)!);
        else if (Math.abs(x - drift[i]!) > EPS) next.set(i, { target: x, execBar: t + engine.executionDelayBars });
      });
      pend.clear();
      for (const [i, p] of next) pend.set(i, p);
    }
  }
  // exitOnRegimeOff: a risk-off as-of bar queues the risk-off target immediately (next-open fill), regardless of the rebalance
  // cadence / minHoldBars / band. Mirrors step 5b of the simulator (which cannot act on the final bar of a replay window).
  let regimeExit = false;
  if (spec.regimeFilter.exitOnRegimeOff === true && riskOffNow && !rebalanceApplied) {
    const { target } = targetWeightsAt(d, f, spec, t, { drift, ageBars, stopped: blocked });
    for (const i of stopped) target[i] = 0;
    const next = new Map<number, { target: number; execBar: number }>();
    let fresh = false;
    target.forEach((x, i) => {
      if (stopped.has(i)) next.set(i, pend.get(i)!);
      else if (Math.abs(x - drift[i]!) > EPS) {
        const inFlight = pend.get(i);
        if (inFlight && Math.abs(inFlight.target - x) <= EPS) next.set(i, inFlight);
        else {
          next.set(i, { target: x, execBar: t + engine.executionDelayBars });
          fresh = true;
        }
      }
    });
    // mirror of the simulator: a pending buy that the risk-off target no longer wants is cancelled (stop exits are always kept)
    const cancelled = [...pend.keys()].some((i) => !next.has(i));
    if (fresh || cancelled) {
      if (fresh) {
        regimeExit = true;
        decided = target;
      }
      pend.clear();
      for (const [i, p] of next) pend.set(i, p);
    }
  }
  const { score, ranked } = rankPairsAt(d, f, spec, t);
  const rankOf = new Map(ranked.map((i, k) => [i, k + 1]));
  const core = spec.btcCoreWeight ?? 0;
  const equity = notional * st.value;
  const fee = cost.costBpsPerSide / 1e4;
  const picks: PaperPick[] = [];
  for (let i = 0; i < n; i += 1) {
    const cur = drift[i]!;
    const order = pend.get(i);
    const tgt = order ? order.target : cur;
    if (cur <= EPS && tgt <= EPS) continue;
    let action: PaperAction;
    let reason: PaperReason;
    if (stopped.has(i)) {
      action = "STOP_EXIT";
      reason = "STOP_EXIT";
    } else if (order && Math.abs(tgt - cur) > EPS) {
      action = tgt > cur ? "BUY" : "SELL";
      if (!decided) reason = "CARRIED_ORDER";
      else if (riskOffNow) reason = i === b && tgt > 0 ? "RISK_OFF_BTC" : regimeExit ? "REGIME_RISK_OFF_EXIT" : "REGIME_RISK_OFF";
      else if (cur <= EPS) reason = i === b && core > 0 && !((rankOf.get(i) ?? Number.POSITIVE_INFINITY) <= spec.topK) ? "BTC_CORE" : "TOP_K_ENTRY";
      else reason = "REBALANCE";
    } else {
      action = "HOLD";
      if (!rebalanceDue) reason = "NOT_REBALANCE_BAR";
      else if (belowBand) reason = "BELOW_REBALANCE_BAND";
      else if (spec.minHoldBars > 0 && ageBars[i]! < spec.minHoldBars) reason = "MIN_HOLD_LOCK";
      else if (i === b && core > 0 && !((rankOf.get(i) ?? Number.POSITIVE_INFINITY) <= spec.topK)) reason = riskOffNow ? "RISK_OFF_BTC" : "BTC_CORE";
      else if (i === b && riskOffNow && (spec.riskOffBtcWeight ?? 0) > 0) reason = "RISK_OFF_BTC";
      else if (rankOf.has(i) && rankOf.get(i)! > spec.topK) reason = "HYSTERESIS_HOLD";
      else reason = "IN_TARGET";
    }
    const finalTarget = action === "STOP_EXIT" ? 0 : tgt;
    const col = d.columns[i]!;
    const px = col.close[t]!;
    let stopLevel: number | null = null;
    if (spec.stop.mode !== "none" && cur > EPS && Number.isFinite(st.entryBar[i]!)) {
      const e = st.entryBar[i]!;
      let ref = col.open[e]!;
      if (spec.stop.mode === "trailing") for (let k = e; k <= t; k += 1) if (col.validMask[k]) ref = Math.max(ref, col.close[k]!);
      stopLevel = ref * (1 - spec.stop.pct);
    }
    const tradeUsd = (finalTarget - cur) * equity;
    picks.push({
      pair: d.pairs[i]!,
      action,
      reason,
      currentWeight: r(cur),
      targetWeight: r(finalTarget),
      currentUsd: r(cur * equity, 0.01),
      targetUsd: r(finalTarget * equity, 0.01),
      tradeUsd: r(tradeUsd, 0.01),
      estFeeUsd: r(Math.abs(tradeUsd) * fee, 0.01),
      referenceClose: px,
      estQuantity: Number.isFinite(px) && px > 0 ? r(tradeUsd / px, 1e-8) : 0,
      rank: rankOf.get(i) ?? null,
      score: score.has(i) ? r(score.get(i)!, 1e-4) : null,
      stopLevel,
      heldBars: Number.isFinite(ageBars[i]!) ? ageBars[i]! : null,
    });
  }
  const order: Record<PaperAction, number> = { STOP_EXIT: 0, SELL: 1, BUY: 2, HOLD: 3 };
  picks.sort((a, c) => order[a.action] - order[c.action] || (a.pair < c.pair ? -1 : 1));
  const investedBefore = drift.reduce((a, x) => a + x, 0);
  const after = new Array<number>(n).fill(0);
  for (let i = 0; i < n; i += 1) after[i] = stopped.has(i) ? 0 : (pend.get(i)?.target ?? drift[i]!);
  const investedAfter = after.reduce((a, x) => a + x, 0);
  const turnover = after.reduce((a, x, i) => a + Math.abs(x - drift[i]!), 0);
  const trendFeature = spec.regimeFilter.feature;
  const trendValue = f.regime[trendFeature][t]!;
  const dd = f.regime.btc_dd_720h[t]!;
  const nextRebalance = t + spec.rebalanceEveryBars - ((t - fromBar) % spec.rebalanceEveryBars);
  const regime: Regime = riskOffNow ? "RISK_OFF_CASH" : "RISK_ON";
  const sheet: PickSheet = {
    kind: PICK_SHEET_KIND,
    version: PICKER_VERSION,
    header: PAPER_HEADER,
    ...CRYPTO_PAPER_STAMPS,
    asOfBarUtc: isoOf(input.asOfMs),
    fillBarUtc: isoOf(input.asOfMs + engine.executionDelayBars * HOUR_MS),
    inceptionBarUtc: isoOf(input.inceptionMs),
    candidateId: candidate.candidateId,
    strategyHash: candidate.strategyHash,
    universeId: candidate.universe,
    universeSize: n,
    regime,
    btcTrend: { feature: trendFeature, value: Number.isFinite(trendValue) ? r(trendValue, 1e-4) : null, threshold: spec.regimeFilter.threshold },
    btcDrawdown720h: Number.isFinite(dd) ? r(dd, 1e-4) : null,
    ...(spec.regimeFilter.maxBtcDrawdown720h != null
      ? { drawdownBreaker: { maxBtcDrawdown720h: spec.regimeFilter.maxBtcDrawdown720h, tripped: !(Number.isFinite(dd) && dd >= spec.regimeFilter.maxBtcDrawdown720h) } }
      : {}),
    ...(spec.regimeFilter.exitOnRegimeOff === true ? { regimeExit } : {}),
    rebalanceDue,
    rebalanceApplied,
    nextRebalanceBarUtc: isoOf(d.startMs + nextRebalance * g),
    notionalUsd: notional,
    equityUsd: r(equity, 0.01),
    investedUsd: r(investedBefore * equity, 0.01),
    cashUsd: r(st.cashWeight * equity, 0.01),
    targetInvestedUsd: r(investedAfter * equity, 0.01),
    targetCashUsd: r((1 - investedAfter) * equity, 0.01),
    estFeesUsd: r(turnover * equity * fee, 0.01),
    engine: { costBpsPerSide: cost.costBpsPerSide, costSensitivityOnly: cost.costSensitivityOnly, executionDelayBars: engine.executionDelayBars, untradedEndPenaltyBps: engine.untradedEndPenaltyBps },
    picks,
  };
  const mult = (xs: Float64Array): number => xs.reduce((a, x) => a * (1 + x), 1);
  const counts = { buy: 0, sell: 0, hold: 0, stopExit: 0 };
  for (const p of picks) {
    if (p.action === "BUY") counts.buy += 1;
    else if (p.action === "SELL") counts.sell += 1;
    else if (p.action === "HOLD") counts.hold += 1;
    else counts.stopExit += 1;
  }
  const summary: PaperSummary = {
    kind: SUMMARY_KIND,
    version: PICKER_VERSION,
    ...CRYPTO_PAPER_STAMPS,
    asOfBarUtc: sheet.asOfBarUtc,
    inceptionBarUtc: sheet.inceptionBarUtc,
    candidateId: candidate.candidateId,
    strategyHash: candidate.strategyHash,
    universeId: candidate.universe,
    universeSize: n,
    regime,
    btcTrendValue: sheet.btcTrend.value,
    btcDrawdown720h: sheet.btcDrawdown720h,
    rebalanceDue,
    rebalanceApplied,
    actionCounts: counts,
    heldCountBefore: drift.filter((x) => x > EPS).length,
    heldCountAfter: after.filter((x) => x > EPS).length,
    investedWeightBefore: r(investedBefore),
    investedWeightAfter: r(investedAfter),
    cashWeightAfter: r(1 - investedAfter),
    expectedTurnover: r(turnover),
    expectedFeeUsd: sheet.estFeesUsd,
    notionalUsd: notional,
    equityUsd: sheet.equityUsd,
    equityMultiple: r(st.value, 1e-9),
    btcMultiple: r(mult(trace.btc), 1e-9),
    ewMultiple: r(mult(trace.ew), 1e-9),
    replayBarCount: toBar - fromBar + 1,
    tradeCount: trace.trades,
    stopExitCount: trace.stopExits,
    rebalanceCount: trace.rebalances,
    costBpsPerSide: cost.costBpsPerSide,
    costSensitivityOnly: cost.costSensitivityOnly,
    executionDelayBars: engine.executionDelayBars,
    holdingsSha256: holdingsDigest(d, drift),
    pickSheetSha256: sha256(stableJson(sheet)),
    dryRun: input.dryRun ?? true,
    note: PAPER_NOTE,
  };
  assertPaperSummary(summary);
  return { sheet, summary };
}

/** Aggregate-only + stamps: no pair names, prices, or per-pair rows (shared + crypto gates). */
export function assertPaperSummary(value: unknown): void {
  const v = value as PaperSummary;
  if (!v || v.kind !== SUMMARY_KIND || v.version !== PICKER_VERSION) refuse("summary:kind");
  for (const [k, want] of Object.entries(CRYPTO_PAPER_STAMPS)) if ((v as unknown as Record<string, unknown>)[k] !== want) refuse(`summary:stamp:${k}`);
  assertCryptoAggregateOnly(value, "summary");
  if (/"(pair|picks|referenceClose|stopLevel|estQuantity)"/u.test(JSON.stringify(value))) refuse("summary:per-pair-key");
  if (v.costBpsPerSide < 35 || (v.costBpsPerSide < 50) !== v.costSensitivityOnly) refuse("summary:cost");
}

export function renderPickSheetMarkdown(s: PickSheet): string {
  const usd = (x: number) => `$${x.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const pct = (x: number) => `${(x * 100).toFixed(2)}%`;
  const lines = [
    `# ${PAPER_HEADER}`,
    "",
    `Crypto paper pick sheet. Candidate \`${s.candidateId}\` (strategy hash \`${s.strategyHash}\`), universe ${s.universeId} (${s.universeSize} pairs).`,
    `Exploratory, not proven; delisted coverage ${s.delistedCoverage} (survivorship-biased universe). Nothing here is an order.`,
    "",
    `- As of (completed bar, UTC): ${s.asOfBarUtc}; paper fills at the open of ${s.fillBarUtc} (${s.engine.executionDelayBars}-bar delay)`,
    `- Inception: ${s.inceptionBarUtc}; next rebalance bar: ${s.nextRebalanceBarUtc}; rebalance due now: ${s.rebalanceDue ? "yes" : "no"} (applied: ${s.rebalanceApplied ? "yes" : "no"})`,
    `- Regime: **${s.regime}** (BTC ${s.btcTrend.feature} = ${s.btcTrend.value ?? "n/a"} vs threshold ${s.btcTrend.threshold}; BTC 30d drawdown ${s.btcDrawdown720h ?? "n/a"})`,
    ...(s.drawdownBreaker ? [`- BTC drawdown circuit breaker: ${s.drawdownBreaker.maxBtcDrawdown720h} (${s.drawdownBreaker.tripped ? "TRIPPED: strictly risk-off" : "not tripped"})`] : []),
    ...(s.regimeExit !== undefined ? [`- Exit on regime-off: ${s.regimeExit ? "YES, immediate risk-off exit queued (fills at the next open, REGIME_RISK_OFF_EXIT)" : "armed, no exit queued this bar"}`] : []),
    `- Paper equity ${usd(s.equityUsd)} (notional ${usd(s.notionalUsd)}): invested ${usd(s.investedUsd)}, cash ${usd(s.cashUsd)} -> target invested ${usd(s.targetInvestedUsd)}, cash ${usd(s.targetCashUsd)}`,
    `- Estimated fees ${usd(s.estFeesUsd)} at ${s.engine.costBpsPerSide} bps per side${s.engine.costSensitivityOnly ? " (COST SENSITIVITY ONLY — below the 50 bps default)" : ""}`,
    "",
    "| Action | Pair | Reason | Current | Target | Trade (USD) | Est. fee | Ref. close | Est. qty | Rank | Score | Stop level | Held (h) |",
    "|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    ...s.picks.map((p) => `| ${p.action} | ${p.pair} | ${p.reason} | ${pct(p.currentWeight)} | ${pct(p.targetWeight)} | ${usd(p.tradeUsd)} | ${usd(p.estFeeUsd)} | ${p.referenceClose} | ${p.estQuantity} | ${p.rank ?? "-"} | ${p.score ?? "-"} | ${p.stopLevel === null ? "-" : p.stopLevel.toPrecision(8)} | ${p.heldBars ?? "-"} |`),
    "",
    s.picks.length ? "" : "_No holdings and no orders: all cash._",
    `> ${PAPER_HEADER}. Paper tracking of an exploratory hypothesis on public data; no broker, no API key, no live order.`,
    "",
  ];
  return lines.join("\n");
}
