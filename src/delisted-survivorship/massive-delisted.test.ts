/** Massive allowlist for the delisted pull: only ticker list (active=false) / daily / 10-minute / splits / dividends; no apiKey kept. */
import assert from "node:assert/strict";
import test from "node:test";
import { fakeMassive, FAKE_BASE } from "./fixture.test-helper";
import { classifyDelistedRequest, DelistedMassiveClient, DELISTED_SPACING_MS, sanitizeNextUrl } from "./massive-delisted";

const u = (s: string) => new URL(s, FAKE_BASE);

test("endpoint allowlist: exactly the five allowed endpoints; every other path / param / origin is refused", () => {
  assert.equal(classifyDelistedRequest(u("/v3/reference/tickers?market=stocks&locale=us&active=false&order=asc&sort=ticker&limit=1000")), "tickers-inactive");
  assert.equal(classifyDelistedRequest(u("/v3/reference/tickers?cursor=abc&apiKey=k")), "tickers-inactive");
  assert.equal(classifyDelistedRequest(u("/v2/aggs/ticker/ABC/range/1/day/2025-01-01/2025-02-01?adjusted=false&sort=asc&limit=50000")), "daily-aggs");
  assert.equal(classifyDelistedRequest(u("/v2/aggs/ticker/ABC/range/10/minute/1735707600000/1738386000000?cursor=x")), "tenmin-aggs");
  assert.equal(classifyDelistedRequest(u("/v2/aggs/ticker/BRK.B/range/10/minute/2025-01-01/2025-02-01?adjusted=false&sort=asc&limit=50000")), "tenmin-aggs");
  assert.equal(classifyDelistedRequest(u("/stocks/v1/splits?ticker=ABC&limit=5000&order=asc")), "splits");
  assert.equal(classifyDelistedRequest(u("/stocks/v1/dividends?ticker=ABC&limit=5000&order=asc")), "dividends");
  for (const bad of [
    "/v3/reference/tickers?market=stocks&locale=us&active=true",
    "/v3/reference/tickers?market=stocks&locale=us",
    "/v3/reference/tickers?market=stocks&locale=us&active=false&date=2025-01-01",
    "/v3/reference/tickers?market=stocks&locale=us&active=false&search=x",
    "/v3/reference/tickers/ABC",
    "/vX/reference/tickers/ABC/events",
    "/v3/reference/tickers/types",
    "/v2/aggs/grouped/locale/us/market/stocks/2025-01-02",
    "/v2/aggs/ticker/ABC/range/1/minute/2025-01-01/2025-01-02?adjusted=false",
    "/v2/aggs/ticker/ABC/range/1/day/2025-01-01/2025-01-02?adjusted=true",
    "/v2/aggs/ticker/ABC/range/1/day/2025-01-01/2025-01-02",
    "/v2/aggs/ticker/ABC/prev",
    "/v1/open-close/ABC/2025-01-02",
    "/v2/snapshot/locale/us/markets/stocks/tickers",
    "/v3/trades/ABC",
    "/v3/quotes/ABC",
    "/v1/marketstatus/now",
    "/stocks/v1/splits",
    "/stocks/v1/splits?ticker=ABC&execution_date=2025-01-02",
    "/stocks/v1/short-interest?ticker=ABC",
    "/v3/reference/splits?ticker=ABC",
    "/v3/reference/dividends?ticker=ABC",
    "/vX/reference/financials?ticker=ABC",
    "https://evil.example/v3/reference/tickers?cursor=x",
    "http://api.massive.com/v3/reference/tickers?cursor=x",
  ])
    assert.throws(() => classifyDelistedRequest(new URL(bad, FAKE_BASE)), /DELISTED_MASSIVE_ENDPOINT_REFUSED/u, bad);
  assert.throws(() => sanitizeNextUrl("https://evil.example/v3/reference/tickers?cursor=x", "/v3/reference/tickers"), /MASSIVE_UNTRUSTED_NEXT_URL/u);
  assert.throws(() => sanitizeNextUrl(`${FAKE_BASE}/v3/snapshot?cursor=x`, "/v3/reference/tickers"), /ENDPOINT_REFUSED/u);
  assert.equal(sanitizeNextUrl(`${FAKE_BASE}/v3/reference/tickers?cursor=x&apiKey=k`, "/v3/reference/tickers"), "/v3/reference/tickers?cursor=x");
  assert.equal(sanitizeNextUrl(`${FAKE_BASE}/v3/reference/tickers?cursor=x`, "/v3/reference/tickers?cursor=x"), undefined, "self loop ends");
});

test("client: refuses before sending, 12.5 s spacing, apiKey never in a recorded request, exact bytes, bounded retries", async () => {
  let t = 0;
  const fm = fakeMassive(() => t);
  const c = new DelistedMassiveClient({ apiKey: "fixture-key-not-real", baseUrl: FAKE_BASE, fetchImpl: fm.fetchImpl, clock: () => t, sleep: async (ms) => void (t += ms), retryBackoffMs: 0 });
  await assert.rejects(c.getPage("/v2/aggs/grouped/locale/us/market/stocks/2025-01-02"), /ENDPOINT_REFUSED/u);
  assert.equal(fm.requests.length, 0, "refused before any request");
  const first = DelistedMassiveClient.tickersFirst();
  const p1 = await c.getPage(first.path, first.params);
  assert.equal(p1.nextUrl, "/v3/reference/tickers?cursor=SYNCURSOR2");
  assert.doesNotMatch(p1.request, /apiKey/u);
  const p2 = await c.getPage(p1.nextUrl!);
  assert.equal(p2.nextUrl, undefined);
  assert.ok(fm.requests[1]!.at - fm.requests[0]!.at >= DELISTED_SPACING_MS);
  const ten = await c.getTenMinuteRangeReplies({ securityId: "sec_x", symbol: "SYNDLB" }, "2025-01-02", "2025-01-03");
  assert.equal(ten.length, 1);
  assert.equal(ten[0]!.request, "/v2/aggs/ticker/SYNDLB/range/10/minute/2025-01-02/2025-01-03?adjusted=false&sort=asc&limit=50000");
  fm.failAt.set(fm.requests.length + 1, 500);
  fm.failAt.set(fm.requests.length + 2, 429);
  const d = DelistedMassiveClient.dailyFirst("SYNDLB", "2025-01-02", "2025-01-03");
  await c.getPage(d.path, d.params);
  fm.dailyStatus.set("SYNDLB", 503);
  await assert.rejects(c.getPage(d.path, d.params), /^Error: MASSIVE_HTTP_503$/u);
  fm.dailyStatus.set("SYNDLB", 404);
  await assert.rejects(c.getPage(d.path, d.params), /^Error: MASSIVE_HTTP_404$/u);
  const noKey = new DelistedMassiveClient({ apiKey: "", baseUrl: FAKE_BASE, fetchImpl: fm.fetchImpl });
  await assert.rejects(noKey.getPage(first.path, first.params), /MASSIVE_API_KEY_REQUIRED/u);
  const wrongKey = new DelistedMassiveClient({ apiKey: "wrong", baseUrl: FAKE_BASE, fetchImpl: fm.fetchImpl, minRequestIntervalMs: 0 });
  await assert.rejects(wrongKey.getPage(first.path, first.params), /MASSIVE_CREDENTIAL_REJECTED/u);
});
