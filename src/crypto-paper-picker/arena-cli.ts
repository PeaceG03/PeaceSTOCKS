/**
 * Crypto paper ARENA CLI, PAPER / RESEARCH ONLY (docs/CRYPTO_PAPER_PICKER.md). No broker, no keys, no orders, no ledger writes.
 *
 *   run    --out-dir <dir> [--as-of <hour UTC>] [--inception <hour UTC>] [--notional-usd 10000] [--cost-bps 50] [--execution-delay-bars 1]
 *          [--v3-cache-dir <dir>] [--cache-dir <dir>] [--dry-run true]
 *   check  --dir <dir>            (aggregate-only gate for arena-summary-*.json + arena-scoreboard-*.md in <dir>)
 *
 * `run` fetches the PUBLIC Coinbase 1h candles of the 26-pair v2 forward window ONCE (up to the latest COMPLETED hour), then evaluates every
 * strategy of ARENA_ROSTER side-by-side through the paper picker / production engine. It writes ONLY under --out-dir (real path outside the repo,
 * 0700; files 0600): `arena-summary-<asOf>.json` and `arena-scoreboard-<asOf>.md`, both aggregate-only (no pair names, no prices). There is no
 * private pick sheet. With --v3-cache-dir (outside the repo, read-only) an IN_SAMPLE_OR_SPENT_REFERENCE_ONLY historical stress table is added.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { FetchLike } from "../autoresearch-crypto/coinbase-client";
import type { CryptoColumnar } from "../autoresearch-crypto/columnar-cache";
import { computeCryptoFeatures } from "../autoresearch-crypto/features";
import { resolveUniverse } from "../autoresearch-crypto/universe";
import { readV3Cache } from "../autoresearch-crypto/v3-sync-cli";
import { assertOutsideRepoReal, writeFileAtomicPrivate } from "../autoresearch-intraday/paper-fs";
import { parseDecimal } from "./cli";
import { assertArenaFloors, assertArenaMarkdownAggregateOnly, assertArenaSummary, renderArenaScoreboard, resolveRoster, runArena, type ArenaSummary } from "./arena";
import { DEFAULT_NOTIONAL_USD } from "./picker";
import { ensureNewPrivateDir } from "./private-fs";
import { assertFreshSnapshot, barIndexOf, buildWindowColumnar, planPaperWindow, scanPublicCandles } from "./scanner";
import { assertNoLiveOptions, DEFAULT_PAPER_INCEPTION, latestCompletedBarMs, PAPER_ZONE_FROM_MS, parseHourUtc, refuse, resolveCost, resolveEngine } from "./stamps";
import { fetchWeeklyBtcBars, weeklyBtcNeedsData } from "./weekly-btc";

const REPO_TOP = fileURLToPath(new URL("../..", import.meta.url));
const ALLOWED: Record<string, readonly string[]> = {
  run: ["out-dir", "as-of", "inception", "notional-usd", "cost-bps", "execution-delay-bars", "v3-cache-dir", "cache-dir", "dry-run"],
  check: ["dir"],
};

export function parseArenaArgs(args: readonly string[]): { command: string; flags: Map<string, string> } {
  const raw: Record<string, unknown> = {};
  for (const a of args) if (a.startsWith("--")) raw[a.slice(2).split("=")[0]!] = true;
  assertNoLiveOptions(raw); // live / broker / key / promotion flags are refused before anything else
  const [command, ...rest] = args;
  if (!command || !(command in ALLOWED)) return refuse("arena-usage");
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

export interface ArenaCliDeps {
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  nowMs?: number;
  repoRoot?: string;
  log?: (line: string) => void;
}

export function arenaSummaryLines(s: ArenaSummary): string[] {
  const out = [
    "PAPER / RESEARCH ONLY — NOT PROVEN — ZERO LIVE ORDERS",
    `arena asOf=${s.asOfBarUtc} inception=${s.inceptionBarUtc} forwardDays=${s.forwardDaysTracked} universe=${s.universeId}(${s.universeSize}) cost=${s.engine.costBpsPerSide}bps delay=${s.engine.executionDelayBars}`,
    `btcMultiple=${s.btcMultiple} ewMultiple=${s.ewMultiple}`,
  ];
  for (const r of s.roster)
    out.push(`  ${r.candidateId} hash=${r.strategyHash.slice(0, 8)} regime=${r.regime} invested=${r.investedWeightAfter} cash=${r.cashWeightAfter} held=${r.heldCountAfter} fwd=${r.forwardReturn} vsBtc=${r.excessBtcReturn} maxDD=${r.maxDrawdown} status=${r.qualificationStatus}`);
  out.push(`proven=false liveReady=false paperOnly=true delistedCoverage=${s.delistedCoverage} survivorshipDisclosure=${s.survivorshipDisclosure}`);
  return out;
}

/** Aggregate-only gate over a finished arena output directory (both files must exist and pass). */
export function checkArenaDir(dir: string): { summaryFile: string; scoreboardFile: string } {
  const files = readdirSync(dir).sort();
  const summaries = files.filter((f) => /^arena-summary-\d{8}T\d{6}Z\.json$/u.test(f));
  const boards = files.filter((f) => /^arena-scoreboard-\d{8}T\d{6}Z\.md$/u.test(f));
  if (summaries.length !== 1 || boards.length !== 1 || files.length !== 2) return refuse("arena-dir:unexpected-files");
  if (summaries[0]!.slice("arena-summary-".length, -".json".length) !== boards[0]!.slice("arena-scoreboard-".length, -".md".length)) return refuse("arena-dir:stamp-mismatch");
  assertArenaSummary(JSON.parse(readFileSync(join(dir, summaries[0]!), "utf8")) as unknown);
  assertArenaMarkdownAggregateOnly(readFileSync(join(dir, boards[0]!), "utf8"));
  return { summaryFile: summaries[0]!, scoreboardFile: boards[0]! };
}

export async function runArenaCli(args: readonly string[], deps: ArenaCliDeps = {}): Promise<number> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const repoRoot = deps.repoRoot ?? REPO_TOP;
  const { command, flags } = parseArenaArgs(args);
  if (command === "check") {
    const { summaryFile, scoreboardFile } = checkArenaDir(flags.get("dir") ?? refuse("missing-flag:dir"));
    log(`crypto paper arena aggregate-only: ok (${summaryFile}, ${scoreboardFile})`);
    return 0;
  }
  // run: every refusal below happens BEFORE any network call
  const outDir = flags.get("out-dir") ?? refuse("missing-flag:out-dir");
  assertOutsideRepoReal(outDir, repoRoot);
  const dryRunFlag = flags.get("dry-run") ?? "true";
  if (dryRunFlag !== "true") refuse("arena-is-dry-run-only");
  const v3Dir = flags.get("v3-cache-dir");
  if (v3Dir !== undefined) assertOutsideRepoReal(v3Dir, repoRoot);
  const cacheDir = flags.get("cache-dir");
  const costBps = flags.has("cost-bps") ? parseDecimal(flags.get("cost-bps")!, "cost-bps") : 50;
  const delay = flags.has("execution-delay-bars") ? parseDecimal(flags.get("execution-delay-bars")!, "execution-delay-bars") : 1;
  assertArenaFloors(costBps, delay);
  const cost = resolveCost(costBps, false);
  const engine = resolveEngine(cost, delay);
  const notional = flags.has("notional-usd") ? parseDecimal(flags.get("notional-usd")!, "notional-usd") : DEFAULT_NOTIONAL_USD;
  const nowMs = deps.nowMs ?? Date.now();
  const asOfMs = flags.has("as-of") ? parseHourUtc(flags.get("as-of"), "as-of") : latestCompletedBarMs(nowMs);
  if (asOfMs > latestCompletedBarMs(nowMs)) refuse("as-of-incomplete-hour");
  const inceptionMs = flags.has("inception") ? parseHourUtc(flags.get("inception"), "inception") : Date.parse(DEFAULT_PAPER_INCEPTION);
  if (inceptionMs < PAPER_ZONE_FROM_MS) refuse("inception-before-paper-zone");
  if (!(asOfMs > inceptionMs)) refuse("as-of-not-after-inception");
  const roster = resolveRoster(); // all roster strategies share the v2 universe
  const stress = v3Dir !== undefined ? readV3Cache(v3Dir) : undefined; // read-only; verifies the cache hash, never writes
  const pairs = resolveUniverse("v2");
  const { startMs, endMs } = planPaperWindow(asOfMs, inceptionMs);
  // ONE fetch for the whole roster
  const { candlesByPair } = await scanPublicCandles("paper", pairs, startMs, endMs, {
    nowMs,
    repoRoot,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    ...(deps.sleep ? { sleep: deps.sleep, minIntervalMs: 0 } : {}),
    ...(cacheDir !== undefined ? { cacheDir } : {}),
  });
  // the weekly BTC strategies use ONE polite public GET of completed daily bars, and only once their forward clock has started
  const weeklyBtcBars = weeklyBtcNeedsData(asOfMs, inceptionMs) ? await fetchWeeklyBtcBars(asOfMs, { ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}), ...(deps.sleep ? { sleep: deps.sleep } : {}) }) : undefined;
  const data: CryptoColumnar = buildWindowColumnar({ startMs, endMs, candlesByPair });
  assertFreshSnapshot(data, barIndexOf(data, asOfMs), Math.max(...roster.map((c) => c.spec.topK)) + 1);
  const summary = runArena({
    data,
    features: computeCryptoFeatures(data),
    asOfMs,
    inceptionMs,
    notionalUsd: notional,
    cost,
    engine,
    ...(weeklyBtcBars ? { weeklyBtcBars } : {}),
    ...(stress ? { stress: { data: stress.d, coverage: stress.coverage } } : {}),
  });
  const markdown = renderArenaScoreboard(summary);
  assertArenaMarkdownAggregateOnly(markdown);
  ensureNewPrivateDir(outDir);
  const stamp = summary.asOfBarUtc.replace(/[-:]/gu, "");
  writeFileAtomicPrivate(join(outDir, `arena-summary-${stamp}.json`), `${JSON.stringify(summary, null, 2)}\n`);
  writeFileAtomicPrivate(join(outDir, `arena-scoreboard-${stamp}.md`), markdown);
  for (const l of arenaSummaryLines(summary)) log(l);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runArenaCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e: unknown) => {
      console.error(`::error::${(e as Error).message.slice(0, 200)}`);
      process.exit(1);
    },
  );
}
