/**
 * Run-1 follow-up: safe 403 classification (CREDENTIAL_REJECTED aborts; PLAN_WINDOW / NOT_AUTHORIZED are per-listing gaps, never
 * sealed or covered; 10 consecutive PLAN_WINDOW 403s stop the run), the Massive plan floor (skip / clamp, honest PARTIAL,
 * verifiedFrom), and the LIST-indexed startup / finish (R2 GETs are O(existing manifests), and a halted phase breaks at once).
 * Offline, synthetic data only.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MemoryObjectClient } from "../object-store";
import { evaluateDelistedCoverage, evaluateDelistedCoverageVerified, loadDelistedCoverageState, type DelistedCoverageState } from "./coverage";
import { listingIdOf, type DelistedListing } from "./catalog";
import { fakeMassive, FAKE_BASE } from "./fixture.test-helper";
import { classifyMassive403, DelistedMassiveClient, massive403Of, massiveRequestIdOf, sanitizeRequestId } from "./massive-delisted";
import {
  DELISTED_FLAGGED_STOPS,
  DELISTED_NOT_AUTHORIZED_STREAK,
  DELISTED_PLAN_WINDOW_STREAK,
  delistedErrorKind,
  delistedPlanFloor,
  delistedVerifiableFrom,
  delistedTenMinRanges,
  errorClass,
  parseDelistedPlanLookbackYears,
  planDelistedDaily,
  NOT_AUTHORIZED_CONSECUTIVE,
  PLAN_WINDOW_CONSECUTIVE,
  runDelistedPull,
  STORED_PAGE_REQUEST_MISMATCH,
  type DelistedPullReport,
} from "./pull";

const enc = new TextEncoder();
const PLAN_BODY = '{"status":"NOT_AUTHORIZED","request_id":"body-req-9","message":"Your plan doesn\'t include this data timeframe. Please upgrade your plan."}';
const ENTITLE_BODY = '{"status":"NOT_AUTHORIZED","request_id":"x","message":"You are not authorized for this ticker SYNSECRET."}';
const KEY_BODY = '{"status":"ERROR","request_id":"k1","message":"Unknown API Key"}';
const r403 = (body: string, headers: Record<string, string> = {}) => new Response(body, { status: 403, headers });

/** Fails (once) the first daily manifest PUT after the armed flag is set, like an R2 outage between a page PUT and its manifest PUT. */
class ManifestPutFailStore extends MemoryObjectClient {
  armed = false;
  failed = 0;
  override async put(key: string, body: Uint8Array, metadata?: Record<string, string>): Promise<void> {
    if (this.armed && /\/daily\/[^/]+\/manifest\.json$/u.test(key)) {
      this.armed = false;
      this.failed += 1;
      throw new Error("R2_PUT_500");
    }
    return super.put(key, body, metadata);
  }
}

class CountingStore extends MemoryObjectClient {
  gets: string[] = [];
  lists: string[] = [];
  override async get(key: string): Promise<Uint8Array | undefined> {
    this.gets.push(key);
    return super.get(key);
  }
  override async list(prefix: string): Promise<string[]> {
    this.lists.push(prefix);
    return super.list(prefix);
  }
}

/** A fake Massive: the shared fixture, with an optional per-request override (daily replies by symbol / any request). */
async function pull(store: MemoryObjectClient, o: { now?: string; years?: 2 | 5; override?: (url: URL) => Response | undefined; dry?: boolean } = {}): Promise<{ rep: DelistedPullReport; logs: string[]; requests: Array<{ path: string; search: string }> }> {
  let t = 1_000_000;
  const clock = () => t;
  const sleep = async (ms: number) => void (t += ms);
  const fm = fakeMassive(clock);
  const requests: Array<{ path: string; search: string }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const forced = o.override?.(url);
    if (forced) {
      requests.push({ path: url.pathname, search: url.search });
      return forced;
    }
    const before = fm.requests.length;
    const res = await fm.fetchImpl(input, init);
    if (fm.requests.length > before) requests.push(fm.requests.at(-1)!);
    return res;
  }) as typeof fetch;
  const now = o.now ?? "2026-12-02T09:00:00.000Z";
  const client = new DelistedMassiveClient({ apiKey: "fixture-key-not-real", baseUrl: FAKE_BASE, fetchImpl, clock, sleep, now: () => now, retryBackoffMs: 0 });
  const logs: string[] = [];
  const workDir = mkdtempSync(join(tmpdir(), "delisted-plan-"));
  try {
    const rep = await runDelistedPull({ r2: store, client, workDir, clock, sleep, now: () => now, log: (s) => logs.push(s), planLookbackYears: o.years ?? 5, ...(o.dry ? { dry: true } : {}) });
    return { rep, logs, requests };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
const dailyOf = (sym: string) => (url: URL) => url.pathname.startsWith(`/v2/aggs/ticker/${sym}/range/1/day/`);
const safeLogs = (logs: string[]) => {
  const all = logs.join("\n");
  assert.doesNotMatch(all, /SYN|api\.massive|massive\.com|fixture-key|apiKey|timeframe|upgrade|Unknown API|\/v2\/|\/v3\/|\/stocks\//u, "aggregate-only logs");
};

/** n synthetic CS listings (one catalog page) delisted inside the window; every listing has a list date in 2025. */
function bigCatalog(n: number) {
  const tickers = Array.from({ length: n }, (_, i) => ({ ticker: `SYNBIG${String(i).padStart(4, "0")}`, type: "CS", active: false, market: "stocks", locale: "us", primary_exchange: "XNAS", share_class_figi: `SYNBIGFIGI${i}`, list_date: "2025-03-03", delisted_utc: "2025-06-02T04:00:00Z" }));
  return (url: URL): Response | undefined =>
    url.pathname === "/v3/reference/tickers" ? new Response(enc.encode(JSON.stringify({ results: tickers, status: "OK", request_id: "SYN-BIG", count: n })), { status: 200 }) : undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// 1. classification + redaction
// ---------------------------------------------------------------------------------------------------------------

test("403 classification: credential first, then plan window, else NOT_AUTHORIZED; request ids sanitized", () => {
  for (const b of [KEY_BODY, "invalid api key", "API key is disabled", '{"message":"apiKey revoked"}'.replace("apiKey", "api key"), "authentication failed", "credentials rejected"]) assert.equal(classifyMassive403(b), "CREDENTIAL_REJECTED", b);
  for (const b of [PLAN_BODY, "upgrade required", "not entitled to this data", "historical data beyond 2 years", "NOT_AUTHORIZED: timeframe", "Your plan doesn't include"]) assert.equal(classifyMassive403(b), "PLAN_WINDOW", b);
  for (const b of [ENTITLE_BODY, "", "{}", "Forbidden", '{"status":"NOT_AUTHORIZED"}']) assert.equal(classifyMassive403(b), "NOT_AUTHORIZED", b);
  assert.equal(sanitizeRequestId("abc-DEF_1.2"), "abc-DEF_1.2");
  for (const bad of [undefined, 7, "", "a".repeat(65), "has space", "x/y", "k=v&apiKey=s", "<script>"]) assert.equal(sanitizeRequestId(bad), "none", String(bad));
  assert.equal(massiveRequestIdOf(new Headers({ "x-request-id": "hdr-1" }), PLAN_BODY), "hdr-1");
  assert.equal(massiveRequestIdOf(new Headers({ "request-id": "hdr-2" }), PLAN_BODY), "hdr-2");
  assert.equal(massiveRequestIdOf(new Headers(), PLAN_BODY), "body-req-9");
  assert.equal(massiveRequestIdOf(new Headers({ "x-request-id": "bad id!" }), PLAN_BODY), "none");
  assert.equal(massiveRequestIdOf(new Headers(), "not json"), "none");
  assert.equal(massive403Of(new Error("MASSIVE_HTTP_403:PLAN_WINDOW:requestId=a1"))?.cls, "PLAN_WINDOW");
  assert.equal(massive403Of(new Error("MASSIVE_HTTP_403")), undefined);
  assert.equal(massive403Of(new Error("MASSIVE_HTTP_403:PLAN_WINDOW:requestId=a b")), undefined);
  // kinds: plan window / not authorized are gaps; a credential 403 and an unclassified 403 abort; 401 aborts
  assert.equal(delistedErrorKind(new Error("MASSIVE_HTTP_403:PLAN_WINDOW:requestId=none")), "gap");
  assert.equal(delistedErrorKind(new Error("MASSIVE_HTTP_403:NOT_AUTHORIZED:requestId=none")), "gap");
  assert.equal(delistedErrorKind(new Error("MASSIVE_HTTP_403:CREDENTIAL_REJECTED:requestId=none")), "abort");
  assert.equal(delistedErrorKind(new Error("MASSIVE_HTTP_403")), "abort");
  assert.equal(delistedErrorKind(new Error("MASSIVE_CREDENTIAL_REJECTED")), "abort");
  assert.equal(errorClass(new Error("MASSIVE_HTTP_403:CREDENTIAL_REJECTED:requestId=zz")), "MASSIVE_HTTP_403:CREDENTIAL_REJECTED");
  assert.equal(errorClass(new Error("MASSIVE_HTTP_404")), "MASSIVE_HTTP_404");
});

test("client: a 403 error carries class + sanitized request id only (no body, ticker, URL or key); not retried", async () => {
  let n = 0;
  for (const [body, headers, want] of [
    [PLAN_BODY, { "x-request-id": "r-1" }, "MASSIVE_HTTP_403:PLAN_WINDOW:requestId=r-1"],
    [ENTITLE_BODY, {}, "MASSIVE_HTTP_403:NOT_AUTHORIZED:requestId=x"],
    [KEY_BODY, { "x-request-id": "evil/../id" }, "MASSIVE_HTTP_403:CREDENTIAL_REJECTED:requestId=none"],
  ] as const) {
    const c = new DelistedMassiveClient({ apiKey: "sekrit-key", baseUrl: FAKE_BASE, minRequestIntervalMs: 0, retryBackoffMs: 0, fetchImpl: (async () => ((n += 1), r403(body, headers))) as unknown as typeof fetch });
    const d = DelistedMassiveClient.dailyFirst("SYNSECRET", "2025-01-02", "2025-01-03");
    const err = await c.getPage(d.path, d.params).then(() => undefined, (e: Error) => e);
    assert.equal(err?.message, want);
    assert.doesNotMatch(err!.message, /SYNSECRET|sekrit|massive\.com|\/v2\/|timeframe|Unknown/u);
    assert.equal(c.requests, 1, "a 403 is never retried");
  }
  assert.equal(n, 3);
});

// ---------------------------------------------------------------------------------------------------------------
// 2. per-listing 403 gaps, circuit breaker, credential abort
// ---------------------------------------------------------------------------------------------------------------

test("per-listing PLAN_WINDOW / NOT_AUTHORIZED 403: a counted gap, no manifest, never covered; the run goes on; aggregate log line", async () => {
  for (const [body, cls] of [[PLAN_BODY, "PLAN_WINDOW"], [ENTITLE_BODY, "NOT_AUTHORIZED"]] as const) {
    const store = new MemoryObjectClient();
    const { rep, logs, requests } = await pull(store, { override: (u) => (dailyOf("SYNDLB")(u) ? r403(body, { "x-request-id": "req-7" }) : undefined) });
    assert.equal(rep.result, "complete", cls);
    assert.equal(rep.daily.sealed, 3);
    assert.equal(rep.daily.gaps, 1);
    assert.equal(rep.daily.planWindowGaps, cls === "PLAN_WINDOW" ? 1 : 0);
    assert.equal(rep.daily.notAuthorizedGaps, cls === "NOT_AUTHORIZED" ? 1 : 0);
    assert.equal(rep.actions.sealed, 4, "the other phases still run");
    assert.equal(rep.tenmin.blocked, true, "an open daily gap blocks the 10-minute phase");
    const cat = (await store.list("delisted-survivorship/daily/")).filter((k) => k.endsWith("/manifest.json"));
    assert.equal(cat.length, 3, "the 403 listing is not sealed (not even as empty)");
    assert.equal(rep.coverage.status, "PARTIAL");
    assert.ok(rep.coverage.reasons.includes("daily-missing"));
    assert.ok(logs.includes(`massive 403: class=${cls} phase=daily requestId=req-7`), logs.join("\n"));
    assert.equal(requests.filter((r) => r.path.includes("/range/1/day/")).length, 4);
    safeLogs(logs);
    // the next dispatch (the provider now serves it) fills the gap and verifies
    const again = await pull(store);
    assert.equal(again.rep.daily.sealed, 1);
    assert.equal(again.rep.coverage.status, "VERIFIED_WINDOW", cls);
  }
});

test("CREDENTIAL_REJECTED 403 aborts at once (fatal), like 401", async () => {
  const store = new MemoryObjectClient();
  const { rep, logs, requests } = await pull(store, { override: (u) => (u.pathname.includes("/range/1/day/") ? r403(KEY_BODY) : undefined) });
  assert.equal(rep.result, "fatal");
  assert.equal(rep.stopReason, "MASSIVE_HTTP_403:CREDENTIAL_REJECTED");
  assert.equal(requests.filter((r) => r.path.includes("/range/1/day/")).length, 1, "nothing after the rejected request");
  assert.equal(requests.filter((r) => r.path.startsWith("/stocks/")).length, 0);
  assert.equal(rep.daily.sealed + rep.daily.gaps, 0);
  assert.equal(rep.daily.pending, 4);
  assert.equal(rep.actions.pending, 4);
  assert.ok(logs.includes("massive 403: class=CREDENTIAL_REJECTED phase=daily requestId=k1"));
  assert.ok(logs.includes("abort: MASSIVE_HTTP_403:CREDENTIAL_REJECTED"));
  safeLogs(logs);
});

test(`${DELISTED_PLAN_WINDOW_STREAK} consecutive PLAN_WINDOW 403s stop the run (PLAN_WINDOW_CONSECUTIVE, flagged exit), nothing sealed as empty; a success resets the streak`, async () => {
  const store = new MemoryObjectClient();
  const big = bigCatalog(14);
  const { rep, requests, logs } = await pull(store, { override: (u) => big(u) ?? (u.pathname.includes("/range/1/day/") ? r403(PLAN_BODY) : undefined) });
  assert.equal(rep.result, "stopped");
  assert.equal(rep.stopReason, PLAN_WINDOW_CONSECUTIVE);
  assert.ok(DELISTED_FLAGGED_STOPS.has(rep.stopReason!), "main() exits 1");
  const daily = requests.filter((r) => r.path.includes("/range/1/day/")).length;
  assert.equal(daily, DELISTED_PLAN_WINDOW_STREAK, "the 11th listing is never requested");
  assert.equal(rep.daily.planWindowGaps, DELISTED_PLAN_WINDOW_STREAK);
  assert.equal(rep.daily.gaps, DELISTED_PLAN_WINDOW_STREAK);
  assert.equal(rep.daily.pending, 14 - DELISTED_PLAN_WINDOW_STREAK);
  assert.equal(requests.filter((r) => r.path.startsWith("/stocks/")).length, 0, "no later phase");
  assert.equal(rep.actions.pending, 14);
  assert.ok(logs.some((l) => l.startsWith(`stop: ${DELISTED_PLAN_WINDOW_STREAK} consecutive PLAN_WINDOW 403s`)));
  safeLogs(logs);
  // alternating success / plan-window never trips the breaker
  const alt = new MemoryObjectClient();
  let k = 0;
  const r2 = await pull(alt, { override: (u) => big(u) ?? (u.pathname.includes("/range/1/day/") && (k += 1) % 2 === 0 ? r403(PLAN_BODY) : undefined) });
  assert.notEqual(r2.rep.stopReason, PLAN_WINDOW_CONSECUTIVE);
  assert.equal(r2.rep.daily.planWindowGaps, 7);
  assert.equal(r2.rep.daily.sealed, 7);
});

// ---------------------------------------------------------------------------------------------------------------
// 3. plan floor
// ---------------------------------------------------------------------------------------------------------------

test("plan floor: today - years + 2 d; inputs 2 / 5 only; verifiable-from needs the full daily lookback", () => {
  assert.equal(delistedPlanFloor("2026-12-02", 2), "2024-12-04");
  assert.equal(delistedPlanFloor("2026-12-02", 5), "2021-12-04");
  assert.equal(delistedPlanFloor("2028-02-29", 2), "2026-03-02");
  assert.throws(() => delistedPlanFloor("2026-12-02", 3), /plan-lookback-years/u);
  assert.equal(parseDelistedPlanLookbackYears(undefined), 2);
  assert.equal(parseDelistedPlanLookbackYears(" "), 2);
  assert.equal(parseDelistedPlanLookbackYears("5"), 5);
  for (const bad of ["1", "3", "05", "5y", "two"]) assert.throws(() => parseDelistedPlanLookbackYears(bad), /plan-lookback-years/u, bad);
  const ranges = delistedTenMinRanges();
  assert.equal(delistedVerifiableFrom("2024-12-04", ranges), "2025-03-01");
  assert.equal(delistedVerifiableFrom("2025-01-22", ranges), "2025-05-01");
  assert.equal(delistedVerifiableFrom("2025-12-01", ranges), undefined);
  // planning: wholly before the floor -> outsidePlanWindow; straddling -> clamped (ideal start kept)
  const l = (sym: string, listDate: string | undefined, delistedAt: string): DelistedListing => ({ listingId: listingIdOf(`sec_${sym}`, sym, `${delistedAt}T05:00:00Z`), securityId: `sec_${sym}`, providerSecurityId: sym, identity: "SHARE_CLASS_FIGI", symbol: sym, assetType: "STOCK", exchange: "XNAS", ...(listDate ? { listDate } : {}), delistedAt, delistedUtc: `${delistedAt}T05:00:00Z`, delistingReason: "x", page: 1, index: 0 });
  const plan = planDelistedDaily([l("SYNP1", undefined, "2024-11-29"), l("SYNP2", undefined, "2025-03-07"), l("SYNP3", "2025-02-03", "2025-04-01")], "2024-12-04");
  const by = new Map(plan.map((p) => [p.listing.symbol, p]));
  assert.deepEqual([by.get("SYNP1")!.outsidePlanWindow, by.get("SYNP1")!.clampedFromPlanFloor], [true, false]);
  assert.deepEqual([by.get("SYNP2")!.fetchFrom, by.get("SYNP2")!.idealFrom, by.get("SYNP2")!.clampedFromPlanFloor], ["2024-12-04", "2024-10-11", true]);
  assert.deepEqual([by.get("SYNP3")!.fetchFrom, by.get("SYNP3")!.clampedFromPlanFloor, by.get("SYNP3")!.outsidePlanWindow], ["2025-02-03", false, false]);
  assert.equal(planDelistedDaily([l("SYNP1", undefined, "2024-11-29")]).length, 1, "no floor: unchanged plan");
});

test("2-year floor: a listing wholly before it is never requested (outsidePlanWindow); a straddling one is clamped and marked; coverage stays PARTIAL; verifiedFrom is honest", async () => {
  const store = new MemoryObjectClient();
  // floor 2025-01-22: SYNDLA (to 2025-01-10) is outside, SYNDLB (2024-10-11 .. 2025-03-07) is clamped, SYNDLC / SYNDLG untouched
  const { rep, logs, requests } = await pull(store, { now: "2027-01-20T09:00:00.000Z", years: 2 });
  assert.equal(rep.plan.floor, "2025-01-22");
  assert.equal(rep.daily.outsidePlanWindow, 1);
  assert.equal(rep.daily.clampedFromPlanFloor, 1);
  assert.equal(rep.daily.sealed, 3);
  const daily = requests.filter((r) => r.path.includes("/range/1/day/"));
  assert.equal(daily.length, 3);
  assert.ok(!daily.some((r) => r.path.includes("SYNDLA")), "0 Massive calls for the outside listing");
  assert.ok(daily.some((r) => r.path.includes("/SYNDLB/range/1/day/2025-01-22/2025-03-07")), "clamped to the floor");
  assert.ok(daily.every((r) => !/\/range\/1\/day\/2024-/u.test(r.path)), "nothing before the floor is requested");
  const cat = await store.list("delisted-survivorship/daily/");
  const bKey = cat.find((k) => k.endsWith("/manifest.json") && /daily\/[^/]+\/manifest/u.test(k))!;
  assert.ok(bKey);
  const manifests = await Promise.all(cat.filter((k) => k.endsWith("/manifest.json")).map((k) => store.get(k).then((b) => JSON.parse(new TextDecoder().decode(b!)) as Record<string, unknown>)));
  const clamped = manifests.filter((m) => m.clampedFromPlanFloor === true);
  assert.equal(clamped.length, 1);
  assert.deepEqual([clamped[0]!.requestedFrom, clamped[0]!.idealFrom, clamped[0]!.fetchFrom], ["2025-01-22", "2024-10-11", "2025-01-22"]);
  assert.ok(manifests.filter((m) => m !== clamped[0]).every((m) => !("clampedFromPlanFloor" in m)));
  // ranges that start before the floor are not sealed; later ones are
  assert.equal(rep.tenmin.beforePlanFloor, 2);
  assert.ok(requests.filter((r) => r.path.includes("/range/10/minute/")).every((r) => !/minute\/(2024-|2025-01-)/u.test(r.path)));
  assert.equal(rep.coverage.status, "PARTIAL");
  for (const why of ["daily-outside-plan-window", "daily-plan-window-clamped", "tenmin-range-missing"]) assert.ok(rep.coverage.reasons.includes(why), why);
  assert.equal(rep.coverage.counts.dailyOutsidePlanWindow, 1);
  assert.equal(rep.coverage.counts.dailyPlanWindowClamped, 1);
  assert.equal(rep.coverage.proven, false);
  // honest in-plan view: [2025-05-01, 2025-12-31] fully verifies, but never replaces the window's status
  assert.equal(rep.plan.verifiedFrom, "2025-05-01");
  assert.ok(logs.includes("verifiedFrom=2025-05-01"));
  assert.ok(logs.some((l) => l.startsWith("coverage in-plan 2025-05-01..2025-12-31: delistedCoverage=VERIFIED_WINDOW")));
  assert.ok(logs.some((l) => l.startsWith("coverage 2024-11-25..2025-12-31: delistedCoverage=PARTIAL")));
  safeLogs(logs);
  // re-dispatch: idempotent, 0 Massive requests, same PARTIAL
  const again = await pull(store, { now: "2027-01-20T09:00:00.000Z", years: 2 });
  assert.equal(again.requests.length, 0);
  assert.equal(again.rep.coverage.status, "PARTIAL");
  // under a 5-year plan on the same day, the missing listing / ranges are fetched; the clamped manifest stays honestly PARTIAL
  const up = await pull(store, { now: "2027-01-20T09:00:00.000Z", years: 5 });
  assert.equal(up.rep.daily.sealed, 1);
  assert.ok(up.rep.coverage.reasons.includes("daily-plan-window-clamped"));
  assert.ok(!up.rep.coverage.reasons.includes("daily-outside-plan-window"));
});

test("evaluator: daily-outside-plan-window only for a missing manifest whose span ends before the floor; clamp matters only when it cuts the span or its lookback", () => {
  const ranges = [{ calendarFrom: "2025-03-01", calendarTo: "2025-04-30" }];
  const w = { from: "2025-03-01", to: "2025-04-30" };
  const l: DelistedListing = { listingId: listingIdOf("sec_1", "SYN1", "2025-04-10T05:00:00Z"), securityId: "sec_1", providerSecurityId: "F", identity: "SHARE_CLASS_FIGI", symbol: "SYN1", assetType: "STOCK", exchange: "XNAS", delistedAt: "2025-04-10", delistedUtc: "2025-04-10T05:00:00Z", delistingReason: "x", page: 1, index: 0 };
  const st = (fetchFrom: string, clamped: boolean, planFloor?: string): DelistedCoverageState => ({
    catalog: { sealed: true, listings: [l] },
    daily: new Map([[l.listingId, { sealed: true, gaps: 0, fetchFrom, fetchTo: "2025-04-10", sessionDates: ["2025-03-03"], barCount: 5, ...(clamped ? { clampedFromPlanFloor: true } : {}) }]]),
    actions: new Map([[l.listingId, { sealed: true, gaps: 0 }]]),
    tenmin: [{ ...ranges[0]!, sealed: true, gaps: 0, securityIds: new Set(["sec_1"]) }],
    ...(planFloor ? { planFloor } : {}),
  });
  assert.equal(evaluateDelistedCoverage(w, st("2025-01-10", true), ranges).status, "VERIFIED_WINDOW", "clamp 50 d before the span: lookback intact");
  const cut = evaluateDelistedCoverage(w, st("2025-02-01", true), ranges);
  assert.equal(cut.status, "PARTIAL");
  assert.deepEqual(cut.reasons, ["daily-plan-window-clamped"]);
  assert.equal(evaluateDelistedCoverage(w, st("2025-02-01", false), ranges).status, "VERIFIED_WINDOW", "an unclamped later start (list date) is fine");
  const missing = { ...st("2025-01-10", false, "2025-05-01"), daily: new Map() };
  assert.ok(evaluateDelistedCoverage(w, missing, ranges).reasons.includes("daily-outside-plan-window"));
  assert.ok(evaluateDelistedCoverage(w, { ...missing, planFloor: "2025-03-01" }, ranges).reasons.includes("daily-missing"));
});

// ---------------------------------------------------------------------------------------------------------------
// 4. LIST-indexed startup / finish
// ---------------------------------------------------------------------------------------------------------------

test("LIST-indexed startup + finish: 0 manifest GETs for 300 listings without manifests; the halted phase breaks at once", async () => {
  const store = new CountingStore();
  const big = bigCatalog(300);
  const { rep, requests } = await pull(store, { override: (u) => big(u) ?? (u.pathname.includes("/range/1/day/") ? r403(KEY_BODY) : undefined) });
  assert.equal(rep.result, "fatal");
  assert.equal(rep.daily.required, 300);
  assert.equal(rep.daily.pending, 300);
  assert.equal(rep.actions.pending, 300);
  assert.equal(requests.length, 2, "catalog page + the rejected daily request");
  const manifestGets = store.gets.filter((k) => /\/(daily|actions)\/[^/]+\/manifest\.json$/u.test(k));
  assert.equal(manifestGets.length, 0, "never one 404 GET per listing");
  assert.ok(store.gets.length < 40, `GETs=${store.gets.length} (catalog + range manifests; independent of the 300 listings)`);
  assert.ok(store.lists.filter((p) => p === "delisted-survivorship/daily/").length <= 2);
  assert.ok(store.lists.filter((p) => p === "delisted-survivorship/actions/").length <= 2);
});

test("LIST-indexed: GETs are O(existing manifests) on resume and in a dry run", async () => {
  const store = new CountingStore();
  const first = await pull(store);
  assert.equal(first.rep.coverage.status, "VERIFIED_WINDOW");
  store.gets = [];
  store.lists = [];
  const dry = await pull(store, { dry: true });
  assert.equal(dry.rep.coverage.status, "VERIFIED_WINDOW");
  const existing = (await store.list("delisted-survivorship/")).filter((k) => /\/(daily|actions)\/[^/]+\/manifest\.json$/u.test(k));
  assert.equal(existing.length, 8);
  const gets = store.gets.filter((k) => /\/(daily|actions)\/[^/]+\/manifest\.json$/u.test(k));
  for (const k of gets) assert.ok(existing.includes(k), "only existing manifests are read");
  // pull loop (8) + coverage load (8) + the verification pass before VERIFIED_WINDOW (8)
  assert.equal(gets.length, 24);
});

test("10-minute phase 403s: PLAN_WINDOW aborts the range unsealed and stops (flagged); NOT_AUTHORIZED is a recorded range gap (never covered)", async () => {
  const ten = (u: URL) => u.pathname.includes("/SYNDLB/range/10/minute/");
  const s1 = new MemoryObjectClient();
  const a = await pull(s1, { override: (u) => (ten(u) ? r403(PLAN_BODY, { "x-request-id": "t-1" }) : undefined) });
  assert.equal(a.rep.result, "stopped");
  assert.equal(a.rep.stopReason, "PLAN_WINDOW");
  assert.ok(DELISTED_FLAGGED_STOPS.has("PLAN_WINDOW"));
  assert.equal(a.rep.tenmin.planWindowGaps, 1);
  assert.ok(a.logs.includes("massive 403: class=PLAN_WINDOW phase=tenmin requestId=t-1"));
  assert.notEqual(a.rep.coverage.status, "VERIFIED_WINDOW");
  safeLogs(a.logs);
  const resumed = await pull(s1);
  assert.equal(resumed.rep.coverage.status, "VERIFIED_WINDOW", "the unsealed range resumes cleanly");
  const s2 = new MemoryObjectClient();
  const b = await pull(s2, { override: (u) => (ten(u) ? r403(ENTITLE_BODY) : undefined) });
  assert.equal(b.rep.result, "complete", b.rep.stopReason);
  assert.ok(b.logs.includes("tenmin: range left unsealed (every member refused NOT_AUTHORIZED)"), "a range whose only member was refused stays unsealed, not fatal");
  assert.ok(b.rep.tenmin.notAuthorizedGaps >= 1);
  assert.ok(b.rep.tenmin.gaps >= 1);
  assert.equal(b.rep.coverage.status, "PARTIAL");
  assert.ok(b.rep.coverage.reasons.includes("tenmin-gaps"), "a range with other members is sealed with the refused one as a recorded gap");
  assert.ok(b.rep.coverage.reasons.includes("tenmin-range-missing"));
  safeLogs(b.logs);
});

// ---------------------------------------------------------------------------------------------------------------
// 5. stored-page request match (Auditor: a clamped page-00001 must never seed an unclamped Starter manifest)
// ---------------------------------------------------------------------------------------------------------------

test("Auditor sequence: Basic run clamps SYNDLB, writes page-00001, manifest PUT fails (R2_PUT_500); a Starter run fails closed with STORED_PAGE_REQUEST_MISMATCH and never seals an unclamped manifest", async () => {
  const NOW = "2027-01-20T09:00:00.000Z"; // 2-year floor 2025-01-22: SYNDLB (2024-10-11..2025-03-07) is clamped
  const store = new ManifestPutFailStore();
  const basic = await pull(store, {
    now: NOW,
    years: 2,
    override: (u) => {
      if (dailyOf("SYNDLB")(u)) store.armed = true; // the next daily manifest PUT is SYNDLB's own
      return undefined;
    },
  });
  assert.equal(store.failed, 1);
  assert.equal(basic.rep.result, "fatal");
  assert.equal(basic.rep.stopReason, "R2_PUT_500");
  const keys = await store.list("delisted-survivorship/daily/");
  const pageKeys = keys.filter((k) => /page-0*1\.rdust$/u.test(k));
  const dirs = new Set(keys.map((k) => k.split("/")[2]!));
  const orphanDirs = [...dirs].filter((d) => !keys.includes(`delisted-survivorship/daily/${d}/manifest.json`));
  assert.equal(orphanDirs.length, 1, "exactly one stored page without a manifest: the clamped SYNDLB page");
  assert.ok(pageKeys.some((k) => k.includes(`/${orphanDirs[0]}/`)));
  // the Starter run (plan_lookback_years: 5, same day) must NOT reuse that page
  const starter = await pull(store, { now: NOW, years: 5 });
  assert.equal(starter.rep.result, "fatal");
  assert.equal(starter.rep.stopReason, STORED_PAGE_REQUEST_MISMATCH);
  assert.ok(starter.logs.includes(`abort: ${STORED_PAGE_REQUEST_MISMATCH}`));
  assert.ok(!starter.requests.some((r) => r.path.includes("SYNDLB") && r.path.includes("/range/1/day/")), "the mismatching listing is not re-requested or resealed");
  const after = await store.list("delisted-survivorship/daily/");
  assert.ok(!after.includes(`delisted-survivorship/daily/${orphanDirs[0]}/manifest.json`), "no manifest (clamped or unclamped) was sealed from the stored page");
  assert.notEqual(starter.rep.coverage.status, "VERIFIED_WINDOW");
  assert.equal(starter.rep.daily.pending > 0, true);
  safeLogs(starter.logs);
  // (the "window:" line names the run's window / warmup constants, never a listing's span)
  assert.doesNotMatch(starter.logs.filter((l) => !l.startsWith("window: ")).join("\n"), /2024-10-11|2025-01-22|range\/1\/day/u, "no URL or span in logs");
  // the evaluator over the store as it stands: PARTIAL, never VERIFIED_WINDOW
  const ranges = delistedTenMinRanges();
  const st = await loadDelistedCoverageState(store, { from: "2024-11-25", to: "2025-12-31" }, ranges, { planFloor: "2021-12-04" });
  const ev = await evaluateDelistedCoverageVerified(store, { from: "2024-11-25", to: "2025-12-31" }, st, ranges);
  assert.equal(ev.status, "PARTIAL");
  assert.ok(ev.reasons.includes("daily-missing"));
  // runbook: deleting the listing's stored pages (it has no manifest) lets the Starter run fetch the unclamped span and verify
  for (const k of after.filter((k) => k.includes(`/${orphanDirs[0]}/`))) await store.delete(k);
  const healed = await pull(store, { now: NOW, years: 5 });
  assert.equal(healed.rep.result, "complete");
  assert.ok(healed.requests.some((r) => r.path.includes("SYNDLB") && r.path.includes("/range/1/day/2024-10-11/2025-03-07")), "unclamped span requested from the ideal start");
  assert.equal(healed.rep.coverage.status, "VERIFIED_WINDOW");
});

test("stored-page request match: page 1 and linked pages are reused only when their recorded request equals the expected one", async () => {
  // a clean store resumes (0 requests); a store whose stored daily page 1 belongs to another span aborts on every phase kind
  const ok = new MemoryObjectClient();
  assert.equal((await pull(ok)).rep.coverage.status, "VERIFIED_WINDOW");
  assert.equal((await pull(ok)).requests.length, 0);
  // catalog page recorded under a different first request is refused too (a different ticker-list query must not seal a catalog)
  const store = new MemoryObjectClient();
  await pull(store);
  const catKey = (await store.list("delisted-survivorship/catalog/v1/pages/"))[0]!;
  const manifestKey = "delisted-survivorship/catalog/v1/manifest.json";
  await store.delete(manifestKey);
  const meta = (await store.head(catKey))!.metadata;
  const bytes = (await store.get(catKey))!;
  await store.delete(catKey);
  await store.put(catKey, bytes, { ...meta, "ds-request": "/v3/reference/tickers?market=stocks&locale=us&active=true" });
  const again = await pull(store);
  assert.equal(again.rep.result, "fatal");
  assert.equal(again.rep.stopReason, STORED_PAGE_REQUEST_MISMATCH);
  assert.equal(again.requests.length, 0, "nothing is requested or sealed from the mismatching page");
});

test(`${DELISTED_NOT_AUTHORIZED_STREAK} consecutive NOT_AUTHORIZED 403s in a phase stop the run (NOT_AUTHORIZED_CONSECUTIVE, flagged exit 1), sealed progress kept; any other outcome resets the streak`, async () => {
  assert.ok(DELISTED_FLAGGED_STOPS.has(NOT_AUTHORIZED_CONSECUTIVE), "main() exits 1");
  const store = new MemoryObjectClient();
  const big = bigCatalog(40);
  let n = 0;
  const a = await pull(store, { override: (u) => big(u) ?? (u.pathname.includes("/range/1/day/") && (n += 1) > 3 ? r403(ENTITLE_BODY, { "x-request-id": "na-1" }) : undefined) });
  assert.equal(a.rep.result, "stopped");
  assert.equal(a.rep.stopReason, NOT_AUTHORIZED_CONSECUTIVE);
  assert.equal(a.requests.filter((r) => r.path.includes("/range/1/day/")).length, 3 + DELISTED_NOT_AUTHORIZED_STREAK, "the next listing is never requested");
  assert.equal(a.rep.daily.sealed, 3, "sealed progress is preserved");
  assert.equal(a.rep.daily.notAuthorizedGaps, DELISTED_NOT_AUTHORIZED_STREAK);
  assert.equal(a.rep.daily.gaps, DELISTED_NOT_AUTHORIZED_STREAK);
  assert.equal(a.rep.daily.pending, 40 - 3 - DELISTED_NOT_AUTHORIZED_STREAK);
  assert.equal(a.requests.filter((r) => r.path.startsWith("/stocks/")).length, 0, "no later phase");
  assert.equal((await store.list("delisted-survivorship/daily/")).filter((k) => k.endsWith("/manifest.json")).length, 3);
  assert.ok(a.logs.some((l) => l.startsWith(`stop: ${DELISTED_NOT_AUTHORIZED_STREAK} consecutive NOT_AUTHORIZED 403s`)));
  assert.equal(a.rep.coverage.status, "PARTIAL");
  safeLogs(a.logs);
  // 24 refused, one success, 24 refused: never 25 in a row
  const alt = new MemoryObjectClient();
  const big49 = bigCatalog(49);
  let k = 0;
  const b = await pull(alt, { override: (u) => big49(u) ?? (u.pathname.includes("/range/1/day/") && (k += 1) !== 25 ? r403(ENTITLE_BODY) : undefined) });
  assert.notEqual(b.rep.stopReason, NOT_AUTHORIZED_CONSECUTIVE);
  assert.equal(b.rep.daily.notAuthorizedGaps, 48);
  assert.equal(b.rep.daily.sealed, 1);
  // a PLAN_WINDOW 403 or a 404 between refusals also resets it
  const mix = new MemoryObjectClient();
  const big30 = bigCatalog(30);
  let m = 0;
  const c = await pull(mix, { override: (u) => big30(u) ?? (u.pathname.includes("/range/1/day/") ? ((m += 1) % 13 === 0 ? (m % 26 === 0 ? new Response("{}", { status: 404 }) : r403(PLAN_BODY)) : r403(ENTITLE_BODY)) : undefined) });
  assert.notEqual(c.rep.stopReason, NOT_AUTHORIZED_CONSECUTIVE);
});
