// Daily-bars gap refill in Actions (.github/workflows/gap-refill.yml); replaces the box watcher + refill-run.
// Plan = sessions the coverage check reports missing right now (never touches stored ones; GuardedClient never
// replaces or deletes). Start requires Net's frozen config committed on PeaceSTOCKS-Net main. One Massive key user:
// while this workflow has a run in progress the history gate reads as held (src/tenmin-gate.ts), and every Massive
// request / write waits while any other non-idle scanner.yml run is active or a guard window is near. The workflow
// re-dispatches tenmin_history when done (release). Logs: counts and PASS/FAIL only.
import { pathToFileURL } from "node:url";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { R2ObjectClient, type ObjectClient } from "./object-store";
import { MassiveMarketProvider } from "./massive-provider";
import { checkDailyBarsCoverage } from "./daily-bars-coverage";
import { isIdleScannerRun } from "./scan-yield";
import { refill, verifySessions } from "./gap-refill-lib";
import { US_EQUITY_MARKET_CALENDAR } from "./us-calendar";
import { timedFetch } from "./oct2024-tenmin-oneoff";
import { reportPart } from "./health-checkins";

export type NetFreeze = { ok: true; commit: string } | { ok: false; reason: string };

/** Pure: frozen-config verdict from the contents + commits API responses. */
export function netFreezeVerdict(contentStatus: number, contentB64: string | undefined, commitSha: string | undefined): NetFreeze {
  if (contentStatus === 404) return { ok: false, reason: "NET_FREEZE_MISSING" };
  if (contentStatus !== 200) return { ok: false, reason: `NET_FREEZE_CHECK_FAILED:http-${contentStatus}` };
  if (!Buffer.from(contentB64 ?? "", "base64").toString("utf8").trim()) return { ok: false, reason: "NET_FREEZE_EMPTY" };
  if (!commitSha) return { ok: false, reason: "NET_FREEZE_NO_COMMIT" };
  return { ok: true, commit: commitSha };
}

/** Pure: the Runner's as-of day is ready when it is not a trading day or its daily Dust is stored. */
export function asOfVerdict(kind: string, stored: boolean): "PASS" | "ASOF_NOT_STORED" {
  return kind === "CLOSED" || stored ? "PASS" : "ASOF_NOT_STORED";
}

/** Pure: guard windows 05:12–06:15Z / 09:12–10:15Z (3 min lead). */
export function inRefillGuard(d: Date): boolean {
  const m = d.getUTCHours() * 60 + d.getUTCMinutes();
  return (m >= 312 && m < 375) || (m >= 552 && m < 615);
}

/**
 * Pure: the reason to pause before a Massive request / write, or undefined. After a scan (--after-scan)
 * the refill runs inside that scan's own job: its own run is not "another active scanner run", and the
 * guard windows (which protect that very scan's key slot) do not apply.
 */
export function refillPauseReason(
  now: Date,
  runs: readonly { id?: number; status: string; display_title?: string }[] | { error: string },
  afterScan?: { readonly ownRunId: number },
): string | undefined {
  if (!afterScan && inRefillGuard(now)) return "GUARD_WINDOW";
  if ("error" in runs) return "RUNS_CHECK_FAILED";
  // After a scan only runs actually in progress count: runs queued behind this scan's own job (the
  // peacestocks-r2-writer concurrency group) cannot start until it ends, so waiting on them never ends.
  const active = (r: { status: string }) => (afterScan ? r.status === "in_progress" : r.status !== "completed");
  return runs.some((r) => active(r) && !isIdleScannerRun(r) && !(afterScan && r.id === afterScan.ownRunId)) ? "ACTIVE_SCANNER_RUN" : undefined;
}

/**
 * Exit for a refill that stopped early. After a scan, the budget stop (DEADLINE) is the planned cap:
 * the rest is filled by the next run, so it exits 0 with a BACKLOG_REMAINS line. It is not a failure,
 * and the shared tail must not open the "needs a person" issue for it. Any other stop, and the weekly
 * refill's budget stop, still exit 4.
 */
export function refillStopExit(
  stopped: string,
  afterScan: boolean,
  progress: { fetched: number; sessions: number },
): { code: number; line: string; behind?: { remaining: number }; runsCheckFailed?: true } {
  const safe = stopped.replace(/[^A-Z0-9_]/gu, "").slice(0, 40) || "UNKNOWN";
  // Behind, not OK: health shows the remaining count (missing sessions this run did not fetch).
  if (afterScan && stopped === "DEADLINE")
    return {
      code: 0,
      line: `gap-refill: BACKLOG_REMAINS stopped=DEADLINE fetched=${progress.fetched}/${progress.sessions}`,
      behind: { remaining: Math.max(0, progress.sessions - progress.fetched) },
    };
  // After a scan the step stays green (the scan itself finished; the shared tail must not open the
  // "needs a person" issue twice); the ERROR check-in makes health raise its one issue.
  if (afterScan && stopped === DEADLINE_RUNS_CHECK_FAILED)
    return {
      code: 0,
      line: `gap-refill: STOPPED ${DEADLINE_RUNS_CHECK_FAILED} fetched=${progress.fetched}/${progress.sessions}\n::warning title=Gap refill after scan::the runs API kept failing until the budget ran out (RUNS_CHECK_FAILED); health raises the issue`,
      runsCheckFailed: true,
    };
  return { code: 4, line: `gap-refill: STOPPED ${safe} fetched=${progress.fetched}/${progress.sessions}` };
}

/** Consecutive RUNS_CHECK_FAILED pauses (the runs API kept failing) that make a budget stop non-OK. */
export const RUNS_CHECK_FAILED_REPEATED = 2;
export const DEADLINE_RUNS_CHECK_FAILED = "DEADLINE_RUNS_CHECK_FAILED" as const;

/**
 * Pure: the stop word when the budget runs out. After repeated RUNS_CHECK_FAILED pauses (Auditor, #114
 * PASS note) it is DEADLINE_RUNS_CHECK_FAILED, not the planned cap: the run waited on a broken check, so
 * it checks in as ERROR and health raises the issue, instead of a quiet BACKLOG_REMAINS exit 0.
 */
export function deadlineStopReason(runsCheckFailedStreak: number): "DEADLINE" | typeof DEADLINE_RUNS_CHECK_FAILED {
  return runsCheckFailedStreak >= RUNS_CHECK_FAILED_REPEATED ? DEADLINE_RUNS_CHECK_FAILED : "DEADLINE";
}

/** --after-scan needs the scan's own run id (GITHUB_RUN_ID); anything else fails closed. */
export function afterScanRunId(argv: readonly string[], runId: string | undefined): { readonly ownRunId: number } | undefined {
  if (!argv.includes("--after-scan")) return undefined;
  const s = runId?.trim() ?? "";
  if (!/^\d{1,20}$/u.test(s)) throw new Error("AFTER_SCAN_RUN_ID_INVALID");
  return { ownRunId: Number(s) };
}

const api = (path: string, token: string | undefined) =>
  fetch(`https://api.github.com/${path}`, { headers: { authorization: `Bearer ${token ?? ""}`, accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(30_000) });

async function netFreeze(): Promise<NetFreeze> {
  const t = process.env.NET_READ_TOKEN;
  if (!t) return { ok: false, reason: "NET_READ_TOKEN_ABSENT" };
  try {
    const c = await api("repos/PeaceG03/PeaceSTOCKS-Net/contents/config/frozen.sha256?ref=main", t);
    const body = c.ok ? ((await c.json()) as { content?: string }) : {};
    const k = await api("repos/PeaceG03/PeaceSTOCKS-Net/commits?path=config/frozen.sha256&sha=main&per_page=1", t);
    const commits = k.ok ? ((await k.json()) as { sha: string }[]) : [];
    return netFreezeVerdict(c.status, body.content, commits[0]?.sha);
  } catch { return { ok: false, reason: "NET_FREEZE_CHECK_FAILED:network" }; }
}

async function scannerRuns(): Promise<{ id?: number; status: string; display_title?: string }[] | { error: string }> {
  try {
    const r = await api(`repos/${process.env.GITHUB_REPOSITORY}/actions/workflows/scanner.yml/runs?per_page=30`, process.env.GITHUB_TOKEN);
    if (!r.ok) return { error: `http-${r.status}` };
    return ((await r.json()) as { workflow_runs: { id?: number; status: string; display_title?: string }[] }).workflow_runs;
  } catch { return { error: "network" }; }
}

/** R2 client whose every call settles (hard 120 s timeout; the 00:21Z run hung on an untimed call). */
export const counters = { r2: 0, r2Err: 0, massive: 0, massiveErr: 0, gate: 0 };
const counted = (f: typeof fetch, ok: "r2" | "massive", err: "r2Err" | "massiveErr"): typeof fetch => async (u, i) => {
  counters[ok]++;
  try { return await f(u, i); } catch (e) { counters[err]++; throw e; }
};
function r2(): ObjectClient {
  const e = process.env;
  return new R2ObjectClient({ accountId: e.PEACESTOCKS_R2_ACCOUNT_ID ?? "", bucket: e.PEACESTOCKS_R2_BUCKET ?? "", accessKeyId: e.PEACESTOCKS_R2_ACCESS_KEY_ID ?? "", secretAccessKey: e.PEACESTOCKS_R2_SECRET_ACCESS_KEY ?? "", fetchImpl: counted(timedFetch(120_000), "r2", "r2Err") });
}

function noDelete(c: ObjectClient): ObjectClient {
  const wrap = <A extends unknown[], R>(f: (...a: A) => Promise<R>) => async (...a: A): Promise<R> => {
    for (let i = 0; ; i++) { try { return await f(...a); } catch (e) { if (i >= 5) throw e; await new Promise((r) => setTimeout(r, 5_000 * (i + 1))); } }
  };
  return { get: wrap(c.get.bind(c)), put: wrap(c.put.bind(c)), head: wrap(c.head.bind(c)), list: wrap(c.list.bind(c)), delete: async () => { throw new Error("NO_DELETE"); } };
}

/** Set by main when an after-scan refill stopped on its budget (BACKLOG_REMAINS): the check-in is BEHIND. */
let behindRemaining: number | undefined;
/** Set by main when an after-scan refill ran out of budget waiting on a failing runs API: the check-in is ERROR. */
let runsCheckFailedUntilDeadline = false;

async function main(): Promise<number> {
  if (process.argv[2] === "--check-asof") {
    // Runner computes as of UTC yesterday: that session must already be stored (the scan lands it after 05:30Z).
    const asof = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const v = asOfVerdict(US_EQUITY_MARKET_CALENDAR.getSession(asof).kind, Boolean(await noDelete(R2ObjectClient.fromEnv(process.env)).head(`permanent/daily-reply-dust/${asof}/manifest.json`)));
    console.log(`as-of ${asof}: ${v}`);
    return v === "PASS" ? 0 : 2;
  }
  if (process.argv[2] === "--check") {
    const c = await checkDailyBarsCoverage(noDelete(r2()));
    const ca = (c.missingCorporateActionSessions ?? []).length;
    console.log(`coverage: ${c.ok && ca === 0 ? "PASS" : "FAIL"} missing=${c.missingSessions.length} corporate-action gaps=${ca}`);
    return c.ok && ca === 0 ? 0 : 2;
  }
  const afterScan = afterScanRunId(process.argv.slice(2), process.env.GITHUB_RUN_ID);
  if (afterScan) console.log("gap-refill: after-scan");
  const deadline = Date.now() + (strictRefillBudgetMs(process.env.REFILL_BUDGET_MS));
  const client = noDelete(r2());
  const cov = await checkDailyBarsCoverage(client);
  const sessions = [...cov.missingSessions].sort();
  console.log(`gap-refill: missing sessions=${sessions.length} corporate-action gaps=${(cov.missingCorporateActionSessions ?? []).length}`);
  if (sessions.length === 0 && (cov.missingCorporateActionSessions ?? []).length === 0) { console.log("gap-refill: PASS nothing to do"); return 0; }
  const net = await netFreeze();
  if (!net.ok) { console.log(`gap-refill: NOT_STARTED ${net.reason}`); return 3; }
  console.log("gap-refill: NET_FREEZE PASS");
  const fatal = setTimeout(() => { console.log("gap-refill: FAIL budget exceeded"); process.exit(1); }, Math.max(60_000, deadline - Date.now() + 600_000));
  fatal.unref();
  // From here this run holds the key; the workflow's release step re-dispatches the chain afterwards.
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, "held=true\n");
  let fetched = 0;
  const seen = new Set<string>();
  const beat = setInterval(() => console.log(`gap-refill: heartbeat ${JSON.stringify(counters)} fetched=${fetched}`), 60_000);
  beat.unref();
  let runsCheckFailedStreak = 0;
  const gate = async (): Promise<string | undefined> => {
    counters.gate++;
    for (;;) {
      if (Date.now() >= deadline) return deadlineStopReason(runsCheckFailedStreak);
      const why = refillPauseReason(new Date(), await scannerRuns(), afterScan);
      runsCheckFailedStreak = why === "RUNS_CHECK_FAILED" ? runsCheckFailedStreak + 1 : 0;
      if (!why) return undefined;
      if (!seen.has(`pause:${why}`)) { seen.add(`pause:${why}`); console.log(`gap-refill: pause ${why}`); }
      await new Promise((r) => setTimeout(r, 60_000));
    }
  };
  mkdirSync("refill-backup", { recursive: true });
  let backups = 0;

  const res = await refill({
    client,
    provider: new MassiveMarketProvider({ keepRawReplies: true, fetchImpl: counted(timedFetch(90_000), "massive", "massiveErr") }),
    sessions,
    actionSessions: [...new Set([...sessions, ...(cov.missingCorporateActionSessions ?? [])])].sort(),
    gate,
    log: (event) => {
      if (event === "session-fetched") { if (++fetched % 10 === 0) console.log(`gap-refill: sessions fetched=${fetched}/${sessions.length}`); return; }
      if (!seen.has(event)) { seen.add(event); console.log(`gap-refill: stage ${event.replace(/[^a-z_-]/giu, "").slice(0, 40)}`); }
    },
    onWrite: () => undefined,
    backup: (key, body) => { writeFileSync(`refill-backup/${key.replace(/\//g, "__")}.${Date.now()}`, body); backups++; },
  });
  console.log(`gap-refill: massiveRequests=${res.massiveRequests} dust=${res.dustWritten.length} packs=${res.packsWritten.length} puts=${res.puts} backups=${backups} stopped=${res.stopped ?? "no"}`);
  if (res.stopped) {
    const stop = refillStopExit(res.stopped, Boolean(afterScan), { fetched, sessions: sessions.length });
    console.log(stop.line);
    if (stop.behind) behindRemaining = stop.behind.remaining;
    if (stop.runsCheckFailed) runsCheckFailedUntilDeadline = true;
    return stop.code;
  }
  const rows = await verifySessions(client, sessions);
  const ok = rows.filter((r) => r.ok).length;
  const after = await checkDailyBarsCoverage(client);
  console.log(`gap-refill: VERIFY ${ok === sessions.length && after.ok ? "PASS" : "FAIL"} ${ok}/${sessions.length} coverageOk=${after.ok}`);
  return ok === sessions.length && after.ok ? 0 : 2;
}

/**
 * bars-only-catchup.yml runs the full missing-session refill with this flag: same fetch, write guard,
 * verify, and coverage check as the weekly refill, but no health check-in (so no health-raised issue),
 * and the workflow has no scanner dispatch, no chain release, and no alert step. Bars only.
 */
export const BARS_ONLY_FLAG = "--bars-only";

/**
 * Pure: the health check-in a gap-refill run writes, or undefined for the read-only probes (--check,
 * --check-asof check coverage for other jobs and never check in). The refill itself checks in both as
 * the weekly run (no argument) and after a scan (--after-scan), on the success and the failure path.
 */
export function refillCheckin(
  argv: readonly string[],
  outcome: { readonly code: number; readonly behind?: { readonly remaining: number }; readonly runsCheckFailed?: boolean } | { readonly fail: string },
): { state: "OK" | "ERROR" | "BEHIND"; message?: string; remaining?: number } | undefined {
  if (argv.includes(BARS_ONLY_FLAG)) return undefined;
  const afterScan = argv.includes("--after-scan");
  if (argv.length > 0 && !afterScan) return undefined;
  const tag = afterScan ? " (after-scan)" : "";
  if ("fail" in outcome) return { state: "ERROR", message: `GAP_REFILL_FAIL_${outcome.fail}${tag}` };
  if (outcome.runsCheckFailed) return { state: "ERROR", message: `GAP_REFILL_${DEADLINE_RUNS_CHECK_FAILED}${tag}` };
  if (outcome.code === 0 && outcome.behind)
    return { state: "BEHIND", message: `BACKLOG_REMAINS stopped=DEADLINE remaining=${outcome.behind.remaining}${tag}`, remaining: outcome.behind.remaining };
  return outcome.code === 0
    ? { state: "OK", ...(afterScan ? { message: "AFTER_SCAN" } : {}) }
    : { state: "ERROR", message: `GAP_REFILL_EXIT_${outcome.code}${tag}` };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  const checkIn = async (outcome: Parameters<typeof refillCheckin>[1]) => {
    const c = refillCheckin(argv, outcome);
    if (c) await reportPart(process.env, "gap-refill", c.state, c.message, {}, c.remaining === undefined ? {} : { remaining: c.remaining });
  };
  main().then(
    async (c) => {
      await checkIn({
        code: c,
        ...(behindRemaining === undefined ? {} : { behind: { remaining: behindRemaining } }),
        ...(runsCheckFailedUntilDeadline ? { runsCheckFailed: true } : {}),
      });
      process.exit(c);
    },
    async (e) => {
      const why = /REFILL_GUARD_REFUSED/u.test(String(e)) ? "GUARD_REFUSED" : "error";
      console.log(`gap-refill: FAIL ${why}`);
      await checkIn({ fail: why });
      process.exit(1);
    },
  );
}

/** REFILL_BUDGET_MS: blank -> the default; plain digits 1..86400000 -> the number; anything else throws (fail closed). */
export function strictRefillBudgetMs(value: string | undefined): number {
  const s = value?.trim() ?? "";
  if (!s) return 5 * 3_600_000;
  if (!/^\d{1,8}$/u.test(s) || Number(s) < 1 || Number(s) > 86400000) throw new Error(`REFILL_BUDGET_MS_INVALID:${JSON.stringify(s.slice(0, 20))}`);
  return Number(s);
}
