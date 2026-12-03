/**
 * Crypto market scanner CLI, PAPER / RESEARCH ONLY. No broker, no keys, no secrets, no orders, no ledger writes.
 *
 *   run --out-dir <dir outside the repo> [--min-volume-24h-usd 1000000] [--cost-bps 50] [--execution-delay-bars 1] [--max-candidates 15] [--notional-usd 10000] [--log-path <file outside the repo>]
 *   control --out-dir <dir outside the repo> [--min-volume-24h-usd 1000000] [--cost-bps 50] [--draws 200] [--seed 42] [--horizons 5,10,14]
 *   check --dir <dir>
 *
 * `run` discovers the liquid Coinbase USD spot universe (public REST), runs both lanes (each isolated: one lane failing leaves the other rendered, exit 0 with
 * `partialFailure: true`; both failing writes the error report and exits 1) and writes `scanner-report-<asOf>.json` / `.md` under --out-dir only.
 * `--log-path` (optional) appends ONE JSON line per run (never overwrites) to a file outside the repo, with the same outside-repo + symlink guard as --out-dir.
 * `control` replays the exact Lane 1 screen over the daily history already fetched by discovery and compares STABILIZING picks with matched-count random
 * picks from the same screened-in set (date-clustered), writing `scanner-control-<asOf>.json` / `.md`.
 */
import { appendFileSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { FetchLike } from "../autoresearch-crypto/coinbase-client";
import { assertOutsideRepoReal, writeFileAtomicPrivate } from "../autoresearch-intraday/paper-fs";
import type { ArenaSummary } from "../crypto-paper-picker/arena";
import { assertNoLiveOptions } from "../crypto-paper-picker/stamps";
import { ensureNewPrivateDir } from "../crypto-paper-picker/private-fs";
import { assertControlParams, assertControlReport, DEFAULT_DRAWS, DEFAULT_HORIZONS, renderControlMarkdown, runControl } from "./control";
import { assertMinVolume, DEFAULT_MIN_VOLUME_24H_USD, discoverLiquidUsdUniverse, fetchTickers, latestDailyAsOfMs, refuse, type UniverseFunnel } from "./discovery";
import { assertCostBps, rankPicks, repriceWithTicker, scanDipRebound } from "./dip-rebound";
import { assertScannerReport, buildReport, compactOf, isUnavailable, renderScannerMarkdown, runLongTermSwingArena, sanitizeError, type Lane1Ok, type ScannerReport, type Unavailable } from "./report";

const REPO_TOP = fileURLToPath(new URL("../..", import.meta.url));
const ALLOWED: Record<string, readonly string[]> = {
  run: ["out-dir", "min-volume-24h-usd", "cost-bps", "execution-delay-bars", "max-candidates", "notional-usd", "log-path"],
  control: ["out-dir", "min-volume-24h-usd", "cost-bps", "draws", "seed", "horizons"],
  check: ["dir"],
};

export function parseScannerArgs(args: readonly string[]): { command: string; flags: Map<string, string> } {
  const raw: Record<string, unknown> = {};
  for (const a of args) if (a.startsWith("--")) raw[a.slice(2).split("=")[0]!] = true;
  assertNoLiveOptions(raw);
  const [command, ...rest] = args;
  if (!command || !(command in ALLOWED)) return refuse("usage");
  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i]!;
    if (!a.startsWith("--")) return refuse("unexpected-argument");
    const [k, inline] = a.slice(2).split(/=(.*)/su, 2) as [string, string | undefined];
    if (!ALLOWED[command]!.includes(k)) return refuse(`unknown-flag:${k.slice(0, 32)}`);
    if (flags.has(k)) return refuse(`duplicate-flag:${k}`);
    const v = inline ?? rest[++i];
    if (v === undefined || v.startsWith("--")) return refuse(`missing-value:${k}`);
    flags.set(k, v);
  }
  return { command, flags };
}

const plainDecimal = (text: string, role: string): number => {
  if (!/^\d+(?:\.\d+)?$/u.test(text)) return refuse(`${role}:not-a-plain-decimal`);
  return Number(text);
};

export interface ScannerDeps {
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  nowMs?: number;
  repoRoot?: string;
  log?: (line: string) => void;
  /** Tests only: no global request spacing. */
  minIntervalMs?: number;
}

export function checkScannerDir(dir: string): void {
  const files = readdirSync(dir).sort();
  const kind = files.some((f) => f.startsWith("scanner-control-")) ? "scanner-control" : "scanner-report";
  const js = files.filter((f) => new RegExp(`^${kind}-\\d{8}T\\d{6}Z\\.json$`, "u").test(f));
  const md = files.filter((f) => new RegExp(`^${kind}-\\d{8}T\\d{6}Z\\.md$`, "u").test(f));
  if (js.length !== 1 || md.length !== 1 || files.length !== 2 || js[0]!.slice(0, -5) !== md[0]!.slice(0, -3)) return refuse("dir:unexpected-files");
  const parsed = JSON.parse(readFileSync(join(dir, js[0]!), "utf8")) as unknown;
  const text = readFileSync(join(dir, md[0]!), "utf8");
  if (!text.includes("NOT PROVEN") || !text.includes("liveReady: false") || /proven: true|liveReady: true/u.test(text)) return refuse("markdown:stamps");
  const asOf = (kind === "scanner-control" ? assertControlReport(parsed) : assertScannerReport(parsed)).asOfDailyBarUtc;
  if (kind === "scanner-report") {
    // a partial report is valid, but it must say so loudly in the Markdown too
    const r = parsed as { partialFailure: boolean };
    if (r.partialFailure && !text.includes("UNAVAILABLE")) return refuse("markdown:missing-unavailable-banner");
  }
  if (compactOf(asOf) !== js[0]!.slice(kind.length + 1, -".json".length)) return refuse("dir:stamp-mismatch");
}

/** One JSONL line per run: append-only (never truncates), parent dir created, guarded outside the repo (and symlinks) again right before the write. */
export function scannerLogLine(report: ScannerReport): string {
  const l1 = report.shortTermDipRebound;
  const picks = isUnavailable(l1)
    ? []
    : [...l1.candidates, ...l1.fallingKnifeWatchlist].map((p) => ({
        productId: p.productId,
        status: p.status,
        closeUsd: p.closeUsd,
        entryZoneUsd: p.entryZoneUsd,
        targetZoneUsd: p.targetZoneUsd,
        invalidationStopUsd: p.invalidationStopUsd,
        totalRoundTripCostPct: p.totalRoundTripCostPct,
        breakEvenGrossMovePct: p.breakEvenGrossMovePct,
      }));
  return `${JSON.stringify({
    loggedAt: new Date().toISOString(),
    asOf: report.asOfDailyBarUtc,
    laneStatus: report.laneStatus,
    costBps: report.costBps,
    minVolume24hUsd: report.minVolume24hUsd,
    notionalUsd: report.notionalUsd,
    proven: false,
    liveReady: false,
    delistedCoverage: "MISSING",
    picks,
  })}\n`;
}

export function appendScannerLog(path: string, report: ScannerReport, repoRoot: string): void {
  assertOutsideRepoReal(path, repoRoot);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  assertOutsideRepoReal(path, repoRoot);
  appendFileSync(path, scannerLogLine(report), { encoding: "utf8", mode: 0o600 });
}

export async function runScannerCli(args: readonly string[], deps: ScannerDeps = {}): Promise<number> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const repoRoot = deps.repoRoot ?? REPO_TOP;
  const { command, flags } = parseScannerArgs(args);
  if (command === "check") {
    checkScannerDir(flags.get("dir") ?? refuse("missing-flag:dir"));
    log("crypto market scanner report: ok");
    return 0;
  }
  // every refusal below happens BEFORE any network call
  const outDir = flags.get("out-dir") ?? refuse("missing-flag:out-dir");
  assertOutsideRepoReal(outDir, repoRoot);
  const logPath = flags.get("log-path");
  if (logPath !== undefined) {
    if (command !== "run") refuse("log-path:run-only");
    assertOutsideRepoReal(logPath, repoRoot);
  }
  const minVolume = assertMinVolume(flags.has("min-volume-24h-usd") ? plainDecimal(flags.get("min-volume-24h-usd")!, "min-volume-24h-usd") : DEFAULT_MIN_VOLUME_24H_USD);
  const costBps = assertCostBps(flags.has("cost-bps") ? plainDecimal(flags.get("cost-bps")!, "cost-bps") : 50);
  const net = {
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    ...(deps.sleep ? { sleep: deps.sleep } : {}),
    ...(deps.minIntervalMs !== undefined ? { minIntervalMs: deps.minIntervalMs } : {}),
  };
  const nowMs = deps.nowMs ?? Date.now();
  const started = Date.now();
  if (command === "control") {
    const draws = flags.has("draws") ? plainDecimal(flags.get("draws")!, "draws") : DEFAULT_DRAWS;
    const seed = flags.has("seed") ? plainDecimal(flags.get("seed")!, "seed") : 42;
    const horizons = flags.has("horizons") ? flags.get("horizons")!.split(",").map((x) => plainDecimal(x, "horizons")) : [...DEFAULT_HORIZONS];
    assertControlParams(draws, seed, horizons);
    const disc = await discoverLiquidUsdUniverse({ nowMs, minVolume24hUsd: minVolume, ...net });
    const control = runControl({ pairs: disc.pairs, asOfMs: disc.asOfMs, costBps, minVolume24hUsd: minVolume, seed, draws, horizons });
    ensureNewPrivateDir(outDir);
    const stamp = compactOf(control.asOfDailyBarUtc);
    writeFileAtomicPrivate(join(outDir, `scanner-control-${stamp}.json`), `${JSON.stringify(control, null, 2)}\n`);
    writeFileAtomicPrivate(join(outDir, `scanner-control-${stamp}.md`), renderControlMarkdown(control));
    log("PAPER / RESEARCH ONLY — NOT PROVEN — ZERO LIVE ORDERS");
    log(`control asOf=${control.asOfDailyBarUtc} pairs=${control.pairsInUniverse} scan=${control.firstScanDateUtc}..${control.lastScanDateUtc} draws=${draws} seed=${seed} cost=${costBps}bps requests=${disc.requests} retries=${disc.retries} runtimeSec=${Math.round((Date.now() - started) / 1000)}`);
    for (const h of control.results) log(`H=${h.horizonDays} dates=${h.scanDateCount} nonTrivial=${h.nonTrivialDateCount} effN=${h.nonOverlapping.effectiveN} stab=${h.meanStabilizingNetReturn} random=${h.meanRandomControlNetReturn} excess=${h.meanDateExcessReturn} t=${h.dateTStat} ci95=${JSON.stringify(h.ci95)} nonOverlapExcess=${h.nonOverlapping.nonOverlappingMeanExcess} nonOverlapT=${h.nonOverlapping.nonOverlappingTStat}`);
    log("proven=false liveReady=false delistedCoverage=MISSING");
    return 0;
  }
  const delay = flags.has("execution-delay-bars") ? plainDecimal(flags.get("execution-delay-bars")!, "execution-delay-bars") : 1;
  if (!Number.isInteger(delay) || delay < 1) refuse("execution-delay-below-1");
  if (delay !== 1) refuse("execution-delay-pinned-to-1");
  const maxCandidates = flags.has("max-candidates") ? plainDecimal(flags.get("max-candidates")!, "max-candidates") : 15;
  if (!Number.isInteger(maxCandidates) || maxCandidates < 1 || maxCandidates > 50) refuse("max-candidates-range");
  const notional = flags.has("notional-usd") ? plainDecimal(flags.get("notional-usd")!, "notional-usd") : 10_000;
  if (notional < 100 || notional > 10_000_000) refuse("notional-usd-range");
  const asOfMs = latestDailyAsOfMs(nowMs);
  // The two lanes are independent: a failure in one never blocks the other.
  let funnel: UniverseFunnel | null = null;
  let requests = 0;
  let retries = 0;
  let dip: Lane1Ok | Unavailable;
  try {
    const disc = await discoverLiquidUsdUniverse({ nowMs, minVolume24hUsd: minVolume, ...net });
    requests = disc.requests;
    retries = disc.retries;
    const scan = scanDipRebound(disc.pairs, disc.asOfMs, costBps, minVolume, maxCandidates, notional);
    // live bid/ask for the SHOWN picks only; never fatal (conservative fallback spread)
    const tk = await fetchTickers([...scan.candidates, ...scan.fallingKnifeWatchlist].map((p) => p.productId), net);
    requests += tk.requests;
    retries += tk.retries;
    const price = (list: typeof scan.candidates) => rankPicks(list.map((p) => repriceWithTicker(p, tk.tickers.get(p.productId), notional)));
    dip = { status: "OK", candidates: price(scan.candidates), fallingKnifeWatchlist: price(scan.fallingKnifeWatchlist), screenedOutCounts: scan.screenedOutCounts, totals: scan.totals, tickers: { requested: tk.requested, fallbackConservative: tk.fallbacks } };
    funnel = disc.funnel;
  } catch (e) {
    dip = { status: "UNAVAILABLE", error: sanitizeError(e) };
  }
  let arena: ArenaSummary | Unavailable;
  try {
    arena = await runLongTermSwingArena({ costBps, executionDelayBars: delay, notionalUsd: notional }, { nowMs, repoRoot, ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}), ...(deps.sleep ? { sleep: deps.sleep } : {}) });
  } catch (e) {
    arena = { status: "UNAVAILABLE", error: sanitizeError(e) };
  }
  const report = buildReport({ asOfMs, costBps, executionDelayBars: delay, notionalUsd: notional, minVolume24hUsd: minVolume, maxCandidates, requests, retries, funnel, dip, arena });
  ensureNewPrivateDir(outDir);
  const stamp = compactOf(report.asOfDailyBarUtc);
  writeFileAtomicPrivate(join(outDir, `scanner-report-${stamp}.json`), `${JSON.stringify(report, null, 2)}\n`);
  writeFileAtomicPrivate(join(outDir, `scanner-report-${stamp}.md`), renderScannerMarkdown(report));
  if (logPath !== undefined) appendScannerLog(logPath, report, repoRoot);
  log("PAPER / RESEARCH ONLY — NOT PROVEN — ZERO LIVE ORDERS");
  if (funnel) log(`scanner asOf=${report.asOfDailyBarUtc} products=${funnel.totalProducts} onlineUsdSpot=${funnel.onlineUsdSpot} stablecoinsExcluded=${funnel.excludedStablecoins} passedVolume=${funnel.passedVolume24hFloor} scanned=${funnel.scannedPairs} requests=${requests} retries=${retries}`);
  if (isUnavailable(dip)) log(`lane1 UNAVAILABLE: ${dip.error}`);
  else log(`lane1 stabilizing=${dip.totals.stabilizingCandidates} fallingKnife=${dip.totals.fallingKnifeWatchlist} (shown ${dip.candidates.length}/${dip.fallingKnifeWatchlist.length}) cost=${costBps}bps tickers=${dip.tickers.requested - dip.tickers.fallbackConservative}/${dip.tickers.requested}`);
  if (isUnavailable(arena)) log(`lane2 UNAVAILABLE: ${arena.error}`);
  else log(`lane2 arena strategies=${arena.roster.length} forwardDays=${arena.forwardDaysTracked}`);
  log(`runtimeSec=${Math.round((Date.now() - started) / 1000)} partialFailure=${report.partialFailure}`);
  log("proven=false liveReady=false delistedCoverage=MISSING");
  return isUnavailable(dip) && isUnavailable(arena) ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runScannerCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e: unknown) => {
      console.error(`::error::${(e as Error).message.slice(0, 200)}`);
      process.exit(1);
    },
  );
}
