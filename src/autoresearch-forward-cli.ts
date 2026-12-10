/**
 * Zone 2 forward paper-tracking CLI (aggregate-only; never alerts, trades, publishes, or writes R2).
 *
 *   plan        --ledger-dir <dir> [--github-output]       promotedCount + earliest firstScoredSessionDate
 *   sync        --ledger-dir <dir> --out <data-dir>        read-only R2 GET/LIST (PEACESTOCKS_R2_READ_* keys)
 *   build-cache --ledger-dir <dir> --data <data-dir> --out <features.jsonl> [--before <date>] [--min-bars 1000]
 *   track       --ledger-dir <dir> --out <report.json> [--cache <features.jsonl>] [--bps 10] [--require-committed]
 *   promote     --ledger-dir <dir> --source-trial-seq <n> --first-scored-session-date <date>   (local; commit + review it)
 *
 * The scoring start is derived from the ledger (earliest Champion `firstScoredSessionDate`), never
 * from a free-form date. Refuses --bps < 10, any date argument <= 2026-11-20, holdout / unseal /
 * live / alert / publish arguments, and research-ledger/. `track --require-committed` reads each
 * promoted line's commit day with `git blame --first-parent --line-porcelain` (the merge or squash
 * that landed the line on the first-parent history, typically `main`) and refuses a line that is
 * uncommitted or was committed on/after its firstScoredSessionDate. A shallow repository is
 * refused before blame. With 0 Champions `track` writes
 * {promotedCount: 0, status: "NO_PROMOTED_CHAMPIONS"} and exits 0 without any data.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertEngineCost, assertForwardDate } from "./autoresearch/constants";
import { buildForwardFeatureCache, readForwardFeatureCache, syncForwardDataFromR2 } from "./autoresearch/forward-data";
import { assertForwardReport, forwardTrackingReport, loadForwardChampions, type ForwardChampion, type ForwardReport } from "./autoresearch/forward-tracker";
import { assertAutoresearchLedgerDir, AutoresearchLedger, PROMOTED_FILE } from "./autoresearch/ledger";
import { ReadOnlyR2Client } from "./r2-read-client";
import type { ResearchSyncReader } from "./research-r2-sync";

const REPO_TOP = fileURLToPath(new URL("..", import.meta.url));
export const AUTORESEARCH_FORWARD_ARG = "AUTORESEARCH_FORWARD_ARG";
const ZERO_SHA = /^0{40}$/u;

function arg(args: string[], key: string, fallback?: string): string {
  const i = args.indexOf(`--${key}`);
  const v = i < 0 ? fallback : args[i + 1];
  if (v === undefined || v.startsWith("--")) throw new Error(`MISSING_ARG:${key}`);
  return v;
}

/**
 * UTC commit day of every line of `promotedPath` (null = not committed), via read-only
 * `git blame --first-parent --line-porcelain`. `--first-parent` dates a line by the merge or
 * squash that landed it on the checked-out first-parent history (so a Dec 1 branch commit
 * merged `--no-ff` on Dec 10 is dated Dec 10, not Dec 1). Needs full history (the workflow
 * checks out with fetch-depth 0); a shallow repository is refused explicitly.
 */
export function promotedCommitDays(repoTop: string, promotedPath: string): (string | null)[] {
  const rel = relative(resolve(repoTop), resolve(promotedPath));
  if (rel.startsWith("..") || isAbsolute(rel)) throw new Error(`${AUTORESEARCH_FORWARD_ARG}:ledger-not-in-repo`);
  if (!existsSync(promotedPath)) return [];
  const shallow = execFileSync("git", ["-C", repoTop, "rev-parse", "--is-shallow-repository"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  if (shallow === "true") throw new Error(`${AUTORESEARCH_FORWARD_ARG}:shallow-repository`);
  const out = execFileSync("git", ["-C", repoTop, "blame", "--first-parent", "--line-porcelain", "--", rel], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024 });
  const days: (string | null)[] = [];
  let sha = "";
  let time: number | undefined;
  for (const line of out.split("\n")) {
    const header = /^([0-9a-f]{40}) \d+ \d+(?: \d+)?$/u.exec(line);
    if (header) {
      sha = header[1]!;
      time = undefined;
      continue;
    }
    const ct = /^committer-time (\d+)$/u.exec(line);
    if (ct) time = Number(ct[1]);
    if (line.startsWith("\t")) {
      if (line.length === 1) continue; // blank lines are not records
      days.push(ZERO_SHA.test(sha) || time === undefined ? null : new Date(time * 1000).toISOString().slice(0, 10));
    }
  }
  return days;
}

function refuseUnsafeArgs(args: string[]): void {
  for (const bad of ["unseal", "--holdout", "--heldout-eval", "--evaluate-holdout", "--heldout-from", "--heldout-to", "--live", "--alerts", "--publish", "--email", "--slack", "--score-from"])
    if (args.includes(bad)) throw new Error(`${AUTORESEARCH_FORWARD_ARG}:refused:${bad}`);
  if (args.some((a) => /holdout-eval/u.test(a))) throw new Error(`${AUTORESEARCH_FORWARD_ARG}:refused:holdout-eval`);
  for (const a of args) if (/^\d{4}-\d{2}-\d{2}$/u.test(a)) assertForwardDate(a, "arg");
}

function earliestFirstScored(champions: readonly ForwardChampion[]): string | null {
  return champions.reduce<string | null>((min, c) => (min === null || c.firstScoredSessionDate < min ? c.firstScoredSessionDate : min), null);
}

export interface ForwardMainDeps {
  reader?: ResearchSyncReader;
  env?: NodeJS.ProcessEnv;
  repoTop?: string;
  today?: string;
  now?: () => string;
}

export async function autoresearchForwardMain(args: string[], deps: ForwardMainDeps = {}): Promise<ForwardReport | Record<string, unknown>> {
  refuseUnsafeArgs(args);
  const [command] = args;
  const repoTop = deps.repoTop ?? REPO_TOP;
  const env = deps.env ?? process.env;
  const ledgerDir = resolve(arg(args, "ledger-dir"));
  assertAutoresearchLedgerDir(ledgerDir, repoTop);
  const bps = assertEngineCost(Number(arg(args, "bps", "10")));

  if (command === "promote") {
    const seq = Number(arg(args, "source-trial-seq"));
    if (!Number.isSafeInteger(seq) || seq < 0) throw new Error(`${AUTORESEARCH_FORWARD_ARG}:source-trial-seq`);
    const first = arg(args, "first-scored-session-date");
    assertForwardDate(first, "first-scored-session-date");
    const rec = new AutoresearchLedger(ledgerDir).promote({ sourceTrialSeq: seq, firstScoredSessionDate: first, ...(deps.now ? { now: deps.now } : {}) });
    const out = { promotedSeq: rec.promotedSeq, strategyHash: rec.strategyHash, promotedAt: rec.promotedAt, firstScoredSessionDate: rec.firstScoredSessionDate };
    console.log(`autoresearch-forward: promoted seq=${rec.promotedSeq} firstScored=${rec.firstScoredSessionDate}; commit and merge before that day`);
    return out;
  }

  const requireCommitted = args.includes("--require-committed");
  const committed = requireCommitted ? promotedCommitDays(repoTop, resolve(ledgerDir, PROMOTED_FILE)) : undefined;
  const champions = loadForwardChampions(ledgerDir, committed);
  const scoreFrom = earliestFirstScored(champions);

  if (command === "plan") {
    const plan = { promotedCount: champions.length, scoreFrom: scoreFrom ?? "" };
    if (args.includes("--github-output") && env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `promoted_count=${plan.promotedCount}\nscore_from=${plan.scoreFrom}\n`);
    console.log(`autoresearch-forward plan: promotedCount=${plan.promotedCount} scoreFrom=${plan.scoreFrom || "none"}`);
    return plan;
  }
  if (command === "sync") {
    if (!scoreFrom) throw new Error(`${AUTORESEARCH_FORWARD_ARG}:no-promoted-champions`);
    const reader =
      deps.reader ??
      new ReadOnlyR2Client({
        accountId: env.PEACESTOCKS_R2_ACCOUNT_ID,
        bucket: env.PEACESTOCKS_R2_BUCKET,
        accessKeyId: env.PEACESTOCKS_R2_READ_ACCESS_KEY_ID,
        secretAccessKey: env.PEACESTOCKS_R2_READ_SECRET_ACCESS_KEY,
      });
    return { ...(await syncForwardDataFromR2({ reader, dest: arg(args, "out"), scoreFrom, repoRoot: repoTop })) };
  }
  if (command === "build-cache") {
    if (!scoreFrom) throw new Error(`${AUTORESEARCH_FORWARD_ARG}:no-promoted-champions`);
    const before = args.includes("--before") ? arg(args, "before") : undefined;
    const minBarsRaw = arg(args, "min-bars", "1000");
    if (!/^\d{1,7}$/u.test(minBarsRaw) || Number(minBarsRaw) < 1) throw new Error(`${AUTORESEARCH_FORWARD_ARG}:min-bars`);
    const meta = await buildForwardFeatureCache({
      dataRoot: arg(args, "data"),
      outFile: arg(args, "out"),
      scoreFrom,
      repoRoot: repoTop,
      minBars: Number(minBarsRaw),
      ...(before ? { before } : {}),
      ...(deps.today ? { today: deps.today } : {}),
    });
    return { sessionCount: meta.sessionCount, pendingSessions: meta.pendingSessions, scoreFrom: meta.scoreFrom };
  }
  if (command === "track") {
    const out = arg(args, "out");
    let sessions;
    if (champions.length > 0) {
      const { meta, sessions: loaded } = await readForwardFeatureCache(arg(args, "cache"));
      if (scoreFrom && meta.scoreFrom > scoreFrom) throw new Error(`${AUTORESEARCH_FORWARD_ARG}:cache-starts-after-first-scored`);
      sessions = loaded;
    }
    const report = forwardTrackingReport({ champions, costBpsPerSide: bps, ...(sessions ? { sessions } : {}) });
    assertForwardReport(report);
    mkdirSync(dirname(resolve(out)), { recursive: true });
    writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
    console.log(
      `autoresearch-forward: status=${report.status} promotedCount=${report.promotedCount} sessions=${report.forwardWindow.sessions} insufficient=${report.statusCounts.FORWARD_TRACKING_INSUFFICIENT_DAYS} fail=${report.statusCounts.FORWARD_TRACKING_FAIL} candidate=${report.statusCounts.FORWARD_TRACKING_CANDIDATE} heldOutEvaluated=false`,
    );
    return report;
  }
  throw new Error(`${AUTORESEARCH_FORWARD_ARG}:unknown-command:${String(command)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await autoresearchForwardMain(process.argv.slice(2));
