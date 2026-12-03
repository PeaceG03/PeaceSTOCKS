/**
 * eq_dip_rebound_v1: frozen, pre-registered US-equities dip-rebound hypothesis (PAPER / RESEARCH ONLY, zero live orders,
 * `proven: false`, `liveReady: false`). The complete spec below is hashed (canonical JSON, SHA-256) and pinned: the module refuses to
 * load if the object and `FROZEN_SPEC_HASH` ever disagree, and any change to the spec is a new hypothesis with a new id.
 *
 * Dev vs sealed holdout (see docs/EQ_DIP_REBOUND_V1.md, Step 0): R2 daily bars start 2024-10-07, so Claude's 2015..2022 / 2023.. split is
 * impossible. Dev ends at the repo-wide equities dev boundary (2026-08-26). Every window already looked at for equities
 * (2026-08-27..2026-11-20) is SPENT and is used by neither dev nor holdout. The sealed holdout is the not-yet-spent forward window that
 * starts after it. This code never reads, loads or evaluates any date after `devEndDate`.
 */
import { createHash } from "node:crypto";
import { stableJson } from "../append-only-log";

export const SPEC_ID = "eq_dip_rebound_v1" as const;
export const EQ_DIP_REFUSED = "EQ_DIP_REFUSED" as const;
export const refuse = (why: string): never => {
  throw new Error(`${EQ_DIP_REFUSED}:${why}`);
};

export const FROZEN_SPEC = {
  id: SPEC_ID,
  version: 1,
  proven: false,
  liveReady: false,
  liveOrders: 0,
  split: {
    firstStoredSession: "2024-10-07",
    devStartDate: "2024-10-07",
    devEndDate: "2026-08-26",
    sealedHoldout: { from: "2026-11-23", to: "2027-06-30", status: "SEALED_NOT_YET_SPENT_FORWARD_WINDOW" },
    spentEquitiesWindows: [
      { from: "2026-08-27", to: "2026-11-20", why: "sealed holdout of the equities autoresearch / intraday / research ledger tracks: evaluated in #124, peeked in the #127 replay, one-shot intraday seq 876 holdout" },
    ],
    spentWindowsUsedByThisSpec: false,
  },
  universe: {
    exchanges: ["XNAS", "XNYS", "XASE"],
    assetTypes: ["STOCK"],
    excluded: "ETFs and funds via security-master assetType (ETF); ADRs, warrants and funds are not separately labelled in the master and cannot be excluded",
    minUnadjustedClose: 10,
    minMedianDollarVolume20d: 20_000_000,
    minPriorBars: 252,
    tier1MinMedianDollarVolume20d: 100_000_000,
    pointInTime: true,
    earningsCalendarAvailable: false,
    earningsProxy: { skipIfDay1ReturnBelow: -0.15 },
  },
  signal: { lookbackDays: 5, maxReturn5d: -0.08, smaDays: 200, requireCloseAboveSma: true, maxPicks: 20, rank: "deepest 5-day drop, then highest 20-day median dollar volume, then ticker ascending", weighting: "equal" },
  exits: { entry: "open of t+1", holdDays: 5, exit: "close of t+5 (entry day t+1 is day 1)", disasterStopCloseMultiple: 0.92, stopExit: "next trading day's open (full overnight gap, never 0.92 intraday)", delistingExit: "last traded price; -30% if no final price (acquisitions are not distinguishable)", delistingFallbackReturn: -0.3 },
  costs: {
    commissionUsd: 0,
    halfSpreadSlippageBps: { tier1: 3, tier2: 8 },
    openAuctionBps: 5,
    perSideMultiple: 1.5,
    sellSideRegulatoryFeeBps: 0.5,
    perSideBps: { tier1: 12, tier2: 19.5 },
    stressMultiples: [1, 2],
    firstBarCalibration: "max(modelCost, firstBarCalibratedCost) only when 10-minute first-bar data is supplied; daily-only runs use the model cost",
  },
  account: { type: "cash", leverage: 1, settlement: "T+1 (sale proceeds on day d are available for buys on d+1)", slotFraction: 0.05 },
  controls: {
    a: "matched random: k picks drawn without replacement from ALL eligible stocks on t, same entry/exit/stop/costs, 1000 deterministic draws per date",
    b: "equal-weight 5-day net return of ALL eligible stocks on t, same entry/exit/stop/costs",
    prng: "FNV-1a seed + mulberry32",
    draws: 1000,
  },
  stats: {
    primarySample: { everyNthTradingDate: 5, phase: 0 },
    newey: { lag: 5 },
    blockBootstrap: { blockSize: 7, resamples: 1000, ci: 0.95 },
    mdeMultiple: 2.8,
    ciZ: 1.96,
    regimeSplit: "SPY close > SMA(200) on t (exploratory, not a gate)",
  },
  gate: { minNetExcessPerTrade: 0.0025, minClusteredT: 2.0, minPositiveYearShare: 0.75, requiredAtTwoTimesCosts: "net excess >= 0 vs both A and B", verdictPass: "DEV_PASS_ELIGIBLE_FOR_ONE_SHOT_HOLDOUT", verdictKill: "DEV_KILL", failClosedOnMissingDelistedCoverage: true },
} as const;

export const specHashOf = (spec: unknown): string => createHash("sha256").update(stableJson(spec)).digest("hex");

/** Pinned canonical SHA-256 of FROZEN_SPEC (computed before any dev run). */
export const FROZEN_SPEC_HASH = "aaee32d71fc78794978b1811175c0f09aef48913ddd9795ccf020e301c4a4b28";

export function assertFrozenSpec(): string {
  const h = specHashOf(FROZEN_SPEC);
  if (h !== FROZEN_SPEC_HASH) refuse(`spec-hash-mismatch:${h}`);
  return h;
}
assertFrozenSpec();
