/**
 * R1-R5 hardening of the delisted survivorship pull / coverage: empty catalogs are never sealed or verified (R1), coverage verifies
 * manifests against their keys and every referenced page against its sha256 before VERIFIED_WINDOW (R2), duplicate query keys are refused
 * (R3), every fetch passes redirect: "error" (R4), and an active-run reply without a workflow_runs array fails closed (R5).
 * R6 (pit-merger) is in pit-merger.test.ts. Offline, synthetic data only.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { encodeReplyDust } from "../reply-dust";
import { MemoryObjectClient } from "../object-store";
import { listingIdOf, type DelistedListing } from "./catalog";
import { CATALOG_MANIFEST_SCHEMA, DAILY_MANIFEST_SCHEMA, evaluateDelistedCoverage, evaluateDelistedCoverageVerified, loadDelistedCoverageState, verifyDelistedPages, type CatalogManifest, type DailyManifest, type DelistedCoverageState } from "./coverage";
import { fakeMassive, FAKE_BASE } from "./fixture.test-helper";
import { classifyDelistedRequest, DelistedMassiveClient, sanitizeNextUrl } from "./massive-delisted";
import { ACTIVE_RUN_CHECK_FAILED, createDelistedActiveRunCheck, delistedTenMinRanges, DELISTED_PULL_WINDOW, runDelistedPull, type DelistedPullReport } from "./pull";
import { catalogManifestKey, catalogPageKey, dailyManifestKey, dailyPageKey, delistedTenMinStore, readDelistedManifest, writeDelistedManifest } from "./store";

const enc = new TextEncoder();
const W = DELISTED_PULL_WINDOW;

async function pull(store: MemoryObjectClient, o: { dry?: boolean; tickers?: unknown[]; activeRunCheck?: () => Promise<string | undefined> } = {}): Promise<{ rep: DelistedPullReport; requests: number; logs: string[] }> {
  let t = 1_000_000;
  const clock = () => t;
  const sleep = async (ms: number) => void (t += ms);
  const fm = fakeMassive(clock);
  const fetchImpl: typeof fetch = o.tickers
    ? ((async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname === "/v3/reference/tickers") {
          fm.requests.push({ path: url.pathname, search: url.search, at: clock() });
          return new Response(enc.encode(JSON.stringify({ results: o.tickers, status: "OK", request_id: "SYN-EMPTY", count: o.tickers!.length })), { status: 200 });
        }
        return fm.fetchImpl(input, init);
      }) as typeof fetch)
    : fm.fetchImpl;
  const client = new DelistedMassiveClient({ apiKey: "fixture-key-not-real", baseUrl: FAKE_BASE, fetchImpl, clock, sleep, now: () => "2026-12-02T09:00:00.000Z", retryBackoffMs: 0 });
  const logs: string[] = [];
  const workDir = mkdtempSync(join(tmpdir(), "delisted-hard-"));
  try {
    const rep = await runDelistedPull({ r2: store, client, workDir, clock, sleep, now: () => "2026-12-02T09:00:00.000Z", log: (s) => logs.push(s), planLookbackYears: 5, ...(o.dry ? { dry: true } : {}), ...(o.activeRunCheck ? { activeRunCheck: o.activeRunCheck } : {}) });
    return { rep, requests: fm.requests.length, logs };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

async function cleanStore(): Promise<MemoryObjectClient> {
  const store = new MemoryObjectClient();
  const { rep } = await pull(store);
  assert.equal(rep.coverage.status, "VERIFIED_WINDOW");
  return store;
}
async function copy(src: MemoryObjectClient): Promise<MemoryObjectClient> {
  const dst = new MemoryObjectClient();
  for (const k of await src.list("")) await dst.put(k, (await src.get(k))!, (await src.head(k))!.metadata);
  return dst;
}
const status = async (store: MemoryObjectClient) => {
  const ranges = delistedTenMinRanges();
  const state = await loadDelistedCoverageState(store, W, ranges);
  return evaluateDelistedCoverageVerified(store, W, state, ranges);
};
const syn = (symbol: string, extra: Record<string, unknown>) => ({ ticker: symbol, type: "CS", active: false, market: "stocks", locale: "us", primary_exchange: "XNAS", ...extra });

// ---------------------------------------------------------------------------------------------------------------
// R1
// ---------------------------------------------------------------------------------------------------------------

test("R1 pull: a 0-listing catalog and a 0-required-listing catalog are refused (not sealed, no later phase, no further request)", async () => {
  for (const [name, tickers] of [
    ["0 listings", []],
    ["0 required listings (delisted before the window / after it / warrant only)", [syn("SYNOLD", { share_class_figi: "F1", delisted_utc: "2024-06-03T05:00:00Z" }), syn("SYNNEW", { share_class_figi: "F2", list_date: "2026-02-02", delisted_utc: "2026-05-01T04:00:00Z" }), { ...syn("SYNW", { delisted_utc: "2025-02-03T05:00:00Z" }), type: "WARRANT" }]],
  ] as const) {
    const store = new MemoryObjectClient();
    const { rep, requests, logs } = await pull(store, { tickers: [...tickers] });
    assert.equal(rep.result, "fatal", name);
    assert.equal(rep.stopReason, "CATALOG_EMPTY", name);
    assert.equal(requests, 1, `${name}: only the ticker page was requested`);
    assert.equal(await store.get(catalogManifestKey()), undefined, `${name}: no immutable catalog manifest`);
    assert.equal((await store.list("")).filter((k) => !k.includes("/catalog/v1/pages/")).length, 0, `${name}: only the stored raw page`);
    assert.equal(rep.catalog.sealed, false);
    assert.equal(rep.coverage.status, "MISSING");
    assert.ok(logs.some((l) => l.startsWith("refuse:")));
    assert.doesNotMatch(logs.join("\n"), /SYN/u);
  }
});

test("R1 pull: an already-sealed empty catalog makes the pull refuse (0 requests); evaluator says PARTIAL catalog-empty, never VERIFIED_WINDOW", async () => {
  const store = new MemoryObjectClient();
  await writeDelistedManifest(store, catalogManifestKey(), { schemaVersion: CATALOG_MANIFEST_SCHEMA, provider: "massive-stocks", pages: [], results: 0, skipped: { active: 0, notUsStocks: 0, type: 0, noDelistedDate: 0 }, listings: [], sealedAt: "t" });
  const { rep, requests } = await pull(store);
  assert.equal(requests, 0);
  assert.equal(rep.result, "fatal");
  assert.equal(rep.stopReason, "CATALOG_EMPTY");
  assert.equal(rep.coverage.status, "PARTIAL");
  assert.deepEqual(rep.coverage.reasons, ["catalog-empty"]);
  assert.equal(rep.coverage.proven, false);
  const dry = await pull(store, { dry: true });
  assert.equal(dry.rep.result, "dry");
  assert.equal(dry.rep.coverage.status, "PARTIAL");
});

test("R1 evaluator: sealed catalog with 0 listings or 0 required listings -> PARTIAL catalog-empty", () => {
  const ranges = delistedTenMinRanges();
  const mk = (listings: DelistedListing[]): DelistedCoverageState => ({ catalog: { sealed: true, listings }, daily: new Map(), actions: new Map(), tenmin: [] });
  const old: DelistedListing = { listingId: listingIdOf("sec_x", "SYNOLD", "2024-06-03T05:00:00Z"), securityId: "sec_x", providerSecurityId: "F", identity: "SHARE_CLASS_FIGI", symbol: "SYNOLD", assetType: "STOCK", exchange: "XNAS", delistedAt: "2024-06-03", delistedUtc: "2024-06-03T05:00:00Z", delistingReason: "NOT_PROVIDED_BY_TICKER_LIST", page: 1, index: 0 };
  for (const state of [mk([]), mk([old])]) {
    const r = evaluateDelistedCoverage(W, state, ranges);
    assert.equal(r.status, "PARTIAL");
    assert.deepEqual(r.reasons, ["catalog-empty"]);
    assert.equal(r.coverageRatio, 0);
    assert.equal(r.proven, false);
  }
});

// ---------------------------------------------------------------------------------------------------------------
// R2
// ---------------------------------------------------------------------------------------------------------------

test("R2 evaluator: daily-empty (0 bars) and daily-no-sessions can never verify a window", () => {
  const ranges = [{ calendarFrom: "2025-01-01", calendarTo: "2025-02-28" }];
  const w = { from: "2025-01-01", to: "2025-02-28" };
  const l: DelistedListing = { listingId: listingIdOf("sec_1", "SYN1", "2025-02-10T05:00:00Z"), securityId: "sec_1", providerSecurityId: "F", identity: "SHARE_CLASS_FIGI", symbol: "SYN1", assetType: "STOCK", exchange: "XNAS", delistedAt: "2025-02-10", delistedUtc: "2025-02-10T05:00:00Z", delistingReason: "x", page: 1, index: 0 };
  const state = (d: { barCount: number; sessionDates: string[] }): DelistedCoverageState => ({
    catalog: { sealed: true, listings: [l] },
    daily: new Map([[l.listingId, { sealed: true, gaps: 0, fetchFrom: "2024-11-15", fetchTo: "2025-02-10", ...d }]]),
    actions: new Map([[l.listingId, { sealed: true, gaps: 0 }]]),
    tenmin: [{ ...ranges[0]!, sealed: true, gaps: 0, securityIds: new Set(["sec_1"]) }],
  });
  assert.equal(evaluateDelistedCoverage(w, state({ barCount: 3, sessionDates: ["2025-01-02"] }), ranges).status, "VERIFIED_WINDOW");
  const empty = evaluateDelistedCoverage(w, state({ barCount: 0, sessionDates: [] }), ranges);
  assert.equal(empty.status, "PARTIAL");
  assert.ok(empty.reasons.includes("daily-empty"));
  const none = evaluateDelistedCoverage(w, state({ barCount: 5, sessionDates: [] }), ranges);
  assert.equal(none.status, "PARTIAL");
  assert.ok(none.reasons.includes("daily-no-sessions"));
});

test("R2 store: forged 0-bar daily manifest, wrong listingId, deleted page and corrupted page are all PARTIAL with exact reasons (never VERIFIED_WINDOW)", async () => {
  const base = await cleanStore();
  const ranges = delistedTenMinRanges();
  assert.deepEqual(await verifyDelistedPages(base, W, ranges), [], "clean store verifies");
  const cat = (await readDelistedManifest<CatalogManifest>(base, catalogManifestKey(), CATALOG_MANIFEST_SCHEMA))!;
  const target = cat.listings.find((l) => l.symbol === "SYNDLB")!;
  const other = cat.listings.find((l) => l.symbol === "SYNDLA")!;
  const dKey = dailyManifestKey(target.listingId);
  const daily = (await readDelistedManifest<DailyManifest>(base, dKey, DAILY_MANIFEST_SCHEMA))!;
  const reasonsOf = async (s: MemoryObjectClient) => {
    const r = await status(s);
    assert.equal(r.status, "PARTIAL");
    assert.notEqual(r.status, "VERIFIED_WINDOW");
    assert.equal(r.proven, false);
    return r.reasons;
  };
  const forge = async (mutate: (d: Record<string, unknown>) => void): Promise<MemoryObjectClient> => {
    const s = await copy(base);
    await s.delete(dKey);
    const { checksum: _c, ...body } = daily as unknown as Record<string, unknown>;
    mutate(body);
    await writeDelistedManifest(s, dKey, body);
    return s;
  };
  // 0-bar daily manifest with a valid checksum
  assert.ok((await reasonsOf(await forge((d) => { d.barCount = 0; d.sessionDates = []; d.pages = []; }))).includes("daily-empty"));
  // sessions list forged empty while bars remain
  assert.ok((await reasonsOf(await forge((d) => void (d.sessionDates = [])))).includes("daily-no-sessions"));
  // wrong listingId / securityId in a correctly checksummed manifest at another listing's key
  assert.ok((await reasonsOf(await forge((d) => void (d.listingId = other.listingId)))).includes("daily-listing-id-mismatch"));
  assert.ok((await reasonsOf(await forge((d) => void (d.securityId = other.securityId)))).includes("daily-security-id-mismatch"));
  // forged bar count / sessions vs the stored pages
  assert.ok((await reasonsOf(await forge((d) => void (d.barCount = (d.barCount as number) + 1)))).includes("daily-barcount-mismatch"));
  assert.ok((await reasonsOf(await forge((d) => void (d.sessionDates = [...(d.sessionDates as string[]), "2025-01-06"])))).includes("daily-sessions-mismatch"));
  // deleted referenced pages: daily, catalog, 10-minute
  const noDaily = await copy(base);
  await noDaily.delete(dailyPageKey(target.listingId, 1));
  assert.ok((await reasonsOf(noDaily)).includes("daily-page-missing"));
  const noCat = await copy(base);
  await noCat.delete(catalogPageKey(2));
  assert.ok((await reasonsOf(noCat)).includes("catalog-page-missing"));
  const tenKey = (await base.list("delisted-survivorship/tenmin/")).find((k) => k.endsWith(".rdust"))!;
  const noTen = await copy(base);
  await noTen.delete(tenKey);
  assert.ok((await reasonsOf(noTen)).includes("tenmin-page-missing"));
  // corrupted pages: a different valid Dust body under the same key + metadata (sha256 / length differ)
  const corrupt = async (key: string, bodyBytes: string): Promise<MemoryObjectClient> => {
    const s = await copy(base);
    const meta = (await s.head(key))!.metadata;
    await s.delete(key);
    await s.put(key, encodeReplyDust(enc.encode(bodyBytes)), meta);
    return s;
  };
  assert.ok((await reasonsOf(await corrupt(dailyPageKey(target.listingId, 1), '{"results":[],"status":"OK"}'))).includes("daily-page-sha-mismatch"));
  assert.ok((await reasonsOf(await corrupt(catalogPageKey(1), '{"results":[]}'))).includes("catalog-page-sha-mismatch"));
  const bytes = new Uint8Array((await base.get(tenKey))!);
  bytes[bytes.length - 2] = bytes[bytes.length - 2]! ^ 0xff;
  const badTen = await copy(base);
  const tenMeta = (await badTen.head(tenKey))!.metadata;
  await badTen.delete(tenKey);
  await badTen.put(tenKey, bytes, tenMeta);
  assert.ok((await reasonsOf(badTen)).includes("tenmin-page-sha-mismatch"));
  // a manifest page ref pointing at another listing's page (right sha, wrong key) is refused
  const swap = await forge((d) => void (d.pages = (d.pages as Array<Record<string, unknown>>).map((p) => ({ ...p, key: dailyPageKey(other.listingId, 1) }))));
  assert.ok((await reasonsOf(swap)).includes("daily-page-key-mismatch"));
  // the untouched copy still verifies
  assert.equal((await status(await copy(base))).status, "VERIFIED_WINDOW");
  // a tampered catalog listing id is caught while loading
  const badCat = await copy(base);
  await badCat.delete(catalogManifestKey());
  const { checksum: _x, ...cbody } = cat as unknown as Record<string, unknown>;
  (cbody.listings as DelistedListing[])[0] = { ...(cbody.listings as DelistedListing[])[0]!, symbol: "SYNFORGED" };
  await writeDelistedManifest(badCat, catalogManifestKey(), cbody);
  assert.ok((await reasonsOf(badCat)).includes("catalog-listing-id-mismatch"));
  // delisted tenmin store is still readable through the re-rooted store (sanity for the check above)
  assert.ok((await delistedTenMinStore(base, ranges).list("permanent/tenmin-reply-dust/2025-01-01_2025-02-28/")).length > 0);
});

// ---------------------------------------------------------------------------------------------------------------
// R3 / R4 / R5
// ---------------------------------------------------------------------------------------------------------------

test("R3: duplicate query keys are refused in a request URL and in a provider next_url", async () => {
  const u = (s: string) => new URL(s, FAKE_BASE);
  for (const bad of [
    "/v2/aggs/ticker/ABC/range/1/day/2025-01-01/2025-02-01?adjusted=false&adjusted=true&sort=asc&limit=50000",
    "/v2/aggs/ticker/ABC/range/10/minute/2025-01-01/2025-02-01?adjusted=false&adjusted=false",
    "/v3/reference/tickers?market=stocks&locale=us&active=false&active=true",
    "/v3/reference/tickers?cursor=a&cursor=b",
    "/stocks/v1/splits?ticker=ABC&ticker=XYZ",
    "/stocks/v1/dividends?ticker=ABC&limit=1&limit=2",
    "/v3/reference/tickers?cursor=a&apiKey=1&apiKey=2",
  ])
    assert.throws(() => classifyDelistedRequest(u(bad)), /DELISTED_MASSIVE_ENDPOINT_REFUSED:duplicate-query-key/u, bad);
  assert.equal(classifyDelistedRequest(u("/v2/aggs/ticker/ABC/range/1/day/2025-01-01/2025-02-01?adjusted=false&sort=asc&limit=50000")), "daily-aggs");
  assert.throws(() => sanitizeNextUrl(`${FAKE_BASE}/v2/aggs/ticker/ABC/range/1/day/2025-01-01/2025-02-01?cursor=x&cursor=y`, "/p"), /duplicate-query-key/u);
  // the client refuses before any request, for a path with a duplicate and for a next_url
  const requests: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    requests.push(String(input));
    return new Response(enc.encode(JSON.stringify({ results: [], next_url: `${FAKE_BASE}/v3/reference/tickers?cursor=a&cursor=b` })), { status: 200 });
  }) as typeof fetch;
  const c = new DelistedMassiveClient({ apiKey: "k", baseUrl: FAKE_BASE, fetchImpl, minRequestIntervalMs: 0 });
  await assert.rejects(c.getPage("/v2/aggs/ticker/ABC/range/1/day/2025-01-01/2025-02-01?adjusted=false&adjusted=true"), /duplicate-query-key/u);
  assert.equal(requests.length, 0);
  const first = DelistedMassiveClient.tickersFirst();
  await assert.rejects(c.getPage(first.path, first.params), /duplicate-query-key/u, "a poisoned next_url aborts the chain");
  assert.equal(requests.length, 1);
});

test("R4: redirect: \"error\" on every Massive fetch (list, daily, 10-minute, actions) and on the active-run check", async () => {
  const inits: Array<RequestInit | undefined> = [];
  const fm = fakeMassive();
  const spy = (async (input: string | URL | Request, init?: RequestInit) => {
    inits.push(init);
    return fm.fetchImpl(input, init);
  }) as typeof fetch;
  const c = new DelistedMassiveClient({ apiKey: "fixture-key-not-real", baseUrl: FAKE_BASE, fetchImpl: spy, minRequestIntervalMs: 0, retryBackoffMs: 0 });
  const t = DelistedMassiveClient.tickersFirst();
  await c.getPage(t.path, t.params);
  const d = DelistedMassiveClient.dailyFirst("SYNDLB", "2025-01-02", "2025-01-03");
  await c.getPage(d.path, d.params);
  const a = DelistedMassiveClient.actionsFirst("splits", "SYNDLB");
  await c.getPage(a.path, a.params);
  await c.getTenMinuteRangeReplies({ securityId: "sec_x", symbol: "SYNDLB" }, "2025-01-02", "2025-01-03");
  assert.equal(inits.length, 4);
  for (const i of inits) assert.equal(i?.redirect, "error");
  // a redirect surfaces as a network failure (real fetch throws under redirect:"error") -> bounded retries, never followed
  let tries = 0;
  const redirecting = (async (_i: string | URL | Request, init?: RequestInit) => {
    tries += 1;
    assert.equal(init?.redirect, "error");
    throw new TypeError("fetch failed: unexpected redirect");
  }) as typeof fetch;
  const r = new DelistedMassiveClient({ apiKey: "k", baseUrl: FAKE_BASE, fetchImpl: redirecting, minRequestIntervalMs: 0, retryBackoffMs: 0 });
  await assert.rejects(r.getPage(d.path, d.params), /^Error: MASSIVE_NETWORK$/u);
  assert.equal(tries, 3);
  // the GitHub active-run check
  const seen: Array<RequestInit | undefined> = [];
  const gh = (async (_i: string | URL | Request, init?: RequestInit) => {
    seen.push(init);
    return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
  }) as typeof fetch;
  assert.equal(await createDelistedActiveRunCheck({ env: { GITHUB_TOKEN: "t", GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "1" }, fetchImpl: gh })(), undefined);
  assert.equal(seen.length, 3);
  for (const i of seen) assert.equal(i?.redirect, "error");
});

test("R5: an active-run reply without a workflow_runs array ({}, null, a bare array, a string) fails closed; the pull stops with 0 requests", async () => {
  const env = { GITHUB_TOKEN: "t", GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "1" };
  const reply = (body: unknown) => (async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch;
  for (const body of [{}, null, [], "x", { workflow_runs: null }, { workflow_runs: {} }, { workflow_runs: "none" }, { total_count: 0 }])
    assert.equal(await createDelistedActiveRunCheck({ env, fetchImpl: reply(body) })(), `${ACTIVE_RUN_CHECK_FAILED}:bad-response`, JSON.stringify(body));
  assert.equal(await createDelistedActiveRunCheck({ env, fetchImpl: reply({ workflow_runs: [] }) })(), undefined);
  assert.equal(await createDelistedActiveRunCheck({ env, fetchImpl: (async () => new Response("not json", { status: 200 })) as unknown as typeof fetch })(), `${ACTIVE_RUN_CHECK_FAILED}:fetch`);
  const store = new MemoryObjectClient();
  const { rep, requests } = await pull(store, { activeRunCheck: createDelistedActiveRunCheck({ env, fetchImpl: reply({}) }) });
  assert.equal(rep.result, "stopped");
  assert.equal(requests, 0);
  assert.equal(rep.puts, 0);
});
