import assert from "node:assert/strict";
import test from "node:test";
import { assertAllowedUrl, candlesUrl, fetchCandles, parseCandlesBody, planChunks, retryAfterMs, sortDedupe } from "./coinbase-client";
import { DEV_FROM_MS, DEV_TO_MS, HOLDOUT_START_MS } from "./config";
import { fakeFetch, syntheticCandles, wireRows } from "./test-fixtures";

const H = 3_600_000;
const noSleep = async () => {};

function servingFetch(bars: number, extra: (url: string, n: number) => { status: number; body?: string; headers?: Record<string, string> } | undefined = () => undefined) {
  const { candlesByPair, startMs, endMs } = syntheticCandles({ pairs: ["BTC-USD"], bars });
  const all = candlesByPair["BTC-USD"]!;
  const f = fakeFetch((url, n) => {
    const override = extra(url, n);
    if (override) return override;
    const u = new URL(url);
    const s = Date.parse(u.searchParams.get("start")!);
    const e = Date.parse(u.searchParams.get("end")!);
    return { status: 200, body: JSON.stringify(wireRows(all.filter((c) => c.t >= s && c.t <= e))) };
  });
  return { ...f, all, startMs, endMs };
}

test("URL allowlist: only public Coinbase Exchange candles URLs; no other host, path, or product", () => {
  const url = candlesUrl("BTC-USD", 3600, DEV_FROM_MS, DEV_FROM_MS + 299 * H);
  assert.equal(url, "https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=3600&start=2024-06-01T00%3A00%3A00Z&end=2024-06-13T11%3A00%3A00Z");
  for (const bad of [
    "https://api.coinbase.com/api/v3/brokerage/products/BTC-USD/candles",
    "http://api.exchange.coinbase.com/products/BTC-USD/candles",
    "https://api.exchange.coinbase.com/orders",
    "https://api.exchange.coinbase.com/products/BTC-USD/book",
    "https://api.exchange.coinbase.com/products/BTC-USD/candles/../../orders",
    "https://user:pw@api.exchange.coinbase.com/products/BTC-USD/candles",
    "https://api.exchange.coinbase.com.evil.example/products/BTC-USD/candles",
    "https://API.EXCHANGE.COINBASE.COM/products/BTC-USD/candles",
    "https://api.exchange.coinbase.com:443/products/BTC-USD/candles",
    " https://api.exchange.coinbase.com/products/BTC-USD/candles",
  ])
    assert.throws(() => assertAllowedUrl(bad), /url-not-allowlisted/u, bad);
  assert.throws(() => candlesUrl("BTC-EUR", 3600, DEV_FROM_MS, DEV_FROM_MS + H), /COINBASE_CLIENT:product/u);
  assert.throws(() => candlesUrl("btc-usd", 3600, DEV_FROM_MS, DEV_FROM_MS + H), /COINBASE_CLIENT:product/u);
  assert.throws(() => candlesUrl("BTC-USD", 60, DEV_FROM_MS, DEV_FROM_MS + H), /CRYPTO_GRANULARITY/u);
  assert.match(candlesUrl("ETH-USD", 900, DEV_FROM_MS, DEV_FROM_MS + 900_000), /granularity=900/u);
});

test("planChunks: <= 300 candles per call, inclusive ends, contiguous, aligned", () => {
  const chunks = planChunks(DEV_FROM_MS, DEV_TO_MS, 3600);
  const total = (DEV_TO_MS - DEV_FROM_MS) / H + 1;
  assert.equal(total, 19_608);
  assert.equal(chunks.length, Math.ceil(total / 300));
  assert.equal(chunks.length, 66);
  let expect = DEV_FROM_MS;
  for (const [s, e] of chunks) {
    assert.equal(s, expect);
    assert.ok((e - s) / H + 1 <= 300);
    expect = e + H;
  }
  assert.equal(chunks.at(-1)![1], DEV_TO_MS);
  assert.throws(() => planChunks(DEV_FROM_MS + 1, DEV_TO_MS, 3600), /range-not-aligned/u);
  assert.throws(() => planChunks(DEV_TO_MS, DEV_FROM_MS, 3600), /COINBASE_CLIENT:range/u);
  assert.equal(planChunks(DEV_FROM_MS, DEV_FROM_MS + 299 * H, 3600).length, 1);
  assert.equal(planChunks(DEV_FROM_MS, DEV_FROM_MS + 300 * H, 3600).length, 2);
});

test("parseCandlesBody: strict OHLC validation, alignment, range, and fail-closed on corrupt bodies", () => {
  const s = DEV_FROM_MS;
  const e = s + 10 * H;
  const t = s / 1000;
  const ok = parseCandlesBody(JSON.stringify([[t + 3600, 9, 11, 10, 10.5, 3], [t, 9, 11, 10, 9.5, 0]]), 3600, s, e);
  assert.equal(ok.length, 2);
  assert.deepEqual(ok[0], { t: s + H, o: 10, h: 11, l: 9, c: 10.5, v: 3 });
  const bad: Array<[unknown, RegExp]> = [
    ["not json", /corrupt-body/u],
    [{ message: "rate limited" }, /not-an-array/u],
    [[[t, 9, 11, 10]], /shape/u],
    [[[t + 1, 9, 11, 10, 10, 1]], /not-aligned/u],
    [[[t - 3600, 9, 11, 10, 10, 1]], /out-of-range/u],
    [[[t + 11 * 3600, 9, 11, 10, 10, 1]], /out-of-range/u],
    [[[t, 9, 11, 0, 10, 1]], /ohlc/u],
    [[[t, 9, 11, Number.NaN, 10, 1]], /ohlc/u],
    [[[t, 10.5, 11, 10, 10.6, 1]], /ohlc-order/u],
    [[[t, 9, 10.2, 10, 10.5, 1]], /ohlc-order/u],
    [[[t, 9, 11, 10, 10, -1]], /volume/u],
    [[["x", 9, 11, 10, 10, 1]], /time/u],
  ];
  for (const [body, re] of bad) assert.throws(() => parseCandlesBody(typeof body === "string" ? body : JSON.stringify(body), 3600, s, e), re, JSON.stringify(body));
  assert.deepEqual(parseCandlesBody("[]", 3600, s, e), []);
});

test("sortDedupe: ascending, identical duplicates collapse, conflicting duplicates fail closed", () => {
  const a = { t: 2, o: 1, h: 1, l: 1, c: 1, v: 1 };
  const b = { t: 1, o: 1, h: 1, l: 1, c: 1, v: 1 };
  assert.deepEqual(sortDedupe([a, b, a]).map((c) => c.t), [1, 2]);
  assert.throws(() => sortDedupe([a, { ...a, c: 1.1 }]), /conflicting-duplicate/u);
});

test("fetchCandles: chunks the range, sorts ascending, dedupes, honours polite rate limit", async () => {
  const f = servingFetch(1000);
  const sleeps: number[] = [];
  const r = await fetchCandles({ productId: "BTC-USD", granularity: 3600, startMs: f.startMs, endMs: f.endMs, fetchImpl: f.fetchImpl, sleep: async (ms) => void sleeps.push(ms), minIntervalMs: 150 });
  assert.equal(f.calls.length, 4);
  assert.equal(r.requests, 4);
  assert.deepEqual(sleeps, [150, 150, 150]);
  assert.equal(r.candles.length, 1000);
  for (let i = 1; i < r.candles.length; i += 1) assert.ok(r.candles[i]!.t > r.candles[i - 1]!.t);
  assert.deepEqual(r.candles, f.all);
  for (const u of f.calls) assertAllowedUrl(u);
});

test("fetchCandles: 429 / 5xx retried with exponential backoff and Retry-After; 4xx fails closed", async () => {
  const f = servingFetch(200, (_u, n) => (n === 1 ? { status: 429, headers: { "Retry-After": "2" } } : n === 2 ? { status: 503 } : n === 3 ? { status: 502 } : undefined));
  const sleeps: number[] = [];
  const r = await fetchCandles({ productId: "BTC-USD", granularity: 3600, startMs: f.startMs, endMs: f.endMs, fetchImpl: f.fetchImpl, sleep: async (ms) => void sleeps.push(ms), minIntervalMs: 100, backoffBaseMs: 500 });
  assert.equal(r.retries, 3);
  assert.equal(r.candles.length, 200);
  // Retry-After 2 s, then backoff 500 * 2^1, 500 * 2^2 (each retry also waits the polite interval)
  assert.deepEqual(sleeps, [2000, 100, 1000, 100, 2000, 100]);
  const forbidden = servingFetch(10, () => ({ status: 403 }));
  await assert.rejects(fetchCandles({ productId: "BTC-USD", granularity: 3600, startMs: forbidden.startMs, endMs: forbidden.endMs, fetchImpl: forbidden.fetchImpl, sleep: noSleep }), /http-403/u);
  const always = servingFetch(10, () => ({ status: 500 }));
  await assert.rejects(fetchCandles({ productId: "BTC-USD", granularity: 3600, startMs: always.startMs, endMs: always.endMs, fetchImpl: always.fetchImpl, sleep: noSleep, maxRetries: 3 }), /http-500/u);
  assert.equal(always.calls.length, 4);
  assert.equal(retryAfterMs("120", 60_000), 60_000);
  assert.equal(retryAfterMs(null, 60_000), undefined);
  assert.equal(retryAfterMs("garbage", 60_000), undefined);
});

test("fetchCandles: fail closed on a corrupt body, an all-empty range, and a holdout-reaching request is impossible via sync", async () => {
  const corrupt = servingFetch(10, () => ({ status: 200, body: "<html>oops</html>" }));
  await assert.rejects(fetchCandles({ productId: "BTC-USD", granularity: 3600, startMs: corrupt.startMs, endMs: corrupt.endMs, fetchImpl: corrupt.fetchImpl, sleep: noSleep }), /CRYPTO_DATA:corrupt-body/u);
  const empty = servingFetch(10, () => ({ status: 200, body: "[]" }));
  await assert.rejects(fetchCandles({ productId: "BTC-USD", granularity: 3600, startMs: empty.startMs, endMs: empty.endMs, fetchImpl: empty.fetchImpl, sleep: noSleep }), /CRYPTO_DATA:no-bars-decoded/u);
  const partial = servingFetch(600, (_u, n) => (n === 1 ? { status: 200, body: "[]" } : undefined));
  const r = await fetchCandles({ productId: "BTC-USD", granularity: 3600, startMs: partial.startMs, endMs: partial.endMs, fetchImpl: partial.fetchImpl, sleep: noSleep });
  assert.equal(r.emptyChunks, 1);
  assert.equal(r.candles.length, 300, "an empty chunk is never zero-filled");
  const { syncCryptoCache } = await import("./sync-cli");
  await assert.rejects(syncCryptoCache({ out: "/nonexistent", to: new Date(HOLDOUT_START_MS).toISOString().replace(".000Z", "Z"), fetchImpl: empty.fetchImpl, sleep: noSleep }), /CRYPTO_REFUSED_HOLDOUT/u);
  assert.equal(empty.calls.length, 1, "no request made for a holdout-reaching sync");
});

test("no authenticated Coinbase surface anywhere in the crypto track sources", async () => {
  const { readdirSync, readFileSync } = await import("node:fs");
  const dir = new URL("./", import.meta.url);
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".ts") && !n.endsWith(".test.ts"))) {
    const text = readFileSync(new URL(f, dir), "utf8");
    assert.doesNotMatch(text, /CB-ACCESS|api\.coinbase\.com|brokerage|\/orders|method:\s*["'](?:POST|PUT|DELETE)/u, f);
  }
});

test("M2: fetchCandles itself refuses the sealed holdout and anything outside the dev window (no request made)", async () => {
  const f = fakeFetch(() => ({ status: 200, body: "[]" }));
  const base = { productId: "BTC-USD", granularity: 3600, fetchImpl: f.fetchImpl, sleep: noSleep };
  for (const [s, e] of [
    [DEV_TO_MS - 10 * H, HOLDOUT_START_MS],
    [DEV_TO_MS - 10 * H, DEV_TO_MS + H],
    [HOLDOUT_START_MS, HOLDOUT_START_MS + 10 * H],
    [DEV_FROM_MS - H, DEV_FROM_MS + 10 * H],
  ] as const)
    await assert.rejects(fetchCandles({ ...base, startMs: s, endMs: e }), /CRYPTO_REFUSED_HOLDOUT/u, `${s}-${e}`);
  assert.equal(f.calls.length, 0);
  await fetchCandles({ ...base, startMs: DEV_TO_MS - 9 * H, endMs: DEV_TO_MS }).catch(() => undefined);
  assert.equal(f.calls.length, 1, "the last dev bar is allowed");
});

test("M2: every request is made with redirect: error", async () => {
  const f = servingFetch(700);
  await fetchCandles({ productId: "BTC-USD", granularity: 3600, startMs: f.startMs, endMs: f.endMs, fetchImpl: f.fetchImpl, sleep: noSleep });
  assert.equal(f.inits.length, 3);
  for (const init of f.inits) {
    assert.equal(init?.redirect, "error");
    assert.equal(init?.headers?.Authorization, undefined);
  }
});
