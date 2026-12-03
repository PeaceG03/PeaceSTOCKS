/**
 * Unified two-lane report, PAPER / RESEARCH ONLY. Lane 1: short-term dip-rebound over the discovered liquid Coinbase USD spot universe. Lane 2: the
 * long-term patient hold / swing arena (the four regime-protected roster strategies of `src/crypto-paper-picker/arena.ts`, imported read-only, dry run).
 * The report names public Coinbase products (that is the point of Lane 1); the arena object inside it stays aggregate-only (no pair names, no prices).
 */
import { computeCryptoFeatures } from "../autoresearch-crypto/features";
import { resolveUniverse } from "../autoresearch-crypto/universe";
import type { FetchLike } from "../autoresearch-crypto/coinbase-client";
import { assertArenaSummary, runArena, renderArenaScoreboard, type ArenaSummary } from "../crypto-paper-picker/arena";
import { resolveCost, resolveEngine, DEFAULT_PAPER_INCEPTION, latestCompletedBarMs, PAPER_HEADER } from "../crypto-paper-picker/stamps";
import { assertFreshSnapshot, barIndexOf, buildWindowColumnar, planPaperWindow, scanPublicCandles } from "../crypto-paper-picker/scanner";
import { resolveRoster } from "../crypto-paper-picker/arena";
import { refuse, type UniverseFunnel } from "./discovery";
import type { DipRebound, DipReboundResult } from "./dip-rebound";

export const REPORT_KIND = "crypto-market-scanner-report";
export const REPORT_VERSION = 1;
export const EXPLORATORY_DISCLAIMER =
  "Exploratory paper / research output only: not advice, not proven, not live-ready, zero live orders. Rules are fixed and causal (completed daily bars only) and were never validated out of sample. The universe is today's online Coinbase USD spot list, so delisted coverage is MISSING and results are survivorship-biased. Dip-rebound setups can keep falling; fees and slippage can erase small bounces.";

export interface ScannerReport {
  kind: typeof REPORT_KIND;
  version: typeof REPORT_VERSION;
  proven: false;
  liveReady: false;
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
  universeFunnel: UniverseFunnel;
  shortTermDipRebound: {
    candidates: DipRebound[];
    fallingKnifeWatchlist: DipRebound[];
    screenedOutCounts: DipReboundResult["screenedOutCounts"];
    totals: DipReboundResult["totals"];
  };
  longTermSwingArena: ArenaSummary;
}

const isoZ = (ms: number): string => new Date(ms).toISOString().replace(".000Z", "Z");
export const compactOf = (iso: string): string => iso.replace(/[-:]/gu, "");

export interface SwingDeps {
  nowMs: number;
  repoRoot: string;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
}

/** Lane 2: fetch the 26-pair v2 forward window once and replay the four roster strategies (read-only reuse of the arena engine, dry run). */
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
  return runArena({ data, features: computeCryptoFeatures(data), asOfMs, inceptionMs, notionalUsd: input.notionalUsd, cost, engine });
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
  funnel: UniverseFunnel;
  dip: DipReboundResult;
  arena: ArenaSummary;
}): ScannerReport {
  const report: ScannerReport = {
    kind: REPORT_KIND,
    version: REPORT_VERSION,
    proven: false,
    liveReady: false,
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
    universeFunnel: input.funnel,
    shortTermDipRebound: { candidates: input.dip.candidates, fallingKnifeWatchlist: input.dip.fallingKnifeWatchlist, screenedOutCounts: input.dip.screenedOutCounts, totals: input.dip.totals },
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
  if (typeof r.exploratoryDisclaimer !== "string" || !/not proven/u.test(r.exploratoryDisclaimer)) return refuse("report:disclaimer");
  if (!(r.costBps >= 50) || r.executionDelayBars !== 1) return refuse("report:floors");
  for (const list of [r.shortTermDipRebound.candidates, r.shortTermDipRebound.fallingKnifeWatchlist])
    for (const p of list) {
      if (p.proven !== false || p.liveReady !== false || p.costBpsPerSide < 50) return refuse("report:pick-stamps");
      if (!(p.netReboundRoomToMidPct >= 0.03 && p.netReboundRoomTo30dHighPct >= 0.08)) return refuse("report:fee-hurdle");
    }
  if (r.shortTermDipRebound.candidates.some((p) => p.status !== "STABILIZING_CANDIDATE") || r.shortTermDipRebound.fallingKnifeWatchlist.some((p) => p.status !== "WATCHLIST_FALLING_KNIFE")) return refuse("report:status");
  assertArenaSummary(r.longTermSwingArena);
  return r;
}

const pct = (x: number): string => `${(x * 100).toFixed(2)}%`;
const usd = (x: number): string => (x >= 1 ? x.toLocaleString("en-US", { maximumFractionDigits: 4 }) : String(Number(x.toPrecision(4))));
const bigUsd = (x: number): string => `$${Math.round(x).toLocaleString("en-US")}`;

function pickTable(rows: readonly DipRebound[]): string[] {
  if (!rows.length) return ["_None today._", ""];
  return [
    "| Product | Close | 24h vol | Pos in 30d range | Above 30d low | Room to 30d high | Room to 90d high | Entry zone | Mid-retrace target | Invalidation stop | Risk to stop | Net room to mid | Net room to 30d high | R:R (net mid) |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...rows.map(
      (p) =>
        `| ${p.productId} | $${usd(p.closeUsd)} | ${bigUsd(p.volume24hUsd)} | ${pct(p.posIn30dRange)} | ${pct(p.pctAbove30dLow)} | ${pct(p.reboundRoom30d)} | ${pct(p.reboundRoom90d)} | $${usd(p.entryZoneUsd.low)} .. $${usd(p.entryZoneUsd.high)} | $${usd(p.targetZoneUsd.midRetrace30d)} | $${usd(p.invalidationStopUsd)} | ${pct(p.riskToStopPct)} | ${pct(p.netReboundRoomToMidPct)} | ${pct(p.netReboundRoomTo30dHighPct)} | ${p.riskRewardToMidNet.toFixed(2)} |`,
    ),
    "",
    "_Fee hurdle: every net figure is after the round-trip fee (2 x cost bps per side). Entry zone = 30d low .. last close; the invalidation stop is the 30d low minus half the 14d ATR (clamped 2%..8%)._",
    "",
  ];
}

export function renderScannerMarkdown(r: ScannerReport): string {
  const f = r.universeFunnel;
  const d = r.shortTermDipRebound;
  const L: string[] = [];
  L.push(`# ${PAPER_HEADER}`, "", `## Crypto market scanner, two lanes, as of ${r.asOfDailyBarUtc}`, "", `> **${r.exploratoryDisclaimer}**`, "");
  L.push(
    `- Settings: cost ${r.costBps} bps per side (round trip ${((2 * r.costBps) / 100).toFixed(2)}%), execution delay ${r.executionDelayBars} bar, notional ${bigUsd(r.notionalUsd)}, min 24h volume ${bigUsd(r.minVolume24hUsd)}, up to ${r.maxCandidates} rows per table`,
    `- proven: false, liveReady: false, delistedCoverage: MISSING, zero live orders`,
    "",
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
    "## Lane 1: short-term dip-rebound (liquid Coinbase USD spot)",
    "",
    `Near the bottom 25% of the 30d range and within 15% of the 30d low, with a 12%+ (30d) or 20%+ (90d) gap to the prior high, and at least 3.00% net room to the 50% retrace and 8.00% to the 30d high after the ${((2 * r.costBps) / 100).toFixed(2)}% round-trip fee.`,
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
    "## Lane 2: long-term patient hold / swing arena (4 regime-protected strategies)",
    "",
    ...renderArenaScoreboard(r.longTermSwingArena).split("\n").slice(2).map((l) => (l.startsWith("## ") ? `#${l}` : l)),
  );
  return `${L.join("\n")}\n`;
}
