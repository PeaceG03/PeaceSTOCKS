/**
 * Delisted survivorship pull (offline): dry run makes 0 requests / 0 PUTs; a full fake run writes ONLY under delisted-survivorship/,
 * paces 12.5 s, stays in the development window, seals every phase and reaches VERIFIED_WINDOW; budget stops, injected R2 failures
 * and active-run pauses all resume to the byte-identical clean result; aborts vs gaps; aggregate-only logs. Synthetic data only.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MemoryObjectClient } from "../object-store";
import { fakeMassive, FAKE_BASE } from "./fixture.test-helper";
import { DelistedMassiveClient, DELISTED_SPACING_MS } from "./massive-delisted";
import { ACTIVE_RUN_CHECK_FAILED, createDelistedActiveRunCheck, DELISTED_PULL_WINDOW, delistedErrorKind, parseDelistedBudgetMs, pickDelistedPauseRun, runDelistedPull, type DelistedPullReport } from "./pull";
import { readRangeReplies } from "../tenmin-range-reply-dust";
import { CATALOG_MANIFEST_SCHEMA, DAILY_MANIFEST_SCHEMA, type CatalogManifest, type DailyManifest } from "./coverage";
import { delistedTenMinRanges } from "./pull";
import { catalogManifestKey, catalogPageKey, dailyManifestKey, dailyPageKey, delistedTenMinStore, DELISTED_PREFIX, readDelistedManifest, readDelistedPage } from "./store";

class FailingStore extends MemoryObjectClient {
  puts = 0;
  constructor(private readonly failAtPut?: number) {
    super();
  }
  override async put(key: string, body: Uint8Array, metadata?: Record<string, string>): Promise<void> {
    this.puts += 1;
    if (this.failAtPut !== undefined && this.puts === this.failAtPut) throw new Error("R2_PUT_FAILED:injected");
    return super.put(key, body, metadata);
  }
}

interface RunOpts {
  dry?: boolean;
  budgetMs?: number;
  activeRunCheck?: () => Promise<string | undefined>;
  setup?: (fm: ReturnType<typeof fakeMassive>) => void;
}
// the synthetic fixture lives in 2024-10..2025-12: run it under a 5-year plan floor (2-year floor behaviour: plan-window.test.ts)

async function run(store: MemoryObjectClient, o: RunOpts = {}): Promise<{ rep: DelistedPullReport; logs: string[]; fm: ReturnType<typeof fakeMassive>; sleeps: number[] }> {
  let t = 1_000_000;
  const clock = () => t;
  const sleeps: number[] = [];
  const sleep = async (ms: number) => {
    sleeps.push(ms);
    t += ms;
  };
  const fm = fakeMassive(clock);
  o.setup?.(fm);
  const client = new DelistedMassiveClient({ apiKey: "fixture-key-not-real", baseUrl: FAKE_BASE, fetchImpl: fm.fetchImpl, clock, sleep, now: () => "2026-12-02T09:00:00.000Z", retryBackoffMs: 0 });
  const logs: string[] = [];
  const workDir = mkdtempSync(join(tmpdir(), "delisted-pull-"));
  try {
    const rep = await runDelistedPull({
      r2: store,
      client,
      workDir,
      clock,
      sleep,
      now: () => "2026-12-02T09:00:00.000Z",
      log: (s) => logs.push(s),
      planLookbackYears: 5,
      ...(o.dry ? { dry: true } : {}),
      ...(o.budgetMs !== undefined ? { budgetMs: o.budgetMs } : {}),
      ...(o.activeRunCheck ? { activeRunCheck: o.activeRunCheck } : {}),
    });
    return { rep, logs, fm, sleeps };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

const snapshot = async (store: MemoryObjectClient): Promise<Map<string, string>> => {
  const out = new Map<string, string>();
  for (const k of (await store.list("")).sort()) out.set(k, Buffer.from((await store.get(k))!).toString("base64"));
  return out;
};

let cleanSnapshot: Map<string, string> | undefined;
async function clean(): Promise<{ snap: Map<string, string>; rep: DelistedPullReport; logs: string[]; fm: ReturnType<typeof fakeMassive>; store: MemoryObjectClient }> {
  const store = new MemoryObjectClient();
  const r = await run(store);
  cleanSnapshot = await snapshot(store);
  return { snap: cleanSnapshot, rep: r.rep, logs: r.logs, fm: r.fm, store };
}

test("dry run: zero Massive requests, zero PUTs, MISSING coverage, proven false", async () => {
  const store = new MemoryObjectClient();
  const { rep, fm } = await run(store, { dry: true });
  assert.equal(rep.result, "dry");
  assert.equal(fm.requests.length, 0);
  assert.equal(rep.requests, 0);
  assert.equal(rep.puts, 0);
  assert.equal((await store.list("")).length, 0);
  assert.equal(rep.coverage.status, "MISSING");
  assert.equal(rep.coverage.proven, false);
  assert.equal(rep.coverage.survivorshipDisclosure, true);
});

test("full fake run: only allowed endpoints, 12.5 s pacing, dev window only, writes only under delisted-survivorship/, VERIFIED_WINDOW", async () => {
  const { snap, rep, logs, fm, store } = await clean();
  assert.equal(rep.result, "complete", logs.join("\n"));
  assert.deepEqual(rep.catalog, { sealed: true, alreadySealed: false, pages: 2, listings: 6 });
  // required: A, B, C, G (D delisted before the window, F listed after it; the warrant is not a listing)
  assert.equal(rep.daily.required, 4);
  assert.equal(rep.daily.sealed, 4);
  assert.equal(rep.actions.sealed, 4);
  assert.equal(rep.daily.gaps + rep.actions.gaps + rep.tenmin.gaps, 0);
  assert.ok(rep.tenmin.sealed >= 4, `tenmin sealed ${rep.tenmin.sealed}`);
  assert.equal(rep.coverage.status, "VERIFIED_WINDOW", JSON.stringify(rep.coverage));
  assert.equal(rep.coverage.delistedCoverage, "VERIFIED_WINDOW");
  assert.equal(rep.coverage.proven, false);
  for (const k of snap.keys()) assert.ok(k.startsWith(`${DELISTED_PREFIX}/`), k);
  assert.ok([...snap.keys()].some((k) => k.startsWith(`${DELISTED_PREFIX}/tenmin/ranges/`)));
  assert.ok(![...snap.keys()].some((k) => k.startsWith("permanent/") || k.startsWith("intraday-holdout-top500/")));
  // endpoints + window
  for (const r of fm.requests) {
    assert.match(r.path, /^\/v3\/reference\/tickers$|^\/v2\/aggs\/ticker\/[^/]+\/range\/(1\/day|10\/minute)\/\d{4}-\d{2}-\d{2}\/\d{4}-\d{2}-\d{2}$|^\/stocks\/v1\/(splits|dividends)$/u);
    for (const d of r.path.match(/\d{4}-\d{2}-\d{2}/gu) ?? []) {
      assert.ok(d < "2026-08-27", `request date ${d} is before the sealed holdout`);
      assert.ok(d >= "2024-10-11" && d <= DELISTED_PULL_WINDOW.to, d);
    }
    if (r.path === "/v3/reference/tickers" && !r.search.includes("cursor")) assert.match(r.search, /active=false/u);
  }
  for (let i = 1; i < fm.requests.length; i += 1) assert.ok(fm.requests[i]!.at - fm.requests[i - 1]!.at >= DELISTED_SPACING_MS, `spacing at ${i}`);
  assert.equal(rep.requests, fm.requests.length);
  // aggregate-only logs
  const text = logs.join("\n");
  assert.doesNotMatch(text, /SYNDL|SYNFIGI|sec_[0-9a-f]|lst_[0-9a-f]|apiKey|fixture-key|https?:\/\/|\/v2\/|\/v3\//u);
  assert.doesNotMatch(JSON.stringify(rep), /SYNDL|SYNFIGI|sec_[0-9a-f]|lst_[0-9a-f]|fixture-key/u, "report is aggregate-only");
  // a second run is a no-op: everything already sealed
  // exact Dust read-back: catalog / daily pages and 10-minute range pages decode to the fake's exact reply bytes (every field)
  const cat = await readDelistedManifest<CatalogManifest>(store, catalogManifestKey(), CATALOG_MANIFEST_SCHEMA);
  assert.ok(cat);
  const page1 = await readDelistedPage(store, catalogPageKey(1), 1);
  assert.match(new TextDecoder().decode(page1!.body), /"delisted_utc":"2025-01-10T05:00:00Z".*"request_id":"SYNREQ-T0".*"next_url"/u);
  const b = cat.listings.find((l) => l.symbol === "SYNDLB")!;
  assert.equal(b.identity, "TICKER_ONLY");
  const d = await readDelistedManifest<DailyManifest>(store, dailyManifestKey(b.listingId), DAILY_MANIFEST_SCHEMA);
  assert.equal(d!.fetchFrom, "2024-10-11");
  assert.equal(d!.fetchTo, "2025-03-07");
  const dp = new TextDecoder().decode((await readDelistedPage(store, dailyPageKey(b.listingId, 1), 1))!.body);
  assert.match(dp, /"v":123456789012,"vw":10\.12345,.*"n":4321.*"request_id":"SYNREQ-D-SYNDLB"/u);
  const ten = await readRangeReplies(delistedTenMinStore(store, delistedTenMinRanges()), "2025-01-01", "2025-02-28", b.securityId);
  assert.ok(ten.length >= 1);
  const tb = new TextDecoder().decode(ten[0]!.reply);
  assert.match(tb, /"request_id":"SYNREQ-M-SYNDLB"/u);
  assert.ok(tb.includes(`"t":${Date.parse("2025-01-02T14:30:00Z") - 90 * 60_000}`), "extended-hours bar kept");
  assert.match(tb, /"vw":10\.01,.*"n":7/u);
  const again = await run(store);
  assert.equal(again.fm.requests.length, 0);
  assert.equal(again.rep.puts, 0);
  assert.equal(again.rep.result, "complete");
  assert.equal(again.rep.coverage.status, "VERIFIED_WINDOW");
  assert.equal(again.rep.daily.alreadySealed, 4);
  // a dry run over the complete store reads only: VERIFIED_WINDOW, 0 requests, 0 PUTs
  const dryAgain = await run(store, { dry: true });
  assert.equal(dryAgain.rep.result, "dry");
  assert.equal(dryAgain.fm.requests.length + dryAgain.rep.puts, 0);
  assert.equal(dryAgain.rep.coverage.status, "VERIFIED_WINDOW");
});

test("budget stop -> clean resumable stop; re-dispatches converge to the byte-identical clean result", async () => {
  const want = cleanSnapshot ?? (await clean()).snap;
  for (const budget of [1, 3 * DELISTED_SPACING_MS, 9 * DELISTED_SPACING_MS]) {
    const store = new MemoryObjectClient();
    const first = await run(store, { budgetMs: budget });
    assert.equal(first.rep.result, "budget", `budget ${budget}`);
    assert.notEqual(first.rep.coverage.status, "VERIFIED_WINDOW");
    let last = first.rep;
    for (let i = 0; i < 40 && last.result !== "complete"; i += 1) last = (await run(store, { budgetMs: 6 * DELISTED_SPACING_MS })).rep;
    assert.equal(last.result, "complete");
    assert.deepEqual(await snapshot(store), want, `budget ${budget}`);
  }
});

test("injected R2 PUT failures abort (never a gap) and the next run resumes to the byte-identical clean result", async () => {
  const want = cleanSnapshot ?? (await clean()).snap;
  for (const at of [1, 2, 3, 5, 8, 13, 21, 26, 30, 34, 38, 40]) {
    const store = new FailingStore(at);
    const first = await run(store);
    assert.equal(first.rep.result, "fatal", `put ${at}`);
    assert.equal(first.rep.daily.gaps + first.rep.actions.gaps, 0, "an R2 failure is never recorded as a gap");
    const second = await run(store);
    assert.equal(second.rep.result, "complete", `resume after put ${at}: ${second.logs.join(" | ")}`);
    assert.deepEqual(await snapshot(store), want, `put ${at}`);
  }
});

test("active-run pause: waits while a Massive-sharing run is active, resumes; a failed check stops before any request", async () => {
  let calls = 0;
  const store = new MemoryObjectClient();
  const paused = await run(store, { activeRunCheck: async () => ((calls += 1) <= 3 ? "ACTIVE_RUN:intraday-holdout-top500-pull.yml" : undefined) });
  assert.equal(paused.rep.result, "complete");
  assert.equal(paused.sleeps.filter((s) => s === 60_000).length, 3);
  assert.ok(paused.logs.some((l) => l.startsWith("pause:")) && paused.logs.includes("resume"));
  const store2 = new MemoryObjectClient();
  const failed = await run(store2, { activeRunCheck: async () => `${ACTIVE_RUN_CHECK_FAILED}:http-403` });
  assert.equal(failed.rep.result, "stopped");
  assert.equal(failed.fm.requests.length, 0);
  assert.equal(failed.rep.puts, 0);
  // a pause that outlasts the budget stops cleanly with BUDGET
  const store3 = new MemoryObjectClient();
  const forever = await run(store3, { budgetMs: 5 * 60_000, activeRunCheck: async () => "ACTIVE_RUN:scanner.yml" });
  assert.equal(forever.rep.result, "budget");
  assert.equal(forever.fm.requests.length, 0);
});

test("errors: 401 aborts (fatal, no gap); a daily 404 is a gap that blocks the 10-minute phase and leaves coverage PARTIAL", async () => {
  const store = new MemoryObjectClient();
  const a = await run(store, { setup: (fm) => fm.failAt.set(3, 401) });
  assert.equal(a.rep.result, "fatal");
  assert.equal(a.rep.daily.gaps, 0);
  const store2 = new MemoryObjectClient();
  const g = await run(store2, { setup: (fm) => fm.dailyStatus.set("SYNDLB", 404) });
  assert.equal(g.rep.result, "complete");
  assert.equal(g.rep.daily.gaps, 1);
  assert.equal(g.rep.tenmin.blocked, true);
  assert.equal(g.rep.tenmin.sealed, 0);
  assert.equal(g.rep.coverage.status, "PARTIAL");
  assert.equal(g.rep.coverage.proven, false);
  // the 404 heals on a later run: everything seals
  const healed = await run(store2);
  assert.equal(healed.rep.result, "complete");
  assert.equal(healed.rep.coverage.status, "VERIFIED_WINDOW");
  // transient 5xx is retried inside the client (no gap)
  const store3 = new MemoryObjectClient();
  const t = await run(store3, { setup: (fm) => fm.failAt.set(4, 503) });
  assert.equal(t.rep.result, "complete");
  assert.equal(t.rep.daily.gaps + t.rep.actions.gaps, 0);
});

test("error classes, budget parsing, pause-run picking and the GitHub active-run check", async () => {
  assert.equal(delistedErrorKind(new Error("R2_WRITE_GUARD_DELISTED:would-overwrite")), "abort");
  assert.equal(delistedErrorKind(new Error("MASSIVE_CREDENTIAL_REJECTED")), "abort");
  assert.equal(delistedErrorKind(new Error("MASSIVE_HTTP_429")), "abort");
  assert.equal(delistedErrorKind(new Error("DELISTED_MASSIVE_ENDPOINT_REFUSED:path")), "abort");
  assert.equal(delistedErrorKind(new Error("MASSIVE_HTTP_503")), "outage");
  assert.equal(delistedErrorKind(new Error("MASSIVE_NETWORK")), "outage");
  assert.equal(delistedErrorKind(new Error("MASSIVE_HTTP_404")), "gap");
  assert.equal(delistedErrorKind(new Error("DELISTED_STOP:BUDGET")), "stop");
  assert.equal(parseDelistedBudgetMs(undefined), 5 * 3_600_000 + 15 * 60_000);
  assert.equal(parseDelistedBudgetMs(" 60000 "), 60_000);
  for (const bad of ["0", "-1", "1e5", "abc", String(321 * 60_000)]) assert.throws(() => parseDelistedBudgetMs(bad), /budget-ms/u);
  assert.equal(pickDelistedPauseRun("intraday-holdout-top500-pull.yml", [{ id: 1, status: "in_progress", event: "workflow_dispatch" }], 99), "ACTIVE_RUN:intraday-holdout-top500-pull.yml");
  assert.equal(pickDelistedPauseRun("intraday-holdout-top500-pull.yml", [{ id: 1, status: "completed", event: "workflow_dispatch" }], 99), undefined);
  assert.equal(pickDelistedPauseRun("scanner.yml", [{ id: 1, status: "in_progress", event: "schedule", display_title: "Scanner restarter" }], 99), undefined);
  assert.equal(pickDelistedPauseRun("scanner.yml", [{ id: 1, status: "queued", event: "workflow_dispatch", display_title: "Scanner" }], 99), "ACTIVE_RUN:scanner.yml");
  const seen: string[] = [];
  let now = 0;
  const gh = (status: Record<string, string>) =>
    (async (input: string | URL | Request) => {
      const u = String(input);
      seen.push(u);
      const file = /workflows\/([^/]+)\/runs/u.exec(u)![1]!;
      const s = status[file];
      if (s === "403") return new Response("{}", { status: 403 });
      return new Response(JSON.stringify({ workflow_runs: s ? [{ id: 5, status: s, event: "workflow_dispatch" }] : [] }), { status: 200 });
    }) as typeof fetch;
  const env = { GITHUB_TOKEN: "t", GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "1" };
  assert.equal(await createDelistedActiveRunCheck({ env, fetchImpl: gh({ "intraday-holdout-top500-pull.yml": "in_progress" }) })(), "ACTIVE_RUN:intraday-holdout-top500-pull.yml");
  assert.equal(await createDelistedActiveRunCheck({ env, fetchImpl: gh({ "bars-only-catchup.yml": "queued" }) })(), "ACTIVE_RUN:bars-only-catchup.yml");
  assert.equal(await createDelistedActiveRunCheck({ env, fetchImpl: gh({ "scanner.yml": "403" }) })(), `${ACTIVE_RUN_CHECK_FAILED}:http-403`);
  assert.equal(await createDelistedActiveRunCheck({ env: {}, fetchImpl: gh({}) })(), `${ACTIVE_RUN_CHECK_FAILED}:no-token`);
  seen.length = 0;
  const cached = createDelistedActiveRunCheck({ env, fetchImpl: gh({}), clock: () => now });
  assert.equal(await cached(), undefined);
  assert.equal(seen.length, 3, "one call per pause workflow");
  now = 59_999;
  assert.equal(await cached(), undefined);
  assert.equal(seen.length, 3, "a clear result is cached for 60 s");
  now = 60_000;
  await cached();
  assert.equal(seen.length, 6);
});
