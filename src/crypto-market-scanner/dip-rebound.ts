/**
 * Short-term dip-rebound lane, PAPER / RESEARCH ONLY: strictly causal, bar-only, deterministic math (no AI, no future data) over COMPLETED daily
 * bars up to `asOfMs`. Finds liquid USD pairs near their 30-day low with enough room back to the prior range to clear the round-trip fee hurdle,
 * then splits them into `STABILIZING_CANDIDATE` (a basic bounce is visible) and `WATCHLIST_FALLING_KNIFE` (still making fresh lows: wait).
 * Nothing here is a trade instruction: every pick is `proven: false`, `liveReady: false`.
 */
import { DAY_MS, dollarVolume, lastDays, medianOf, refuse, type Bar, type ScannedPair } from "./discovery";

export const MIN_COST_BPS = 50;
export const MAX_COST_BPS = 500;
export const MAX_POS_IN_30D_RANGE = 0.25;
export const MAX_PCT_ABOVE_30D_LOW = 0.15;
export const MIN_REBOUND_ROOM_30D = 0.12;
export const MIN_REBOUND_ROOM_90D = 0.2;
export const MIN_NET_REBOUND_TO_MID = 0.03;
export const MIN_NET_REBOUND_TO_30D_HIGH = 0.08;
export const COLLAPSE_DRAWDOWN_90D = -0.8;
export const COLLAPSE_RET_7D = -0.35;

export type PickStatus = "STABILIZING_CANDIDATE" | "WATCHLIST_FALLING_KNIFE";
export type ScreenReason = "INSUFFICIENT_HISTORY" | "NOT_NEAR_30D_LOW" | "INSUFFICIENT_REBOUND_GAP" | "FEE_HURDLE_MID_RETRACE" | "FEE_HURDLE_30D_HIGH" | "THIN_DOLLAR_VOLUME" | "COLLAPSE_RUG_RISK";

export function assertCostBps(x: unknown): number {
  if (typeof x !== "number" || !Number.isFinite(x) || x < MIN_COST_BPS) return refuse(`cost-bps-below-${MIN_COST_BPS}`);
  if (x > MAX_COST_BPS) return refuse(`cost-bps-above-${MAX_COST_BPS}`);
  return x;
}

export interface DipMetrics {
  closeUsd: number;
  openUsd: number;
  low30d: number;
  high30d: number;
  high90d: number;
  barsAvailable30d: number;
  barsAvailable90d: number;
  posIn30dRange: number;
  pctAbove30dLow: number;
  reboundRoom30d: number;
  reboundRoom90d: number;
  drawdownFrom90dHigh: number;
  atr14Pct: number;
  ret1d: number;
  ret3d: number;
  ret7d: number;
  medianDollarVol30d: number;
  closePosInCandle: number;
  freshLowToday: boolean;
}

const sig = (x: number): number => (Number.isFinite(x) ? Number(x.toPrecision(10)) : x);
const r6 = (x: number): number => (Number.isFinite(x) ? Math.round(x * 1e6) / 1e6 : 0);

/** Causal metrics from completed bars only (throws if any bar is not completed at `asOfMs`). Returns undefined with too little history. */
export function computeMetrics(bars: readonly Bar[], asOfMs: number): DipMetrics | undefined {
  for (const b of bars) if (!(b.t + DAY_MS <= asOfMs)) return refuse("causality:in-progress-or-future-bar");
  const w30 = lastDays(bars, asOfMs, 30);
  const w90 = lastDays(bars, asOfMs, 90);
  if (w30.length < 25 || bars.length < 15) return undefined;
  const last = bars.at(-1)!;
  const close = last.c;
  const low30d = Math.min(...w30.map((b) => b.l));
  const high30d = Math.max(...w30.map((b) => b.h));
  const high90d = Math.max(...w90.map((b) => b.h));
  const prior29 = w30.slice(0, -1);
  const freshLowToday = prior29.length > 0 && last.l <= Math.min(...prior29.map((b) => b.l));
  const trs = bars.slice(-14).map((b, i, a) => {
    const prevClose = i === 0 ? bars[bars.length - 15]!.c : a[i - 1]!.c;
    return Math.max(b.h - b.l, Math.abs(b.h - prevClose), Math.abs(b.l - prevClose));
  });
  const atr14 = trs.reduce((s, x) => s + x, 0) / trs.length;
  const back = (n: number): number => (bars.length > n ? close / bars[bars.length - 1 - n]!.c - 1 : Number.NaN);
  const range = high30d - low30d;
  return {
    closeUsd: close,
    openUsd: last.o,
    low30d,
    high30d,
    high90d,
    barsAvailable30d: w30.length,
    barsAvailable90d: w90.length,
    posIn30dRange: range > 0 ? (close - low30d) / range : 0,
    pctAbove30dLow: (close - low30d) / low30d,
    reboundRoom30d: (high30d - close) / close,
    reboundRoom90d: (high90d - close) / close,
    drawdownFrom90dHigh: close / high90d - 1,
    atr14Pct: atr14 / close,
    ret1d: back(1),
    ret3d: back(3),
    ret7d: back(7),
    medianDollarVol30d: medianOf(w30.map(dollarVolume)),
    closePosInCandle: last.h > last.l ? (close - last.l) / (last.h - last.l) : 0.5,
    freshLowToday,
  };
}

export interface DipRebound {
  productId: string;
  status: PickStatus;
  closeUsd: number;
  volume24hUsd: number;
  medianDollarVol30d: number;
  low30d: number;
  high30d: number;
  high90d: number;
  barsAvailable90d: number;
  posIn30dRange: number;
  pctAbove30dLow: number;
  reboundRoom30d: number;
  reboundRoom90d: number;
  drawdownFrom90dHigh: number;
  atr14Pct: number;
  ret1d: number;
  ret3d: number;
  ret7d: number;
  entryZoneUsd: { low: number; high: number };
  targetZoneUsd: { midRetrace30d: number; priorHigh30d: number; priorHigh90d: number };
  invalidationStopUsd: number;
  riskToStopPct: number;
  rewardToMidNetPct: number;
  riskRewardToMidNet: number;
  costBpsPerSide: number;
  roundTripFeePct: number;
  netReboundRoomToMidPct: number;
  netReboundRoomTo30dHighPct: number;
  feeHurdleNote: string;
  guardrailNotes: string[];
  proven: false;
  liveReady: false;
}

export type Evaluation = { ok: true; pick: DipRebound } | { ok: false; reason: ScreenReason };

const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));

export function evaluateDipRebound(pair: ScannedPair, asOfMs: number, costBpsPerSide: number, minVolume24hUsd: number): Evaluation {
  const cost = assertCostBps(costBpsPerSide);
  const m = computeMetrics(pair.bars, asOfMs);
  if (!m) return { ok: false, reason: "INSUFFICIENT_HISTORY" };
  if (!(m.medianDollarVol30d >= 0.25 * minVolume24hUsd)) return { ok: false, reason: "THIN_DOLLAR_VOLUME" };
  // catastrophic collapse / rug risk: deep drawdown, crashing week, and still printing a fresh 30d low on the last bar
  if (m.drawdownFrom90dHigh <= COLLAPSE_DRAWDOWN_90D && m.ret7d <= COLLAPSE_RET_7D && m.freshLowToday) return { ok: false, reason: "COLLAPSE_RUG_RISK" };
  if (!(m.posIn30dRange <= MAX_POS_IN_30D_RANGE && m.pctAbove30dLow <= MAX_PCT_ABOVE_30D_LOW)) return { ok: false, reason: "NOT_NEAR_30D_LOW" };
  if (!(m.reboundRoom30d >= MIN_REBOUND_ROOM_30D || m.reboundRoom90d >= MIN_REBOUND_ROOM_90D)) return { ok: false, reason: "INSUFFICIENT_REBOUND_GAP" };
  const roundTrip = (2 * cost) / 10_000;
  const mid = m.low30d + 0.5 * (m.high30d - m.low30d);
  const netMid = (mid - m.closeUsd) / m.closeUsd - roundTrip;
  const net30 = m.reboundRoom30d - roundTrip;
  if (!(netMid >= MIN_NET_REBOUND_TO_MID)) return { ok: false, reason: "FEE_HURDLE_MID_RETRACE" };
  if (!(net30 >= MIN_NET_REBOUND_TO_30D_HIGH)) return { ok: false, reason: "FEE_HURDLE_30D_HIGH" };
  const freshLowRed = m.freshLowToday && m.closeUsd < m.openUsd;
  const bounce = m.ret1d > 0 || m.closeUsd > m.openUsd || m.closePosInCandle >= 0.6 || (m.ret3d > -0.05 && m.closeUsd > m.low30d);
  const status: PickStatus = !freshLowRed && bounce ? "STABILIZING_CANDIDATE" : "WATCHLIST_FALLING_KNIFE";
  const stopBuffer = clamp(0.5 * m.atr14Pct, 0.02, 0.08);
  const stop = m.low30d * (1 - stopBuffer);
  const risk = (m.closeUsd - stop) / m.closeUsd;
  const notes: string[] = [
    `liquidity: 24h volume about $${Math.round(pair.volume24hUsd).toLocaleString("en-US")}, 30d median daily dollar volume about $${Math.round(m.medianDollarVol30d).toLocaleString("en-US")} (floor ${(0.25 * minVolume24hUsd).toLocaleString("en-US")})`,
    status === "STABILIZING_CANDIDATE"
      ? "stabilization: the last completed daily bar shows a bounce (up close, close in the upper 40% of the range, or a mild 3d drawdown while holding above the 30d low); a bounce can fail"
      : "falling knife: the last completed daily bar is still a red fresh 30d low or shows no bounce; WAIT_FOR_STABILIZATION before it is even a candidate",
    `invalidation: a close below the 30d low minus ${(stopBuffer * 100).toFixed(1)}% (half the 14d ATR, clamped 2%..8%) voids the setup`,
    m.barsAvailable90d < 90 ? `history: only ${m.barsAvailable90d} completed bars inside the 90d window, so the 90d high is understated` : "history: full 90d window available",
    "survivorship: only pairs listed today are scanned; delisted coverage is MISSING",
  ];
  return {
    ok: true,
    pick: {
      productId: pair.productId,
      status,
      closeUsd: sig(m.closeUsd),
      volume24hUsd: Math.round(pair.volume24hUsd),
      medianDollarVol30d: Math.round(m.medianDollarVol30d),
      low30d: sig(m.low30d),
      high30d: sig(m.high30d),
      high90d: sig(m.high90d),
      barsAvailable90d: m.barsAvailable90d,
      posIn30dRange: r6(m.posIn30dRange),
      pctAbove30dLow: r6(m.pctAbove30dLow),
      reboundRoom30d: r6(m.reboundRoom30d),
      reboundRoom90d: r6(m.reboundRoom90d),
      drawdownFrom90dHigh: r6(m.drawdownFrom90dHigh),
      atr14Pct: r6(m.atr14Pct),
      ret1d: r6(m.ret1d),
      ret3d: r6(m.ret3d),
      ret7d: r6(m.ret7d),
      entryZoneUsd: { low: sig(m.low30d), high: sig(m.closeUsd) },
      targetZoneUsd: { midRetrace30d: sig(mid), priorHigh30d: sig(m.high30d), priorHigh90d: sig(m.high90d) },
      invalidationStopUsd: sig(stop),
      riskToStopPct: r6(risk),
      rewardToMidNetPct: r6(netMid),
      riskRewardToMidNet: risk > 0 ? r6(netMid / risk) : 0,
      costBpsPerSide: cost,
      roundTripFeePct: r6(roundTrip),
      netReboundRoomToMidPct: r6(netMid),
      netReboundRoomTo30dHighPct: r6(net30),
      feeHurdleNote: `round trip costs ${(roundTrip * 100).toFixed(2)}% (${cost} bps per side x2); net room to the 50% retrace is ${(netMid * 100).toFixed(2)}% (needs >= 3.00%) and to the 30d high ${(net30 * 100).toFixed(2)}% (needs >= 8.00%)`,
      guardrailNotes: notes,
      proven: false,
      liveReady: false,
    },
  };
}

export interface DipReboundResult {
  candidates: DipRebound[];
  fallingKnifeWatchlist: DipRebound[];
  screenedOutCounts: Record<ScreenReason, number>;
  totals: { stabilizingCandidates: number; fallingKnifeWatchlist: number; evaluated: number };
}

const REASONS: readonly ScreenReason[] = ["INSUFFICIENT_HISTORY", "NOT_NEAR_30D_LOW", "INSUFFICIENT_REBOUND_GAP", "FEE_HURDLE_MID_RETRACE", "FEE_HURDLE_30D_HIGH", "THIN_DOLLAR_VOLUME", "COLLAPSE_RUG_RISK"];

/** Score for ranking inside one status: net risk-reward weighted by log10 liquidity. */
const score = (p: DipRebound): number => p.riskRewardToMidNet * Math.log10(Math.max(10, p.medianDollarVol30d));

export function scanDipRebound(pairs: readonly ScannedPair[], asOfMs: number, costBpsPerSide: number, minVolume24hUsd: number, maxCandidates: number): DipReboundResult {
  assertCostBps(costBpsPerSide);
  if (!Number.isInteger(maxCandidates) || maxCandidates < 1 || maxCandidates > 50) refuse("max-candidates-range");
  const counts = Object.fromEntries(REASONS.map((r) => [r, 0])) as Record<ScreenReason, number>;
  const picks: DipRebound[] = [];
  for (const p of pairs) {
    const e = evaluateDipRebound(p, asOfMs, costBpsPerSide, minVolume24hUsd);
    if (e.ok) picks.push(e.pick);
    else counts[e.reason] += 1;
  }
  const rank = (a: DipRebound, b: DipRebound): number => score(b) - score(a) || (a.productId < b.productId ? -1 : a.productId > b.productId ? 1 : 0);
  const stab = picks.filter((p) => p.status === "STABILIZING_CANDIDATE").sort(rank);
  const knife = picks.filter((p) => p.status === "WATCHLIST_FALLING_KNIFE").sort(rank);
  return {
    candidates: stab.slice(0, maxCandidates),
    fallingKnifeWatchlist: knife.slice(0, maxCandidates),
    screenedOutCounts: counts,
    totals: { stabilizingCandidates: stab.length, fallingKnifeWatchlist: knife.length, evaluated: pairs.length },
  };
}
