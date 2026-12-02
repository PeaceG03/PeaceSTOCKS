import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertAllowedUrl, candlesUrl } from "../autoresearch-crypto/coinbase-client";
import { API_URL_ALLOWLIST_PREFIX, HOLDOUT_END_MS, HOLDOUT_START_MS, UNIVERSE } from "../autoresearch-crypto/config";
import { assertFreshSnapshot, assertScanRange, buildWindowColumnar, holdoutWindow, parseCompletedRows, planPaperWindow, scanPublicCandles } from "./scanner";
import { HOUR_MS, latestCompletedBarMs, PAPER_ZONE_FROM_MS, WARMUP_HOURS } from "./stamps";
import { candlesFor, fakeCoinbase } from "./test-fixtures";

const NOW = Date.parse("2026-11-30T12:30:00Z"); // 12:00 is the in-progress hour
const ASOF = Date.parse("2026-11-30T11:00:00Z");
const INCEPTION = PAPER_ZONE_FROM_MS;
const PAIRS = UNIVERSE.slice(0, 5);

test("latest completed bar excludes the in-progress hour", () => {
  assert.equal(latestCompletedBarMs(NOW), ASOF);
  assert.equal(latestCompletedBarMs(Date.parse("2026-11-30T12:00:00Z")), ASOF);
  assert.equal(latestCompletedBarMs(Date.parse("2026-11-30T11:59:59Z")), Date.parse("2026-11-30T10:00:00Z"));
});

test("scan: every request is a public allowlisted candles GET, redirect error, no auth / cookie headers, rate limited", async () => {
  const fake = fakeCoinbase({ pairs: PAIRS });
  const { startMs, endMs } = planPaperWindow(ASOF, INCEPTION);
  const { candlesByPair, stats } = await scanPublicCandles("paper", PAIRS, startMs, endMs, { fetchImpl: fake.fetchImpl, sleep: fake.sleep, nowMs: NOW });
  assert.ok(fake.calls.length >= PAIRS.length * 5);
  assert.equal(stats.requests, fake.calls.length);
  for (const url of fake.calls) {
    assert.ok(url.startsWith(API_URL_ALLOWLIST_PREFIX), url);
    assertAllowedUrl(url);
    assert.match(new URL(url).pathname, /^\/products\/[A-Z0-9]{2,10}-USD\/candles$/u);
  }
  for (const init of fake.inits) {
    assert.equal(init?.redirect, "error");
    assert.deepEqual(Object.keys(init?.headers ?? {}).sort(), ["Accept", "User-Agent"]);
    assert.doesNotMatch(JSON.stringify(init), /authorization|cookie|cb-access|api[-_]?key|passphrase/iu);
  }
  assert.equal(fake.sleeps.length, fake.calls.length - 1, "polite spacing between requests");
  for (const p of PAIRS) assert.equal(candlesByPair[p]!.at(-1)!.t, ASOF, "last candle is the completed as-of bar");
});

test("non-allowlisted URLs / products are refused", () => {
  for (const bad of ["BTC-EUR", "btc-usd", "BTC-USD/../x", "BTC-USDT", "A-USD"]) assert.throws(() => candlesUrl(bad, 3600, 0, 3600_000), /COINBASE_CLIENT/u, bad);
  for (const url of ["http://api.exchange.coinbase.com/products/BTC-USD/candles?x=1", "https://api.exchange.coinbase.com.evil.test/products/BTC-USD/candles", "https://api.coinbase.com/api/v3/brokerage/orders", "https://api.exchange.coinbase.com/orders"])
    assert.throws(() => assertAllowedUrl(url), /url-not-allowlisted/u, url);
});

test("incomplete current hour: end beyond the latest completed bar is refused; an in-progress row is dropped, never used", () => {
  assert.throws(() => assertScanRange("paper", PAPER_ZONE_FROM_MS, ASOF + HOUR_MS, NOW), /scan:incomplete-hour/u);
  assert.doesNotThrow(() => assertScanRange("paper", PAPER_ZONE_FROM_MS - WARMUP_HOURS * HOUR_MS, ASOF, NOW));
  const done = candlesFor("BTC-USD", 0, ASOF - HOUR_MS, ASOF);
  const open = candlesFor("BTC-USD", 0, ASOF + HOUR_MS, ASOF + HOUR_MS);
  const wire = [...done, ...open].reverse().map((c) => [c.t / 1000, c.l, c.h, c.o, c.c, c.v]);
  const { candles, dropped } = parseCompletedRows(JSON.stringify(wire), ASOF - HOUR_MS, ASOF + HOUR_MS, ASOF + HOUR_MS);
  assert.equal(dropped, 1);
  assert.deepEqual(candles.map((c) => c.t).sort((a, b) => a - b), [ASOF - HOUR_MS, ASOF]);
});

test("zone guards: paper zone is strictly after the sealed holdout; the holdout range is exactly the sealed window plus warm-up", () => {
  assert.throws(() => assertScanRange("paper", PAPER_ZONE_FROM_MS - 5000 * HOUR_MS, HOLDOUT_END_MS, NOW), /paper-zone-ends-after-holdout/u);
  const h = holdoutWindow();
  assert.equal(h.endMs, HOLDOUT_END_MS);
  assert.equal(h.startMs, HOLDOUT_START_MS - 1442 * HOUR_MS);
  assert.doesNotThrow(() => assertScanRange("holdout", h.startMs, h.endMs, Date.parse("2026-12-01T00:00:00Z")));
  assert.throws(() => assertScanRange("holdout", h.startMs, h.endMs + HOUR_MS, Date.parse("2026-12-01T00:00:00Z")), /holdout-range/u);
  assert.throws(() => assertScanRange("holdout", h.startMs + HOUR_MS, h.endMs, Date.parse("2026-12-01T00:00:00Z")), /holdout-range/u);
  assert.throws(() => assertScanRange("paper", 1, 2, NOW), /scan:/u);
});

test("malformed candles fail closed (not json, wrong shape, bad OHLC, misaligned, out of range, conflicting duplicate)", async () => {
  const { startMs, endMs } = planPaperWindow(ASOF, INCEPTION);
  const good = candlesFor("BTC-USD", 0, startMs, startMs + HOUR_MS).reverse().map((c) => [c.t / 1000, c.l, c.h, c.o, c.c, c.v]);
  const t0 = startMs / 1000;
  const bodies = [
    "not json",
    '{"message":"x"}',
    JSON.stringify([[t0, 1, 2, 1]]),
    JSON.stringify([[t0, 5, 4, 4.5, 4.6, 1]]), // low > high
    JSON.stringify([[t0, 1, 2, 1.5, 1.6, -1]]), // negative volume
    JSON.stringify([[t0 + 1, 1, 2, 1.5, 1.6, 1]]), // not hour aligned
    JSON.stringify([[t0 - 3600, 1, 2, 1.5, 1.6, 1]]), // before the chunk
    JSON.stringify([[t0, 0, 2, 1.5, 1.6, 1]]), // zero price
    JSON.stringify([...good, [t0, 1, 2, 1.5, 1.6, 1]]), // conflicting duplicate
  ];
  for (const body of bodies) {
    const fake = fakeCoinbase({ pairs: PAIRS, override: () => ({ status: 200, body }) });
    await assert.rejects(scanPublicCandles("paper", PAIRS, startMs, endMs, { fetchImpl: fake.fetchImpl, sleep: fake.sleep, nowMs: NOW }), /CRYPTO_DATA|CRYPTO_PAPER/u, body.slice(0, 30));
  }
});

test("HTTP: 429 / 5xx retry honouring Retry-After, other statuses fail closed, retries are bounded", async () => {
  const { startMs, endMs } = planPaperWindow(ASOF, INCEPTION);
  const ok = fakeCoinbase({ pairs: PAIRS });
  const flaky = fakeCoinbase({ pairs: PAIRS, override: (_p, n) => (n === 1 ? { status: 429, headers: { "Retry-After": "2" } } : n === 2 ? { status: 503 } : undefined) });
  const r = await scanPublicCandles("paper", PAIRS, startMs, endMs, { fetchImpl: flaky.fetchImpl, sleep: flaky.sleep, nowMs: NOW, minIntervalMs: 0 });
  assert.equal(r.stats.retries, 2);
  assert.ok(flaky.sleeps.includes(2000), "Retry-After seconds honoured");
  assert.equal(r.candlesByPair["BTC-USD"]!.length, (await scanPublicCandles("paper", PAIRS, startMs, endMs, { fetchImpl: ok.fetchImpl, sleep: ok.sleep, nowMs: NOW })).candlesByPair["BTC-USD"]!.length);
  for (const status of [400, 401, 403, 404, 302]) {
    const f = fakeCoinbase({ pairs: PAIRS, override: () => ({ status }) });
    await assert.rejects(scanPublicCandles("paper", PAIRS, startMs, endMs, { fetchImpl: f.fetchImpl, sleep: f.sleep, nowMs: NOW }), /scan:http-/u, String(status));
    assert.equal(f.calls.length, 1);
  }
  const down = fakeCoinbase({ pairs: PAIRS, override: () => ({ status: 500 }) });
  await assert.rejects(scanPublicCandles("paper", PAIRS, startMs, endMs, { fetchImpl: down.fetchImpl, sleep: down.sleep, nowMs: NOW, maxRetries: 2 }), /scan:http-500/u);
  assert.equal(down.calls.length, 3);
});

test("snapshot health: a missing / stale BTC as-of bar, or too few valid pairs, fails closed", async () => {
  const { startMs, endMs } = planPaperWindow(ASOF, INCEPTION);
  const fake = fakeCoinbase({ pairs: PAIRS });
  const { candlesByPair } = await scanPublicCandles("paper", PAIRS, startMs, endMs, { fetchImpl: fake.fetchImpl, sleep: fake.sleep, nowMs: NOW });
  const full = buildWindowColumnar({ startMs, endMs, candlesByPair });
  const bar = (endMs - startMs) / HOUR_MS;
  assert.deepEqual(assertFreshSnapshot(full, bar, 3), { universeSize: 5, validAtAsOf: 5, eligibleHistoryAtAsOf: 5 });
  const noBtc = { ...candlesByPair, "BTC-USD": candlesByPair["BTC-USD"]!.filter((c) => c.t !== ASOF) };
  assert.throws(() => assertFreshSnapshot(buildWindowColumnar({ startMs, endMs, candlesByPair: noBtc }), bar, 3), /benchmark-bar-missing-or-stale/u);
  const few = Object.fromEntries(Object.entries(candlesByPair).map(([p, cs]) => [p, p === "BTC-USD" || p === "ETH-USD" ? cs : cs.filter((c) => c.t !== ASOF)]));
  assert.throws(() => assertFreshSnapshot(buildWindowColumnar({ startMs, endMs, candlesByPair: few }), bar, 3), /too-few-valid-pairs/u);
  assert.throws(() => assertFreshSnapshot(full, bar + 5, 3), /as-of-outside-window/u);
  assert.throws(() => buildWindowColumnar({ startMs, endMs, candlesByPair: { "ETH-USD": candlesByPair["ETH-USD"]! } }), /benchmark-missing/u);
});

test("optional private cache: reused rows are re-validated; a second scan only fetches the new tail; cache must be outside the repo", async () => {
  const dir = join(mkdtempSync(join(tmpdir(), "cpp-cache-")), "c");
  const { startMs, endMs } = planPaperWindow(ASOF, INCEPTION);
  const a = fakeCoinbase({ pairs: PAIRS });
  await scanPublicCandles("paper", PAIRS, startMs, endMs, { fetchImpl: a.fetchImpl, sleep: a.sleep, nowMs: NOW, cacheDir: dir });
  const b = fakeCoinbase({ pairs: PAIRS });
  const r = await scanPublicCandles("paper", PAIRS, startMs, endMs + 2 * HOUR_MS, { fetchImpl: b.fetchImpl, sleep: b.sleep, nowMs: NOW + 3 * HOUR_MS, cacheDir: dir });
  assert.equal(r.stats.cachedPairs, PAIRS.length);
  assert.equal(b.calls.length, PAIRS.length, "one tail request per pair");
  assert.equal(r.candlesByPair["BTC-USD"]!.at(-1)!.t, endMs + 2 * HOUR_MS);
  await assert.rejects(scanPublicCandles("paper", PAIRS, startMs, endMs, { fetchImpl: a.fetchImpl, sleep: a.sleep, nowMs: NOW, cacheDir: join(process.cwd(), "tmp-cache-inside-repo") }), /inside-repo/u);
});
