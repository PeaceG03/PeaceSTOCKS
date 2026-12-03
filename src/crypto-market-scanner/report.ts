/**
 * Unified two-lane report, PAPER / RESEARCH ONLY. Lane 1: short-term dip-rebound over the discovered liquid Coinbase USD spot universe. Lane 2: the
 * long-term patient hold / swing arena (the regime-protected roster strategies of `src/crypto-paper-picker/arena.ts`, imported read-only, dry run).
 * The report names public Coinbase products (that is the point of Lane 1); the arena object inside it stays aggregate-only (no pair names, no prices).
 */
import { computeCryptoFeatures } from "../autoresearch-crypto/features";
import { resolveUniverse } from "../autoresearch-crypto/universe";
import type { FetchLike } from "../autoresearch-crypto/coinbase-client";
import { assertArenaSummary, runArena, renderArenaScoreboard, type ArenaSummary } from "../crypto-paper-picker/arena";
import { resolveCost, resolveEngine, DEFAULT_PAPER_INCEPTION, latestCompletedBarMs, PAPER_HEADER } from "../crypto-paper-picker/stamps";
import { assertFreshSnapshot, barIndexOf, buildWindowColumnar, planPaperWindow, scanPublicCandles } from "../crypto-paper-picker/scanner";
import { resolveRoster } from "../crypto-paper-picker/arena";
import { fetchWeeklyBtcBars, weeklyBtcNeedsData } from "../crypto-paper-picker/weekly-btc";
import { refuse, type UniverseFunnel } from "./discovery";
import type { DipRebound, DipReboundResult } from "./dip-rebound";

export interface Unavailable {
  status: "UNAVAILABLE";
  error: string;
}
export interface Lane1Ok {
  status: "OK";
  candidates: DipRebound[];
  fallingKnifeWatchlist: DipRebound[];
  screenedOutCounts: DipReboundResult["screenedOutCounts"];
  totals: DipReboundResult["totals"];
  /** Live bid/ask lookups for the shown picks only; `fallbackConservative` picks use the 20 bps fallback spread. */
  tickers: { requested: number; fallbackConservative: number };
}
export const isUnavailable = (x: unknown): x is Unavailable => !!x && typeof x === "object" && (x as { status?: unknown }).status === "UNAVAILABLE";

/** One line, no URLs, no control characters, bounded: safe to publish in a report. */
export const sanitizeError = (e: unknown): string =>
  (e instanceof Error ? e.message : String(e)).replace(/https?:\/\/\S+/gu, "<url>").replace(/[^\x20-\x7e]+/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 200) || "unknown-error";

export const REPORT_KIND = "crypto-market-scanner-report";
export const REPORT_VERSION = 1;
/** Lane 1 is demoted: PR #184 control run found no validated edge (see LANE1_DEMOTION_NOTE). Stamped in JSON, Markdown and docs. */
export const LANE_STATUS = "WATCHLIST_ONLY_NO_VALIDATED_EDGE" as const;
export const LANE1_DEMOTION_NOTE =
  "Lane 1 is a WATCHLIST ONLY with NO VALIDATED EDGE. The PR #184 random-selection control (date-clustered, 42 liquid pairs, horizons 5/10/14 days) found STABILIZING_CANDIDATE picks returned -1.7% to -3.1% net, versus -1.5% to -2.3% for random picks from the same screened-in set: no edge over random. That control used today's online list (delistedCoverage MISSING), so it is a survivorship-biased UPPER bound. Do not trade these picks.";

export const EXPLORATORY_DISCLAIMER =
  "Exploratory paper / research output only: not advice, not proven, not live-ready, zero live orders. Rules are fixed and causal (completed daily bars only) and were never validated out of sample. The universe is today's online Coinbase USD spot list, so delisted coverage is MISSING and results are survivorship-biased. Dip-rebound setups can keep falling; fees and slippage can erase small bounces.";

export interface ScannerReport {
  kind: typeof REPORT_KIND;
  version: typeof REPORT_VERSION;
  proven: false;
  liveReady: false;
  /** Lane 1 demotion stamp (PR #184 control result). */
  laneStatus: typeof LANE_STATUS;
  paperOnly: true;
  zeroLiveOrders: true;
  exploratoryDisclaimer: string;
  delistedCoverage: "MISSING";
  survivorshipDisclosure: true;
  asOfDailyBarUtc: string;
  costBps: number;
  executionDelayBars: number;
  notionalUsd: number;
  minVolume24hUsd: number;
  maxCandidates: number;
  requests: number;
  retries: number;
  /** True when exactly one lane is UNAVAILABLE (both unavailable is also flagged: the run exits non-zero). */
  partialFailure: boolean;
  /** null when Lane 1 is UNAVAILABLE. */
  universeFunnel: UniverseFunnel | null;
  shortTermDipRebound: Lane1Ok | Unavailable;
  longTermSwingArena: ArenaSummary | Unavailable;
}

const isoZ = (ms: number): string => new Date(ms).toISOString().replace(".000Z", "Z");
export const compactOf = (iso: string): string => iso.replace(/[-:]/gu, "");

export interface SwingDeps {
  nowMs: number;
  repoRoot: string;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
}

/** Lane 2: fetch the 26-pair v2 forward window once and replay the roster strategies (read-only reuse of the arena engine, dry run). */
export async function runLongTermSwingArena(input: { costBps: number; executionDelayBars: number; notionalUsd: number }, deps: SwingDeps): Promise<ArenaSummary> {
  const cost = resolveCost(input.costBps, false);
  const engine = resolveEngine(cost, input.executionDelayBars);
  const asOfMs = latestCompletedBarMs(deps.nowMs);
  const inceptionMs = Date.parse(DEFAULT_PAPER_INCEPTION);
  if (!(asOfMs > inceptionMs)) refuse("arena-as-of-not-after-inception");
  const roster = resolveRoster();
  const { startMs, endMs } = planPaperWindow(asOfMs, inceptionMs);
  const { candlesByPair } = await scanPublicCandles("paper", resolveUniverse("v2"), startMs, endMs, {
    nowMs: deps.nowMs,
    repoRoot: deps.repoRoot,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    ...(deps.sleep ? { sleep: deps.sleep, minIntervalMs: 0 } : {}),
  });
  const data = buildWindowColumnar({ startMs, endMs, candlesByPair });
  assertFreshSnapshot(data, barIndexOf(data, asOfMs), Math.max(...roster.map((c) => c.spec.topK)) + 1);
  const weeklyBtcBars = weeklyBtcNeedsData(asOfMs, inceptionMs) ? await fetchWeeklyBtcBars(asOfMs, { ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}), ...(deps.sleep ? { sleep: deps.sleep } : {}) }) : undefined;
  return runArena({ data, features: computeCryptoFeatures(data), asOfMs, inceptionMs, notionalUsd: input.notionalUsd, cost, engine, ...(weeklyBtcBars ? { weeklyBtcBars } : {}) });
}

export function buildReport(input: {
  asOfMs: number;
  costBps: number;
  executionDelayBars: number;
  notionalUsd: number;
  minVolume24hUsd: number;
  maxCandidates: number;
  requests: number;
  retries: number;
  funnel: UniverseFunnel | null;
  dip: Lane1Ok | Unavailable;
  arena: ArenaSummary | Unavailable;
}): ScannerReport {
  const report: ScannerReport = {
    kind: REPORT_KIND,
    version: REPORT_VERSION,
    proven: false,
    liveReady: false,
    laneStatus: LANE_STATUS,
    paperOnly: true,
    zeroLiveOrders: true,
    exploratoryDisclaimer: EXPLORATORY_DISCLAIMER,
    delistedCoverage: "MISSING",
    survivorshipDisclosure: true,
    asOfDailyBarUtc: isoZ(input.asOfMs),
    costBps: input.costBps,
    executionDelayBars: input.executionDelayBars,
    notionalUsd: input.notionalUsd,
    minVolume24hUsd: input.minVolume24hUsd,
    maxCandidates: input.maxCandidates,
    requests: input.requests,
    retries: input.retries,
    partialFailure: isUnavailable(input.dip) || isUnavailable(input.arena),
    universeFunnel: input.funnel,
    shortTermDipRebound: input.dip,
    longTermSwingArena: input.arena,
  };
  assertScannerReport(report);
  return report;
}

/** Stamps, floors, per-pick invariants; the nested arena summary must pass its own aggregate-only gate. */
export function assertScannerReport(value: unknown): ScannerReport {
  const r = value as ScannerReport;
  if (!r || r.kind !== REPORT_KIND || r.version !== REPORT_VERSION) return refuse("report:kind");
  if (r.proven !== false || r.liveReady !== false || r.paperOnly !== true || r.zeroLiveOrders !== true || r.delistedCoverage !== "MISSING" || r.survivorshipDisclosure !== true) return refuse("report:stamps");
  if (r.laneStatus !== LANE_STATUS) return refuse("report:lane-status");
  if (typeof r.exploratoryDisclaimer !== "string" || !/not proven/u.test(r.exploratoryDisclaimer)) return refuse("report:disclaimer");
  if (!(r.costBps >= 50) || r.executionDelayBars !== 1) return refuse("report:floors");
  const l1 = r.shortTermDipRebound;
  const l2 = r.longTermSwingArena;
  if (r.partialFailure !== (isUnavailable(l1) || isUnavailable(l2))) return refuse("report:partial-failure-flag");
  for (const lane of [l1, l2]) if (isUnavailable(lane) && !(typeof lane.error === "string" && lane.error.length > 0 && lane.error.length <= 200 && !/[\r\n]/u.test(lane.error))) return refuse("report:unavailable-error");
  if (isUnavailable(l1)) {
    if (r.universeFunnel !== null) return refuse("report:funnel-with-unavailable-lane1");
  } else {
    if (l1.status !== "OK" || r.universeFunnel === null) return refuse("report:lane1-shape");
    for (const list of [l1.candidates, l1.fallingKnifeWatchlist])
      for (const p of list) {
        if (p.proven !== false || p.liveReady !== false || p.costBpsPerSide < 50) return refuse("report:pick-stamps");
        if (!(p.netReboundRoomToMidPct >= 0.03 && p.netReboundRoomTo30dHighPct >= 0.08)) return refuse("report:fee-hurdle");
        if (!(p.totalRoundTripCostPct + 2e-6 >= p.roundTripFeePct + p.spreadPct + p.slippagePct && p.totalRoundTripCostPct <= p.roundTripFeePct + p.spreadPct + p.slippagePct + 2e-6 && p.breakEvenGrossMovePct >= p.totalRoundTripCostPct && (p.spreadSource === "COINBASE_TICKER" || p.spreadSource === "FALLBACK_CONSERVATIVE"))) return refuse("report:cost-model");
      }
    if (l1.candidates.some((p) => p.status !== "STABILIZING_CANDIDATE") || l1.fallingKnifeWatchlist.some((p) => p.status !== "WATCHLIST_FALLING_KNIFE")) return refuse("report:status");
  }
  if (!isUnavailable(l2)) assertArenaSummary(l2);
  return r;
}

const pct = (x: number): string => `${(x * 100).toFixed(2)}%`;
const usd = (x: number): string => (x >= 1 ? x.toLocaleString("en-US", { maximumFractionDigits: 4 }) : String(Number(x.toPrecision(4))));
const bigUsd = (x: number): string => `$${Math.round(x).toLocaleString("en-US")}`;

function pickTable(rows: readonly DipRebound[]): string[] {
  if (!rows.length) return ["_None today._", ""];
  return [
    "| Product | Close | 24h vol | Pos in 30d range | Above 30d low | Room to 30d high | Room to 90d high | Entry zone | Mid-retrace target | Invalidation stop | Risk to stop | Net room to mid | Net room to 30d high | Spread | Slippage | Break-even gross | R:R (net, all costs) |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...rows.map(
      (p) =>
        `| ${p.productId} | $${usd(p.closeUsd)} | ${bigUsd(p.volume24hUsd)} | ${pct(p.posIn30dRange)} | ${pct(p.pctAbove30dLow)} | ${pct(p.reboundRoom30d)} | ${pct(p.reboundRoom90d)} | $${usd(p.entryZoneUsd.low)} .. $${usd(p.entryZoneUsd.high)} | $${usd(p.targetZoneUsd.midRetrace30d)} | $${usd(p.invalidationStopUsd)} | ${pct(p.riskToStopPct)} | ${pct(p.netReboundRoomToMidPct)} | ${pct(p.netReboundRoomTo30dHighPct)} | ${(p.spreadBps / 100).toFixed(2)}%${p.spreadSource === "COINBASE_TICKER" ? "" : "*"} | ${(p.slippageBps / 100).toFixed(2)}% | ${pct(p.breakEvenGrossMovePct)} | ${p.riskRewardToMidNet.toFixed(2)} |`,
    ),
    "",
    "_Net room columns are the fee-only screen (round trip = 2 x cost bps per side). Spread: live Coinbase ticker bid/ask, `*` = conservative 20 bps fallback. Slippage: size-dependent estimate. Break-even gross = move needed to cover fee + spread + slippage. R:R = (reward - total cost) / (stop distance + total cost). Entry zone = 30d low .. last close; the invalidation stop is the 30d low minus half the 14d ATR (clamped 2%..8%)._",
    "",
  ];
}

export function renderScannerMarkdown(r: ScannerReport): string {
  const f = r.universeFunnel;
  const d = r.shortTermDipRebound;
  const L: string[] = [];
  const banner = (lane: string, e: string): string[] => [`> **${lane} UNAVAILABLE: ${e}**`, ""];
  L.push(`# ${PAPER_HEADER}`, "", `## Crypto market scanner, two lanes, as of ${r.asOfDailyBarUtc}`, "", `> **LANE 1 STATUS: ${r.laneStatus}.** ${LANE1_DEMOTION_NOTE}`, "", `> **${r.exploratoryDisclaimer}**`, "");
  L.push(
    `- Settings: cost ${r.costBps} bps per side (round trip ${((2 * r.costBps) / 100).toFixed(2)}%), execution delay ${r.executionDelayBars} bar, notional ${bigUsd(r.notionalUsd)}, min 24h volume ${bigUsd(r.minVolume24hUsd)}, up to ${r.maxCandidates} rows per table`,
    `- laneStatus: ${r.laneStatus}, proven: false, liveReady: false, delistedCoverage: MISSING, zero live orders${r.partialFailure ? ", PARTIAL FAILURE (a lane is UNAVAILABLE)" : ""}`,
    "",
  );
  if (f) {
    L.push(
      "### Universe discovery funnel",
      "",
      "| Stage | Pairs |",
      "| --- | ---: |",
      `| Coinbase products | ${f.totalProducts} |`,
      `| USD spot products | ${f.usdSpotProducts} |`,
      `| Online, fully tradable USD spot | ${f.onlineUsdSpot} |`,
      `| Excluded stablecoin / fiat-pegged (blocklist) | ${f.excludedStablecoins} |`,
      `| Candle fetch failed or empty | ${f.candleFetchFailed} |`,
      `| No spot volume summary | ${f.noVolumeSummary} |`,
      `| Below the 24h volume floor | ${f.belowVolume24hFloor} |`,
      `| Passed the 24h volume floor (${bigUsd(r.minVolume24hUsd)}) | ${f.passedVolume24hFloor} |`,
      `| Excluded PEGGED_STABLE_LIKE | ${f.excludedPeggedStableLike} |`,
      `| Rejected stale latest bar (> 48h) | ${f.rejectedStale} |`,
      `| Rejected < 25 completed daily bars in 30d | ${f.rejectedInsufficientHistory} |`,
      `| Rejected thin 30d median dollar volume | ${f.rejectedThinMedianVolume} |`,
      `| Passed freshness and history | ${f.passedFreshnessAndHistory} |`,
      `| **Scanned pairs** | **${f.scannedPairs}** |`,
      "",
      `_${r.requests} read-only public requests, ${r.retries} retries._`,
      "",
    );
  }
  L.push("## Lane 1: short-term dip-rebound (liquid Coinbase USD spot) — WATCHLIST ONLY, NO VALIDATED EDGE", "");
  if (isUnavailable(d)) L.push(...banner("LANE 1", d.error));
  else
    L.push(
      `Near the bottom 25% of the 30d range and within 15% of the 30d low, with a 12%+ (30d) or 20%+ (90d) gap to the prior high, and at least 3.00% net room to the 50% retrace and 8.00% to the 30d high after the ${((2 * r.costBps) / 100).toFixed(2)}% round-trip fee. Live bid/ask looked up for the ${d.tickers.requested} shown pairs (${d.tickers.fallbackConservative} used the conservative fallback spread).`,
      "",
      `### Stabilizing candidates (${d.totals.stabilizingCandidates} found, showing ${d.candidates.length})`,
      "",
      ...pickTable(d.candidates),
      `### Falling-knife watchlist, WAIT_FOR_STABILIZATION (${d.totals.fallingKnifeWatchlist} found, showing ${d.fallingKnifeWatchlist.length})`,
      "",
      ...pickTable(d.fallingKnifeWatchlist),
      "### Screened out",
      "",
      "| Reason | Pairs |",
      "| --- | ---: |",
      ...Object.entries(d.screenedOutCounts).map(([k, v]) => `| ${k} | ${v} |`),
      "",
    );
  L.push("## Lane 2: long-term patient hold / swing arena (regime-protected strategies, locked evaluation gate)", "");
  if (isUnavailable(r.longTermSwingArena)) L.push(...banner("LANE 2", r.longTermSwingArena.error));
  else L.push(...renderArenaScoreboard(r.longTermSwingArena).split("\n").slice(2).map((l) => (l.startsWith("## ") ? `#${l}` : l)));
  return `${L.join("\n")}\n`;
}
