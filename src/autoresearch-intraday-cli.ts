/**
 * Intraday autoresearch CLI (Zone 1 dev search on stored 10-minute bars; docs/AUTORESEARCH_INTRADAY_DESIGN.md).
 *
 *   sync        --out <data-dir> [--concurrency 16]      read-only R2 GET/LIST (PEACESTOCKS_R2_READ_* keys);
 *                                                        two-phase PIT sync: dev daily bars <= 2025-12-31, then only the
 *                                                        sealed-range pages of PIT top-500 names (bounded-parallel, cap 24)
 *   cache-key   --data <data-dir> [--github-output]      manifest sha256 for actions/cache (offline)
 *   build-cache --data <data-dir> --out <cache-dir> [--manifest-sha256 <sha>]           (offline)
 *   run         --cache <cache-dir> --ledger-dir <dir> --out <report.json> [--seed 1] [--max-trials 20]
 *               [--max-seconds 600] [--cost-bps 15] [--execution-delay-bars 3] [--run-id local] [--manifest-sha256 <sha>]
 *               [--engine multi-day-v2|flat-v1]   default multi-day-v2 (12-seed catalog, anti-lock-in search,
 *                                                 overnight holds, embargoed folds); flat-v1 = the original
 *                                                 single-seed flat-by-close engine (kept for backward compatibility)
 *
 * Refuses --cost-bps < 10, --execution-delay-bars < 3, any date argument > 2026-08-26, holdout / unseal /
 * live / alert / publish arguments, a ledger inside research-ledger/ or autoresearch-ledger/, and any
 * data / cache folder inside the repo. Never trades, alerts, publishes, or writes R2.
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertOutsideRepo } from "./autoresearch/forward-data";
import { assertAutoresearchArtifactAggregateOnly } from "./autoresearch/ledger";
import { assertExecutionDelayBars, assertIntradayCost, assertIntradayDevDate, DEFAULT_COST_BPS_PER_SIDE, DEFAULT_EXECUTION_DELAY_BARS, DEFAULT_UNTRADED_CLOSE_PENALTY_BPS, HOLDOUT_END, HOLDOUT_START, INTRADAY_CACHE_VERSION } from "./autoresearch-intraday/constants";
import { loadIntradayColumnar, saveIntradayColumnar } from "./autoresearch-intraday/columnar";
import { buildIntradayColumnar, DEFAULT_INTRADAY_WINDOW, INTRADAY_SYNC_CONCURRENCY_DEFAULT, intradayDataManifestSha256, loadIntradayDaily, replyDustBarsSource, syncIntradayData, type IntradaySyncReader } from "./autoresearch-intraday/data";
import { assertIntradayLedgerDir } from "./autoresearch-intraday/ledger";
import { runIntradayLoop, type IntradayLoopSummary } from "./autoresearch-intraday/loop";
import { runIntradayMdLoop } from "./autoresearch-intraday/md-loop";

export const INTRADAY_ENGINES = ["multi-day-v2", "flat-v1"] as const;
import { assertDevSealed } from "./research-baseline-artifact";
import { ReadOnlyR2Client } from "./r2-read-client";

const REPO_TOP = fileURLToPath(new URL("..", import.meta.url));
export const INTRADAY_ARG = "INTRADAY_ARG";

function arg(args: string[], key: string, fallback?: string): string {
  const i = args.indexOf(`--${key}`);
  const v = i < 0 ? fallback : args[i + 1];
  if (v === undefined || v.startsWith("--")) throw new Error(`MISSING_ARG:${key}`);
  return v;
}
const intArg = (args: string[], key: string, fallback: string): number => {
  const raw = arg(args, key, fallback);
  if (!/^\d{1,9}$/u.test(raw)) throw new Error(`${INTRADAY_ARG}:${key}`);
  return Number(raw);
};

export function refuseUnsafeIntradayArgs(args: string[]): void {
  for (const bad of ["unseal", "--holdout", "--heldout-eval", "--evaluate-holdout", "--heldout-from", "--heldout-to", "--live", "--alerts", "--publish", "--email", "--slack", "--scan"])
    if (args.includes(bad)) throw new Error(`${INTRADAY_ARG}:refused:${bad}`);
  if (args.some((a) => /holdout-eval/u.test(a))) throw new Error(`${INTRADAY_ARG}:refused:holdout-eval`);
  for (const a of args) if (/^\d{4}-\d{2}-\d{2}$/u.test(a)) assertIntradayDevDate(a, "arg");
}

export interface IntradayReport extends IntradayLoopSummary {
  kind: "autoresearch-intraday-report";
  zone: "ZONE_1_IN_LOOP_DEV_SEARCH";
  from: string;
  developmentTo: string;
  heldOut: { from: string; to: string };
  cacheVersion: number;
  seed: number;
  coverage: Record<string, number>;
  note: string;
}

export interface IntradayCliDeps {
  reader?: IntradaySyncReader;
  env?: NodeJS.ProcessEnv;
  log?: (s: string) => void;
}

export async function autoresearchIntradayMain(args: string[], deps: IntradayCliDeps = {}): Promise<unknown> {
  refuseUnsafeIntradayArgs(args);
  const log = deps.log ?? ((s: string) => console.log(s));
  const command = args[0];
  if (command === "sync") {
    const env = deps.env ?? process.env;
    const reader =
      deps.reader ??
      new ReadOnlyR2Client({ accountId: env.PEACESTOCKS_R2_ACCOUNT_ID, bucket: env.PEACESTOCKS_R2_BUCKET, accessKeyId: env.PEACESTOCKS_R2_READ_ACCESS_KEY_ID, secretAccessKey: env.PEACESTOCKS_R2_READ_SECRET_ACCESS_KEY });
    const counts = await syncIntradayData({ reader, dest: arg(args, "out"), concurrency: intArg(args, "concurrency", String(INTRADAY_SYNC_CONCURRENCY_DEFAULT)), repoRoot: REPO_TOP, log });
    log(`intraday sync: ${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(" ")}; aggregate only`);
    return counts;
  }
  if (command === "cache-key") {
    const data = arg(args, "data");
    const sha = intradayDataManifestSha256(data);
    const env = deps.env ?? process.env;
    if (args.includes("--github-output") && env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `manifest_sha256=${sha}\ncache_version=${INTRADAY_CACHE_VERSION}\n`);
    log(`intraday cache key: v${INTRADAY_CACHE_VERSION} manifest=${sha.slice(0, 12)}`);
    return { manifestSha256: sha };
  }
  if (command === "build-cache") {
    const dataRoot = arg(args, "data");
    const out = arg(args, "out");
    assertOutsideRepo(dataRoot, REPO_TOP);
    assertOutsideRepo(out, REPO_TOP);
    const manifestSha256 = args.includes("--manifest-sha256") ? arg(args, "manifest-sha256") : intradayDataManifestSha256(dataRoot);
    const daily = await loadIntradayDaily(dataRoot);
    const data = await buildIntradayColumnar({ daily, bars: replyDustBarsSource(dataRoot), manifestSha256 });
    saveIntradayColumnar(out, data);
    log(`intraday cache: ${Object.entries(data.coverage ?? {}).map(([k, v]) => `${k}=${v}`).join(" ")}; aggregate only`);
    return data.coverage;
  }
  if (command === "run") {
    const cacheDir = arg(args, "cache");
    assertOutsideRepo(cacheDir, REPO_TOP);
    const costBpsPerSide = assertIntradayCost(Number(arg(args, "cost-bps", String(DEFAULT_COST_BPS_PER_SIDE))));
    const executionDelayBars = assertExecutionDelayBars(Number(arg(args, "execution-delay-bars", String(DEFAULT_EXECUTION_DELAY_BARS))));
    const ledgerDir = arg(args, "ledger-dir");
    assertIntradayLedgerDir(ledgerDir, REPO_TOP);
    const out = arg(args, "out");
    const seed = intArg(args, "seed", "1");
    const maxTrials = intArg(args, "max-trials", "20");
    const maxSeconds = intArg(args, "max-seconds", "600");
    const runId = arg(args, "run-id", `local-seed-${seed}`);
    const manifest = args.includes("--manifest-sha256") ? arg(args, "manifest-sha256") : undefined;
    const data = loadIntradayColumnar(cacheDir, manifest ? { expectedManifestSha256: manifest } : {});
    const engine = arg(args, "engine", "multi-day-v2");
    if (!(INTRADAY_ENGINES as readonly string[]).includes(engine)) throw new Error(`${INTRADAY_ARG}:engine`);
    const loopOptions = { data, ledgerDir: resolve(ledgerDir), seed, maxTrials, maxSeconds, runId, evalConfig: { costBpsPerSide, executionDelayBars, untradedClosePenaltyBps: DEFAULT_UNTRADED_CLOSE_PENALTY_BPS } };
    const summary: IntradayLoopSummary & { engine: string } = engine === "flat-v1" ? { ...runIntradayLoop(loopOptions), engine: "flat-v1" } : runIntradayMdLoop(loopOptions);
    const report: IntradayReport = {
      kind: "autoresearch-intraday-report",
      zone: "ZONE_1_IN_LOOP_DEV_SEARCH",
      ...summary,
      from: summary.devWindow.from,
      developmentTo: summary.devWindow.to,
      heldOut: { from: HOLDOUT_START, to: HOLDOUT_END },
      cacheVersion: INTRADAY_CACHE_VERSION,
      seed,
      coverage: data.coverage ?? {},
      note: "Exploratory in-loop intraday search on re-used development sessions (delisted coverage MISSING; survivorship disclosed). A KEEP is a hypothesis for prospective forward paper-tracking only, not evidence of an edge.",
    };
    assertAutoresearchArtifactAggregateOnly(report);
    assertDevSealed(report);
    mkdirSync(dirname(resolve(out)), { recursive: true });
    writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
    log(`autoresearch-intraday: trials=${summary.trialsThisRun} cumulative=${summary.cumulativeSearchTrials} keep=${summary.decisions.EXPLORATORY_KEEP} revert=${summary.decisions.EXPLORATORY_REVERT} reject=${summary.decisions.EXPLORATORY_REJECT_GATE} stop=${summary.stopReason} delay=${executionDelayBars} cost=${costBpsPerSide} heldOutEvaluated=false`);
    return report;
  }
  throw new Error(`${INTRADAY_ARG}:command:${String(command)}`);
}

export { DEFAULT_INTRADAY_WINDOW };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await autoresearchIntradayMain(process.argv.slice(2));
