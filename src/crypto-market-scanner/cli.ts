/**
 * Crypto market scanner CLI, PAPER / RESEARCH ONLY. No broker, no keys, no secrets, no orders, no ledger writes.
 *
 *   run --out-dir <dir outside the repo> [--min-volume-24h-usd 1000000] [--cost-bps 50] [--execution-delay-bars 1] [--max-candidates 15] [--notional-usd 10000]
 *   check --dir <dir>
 *
 * `run` discovers the liquid Coinbase USD spot universe (public REST), runs both lanes and writes `scanner-report-<asOf>.json` / `.md` under --out-dir only.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { FetchLike } from "../autoresearch-crypto/coinbase-client";
import { assertOutsideRepoReal, writeFileAtomicPrivate } from "../autoresearch-intraday/paper-fs";
import { assertNoLiveOptions } from "../crypto-paper-picker/stamps";
import { ensureNewPrivateDir } from "../crypto-paper-picker/private-fs";
import { assertMinVolume, DEFAULT_MIN_VOLUME_24H_USD, discoverLiquidUsdUniverse, refuse } from "./discovery";
import { assertCostBps, scanDipRebound } from "./dip-rebound";
import { assertScannerReport, buildReport, compactOf, renderScannerMarkdown, runLongTermSwingArena } from "./report";

const REPO_TOP = fileURLToPath(new URL("../..", import.meta.url));
const ALLOWED: Record<string, readonly string[]> = {
  run: ["out-dir", "min-volume-24h-usd", "cost-bps", "execution-delay-bars", "max-candidates", "notional-usd"],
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
  const js = files.filter((f) => /^scanner-report-\d{8}T\d{6}Z\.json$/u.test(f));
  const md = files.filter((f) => /^scanner-report-\d{8}T\d{6}Z\.md$/u.test(f));
  if (js.length !== 1 || md.length !== 1 || files.length !== 2 || js[0]!.slice(0, -5) !== md[0]!.slice(0, -3)) return refuse("dir:unexpected-files");
  const r = assertScannerReport(JSON.parse(readFileSync(join(dir, js[0]!), "utf8")) as unknown);
  const text = readFileSync(join(dir, md[0]!), "utf8");
  if (!text.includes("NOT PROVEN") || !text.includes("liveReady: false") || /proven: true|liveReady: true/u.test(text)) return refuse("markdown:stamps");
  if (compactOf(r.asOfDailyBarUtc) !== js[0]!.slice("scanner-report-".length, -".json".length)) return refuse("dir:stamp-mismatch");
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
  const minVolume = assertMinVolume(flags.has("min-volume-24h-usd") ? plainDecimal(flags.get("min-volume-24h-usd")!, "min-volume-24h-usd") : DEFAULT_MIN_VOLUME_24H_USD);
  const costBps = assertCostBps(flags.has("cost-bps") ? plainDecimal(flags.get("cost-bps")!, "cost-bps") : 50);
  const delay = flags.has("execution-delay-bars") ? plainDecimal(flags.get("execution-delay-bars")!, "execution-delay-bars") : 1;
  if (!Number.isInteger(delay) || delay < 1) refuse("execution-delay-below-1");
  if (delay !== 1) refuse("execution-delay-pinned-to-1");
  const maxCandidates = flags.has("max-candidates") ? plainDecimal(flags.get("max-candidates")!, "max-candidates") : 15;
  if (!Number.isInteger(maxCandidates) || maxCandidates < 1 || maxCandidates > 50) refuse("max-candidates-range");
  const notional = flags.has("notional-usd") ? plainDecimal(flags.get("notional-usd")!, "notional-usd") : 10_000;
  if (notional < 100 || notional > 10_000_000) refuse("notional-usd-range");
  const nowMs = deps.nowMs ?? Date.now();
  const started = Date.now();
  const disc = await discoverLiquidUsdUniverse({
    nowMs,
    minVolume24hUsd: minVolume,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    ...(deps.sleep ? { sleep: deps.sleep } : {}),
    ...(deps.minIntervalMs !== undefined ? { minIntervalMs: deps.minIntervalMs } : {}),
  });
  const dip = scanDipRebound(disc.pairs, disc.asOfMs, costBps, minVolume, maxCandidates);
  const arena = await runLongTermSwingArena(
    { costBps, executionDelayBars: delay, notionalUsd: notional },
    { nowMs, repoRoot, ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}), ...(deps.sleep ? { sleep: deps.sleep } : {}) },
  );
  const report = buildReport({ asOfMs: disc.asOfMs, costBps, executionDelayBars: delay, notionalUsd: notional, minVolume24hUsd: minVolume, maxCandidates, requests: disc.requests, retries: disc.retries, funnel: disc.funnel, dip, arena });
  ensureNewPrivateDir(outDir);
  const stamp = compactOf(report.asOfDailyBarUtc);
  writeFileAtomicPrivate(join(outDir, `scanner-report-${stamp}.json`), `${JSON.stringify(report, null, 2)}\n`);
  writeFileAtomicPrivate(join(outDir, `scanner-report-${stamp}.md`), renderScannerMarkdown(report));
  const f = report.universeFunnel;
  log("PAPER / RESEARCH ONLY — NOT PROVEN — ZERO LIVE ORDERS");
  log(`scanner asOf=${report.asOfDailyBarUtc} products=${f.totalProducts} onlineUsdSpot=${f.onlineUsdSpot} stablecoinsExcluded=${f.excludedStablecoins} passedVolume=${f.passedVolume24hFloor} scanned=${f.scannedPairs} requests=${disc.requests} retries=${disc.retries}`);
  log(`lane1 stabilizing=${dip.totals.stabilizingCandidates} fallingKnife=${dip.totals.fallingKnifeWatchlist} (shown ${dip.candidates.length}/${dip.fallingKnifeWatchlist.length}) cost=${costBps}bps`);
  log(`lane2 arena strategies=${arena.roster.length} forwardDays=${arena.forwardDaysTracked} runtimeSec=${Math.round((Date.now() - started) / 1000)}`);
  log("proven=false liveReady=false delistedCoverage=MISSING");
  return 0;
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
