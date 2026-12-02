/**
 * Scoped dev-window pull (window_from / window_to): strict validation, scoped listings / warmup / 10-minute ranges, honest coverage
 * labelled with its exact slice, and clean reuse of broader manifests sealed by earlier (Basic) runs. Offline, synthetic data only.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MemoryObjectClient } from "../object-store";
import { evaluateDelistedCoverageVerified, loadDelistedCoverageState, type DailyManifest } from "./coverage";
import { fakeMassive, FAKE_BASE, FAKE_TICKERS } from "./fixture.test-helper";
import { DelistedMassiveClient } from "./massive-delisted";
import { delistedDailyFrom, delistedRangeInsideWindow, delistedTenMinRanges, DELISTED_PULL_WINDOW, isStrictCalendarDate, parseDelistedWindow, runDelistedPull, type DelistedPullReport } from "./pull";

const enc = new TextEncoder();
const SCOPE = { from: "2025-09-01", to: "2025-12-31" };
const FULL = { from: "2024-11-25", to: "2025-12-31" };
/** Extra synthetic listing: no list date, delisted 2025-10-15 (in the 4-month slice; its full-window span starts before a Basic floor). */
const SYNDLH = { ticker: "SYNDLH", type: "CS", share_class_figi: "SYNFIGI000H", delisted_utc: "2025-10-15T04:00:00Z" };

async function pull(store: MemoryObjectClient, o: { window?: { from: string; to: string }; years?: 2 | 5; now?: string; withH?: boolean } = {}): Promise<{ rep: DelistedPullReport; logs: string[]; requests: Array<{ path: string; search: string }> }> {
  let t = 1_000_000;
  const clock = () => t;
  const sleep = async (ms: number) => void (t += ms);
  const fm = fakeMassive(clock);
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (o.withH && url.pathname === "/v3/reference/tickers") {
      fm.requests.push({ path: url.pathname, search: url.search, at: clock() });
      const results = [...FAKE_TICKERS.flat(), SYNDLH].map((x) => ({ ...x, market: "stocks", locale: "us", primary_exchange: "XNAS", active: false }));
      return new Response(enc.encode(JSON.stringify({ results, status: "OK", request_id: "SYN-H", count: results.length })), { status: 200 });
    }
    return fm.fetchImpl(input, init);
  }) as typeof fetch;
  const now = o.now ?? "2026-12-02T09:00:00.000Z";
  const client = new DelistedMassiveClient({ apiKey: "fixture-key-not-real", baseUrl: FAKE_BASE, fetchImpl, clock, sleep, now: () => now, retryBackoffMs: 0 });
  const logs: string[] = [];
  const workDir = mkdtempSync(join(tmpdir(), "delisted-scope-"));
  try {
    const rep = await runDelistedPull({ r2: store, client, workDir, clock, sleep, now: () => now, log: (s) => logs.push(s), planLookbackYears: o.years ?? 2, ...(o.window ? { window: o.window } : {}) });
    return { rep, logs, requests: fm.requests };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
const evalOn = async (store: MemoryObjectClient, w: { from: string; to: string }, planFloor = "2024-12-04") => {
  const ranges = delistedTenMinRanges(w);
  return evaluateDelistedCoverageVerified(store, w, await loadDelistedCoverageState(store, w, ranges, { planFloor }), ranges);
};
const safeLogs = (logs: string[]) => assert.doesNotMatch(logs.join("\n"), /SYN|massive\.com|fixture-key|\/v2\//u);
const manifestOf = async (store: MemoryObjectClient, symbol: string): Promise<DailyManifest> => {
  for (const k of (await store.list("delisted-survivorship/daily/")).filter((x) => x.endsWith("/manifest.json"))) {
    const m = JSON.parse(new TextDecoder().decode((await store.get(k))!)) as DailyManifest;
    if (m.symbol === symbol) return m;
  }
  throw new Error(`no manifest ${symbol}`);
};

test("window validation: strict calendar dates inside 2024-11-25..2025-12-31, from <= to; default = the full dev window", () => {
  assert.deepEqual(parseDelistedWindow("2025-09-01", "2025-12-31"), SCOPE);
  assert.deepEqual(parseDelistedWindow(undefined, undefined), FULL);
  assert.deepEqual(parseDelistedWindow("", ""), FULL);
  assert.deepEqual(parseDelistedWindow("2024-11-25", "2024-11-25"), { from: "2024-11-25", to: "2024-11-25" });
  assert.deepEqual(parseDelistedWindow("2025-12-31", undefined), { from: "2025-12-31", to: "2025-12-31" });
  assert.deepEqual(parseDelistedWindow("2024-02-29".replace("2024", "2025").replace("02-29", "02-28"), "2025-03-01"), { from: "2025-02-28", to: "2025-03-01" });
  for (const [f, t, why] of [
    ["2024-11-24", "2025-12-31", "window-from-before-dev-window"],
    ["2024-10-11", "2025-01-31", "window-from-before-dev-window"],
    ["2025-09-01", "2026-01-01", "window-to-after-dev-window"],
    ["2025-09-01", "2026-08-27", "window-to-after-dev-window"],
    ["2026-08-27", "2026-09-30", "window-to-after-dev-window"],
    ["2025-12-31", "2025-09-01", "window-from-after-to"],
    ["2025-02-29", "2025-12-31", "window-from-invalid"],
    ["2025-04-31", "2025-12-31", "window-from-invalid"],
    ["2025-09-01", "2025-11-31", "window-to-invalid"],
    ["2025-13-01", "2025-12-31", "window-from-invalid"],
    ["2025-9-01", "2025-12-31", "window-from-invalid"],
    [" 2025-09-01", "2025-12-31", "window-from-invalid"],
    ["2025-09-01 ", "2025-12-31", "window-from-invalid"],
    ["2025-09-01", "2025-12-31\n", "window-to-invalid"],
    ["2025-09-01T00:00:00Z", "2025-12-31", "window-from-invalid"],
    ["20250901", "2025-12-31", "window-from-invalid"],
    ["2025/09/01", "2025-12-31", "window-from-invalid"],
    ["2025-09-01", "x", "window-to-invalid"],
    [" ", "2025-12-31", "window-from-invalid"],
  ] as const)
    assert.throws(() => parseDelistedWindow(f, t), new RegExp(`DELISTED_SURVIVORSHIP_PULL:${why}$`, "u"), `${JSON.stringify(f)}..${JSON.stringify(t)}`);
  assert.equal(isStrictCalendarDate("2024-02-29"), true);
  assert.equal(isStrictCalendarDate("2025-02-29"), false);
  assert.equal(delistedDailyFrom(SCOPE), "2025-07-18");
  assert.deepEqual(delistedTenMinRanges(SCOPE), [{ calendarFrom: "2025-09-01", calendarTo: "2025-10-31" }, { calendarFrom: "2025-11-01", calendarTo: "2025-12-31" }]);
  assert.equal(delistedTenMinRanges().length, 7);
  assert.equal(delistedTenMinRanges(FULL).length, 7);
  assert.equal(delistedRangeInsideWindow({ calendarFrom: "2024-11-01", calendarTo: "2024-12-31" }, FULL), true, "the first range is clipped to the dev window");
  assert.equal(delistedRangeInsideWindow({ calendarFrom: "2025-09-01", calendarTo: "2025-10-31" }, { from: "2025-09-15", to: "2025-12-31" }), false);
});

test("an invalid window fails closed before any request, write or zstd check", async () => {
  for (const w of [{ from: "2024-11-24", to: "2025-12-31" }, { from: "2025-09-01", to: "2026-08-27" }, { from: "2025-02-29", to: "2025-03-31" }, { from: "2025-12-01", to: "2025-11-01" }]) {
    const store = new MemoryObjectClient();
    let requests = 0;
    const client = new DelistedMassiveClient({ apiKey: "k", baseUrl: FAKE_BASE, fetchImpl: (async () => ((requests += 1), new Response("{}"))) as unknown as typeof fetch });
    await assert.rejects(runDelistedPull({ r2: store, client, workDir: tmpdir(), window: w, zstdVersionProbe: () => { throw new Error("zstd probed"); } }), /DELISTED_SURVIVORSHIP_PULL:window-/u, JSON.stringify(w));
    assert.equal(requests, 0);
    assert.equal((await store.list("")).length, 0);
  }
});

test("4-month scoped pull 2025-09-01..2025-12-31 on Basic: only that slice's listings, warmup from 2025-07-18, only the 2 overlapping ranges; VERIFIED_WINDOW labelled with the slice, while the full window stays PARTIAL", async () => {
  const store = new MemoryObjectClient();
  const { rep, logs, requests } = await pull(store, { window: SCOPE, years: 2 });
  assert.deepEqual(rep.window, { ...SCOPE, dailyFrom: "2025-07-18" });
  assert.equal(rep.plan.floor, "2024-12-04");
  assert.equal(rep.daily.required, 1, "only SYNDLC (listed 2025-11-20, delisted 2026-01-15) is relevant to the slice");
  assert.equal(rep.daily.clampedFromPlanFloor, 0);
  assert.equal(rep.daily.outsidePlanWindow, 0);
  const daily = requests.filter((r) => r.path.includes("/range/1/day/"));
  assert.deepEqual(daily.map((r) => r.path), ["/v2/aggs/ticker/SYNDLC/range/1/day/2025-11-20/2025-12-31"]);
  const actions = requests.filter((r) => r.path.startsWith("/stocks/"));
  assert.equal(actions.length, 2, "splits + dividends of the one required listing");
  assert.ok(actions.every((r) => r.search.includes("ticker=SYNDLC")));
  const ten = requests.filter((r) => r.path.includes("/range/10/minute/"));
  assert.ok(ten.length > 0 && ten.every((r) => /minute\/2025-1[12]-\d\d\/2025-1[12]-\d\d$/u.test(r.path)), ten.map((r) => r.path).join(","));
  for (const r of requests) for (const d of r.path.match(/\d{4}-\d{2}-\d{2}/gu) ?? []) assert.ok(d >= "2025-07-18" && d <= "2025-12-31", `${r.path} inside [dailyFrom, window.to]`);
  assert.equal(rep.tenmin.ranges, 2);
  assert.equal(rep.tenmin.partialOverlap, 0);
  assert.deepEqual((await store.list("delisted-survivorship/tenmin/ranges/")).map((k) => k.split("/")[3]).filter((v, i, a) => a.indexOf(v) === i), ["2025-11-01_2025-12-31"], "Sep-Oct has no trading required listing (vacuous): only Nov-Dec is sealed");
  assert.equal(rep.coverage.status, "VERIFIED_WINDOW");
  assert.deepEqual(rep.coverage.window, SCOPE);
  assert.equal(rep.coverage.proven, false);
  assert.ok(logs.some((l) => l.startsWith("coverage 2025-09-01..2025-12-31: delistedCoverage=VERIFIED_WINDOW")), logs.join("\n"));
  assert.ok(logs.includes("window: 2025-09-01..2025-12-31 dailyFrom=2025-07-18 tenminRanges=2 (scoped slice of the dev window, never the full window)"));
  assert.ok(!logs.some((l) => l.startsWith("coverage 2024-11-25")), "never a full-window claim");
  safeLogs(logs);
  // the full dev window on the same store: honestly PARTIAL
  const full = await evalOn(store, FULL);
  assert.equal(full.status, "PARTIAL");
  assert.ok(full.reasons.includes("daily-missing"));
  assert.ok(full.reasons.includes("tenmin-range-missing"));
  // idempotent re-dispatch of the slice: 0 requests, same verified slice
  const again = await pull(store, { window: SCOPE, years: 2 });
  assert.equal(again.requests.length, 0);
  assert.equal(again.rep.coverage.status, "VERIFIED_WINDOW");
  // a later full-window run fills the rest without touching the sealed slice ranges
  const fullRun = await pull(store, { years: 5 });
  assert.equal(fullRun.rep.tenmin.alreadySealed, 1);
  assert.equal(fullRun.rep.coverage.status, "VERIFIED_WINDOW");
});

test("reuse: a broader clamped manifest sealed by an earlier Basic full-window run (requestedFrom 2024-12-04) satisfies the slice (scopedIdealFrom 2025-07-18) with 0 requests, and the full window still reports daily-plan-window-clamped", async () => {
  const store = new MemoryObjectClient();
  const basic = await pull(store, { years: 2, withH: true });
  const h = await manifestOf(store, "SYNDLH");
  assert.deepEqual([h.clampedFromPlanFloor, h.requestedFrom, h.idealFrom, h.fetchFrom, h.fetchTo], [true, "2024-12-04", "2024-10-11", "2024-12-04", "2025-10-15"]);
  assert.equal(basic.rep.coverage.status, "PARTIAL");
  assert.ok(basic.rep.coverage.reasons.includes("daily-plan-window-clamped"));
  const scoped = await pull(store, { window: SCOPE, years: 2, withH: true });
  assert.equal(scoped.rep.daily.required, 2, "SYNDLC + SYNDLH");
  assert.equal(scoped.rep.daily.alreadySealed, 2);
  assert.equal(scoped.rep.daily.storedSpanShort, 0);
  assert.equal(scoped.requests.length, 0, "everything reused: no daily, actions or 10-minute request");
  assert.equal(scoped.rep.coverage.status, "VERIFIED_WINDOW");
  assert.deepEqual(scoped.rep.coverage.window, SCOPE);
  assert.ok(!scoped.rep.coverage.reasons.includes("daily-plan-window-clamped"));
  const full = await evalOn(store, FULL);
  assert.equal(full.status, "PARTIAL");
  assert.ok(full.reasons.includes("daily-plan-window-clamped"), "the same manifest is still clamped for the full window");
  assert.equal(await (await manifestOf(store, "SYNDLH")).checksum, h.checksum, "immutable: never rewritten");
});

test("a stored manifest whose span does NOT cover the slice is never reused or extended (storedSpanShort): no refetch, 10-minute phase blocked, PARTIAL", async () => {
  const store = new MemoryObjectClient();
  // Basic on 2027-01-20 (floor 2025-01-22) clamps SYNDLB to 2025-01-22..2025-03-07
  await pull(store, { years: 2, now: "2027-01-20T09:00:00.000Z" });
  const b = await manifestOf(store, "SYNDLB");
  assert.equal(b.fetchFrom, "2025-01-22");
  // slice 2025-01-01..2025-02-28 under Starter: SYNDLB needs 2024-11-17..2025-03-07; the stored span starts later
  const w = { from: "2025-01-01", to: "2025-02-28" };
  const r = await pull(store, { window: w, years: 5, now: "2027-01-20T09:00:00.000Z" });
  assert.equal(r.rep.daily.storedSpanShort, 1);
  assert.equal(r.requests.filter((x) => x.path.includes("/SYNDLB/range/1/day/")).length, 0, "immutable: not refetched");
  assert.equal(r.rep.tenmin.blocked, true);
  assert.equal(r.rep.coverage.status, "PARTIAL");
  assert.ok(r.rep.coverage.reasons.includes("daily-plan-window-clamped"));
});

test("a slice boundary inside a 10-minute range: that range is never sealed (partialOverlap); the inside range is", async () => {
  const store = new MemoryObjectClient();
  const w = { from: "2025-09-15", to: "2025-12-31" };
  const { rep, requests } = await pull(store, { window: w, years: 2 });
  assert.equal(rep.tenmin.ranges, 2);
  assert.equal(rep.tenmin.partialOverlap, 1);
  assert.equal(rep.tenmin.sealed, 1);
  assert.ok(!(await store.list("delisted-survivorship/tenmin/ranges/2025-09-01_2025-10-31/")).length);
  assert.ok(requests.every((x) => !x.path.includes("/range/10/minute/2025-09") && !x.path.includes("/range/10/minute/2025-10")));
  assert.deepEqual(rep.coverage.window, w);
  assert.equal(DELISTED_PULL_WINDOW.from, "2024-11-25");
});

test("CLI: --window-from / --window-to (and WINDOW_FROM / WINDOW_TO) are validated first; a bad window or flag exits before R2 / Massive", async () => {
  const { spawnSync } = await import("node:child_process");
  const run = (args: string[], env: Record<string, string> = {}) => spawnSync(process.execPath, ["--import", "tsx", "src/delisted-survivorship/pull.ts", ...args], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env } });
  const bad = run(["dry-run", "--window-from", "2024-11-24"]);
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /RESULT fatal: DELISTED_SURVIVORSHIP_PULL$/mu);
  const badEnv = run(["dry-run"], { WINDOW_FROM: "2025-09-01", WINDOW_TO: "2026-08-27" });
  assert.equal(badEnv.status, 1);
  assert.match(badEnv.stdout, /RESULT fatal: DELISTED_SURVIVORSHIP_PULL$/mu);
  const eq = run(["dry-run", "--window-to=2025-02-29"]);
  assert.equal(eq.status, 1);
  for (const args of [["dry-run", "--window-from"], ["dry-run", "--window", "2025-09-01"], ["dry-run", "--window-from", "2025-09-01", "--window-from", "2025-09-02"], ["live"]]) assert.equal(run(args).status, 64, args.join(" "));
});
