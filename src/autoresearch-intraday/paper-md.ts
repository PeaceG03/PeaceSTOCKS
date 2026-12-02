/**
 * Daily trade picker + append-only paper ledger for a validated multi-day strategy (default: frozen seq 876), PAPER / SHADOW
 * MODE ONLY (docs/AUTORESEARCH_INTRADAY_DESIGN.md 8.11).
 *
 * Zero forked simulator: the plan and the ledger are read off the UNCHANGED production engine (`computeMdFeatures` +
 * `simulateMdWindow` with the pinned 15 bps / 3-bar delay / 50 bps config) through its passive observer hook. Signal, ranking,
 * hysteresis, min-hold, sizing (cap-fill), stops (completed-close trigger, delayed gap-through fill), costs and penalties are
 * therefore the production code paths, and a test pins the ledger to the engine bit-for-bit.
 *
 * Strictly causal: the engine only ever sees sessions <= the target date D (the columnar is cut before features are computed),
 * pinned by a future-perturbation test. The paper zone is strictly after the sealed holdout end (2026-11-20): no simulated
 * paper session is a dev or holdout session.
 *
 * Honesty: every pick sheet, summary and ledger row carries PAPER_STAMPS (paper only, not proven, not live-ready, sealed
 * holdout not cleared, delisted coverage missing, survivorship disclosed); any live / broker / proven flag is refused.
 * The pick sheet (tickers, prices, share counts) is a PRIVATE local report; only `paperAggregateSummary` (zero tickers or
 * prices) may be logged or committed.
 */
import { createHash } from "node:crypto";
import { stableJson } from "../append-only-log";
import { assertAutoresearchArtifactAggregateOnly } from "../autoresearch/ledger";
import { cell, type IntradayColumnar } from "./columnar";
import { HOLDOUT_END, MAX_BARS, isRealDate } from "./constants";
import { computeMdFeatures } from "./md-features";
import { assertFrozenHoldoutSpec, assertHoldoutStructureAggregate, FROZEN_HOLDOUT_STRATEGY_HASH, HOLDOUT_EMBARGO_BARS, HOLDOUT_EVAL_CONFIG } from "./md-holdout";
import { mdTargets, simulateMdWindow, type MdDecisionSnapshot, type MdSessionEndSnapshot, type MdWindowTrace } from "./md-simulator";
import { canonicalizeMdSpec, hashMdSpec, validateMdSpec, type MdStrategySpec } from "./md-spec";
import { US_EQUITY_MARKET_CALENDAR } from "../us-calendar";

export const PAPER_REFUSED = "INTRADAY_PAPER_REFUSED";
export const PAPER_PICK_KIND = "autoresearch-intraday-paper-pick-sheet";
export const PAPER_SUMMARY_KIND = "autoresearch-intraday-paper-summary";
export const PAPER_LEDGER_KIND = "autoresearch-intraday-paper-ledger-row";
export const PAPER_LEDGER_VERSION = 1;
export const PAPER_DEFAULT_CAPITAL = 100_000;
export const PAPER_GENESIS_HASH = "0".repeat(64);
/** First calendar day of the paper zone: strictly after the sealed holdout end. */
export const PAPER_ZONE_FROM = "2026-11-21";

/** Honesty stamps carried by every paper artifact. Exact values; anything else is refused. */
export const PAPER_STAMPS = Object.freeze({
  mode: "PAPER_SHADOW_ONLY",
  paperOnly: true,
  proven: false,
  liveReady: false,
  sealedHoldoutCleared: false,
  delistedCoverage: "MISSING",
  survivorshipDisclosure: true,
} as const);
export type PaperStamps = typeof PAPER_STAMPS;

export const PAPER_NOTE =
  "PAPER / SHADOW MODE ONLY. Simulated fills on 10-minute bars with the pinned research engine (15 bps per side, 3-bar delay, 50 bps untraded-close penalty). " +
  "Not proven, not live-ready, sealed holdout not cleared, delisted names missing (survivorship bias). Never route these picks to a broker.";

const refuse = (why: string): never => {
  throw new Error(`${PAPER_REFUSED}:${why}`);
};

// ---------------------------------------------------------------------------------------------------------------
// Guardrails
// ---------------------------------------------------------------------------------------------------------------

export function assertPaperStamps(value: unknown, where = "artifact"): void {
  if (!value || typeof value !== "object") return refuse(`${where}:not-an-object`);
  const v = value as Record<string, unknown>;
  for (const [k, want] of Object.entries(PAPER_STAMPS)) if (v[k] !== want) refuse(`${where}:stamp-${k}`);
}

/** Keys that signal an attempt at live execution or a promotion; refused whenever present with any value other than false / absent. */
const LIVE_KEY = /(^|_|-)?(live|broker|brokerage|execute|execution(?!DelayBars)|realMoney|real_money|sendOrders?|placeOrders?|orderRouting|account|promote|promoted|proven|liveReady|sealedHoldoutCleared|unseal)/iu;

/**
 * Fail closed on any option / flag / config that asks for live execution or a proven / live-ready / holdout-cleared status.
 * `mode` must be absent or exactly PAPER_SHADOW_ONLY; `paperOnly` absent or true; the honesty keys absent or exactly their stamp.
 */
export function assertPaperOnlyOptions(options: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(options)) {
    if (k === "mode") {
      if (v !== undefined && v !== PAPER_STAMPS.mode) refuse(`mode:${String(v).slice(0, 40)}`);
      continue;
    }
    if (k === "paperOnly") {
      if (v !== undefined && v !== true) refuse("paperOnly-must-be-true");
      continue;
    }
    if (k in PAPER_STAMPS) {
      if (v !== undefined && v !== (PAPER_STAMPS as Record<string, unknown>)[k]) refuse(`stamp-override:${k}`);
      continue;
    }
    if (LIVE_KEY.test(k) && v !== undefined && v !== false) refuse(`live-or-promotion-flag:${k}`);
    if (typeof v === "string" && /\b(LIVE|PROVEN)\b/u.test(v)) refuse(`live-or-promotion-value:${k}`);
  }
}

/** Paper-zone date guard: a real date strictly after the sealed holdout end (2026-11-20). */
export function assertPaperDate(date: string, role: string): string {
  if (!isRealDate(date)) return refuse(`${role}:invalid-date`);
  if (!(date > HOLDOUT_END)) return refuse(`${role}:${date}<=holdout-end-${HOLDOUT_END}`);
  return date;
}

/**
 * The strategy: the frozen seq 876 spec by default (pinned hash), or any MdSpec JSON that validates AND hashes to the caller's
 * expected hash. A custom spec without an expected hash, an invalid spec, or a hash mismatch fails closed.
 */
export function resolvePaperSpec(input: { spec?: unknown; expectedStrategyHash?: string } = {}): { spec: MdStrategySpec; strategyHash: string; frozenSeq876: boolean } {
  if (input.spec === undefined) {
    const spec = assertFrozenHoldoutSpec();
    if (input.expectedStrategyHash !== undefined && input.expectedStrategyHash !== FROZEN_HOLDOUT_STRATEGY_HASH) refuse("strategy-hash-mismatch");
    return { spec, strategyHash: FROZEN_HOLDOUT_STRATEGY_HASH, frozenSeq876: true };
  }
  if (typeof input.expectedStrategyHash !== "string" || !/^[0-9a-f]{64}$/u.test(input.expectedStrategyHash)) return refuse("custom-spec-needs-expected-hash");
  let spec: MdStrategySpec;
  try {
    spec = canonicalizeMdSpec(validateMdSpec(JSON.parse(JSON.stringify(input.spec))));
  } catch (e) {
    return refuse(`invalid-spec:${(e as Error).message.slice(0, 160)}`);
  }
  const strategyHash = hashMdSpec(spec);
  if (strategyHash !== input.expectedStrategyHash) refuse("strategy-hash-mismatch");
  return { spec, strategyHash, frozenSeq876: strategyHash === FROZEN_HOLDOUT_STRATEGY_HASH };
}

// ---------------------------------------------------------------------------------------------------------------
// Dataset and causal cut
// ---------------------------------------------------------------------------------------------------------------

/**
 * Paper-zone market data: real session dates, the engine columnar (dev layout, surrogate labels — the engine never reads dates),
 * the per-session slot -> securityId map (`universes[s].ids[k]`) and securityId -> current ticker from the security master.
 */
export interface PaperDataset {
  dates: readonly string[];
  engine: IntradayColumnar;
  slotIds: ReadonlyArray<readonly string[]>;
  symbols: ReadonlyMap<string, string>;
}

export function assertPaperDataset(d: PaperDataset): void {
  const S = d.engine.sessionCount;
  if (!(Array.isArray(d.dates) && d.dates.length === S && S > 0)) refuse("dataset:dates-length");
  d.dates.forEach((date, s) => {
    assertPaperDate(date, "dataset-session");
    if (!isTradingSession(date)) refuse(`dataset:not-a-trading-session:${date}`);
    if (s > 0 && !(date > d.dates[s - 1]!)) refuse("dataset:dates-not-increasing");
    if (s > 0 && date !== nextTradingSession(d.dates[s - 1]!)) refuse(`dataset:session-gap-before:${date}`);
  });
  if (d.slotIds.length !== S) refuse("dataset:slot-map-length");
  for (const ids of d.slotIds) if (ids.length > d.engine.slots) refuse("dataset:slot-map-width");
}

/** Copy of the first `S` sessions only: later sessions are physically absent from what the engine sees (zero lookahead). */
export function truncateColumnar(data: IntradayColumnar, S: number): IntradayColumnar {
  if (!(Number.isInteger(S) && S >= 1 && S <= data.sessionCount)) return refuse("truncate:range");
  const N = data.slots;
  const cells = S * MAX_BARS * N;
  const ss = S * N;
  const { coverage: _coverage, ...meta } = data;
  return {
    ...meta,
    sessionCount: S,
    dates: data.dates.slice(0, S),
    barCount: data.barCount.slice(0, S),
    slotFilled: data.slotFilled.slice(0, ss),
    open: data.open.slice(0, cells),
    high: data.high.slice(0, cells),
    low: data.low.slice(0, cells),
    close: data.close.slice(0, cells),
    vwap: data.vwap.slice(0, cells),
    volume: data.volume.slice(0, cells),
    valid: data.valid.slice(0, cells),
    volZ: data.volZ.slice(0, cells),
    spySession: data.spySession.slice(0, S),
    prevSlot: data.prevSlot.slice(0, ss),
    prevPriceFactor: data.prevPriceFactor.slice(0, ss),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Picker
// ---------------------------------------------------------------------------------------------------------------

/**
 * BUY: new name. SELL: dropped name. STOP_EXIT: stop scheduled on a completed close, not yet filled. REBALANCE: held name whose
 * paper share count changes (resize). HOLD: held name with an unchanged share count.
 */
export type PaperAction = "BUY" | "SELL" | "REBALANCE" | "HOLD" | "STOP_EXIT";
export const PAPER_ACTIONS: readonly PaperAction[] = ["BUY", "REBALANCE", "SELL", "STOP_EXIT", "HOLD"];

const dayAfter = (d: string): string => new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
/** The next NYSE trading session strictly after `date` (us-calendar rules: weekends, holidays). */
export function nextTradingSession(date: string): string {
  if (!isRealDate(date)) return refuse("calendar:invalid-date");
  let d = dayAfter(date);
  for (let i = 0; i < 15 && US_EQUITY_MARKET_CALENDAR.getSession(d).kind === "CLOSED"; i += 1) d = dayAfter(d);
  return d;
}
export const isTradingSession = (date: string): boolean => isRealDate(date) && US_EQUITY_MARKET_CALENDAR.getSession(date).kind !== "CLOSED";

export interface PaperPick {
  action: PaperAction;
  ticker: string;
  securityId: string;
  currentWeight: number;
  targetWeight: number;
  currentNotional: number;
  targetNotional: number;
  /** Paper share counts at the decision-bar close (whole shares, floor; the engine itself trades fractional value). */
  currentShares: number;
  targetShares: number;
  tradeShares: number;
  referencePrice: number;
  /** Composite cross-sectional z-score from the production `mdTargets` (null = not eligible this bar). */
  signalScore: number | null;
  signalRank: number | null;
  stopPrice: number | null;
  stopPct: number | null;
  executionDelayBars: number;
  fillBar: number;
  expectedCostBps: number;
}

export interface PaperRules {
  entry: string;
  exit: string;
  sizing: string;
  costs: string;
}

export interface PaperPickSheet extends PaperStamps {
  kind: typeof PAPER_PICK_KIND;
  version: typeof PAPER_LEDGER_VERSION;
  date: string;
  inceptionDate: string;
  strategyHash: string;
  frozenSeq876: boolean;
  capital: number;
  equityAtDecision: number;
  cashWeightAtDecision: number;
  decisionBar: number;
  rebalanceDay: boolean;
  rebalanceApplied: boolean;
  riskOff: boolean;
  engine: { costBpsPerSide: number; executionDelayBars: number; untradedClosePenaltyBps: number };
  rules: PaperRules;
  picks: PaperPick[];
  note: string;
}

export interface PaperAggregateSummary extends PaperStamps {
  kind: typeof PAPER_SUMMARY_KIND;
  version: typeof PAPER_LEDGER_VERSION;
  date: string;
  strategyHash: string;
  frozenSeq876: boolean;
  rebalanceDay: boolean;
  rebalanceApplied: boolean;
  riskOff: boolean;
  actionCounts: { buy: number; sell: number; rebalance: number; hold: number; stopExit: number };
  nameCountAfter: number;
  grossTargetWeight: number;
  cashTargetWeight: number;
  expectedTurnover: number;
  expectedCostFraction: number;
  equityMultiple: number;
  ledgerSessions: number;
  note: string;
}

export interface PaperLedgerRowCore extends PaperStamps {
  kind: typeof PAPER_LEDGER_KIND;
  version: typeof PAPER_LEDGER_VERSION;
  date: string;
  strategyHash: string;
  inceptionDate: string;
  capital: number;
  equity: number;
  cash: number;
  investedWeight: number;
  openPositionCount: number;
  grossReturn: number;
  netReturn: number;
  ewReturn: number;
  excessReturn: number;
  cumulativeReturn: number;
  cumulativeEwReturn: number;
  cumulativeExcessReturn: number;
  maxDrawdown: number;
  turnover: number;
  costFraction: number;
  costDollars: number;
  entries: number;
  exits: number;
  stopExits: number;
  untradedCloseExits: number;
  universeDropExits: number;
  untradedCloseRate: number;
}

export interface PaperLedgerRow extends PaperLedgerRowCore {
  seq: number;
  prevHash: string;
  rowHash: string;
}

export interface PaperRun {
  sheet: PaperPickSheet;
  summary: PaperAggregateSummary;
  /** Completed sessions [inception, D) — final, never revised by later data (pinned by a prefix-stability test). */
  ledgerRows: PaperLedgerRowCore[];
  trace: MdWindowTrace;
}

export interface PaperPickerInput {
  dataset: PaperDataset;
  date: string;
  inceptionDate: string;
  capital?: number;
  spec?: unknown;
  expectedStrategyHash?: string;
  options?: Record<string, unknown>;
}

function rules(spec: MdStrategySpec, cfg: typeof HOLDOUT_EVAL_CONFIG): PaperRules {
  const terms = spec.signal.terms.map((t) => `${t.direction > 0 ? "+" : "-"}${t.weight}*z(${t.feature})`).join(" ");
  const sc = spec.schedule;
  const ex = spec.exits;
  const stop = ex.stopMode === "none" ? "no price stop" : `${ex.stopMode} ${(ex.stopPct! * 100).toFixed(1)}% stop on completed 10-minute closes, filled ${cfg.executionDelayBars} bars later at the open (gap-through)`;
  const regime = spec.regime.enabled ? `; risk-off to cash when ${spec.regime.feature} < ${spec.regime.threshold}${spec.regime.breadthMin === null ? "" : ` or breadth < ${spec.regime.breadthMin}`}` : "";
  return {
    entry: `Rank eligible names by ${terms}${spec.signal.requirePositiveSignal ? " (score > 0 only)" : ""} at bar ${sc.decisionBar} every ${sc.rebalanceEverySessions} sessions; hold the top ${spec.selection.topK} (held names stay inside rank ${spec.selection.topK + spec.selection.rankHysteresis}); orders fill at bar ${sc.decisionBar + cfg.executionDelayBars} (${cfg.executionDelayBars}-bar delay)${regime}.`,
    exit: `${stop}; dropped from the target at a rebalance; min hold ${sc.minHoldSessions} sessions; a name leaving the universe exits at its last mark minus cost and ${cfg.untradedClosePenaltyBps} bps; rebalance skipped when the L1 change < ${sc.minRebalanceDelta}.`,
    sizing: `${spec.weighting.mode} weight, capped at ${spec.weighting.maxSingleWeight} per name (cap-fill, leftover in cash).`,
    costs: `${cfg.costBpsPerSide} bps per side on traded value; ${cfg.untradedClosePenaltyBps} bps extra on untraded / universe-drop exits.`,
  };
}

const round = (x: number, d = 1e-9): number => Math.round(x / d) * d;

/**
 * The daily plan for session D plus the completed-session ledger rows [inception, D). Runs the production engine on sessions
 * [0, D] only, window [inception, D], and reads D's decision-bar state from the observer.
 */
export function runPaperPicker(input: PaperPickerInput): PaperRun {
  assertPaperOnlyOptions(input.options ?? {});
  const capital = input.capital ?? PAPER_DEFAULT_CAPITAL;
  if (!(typeof capital === "number" && Number.isFinite(capital) && capital > 0 && capital <= 1e9)) refuse("capital");
  const { spec, strategyHash, frozenSeq876 } = resolvePaperSpec({ ...(input.spec === undefined ? {} : { spec: input.spec }), ...(input.expectedStrategyHash === undefined ? {} : { expectedStrategyHash: input.expectedStrategyHash }) });
  const cfg = HOLDOUT_EVAL_CONFIG;
  const ds = input.dataset;
  assertPaperDataset(ds);
  assertPaperDate(input.date, "target-date");
  assertPaperDate(input.inceptionDate, "inception-date");
  const sD = ds.dates.indexOf(input.date);
  if (sD < 0) return refuse("target-date-not-a-cached-session");
  const s0 = ds.dates.indexOf(input.inceptionDate);
  if (s0 < 0) return refuse("inception-not-a-cached-session");
  if (s0 > sD) return refuse("inception-after-target");
  let warm = 0;
  for (let s = 0; s < s0; s += 1) warm += ds.engine.barCount[s]!;
  if (warm < HOLDOUT_EMBARGO_BARS) return refuse(`insufficient-warmup:${warm}<${HOLDOUT_EMBARGO_BARS}-bars`);

  const view = truncateColumnar(ds.engine, sD + 1); // sessions > D never reach the engine
  const f = computeMdFeatures(view);
  let snap: MdDecisionSnapshot | undefined;
  const ends = new Map<number, MdSessionEndSnapshot>();
  const trace = simulateMdWindow(view, f, spec, cfg, s0, sD, {
    decisionBar: (x) => {
      if (x.s === sD) snap = x;
    },
    sessionEnd: (x) => {
      if (x.s < sD) ends.set(x.s, x);
    },
  });
  if (!snap) return refuse("no-decision-bar-on-target-date");
  const N = view.slots;
  const b = spec.schedule.decisionBar;
  const V = snap.cash + snap.holdings.reduce((a, v) => a + v, 0);
  const equity = capital * V;
  // Scores: the exact production targets on a rebalance day; otherwise the same production ranking, informational only.
  const blocked = (k: number): boolean => snap!.stopPending.has(k) || snap!.stoppedSession[k] === sD; // the simulator's own rule
  const scored = snap.target ?? mdTargets(view, f, spec, sD, b, { weight: snap.weightsBefore, entrySession: snap.entrySession, blocked });
  const scores = scored.scores ?? new Map<number, number>();
  const rankList = [...scores.keys()].sort((a, c) => scores.get(c)! - scores.get(a)! || a - c);
  const rankOf = new Map(rankList.map((k, r) => [k, r + 1] as const));
  const ex = spec.exits;
  const picks: PaperPick[] = [];
  for (let k = 0; k < N; k += 1) {
    const wB = snap.weightsBefore[k]!;
    const stop = snap.stopPending.has(k);
    const pendingW = snap.pending.get(k)?.w;
    const tW = stop ? 0 : pendingW !== undefined ? pendingW : wB;
    if (!(wB > 0) && !(tW > 0) && !stop) continue;
    const securityId = ds.slotIds[sD]![k];
    if (!securityId) return refuse("slot-without-security");
    const ticker = ds.symbols.get(securityId);
    if (!ticker) return refuse("unresolved-symbol");
    // Reference price: the decision-bar close when that bar traded, else the engine's last mark of the held name.
    const i = cell(N, sD, b, k);
    const barClose = view.valid[i] ? view.close[i]! : Number.NaN;
    const price = Number.isFinite(barClose) && barClose > 0 ? barClose : snap.mark[k]!;
    if (!(Number.isFinite(price) && price > 0)) return refuse("no-reference-price");
    const currentNotional = capital * snap.holdings[k]!;
    const targetNotional = tW * equity;
    const currentShares = Math.floor(currentNotional / price + 1e-9);
    const targetShares = Math.floor(targetNotional / price + 1e-9);
    const action: PaperAction =
      stop && wB > 0 ? "STOP_EXIT" : tW > 0 && !(wB > 0) ? "BUY" : !(tW > 0) && wB > 0 ? "SELL" : targetShares !== currentShares ? "REBALANCE" : "HOLD";
    const trades = stop || (pendingW !== undefined && Math.abs(tW - wB) > 1e-12);
    let stopPrice: number | null = null;
    if (ex.stopMode !== "none" && tW > 0) {
      const anchor = wB > 0 ? (ex.stopMode === "trailing" ? snap.peak[k]! : snap.entry[k]!) : price;
      stopPrice = Number.isFinite(anchor) ? round(anchor * (1 - ex.stopPct!), 1e-6) : null;
    }
    picks.push({
      action,
      ticker,
      securityId,
      currentWeight: round(wB),
      targetWeight: round(tW),
      currentNotional: round(currentNotional, 0.01),
      targetNotional: round(targetNotional, 0.01),
      currentShares,
      targetShares,
      tradeShares: targetShares - currentShares,
      referencePrice: round(price, 1e-6),
      signalScore: scores.has(k) ? round(scores.get(k)!, 1e-9) : null,
      signalRank: rankOf.get(k) ?? null,
      stopPrice,
      stopPct: ex.stopMode === "none" ? null : ex.stopPct,
      executionDelayBars: cfg.executionDelayBars,
      fillBar: b + cfg.executionDelayBars,
      expectedCostBps: trades ? cfg.costBpsPerSide : 0,
    });
  }
  const order: Record<PaperAction, number> = { STOP_EXIT: 0, SELL: 1, BUY: 2, REBALANCE: 3, HOLD: 4 };
  picks.sort((a, c) => order[a.action] - order[c.action] || c.targetWeight - a.targetWeight || (a.securityId < c.securityId ? -1 : 1));
  const sheet: PaperPickSheet = {
    kind: PAPER_PICK_KIND,
    version: PAPER_LEDGER_VERSION,
    ...PAPER_STAMPS,
    date: input.date,
    inceptionDate: input.inceptionDate,
    strategyHash,
    frozenSeq876,
    capital,
    equityAtDecision: round(equity, 0.01),
    cashWeightAtDecision: round(V > 0 ? snap.cash / V : 0),
    decisionBar: b,
    rebalanceDay: snap.rebalanceDay,
    rebalanceApplied: snap.applied,
    riskOff: snap.target?.riskOff ?? false,
    engine: { costBpsPerSide: cfg.costBpsPerSide, executionDelayBars: cfg.executionDelayBars, untradedClosePenaltyBps: cfg.untradedClosePenaltyBps },
    rules: rules(spec, cfg),
    picks,
    note: PAPER_NOTE,
  };
  const ledgerRows = ledgerRowsFromTrace({ trace, ends, dates: ds.dates, s0, sD, capital, strategyHash, inceptionDate: input.inceptionDate });
  const summary = paperAggregateSummary(sheet, ledgerRows);
  return { sheet, summary, ledgerRows, trace };
}

function ledgerRowsFromTrace(o: { trace: MdWindowTrace; ends: Map<number, MdSessionEndSnapshot>; dates: readonly string[]; s0: number; sD: number; capital: number; strategyHash: string; inceptionDate: string }): PaperLedgerRowCore[] {
  const rows: PaperLedgerRowCore[] = [];
  let eq = 1;
  let ew = 1;
  let peak = 1;
  let mdd = 0;
  for (let s = o.s0; s < o.sD; s += 1) {
    const r = o.trace.sessions[s - o.s0]!;
    const end = o.ends.get(s);
    if (!end) return refuse("missing-session-end");
    const before = eq;
    eq *= 1 + r.net;
    ew *= 1 + r.ew;
    peak = Math.max(peak, eq);
    mdd = Math.max(mdd, 1 - eq / peak);
    const invested = end.holdings.reduce((a, v) => a + v, 0);
    let open = 0;
    for (const v of end.holdings) if (v > 0) open += 1;
    const exits = r.exits;
    rows.push({
      kind: PAPER_LEDGER_KIND,
      version: PAPER_LEDGER_VERSION,
      ...PAPER_STAMPS,
      date: o.dates[s]!,
      strategyHash: o.strategyHash,
      inceptionDate: o.inceptionDate,
      capital: o.capital,
      equity: o.capital * eq,
      cash: o.capital * end.cash,
      investedWeight: end.value > 0 ? invested / end.value : 0,
      openPositionCount: open,
      grossReturn: r.gross,
      netReturn: r.net,
      ewReturn: r.ew,
      excessReturn: r.net - r.ew,
      cumulativeReturn: eq - 1,
      cumulativeEwReturn: ew - 1,
      cumulativeExcessReturn: eq - ew,
      maxDrawdown: mdd,
      turnover: r.turnover,
      costFraction: r.cost,
      costDollars: o.capital * before * r.cost,
      entries: r.entries,
      exits,
      stopExits: r.stopExits,
      untradedCloseExits: r.untradedCloseExits,
      universeDropExits: r.universeDropExits,
      untradedCloseRate: exits > 0 ? r.untradedCloseExits / exits : 0,
    });
  }
  return rows;
}

export function paperAggregateSummary(sheet: PaperPickSheet, ledgerRows: readonly PaperLedgerRowCore[]): PaperAggregateSummary {
  assertPaperStamps(sheet, "pick-sheet");
  const c = { buy: 0, sell: 0, rebalance: 0, hold: 0, stopExit: 0 };
  let gross = 0;
  let turnover = 0;
  let after = 0;
  for (const p of sheet.picks) {
    if (p.action === "BUY") c.buy += 1;
    else if (p.action === "SELL") c.sell += 1;
    else if (p.action === "HOLD") c.hold += 1;
    else if (p.action === "REBALANCE") c.rebalance += 1;
    else c.stopExit += 1;
    gross += p.targetWeight;
    if (p.targetWeight > 0) after += 1;
    turnover += Math.abs(p.targetWeight - p.currentWeight);
  }
  const last = ledgerRows[ledgerRows.length - 1];
  const summary: PaperAggregateSummary = {
    kind: PAPER_SUMMARY_KIND,
    version: PAPER_LEDGER_VERSION,
    ...PAPER_STAMPS,
    date: sheet.date,
    strategyHash: sheet.strategyHash,
    frozenSeq876: sheet.frozenSeq876,
    rebalanceDay: sheet.rebalanceDay,
    rebalanceApplied: sheet.rebalanceApplied,
    riskOff: sheet.riskOff,
    actionCounts: c,
    nameCountAfter: after,
    grossTargetWeight: round(gross, 1e-6),
    cashTargetWeight: round(Math.max(0, 1 - gross), 1e-6),
    expectedTurnover: round(turnover, 1e-6),
    expectedCostFraction: round((turnover * sheet.engine.costBpsPerSide) / 1e4, 1e-9),
    equityMultiple: last ? round(last.equity / last.capital, 1e-9) : 1,
    ledgerSessions: ledgerRows.length,
    note: PAPER_NOTE,
  };
  assertPaperAggregateOnly(summary);
  return summary;
}

/** The summary / ledger row may be logged or committed: aggregate only (shared + holdout structure checks), stamped, no ticker or security id. */
export function assertPaperAggregateOnly(value: unknown, symbols?: Iterable<string>): void {
  assertPaperStamps(value, "aggregate");
  assertAutoresearchArtifactAggregateOnly(value);
  assertHoldoutStructureAggregate(value);
  const text = JSON.stringify(value);
  if (/"(ticker|securityId|referencePrice|stopPrice|picks)"/u.test(text)) refuse("aggregate:per-name-key");
  if (symbols) for (const s of symbols) if (s && new RegExp(`\\b${s.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\b`, "u").test(text)) refuse("aggregate:contains-a-ticker-or-id");
}

// ---------------------------------------------------------------------------------------------------------------
// Append-only, hash-chained ledger (JSONL)
// ---------------------------------------------------------------------------------------------------------------

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
const rowHashOf = (row: Omit<PaperLedgerRow, "rowHash">): string => sha256(stableJson(row));

export function verifyPaperLedgerText(text: string): { rows: PaperLedgerRow[]; problems: string[] } {
  const problems: string[] = [];
  if (text.length && !text.endsWith("\n")) problems.push("ledger:partial-last-line");
  const rows: PaperLedgerRow[] = [];
  let prev = PAPER_GENESIS_HASH;
  let lastDate = "";
  let head: { strategyHash: string; inceptionDate: string; capital: number } | undefined;
  for (const [i, raw] of text.split("\n").filter((l) => l.length > 0).entries()) {
    let row: PaperLedgerRow;
    try {
      row = JSON.parse(raw) as PaperLedgerRow;
    } catch {
      problems.push(`ledger:line-${i}:not-json`);
      break;
    }
    try {
      assertPaperStamps(row, `ledger:line-${i}`);
    } catch (e) {
      problems.push((e as Error).message);
    }
    if (row.kind !== PAPER_LEDGER_KIND || row.version !== PAPER_LEDGER_VERSION) problems.push(`ledger:line-${i}:kind`);
    if (row.seq !== i) problems.push(`ledger:line-${i}:seq`);
    if (row.prevHash !== prev) problems.push(`ledger:line-${i}:broken-chain`);
    const { rowHash, ...rest } = row;
    if (rowHash !== rowHashOf(rest)) problems.push(`ledger:line-${i}:tampered`);
    if (typeof row.date !== "string" || !isRealDate(row.date) || !(row.date > HOLDOUT_END)) problems.push(`ledger:line-${i}:date`);
    else if (!(row.date > lastDate)) problems.push(`ledger:line-${i}:${row.date === lastDate ? "duplicate-session" : "backdated"}`);
    else if (i === 0 && row.date !== row.inceptionDate) problems.push(`ledger:line-0:first-row-not-inception`);
    else if (i > 0 && row.date !== nextTradingSession(lastDate)) problems.push(`ledger:line-${i}:session-gap:${lastDate}->${row.date}`);
    if (!head) head = { strategyHash: row.strategyHash, inceptionDate: row.inceptionDate, capital: row.capital };
    else if (row.strategyHash !== head.strategyHash || row.inceptionDate !== head.inceptionDate || row.capital !== head.capital) problems.push(`ledger:line-${i}:strategy-or-inception-changed`);
    prev = typeof rowHash === "string" ? rowHash : prev;
    lastDate = typeof row.date === "string" ? row.date : lastDate;
    rows.push(row);
  }
  return { rows, problems };
}

/**
 * Appends the rows newer than the ledger's last session. Fails closed when the existing ledger does not verify, when a
 * recomputed row of an already-recorded session differs from the stored one (revision / tamper), when a new row is
 * backdated or duplicated, or when the strategy / inception / capital changed. Returns the new full text and the count appended.
 */
export function appendPaperLedger(existing: string, recomputed: readonly PaperLedgerRowCore[]): { text: string; appended: number; rows: PaperLedgerRow[] } {
  const { rows, problems } = verifyPaperLedgerText(existing);
  if (problems.length) return refuse(`ledger-invalid:${problems.slice(0, 3).join(",")}`);
  const byDate = new Map(rows.map((r) => [r.date, r] as const));
  let text = existing;
  let prev = rows.length ? rows[rows.length - 1]!.rowHash : PAPER_GENESIS_HASH;
  let lastDate = rows.length ? rows[rows.length - 1]!.date : "";
  let seq = rows.length;
  let appended = 0;
  const out = [...rows];
  for (const core of recomputed) {
    assertPaperStamps(core, "ledger-row");
    assertPaperAggregateOnly(core);
    const stored = byDate.get(core.date);
    if (stored) {
      const { seq: _s, prevHash: _p, rowHash: _h, ...storedCore } = stored;
      if (stableJson(storedCore) !== stableJson(core)) refuse(`ledger-row-revised:${core.date}`);
      continue;
    }
    if (!(core.date > lastDate)) refuse(`ledger-row-backdated:${core.date}`);
    // Session contiguity: the first row is the inception session; every later row is the NEXT trading session (no silent gaps).
    if (!lastDate && core.date !== core.inceptionDate) refuse(`ledger-first-row-not-inception:${core.date}`);
    if (lastDate && core.date !== nextTradingSession(lastDate)) refuse(`ledger-session-gap:${lastDate}->${core.date}`);
    if (rows.length && (core.strategyHash !== rows[0]!.strategyHash || core.inceptionDate !== rows[0]!.inceptionDate || core.capital !== rows[0]!.capital)) refuse("ledger-strategy-or-inception-changed");
    const base = { ...core, seq, prevHash: prev };
    const row: PaperLedgerRow = { ...base, rowHash: rowHashOf(base) };
    text += `${JSON.stringify(row)}\n`;
    out.push(row);
    prev = row.rowHash;
    lastDate = row.date;
    seq += 1;
    appended += 1;
  }
  const check = verifyPaperLedgerText(text);
  if (check.problems.length) refuse(`ledger-append-invalid:${check.problems[0]}`);
  return { text, appended, rows: out };
}

// ---------------------------------------------------------------------------------------------------------------
// Private report rendering (local only)
// ---------------------------------------------------------------------------------------------------------------

const pct = (x: number): string => `${(x * 100).toFixed(2)}%`;
const usd = (x: number): string => `$${x.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const mdCell = (v: string): string => v.replace(/[|\\`*_<>[\]]/gu, (c) => `\\${c}`);
const signed = (n: number): string => (n > 0 ? `+${n}` : String(n));

/**
 * PRIVATE Markdown pick sheet (tickers, prices): written only to the private `--out-dir` outside the repo (0600), never to git,
 * CI logs or artifacts. Header, assumptions, one action table (BUY / REBALANCE / SELL / STOP_EXIT / HOLD) and the ledger summary.
 */
export function formatPaperPickSheetMarkdown(sheet: PaperPickSheet, ledger: readonly PaperLedgerRowCore[]): string {
  assertPaperStamps(sheet, "pick-sheet");
  const last = ledger[ledger.length - 1];
  const count = (a: PaperAction): number => sheet.picks.filter((p) => p.action === a).length;
  const rank: Record<PaperAction, number> = { BUY: 0, REBALANCE: 1, SELL: 2, STOP_EXIT: 3, HOLD: 4 };
  const picks = [...sheet.picks].sort((a, c) => rank[a.action] - rank[c.action] || c.targetWeight - a.targetWeight || (a.ticker < c.ticker ? -1 : 1));
  const stopOuts = ledger.reduce((n, r) => n + r.stopExits, 0);
  const costs = ledger.reduce((n, r) => n + r.costDollars, 0);
  const lines = [
    `# PAPER / SHADOW ONLY — NOT PROVEN — pick sheet for ${sheet.date}`,
    "",
    `> **Do not trade these with real money.** ${sheet.note}`,
    "",
    "| | |",
    "|---|---|",
    `| Session | ${sheet.date} (decision bar ${sheet.decisionBar}, fills at bar ${sheet.decisionBar + sheet.engine.executionDelayBars}) |`,
    `| Strategy hash | \`${sheet.strategyHash}\`${sheet.frozenSeq876 ? " (frozen seq 876)" : ""} |`,
    `| Paper capital | ${usd(sheet.capital)} (inception ${sheet.inceptionDate}) |`,
    `| Paper equity at decision | ${usd(sheet.equityAtDecision)} (cash ${pct(sheet.cashWeightAtDecision)}) |`,
    `| Rebalance day | ${sheet.rebalanceDay ? (sheet.rebalanceApplied ? "yes (applied)" : "yes (skipped: below the min L1 change)") : "no (holds, stops only)"}${sheet.riskOff ? " — RISK-OFF" : ""} |`,
    `| Actions | BUY ${count("BUY")} · REBALANCE ${count("REBALANCE")} · SELL ${count("SELL")} · STOP_EXIT ${count("STOP_EXIT")} · HOLD ${count("HOLD")} |`,
    `| Stamps | mode ${sheet.mode}; paperOnly ${sheet.paperOnly}; proven ${sheet.proven}; liveReady ${sheet.liveReady}; sealedHoldoutCleared ${sheet.sealedHoldoutCleared}; delistedCoverage ${sheet.delistedCoverage}; survivorshipDisclosure ${sheet.survivorshipDisclosure} |`,
    "",
    "## Assumptions",
    `- Execution delay: ${sheet.engine.executionDelayBars} ten-minute bars after the decision bar; costs ${sheet.engine.costBpsPerSide} bps per side; untraded-close / universe-drop penalty ${sheet.engine.untradedClosePenaltyBps} bps.`,
    "- Shares are whole shares at the decision-bar close (the research engine itself trades fractional value).",
    `- Entry: ${sheet.rules.entry}`,
    `- Exit: ${sheet.rules.exit}`,
    `- Sizing: ${sheet.rules.sizing}`,
    "",
    "## Actions",
    "| Action | Ticker | Weight now → target | Shares now → target (trade) | Ref price | Stop price (pct) | Score (rank) | Cost bps |",
    "|---|---|---|---|---:|---|---|---:|",
    ...picks.map(
      (p) =>
        `| **${p.action}** | ${mdCell(p.ticker)} | ${pct(p.currentWeight)} → ${pct(p.targetWeight)} | ${p.currentShares} → ${p.targetShares} (${signed(p.tradeShares)}) | ${p.referencePrice.toFixed(2)} | ${p.stopPrice === null ? "—" : `${p.stopPrice.toFixed(2)} (${pct(p.stopPct!)})`} | ${p.signalScore === null ? "—" : `${p.signalScore.toFixed(3)} (#${p.signalRank})`} | ${p.expectedCostBps} |`,
    ),
    ...(picks.length ? [] : ["| — | (no positions) | | | | | | |"]),
    "",
    "## Paper ledger",
    ...(last
      ? [
          "| Sessions | Through | Equity | Cumulative | Equal-weight | Excess | Max drawdown | Stop-outs | Costs |",
          "|---:|---|---:|---:|---:|---:|---:|---:|---:|",
          `| ${ledger.length} | ${last.date} | ${usd(last.equity)} | ${pct(last.cumulativeReturn)} | ${pct(last.cumulativeEwReturn)} | ${pct(last.cumulativeExcessReturn)} | ${pct(last.maxDrawdown)} | ${stopOuts} | ${usd(costs)} |`,
        ]
      : ["No completed paper session yet (inception day)."]),
    "",
  ];
  return lines.join("\n");
}

/** Aggregate-only stdout lines (safe for CI logs): zero tickers, ids or prices. */
export function formatPaperSummaryLines(summary: PaperAggregateSummary): string[] {
  assertPaperAggregateOnly(summary);
  const c = summary.actionCounts;
  return [
    `paper-picker: ${summary.mode} paperOnly=${summary.paperOnly} proven=${summary.proven} liveReady=${summary.liveReady} sealedHoldoutCleared=${summary.sealedHoldoutCleared} delistedCoverage=${summary.delistedCoverage}`,
    `paper-picker: date=${summary.date} strategy=${summary.strategyHash.slice(0, 12)} rebalanceDay=${summary.rebalanceDay} applied=${summary.rebalanceApplied} riskOff=${summary.riskOff}`,
    `paper-picker: buy=${c.buy} rebalance=${c.rebalance} sell=${c.sell} hold=${c.hold} stopExit=${c.stopExit} namesAfter=${summary.nameCountAfter} gross=${summary.grossTargetWeight} turnover=${summary.expectedTurnover}`,
    `paper-picker: ledgerSessions=${summary.ledgerSessions} equityMultiple=${summary.equityMultiple}`,
  ];
}
