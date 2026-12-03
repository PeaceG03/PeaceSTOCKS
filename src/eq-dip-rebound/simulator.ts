/** Causal single-trade simulator and cash-account T+1 portfolio for eq_dip_rebound_v1 (PAPER / RESEARCH ONLY). */
import { FROZEN_SPEC } from "./spec";
import type { Series, Tier } from "./universe";

export type ExitReason = "TIME" | "STOP_GAP" | "DELISTED" | "DELISTED_NO_PRICE" | "STALE_EXIT";

export interface RawTrade {
  entryIdx: number;
  exitIdx: number;
  exitAtOpen: boolean;
  entryPx: number;
  /** shares * exit price (before costs). */
  exitValue: number;
  /** Cash dividends received during the hold (no cost applied). */
  dividends: number;
  reason: ExitReason;
}

/** Per-side cost fraction. 1x tier1 12 bps, tier2 19.5 bps (1.5 x (slippage + 5 bps open auction)); sell side adds 0.5 bps; `stress` multiplies all. */
export function perSideBps(tier: Tier, side: "buy" | "sell", stress = 1, firstBarCalibratedBps?: number): number {
  const c = FROZEN_SPEC.costs;
  const slip = tier === 1 ? c.halfSpreadSlippageBps.tier1 : c.halfSpreadSlippageBps.tier2;
  let model = c.perSideMultiple * (slip + c.openAuctionBps);
  if (firstBarCalibratedBps !== undefined && Number.isFinite(firstBarCalibratedBps)) model = Math.max(model, firstBarCalibratedBps);
  return stress * (model + (side === "sell" ? c.sellSideRegulatoryFeeBps : 0));
}

export function netReturn(t: RawTrade, tier: Tier, stress = 1): number {
  const buy = perSideBps(tier, "buy", stress) / 1e4;
  const sell = perSideBps(tier, "sell", stress) / 1e4;
  return (t.exitValue * (1 - sell) + t.dividends) / (t.entryPx * (1 + buy)) - 1;
}

/**
 * Enter at the open of `gi + 1` (day 1), exit at the close of day 5 (`gi + 5`). A close <= 0.92 x entry price on days 1..4 exits at the next
 * day's open (the full overnight gap is paid). Splits/dividends dated after the entry day adjust shares/cash. A security that stops
 * trading is exited at its last traded close (-30% of the entry price when no final price exists). Undefined when no entry bar exists.
 */
export function simulateTrade(s: Series, gi: number): RawTrade | undefined {
  const ex = FROZEN_SPEC.exits;
  const e = gi + 1;
  const re = s.rowAt[e] ?? -1;
  if (re < 0) return undefined;
  const entryPx = s.o[re]!;
  if (!(entryPx > 0)) return undefined;
  const lastDay = gi + ex.holdDays;
  const lastRow = s.idx.length - 1;
  const lastIdx = lastRow >= 0 ? s.idx[lastRow]! : -1;
  let shares = 1;
  let cash = 0;
  let pendingStop = false;
  let lastClose = s.c[re]!;
  let lastCloseIdx = e;
  const apply = (d: number): void => {
    for (const sp of s.splits) if (sp.idx === d) shares *= sp.ratio;
    for (const dv of s.dividends) if (dv.idx === d) cash += shares * dv.cash;
  };
  for (let d = e; d <= lastDay; d += 1) {
    if (d > e) apply(d);
    const r = s.rowAt[d] ?? -1;
    if (r < 0) {
      if (lastIdx < d) {
        // Trading stopped for good: delisted during the hold.
        if (s.terminalPriceMissing) return { entryIdx: e, exitIdx: d, exitAtOpen: false, entryPx, exitValue: shares * entryPx * (1 + ex.delistingFallbackReturn), dividends: cash, reason: "DELISTED_NO_PRICE" };
        return { entryIdx: e, exitIdx: lastCloseIdx, exitAtOpen: false, entryPx, exitValue: shares * lastClose, dividends: cash, reason: "DELISTED" };
      }
      if (d === lastDay) return { entryIdx: e, exitIdx: lastCloseIdx, exitAtOpen: false, entryPx, exitValue: shares * lastClose, dividends: cash, reason: "STALE_EXIT" };
      continue;
    }
    if (pendingStop) return { entryIdx: e, exitIdx: d, exitAtOpen: true, entryPx, exitValue: shares * s.o[r]!, dividends: cash, reason: "STOP_GAP" };
    lastClose = s.c[r]!;
    lastCloseIdx = d;
    if (d === lastDay) return { entryIdx: e, exitIdx: d, exitAtOpen: false, entryPx, exitValue: shares * lastClose, dividends: cash, reason: "TIME" };
    if (shares * lastClose <= ex.disasterStopCloseMultiple * entryPx) pendingStop = true;
  }
  return undefined;
}

export interface PortfolioTrade {
  scanIdx: number;
  entryIdx: number;
  exitIdx: number;
  /** True for a next-day-open (disaster stop) exit; proceeds still settle T+1. */
  exitAtOpen?: boolean;
  net: number;
  tier: Tier;
}

export interface PortfolioReport {
  entriesTaken: number;
  entriesSkippedUnsettledCash: number;
  entriesSkippedNoCash: number;
  finalEquity: number;
  totalReturn: number;
  avgCashUtilization: number;
  maxCashUtilization: number;
}

/**
 * Cash account, no leverage, T+1 settlement. Each position is 1/20 of the equity (settled + unsettled cash + positions at cost) on its entry
 * day; sale proceeds on day d (a close or an open exit) are spendable from d+1. A pick is skipped when settled cash is short (counted as
 * unsettled when settled + unsettled cash would have covered it). Trades must be sorted by entry day, then rank.
 */
export function simulatePortfolio(trades: readonly PortfolioTrade[], nSessions: number): PortfolioReport {
  const slotFraction = FROZEN_SPEC.account.slotFraction;
  let settled = 1;
  const unsettled: Array<{ at: number; amount: number }> = [];
  const open: Array<{ exitIdx: number; atOpen: boolean; cost: number; proceeds: number }> = [];
  let taken = 0;
  let skUnsettled = 0;
  let skNo = 0;
  let utilSum = 0;
  let utilDays = 0;
  let utilMax = 0;
  let k = 0;
  const sorted = [...trades].sort((a, b) => a.entryIdx - b.entryIdx);
  const lastDay = Math.max(nSessions, ...sorted.map((t) => t.exitIdx + 2));
  for (let d = 0; d <= lastDay; d += 1) {
    for (let i = unsettled.length - 1; i >= 0; i -= 1) {
      if (unsettled[i]!.at <= d) {
        settled += unsettled[i]!.amount;
        unsettled.splice(i, 1);
      }
    }
    // Open exits (disaster stops) happen before the day's buys, but their proceeds only settle on d+1.
    for (let i = open.length - 1; i >= 0; i -= 1) {
      if (open[i]!.atOpen && open[i]!.exitIdx <= d) {
        unsettled.push({ at: d + 1, amount: open[i]!.proceeds });
        open.splice(i, 1);
      }
    }
    for (; k < sorted.length && sorted[k]!.entryIdx === d; k += 1) {
      const t = sorted[k]!;
      const invested = open.reduce((a, p) => a + p.cost, 0);
      const pending = unsettled.reduce((a, p) => a + p.amount, 0);
      const equity = settled + pending + invested;
      const slot = slotFraction * equity;
      if (settled + 1e-12 >= slot) {
        settled -= slot;
        open.push({ exitIdx: t.exitIdx, atOpen: t.exitAtOpen === true, cost: slot, proceeds: slot * (1 + t.net) });
        taken += 1;
      } else if (settled + pending + 1e-12 >= slot) skUnsettled += 1;
      else skNo += 1;
    }
    for (let i = open.length - 1; i >= 0; i -= 1) {
      if (open[i]!.exitIdx <= d) {
        unsettled.push({ at: d + 1, amount: open[i]!.proceeds });
        open.splice(i, 1);
      }
    }
    const invested = open.reduce((a, p) => a + p.cost, 0);
    const equity = settled + unsettled.reduce((a, p) => a + p.amount, 0) + invested;
    if (open.length > 0 || invested > 0) {
      const u = invested / equity;
      utilSum += u;
      utilMax = Math.max(utilMax, u);
    }
    if (d < nSessions) utilDays += 1;
  }
  const finalEquity = settled + unsettled.reduce((a, p) => a + p.amount, 0) + open.reduce((a, p) => a + p.proceeds, 0);
  return { entriesTaken: taken, entriesSkippedUnsettledCash: skUnsettled, entriesSkippedNoCash: skNo, finalEquity, totalReturn: finalEquity - 1, avgCashUtilization: utilDays ? utilSum / utilDays : 0, maxCashUtilization: utilMax };
}
