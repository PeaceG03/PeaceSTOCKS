import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildCryptoColumnar, COLUMNS_FILE, MANIFEST_FILE, readCryptoCache, writeCryptoCache } from "./columnar-cache";
import { CRYPTO_CACHE_VERSION, DEV_FROM_MS, DEV_TO_MS, HOLDOUT_START_MS, minHistoryBars } from "./config";
import { computeCryptoFeatures, CRYPTO_FEATURES, REGIME_FEATURES } from "./features";
import { targetWeightsAt } from "./simulator";
import { DEFAULT_CRYPTO_SEED_SPEC } from "./spec";
import { syntheticCandles, syntheticColumnar } from "./test-fixtures";

const H = 3_600_000;
const PAIRS = ["BTC-USD", "ETH-USD", "SOL-USD", "AAVE-USD"];

test("columnar cache roundtrip is byte-identical and SHA-256 pinned; tamper is refused", () => {
  const d = syntheticColumnar({ pairs: PAIRS, bars: 500, missing: { "ETH-USD": [10, 11, 200] } });
  const dir = mkdtempSync(join(tmpdir(), "crypto-cache-"));
  const m = writeCryptoCache(dir, d);
  assert.equal(m.version, CRYPTO_CACHE_VERSION);
  assert.equal(m.delistedCoverage, "MISSING");
  assert.equal(m.survivorshipDisclosure, true);
  assert.equal(m.heldOutEvaluated, false);
  assert.match(m.contentSha256, /^[0-9a-f]{64}$/u);
  const back = readCryptoCache(dir);
  assert.equal(back.contentSha256, d.contentSha256);
  assert.deepEqual(back.pairs, d.pairs);
  for (let k = 0; k < d.pairs.length; k += 1) {
    assert.deepEqual([...back.columns[k]!.validMask], [...d.columns[k]!.validMask]);
    assert.deepEqual([...back.columns[k]!.close].map(String), [...d.columns[k]!.close].map(String));
    assert.equal(back.columns[k]!.firstValidBarIndex, d.columns[k]!.firstValidBarIndex);
  }
  const eth = back.columns[back.pairs.indexOf("ETH-USD")]!;
  assert.equal(eth.validMask[10], 0);
  assert.ok(Number.isNaN(eth.close[10]!), "missing bar is NaN, never zero-filled");
  const bin = readFileSync(join(dir, COLUMNS_FILE));
  bin[100] = bin[100]! ^ 0xff;
  writeFileSync(join(dir, COLUMNS_FILE), bin);
  assert.throws(() => readCryptoCache(dir), /content-hash/u);
  const dir2 = mkdtempSync(join(tmpdir(), "crypto-cache-"));
  writeCryptoCache(dir2, d);
  const man = JSON.parse(readFileSync(join(dir2, MANIFEST_FILE), "utf8")) as Record<string, unknown>;
  for (const [k, v] of [["heldOutEvaluated", true], ["delistedCoverage", "COMPLETE"], ["survivorshipDisclosure", false], ["version", 0], ["venue", "OTHER"]] as const) {
    writeFileSync(join(dir2, MANIFEST_FILE), JSON.stringify({ ...man, [k]: v }));
    assert.throws(() => readCryptoCache(dir2), /CRYPTO_CACHE/u, k);
  }
});

test("build fails closed (before any write) on no-bars-decoded / no-valid-bars, holdout times, and bad candles", () => {
  const base = syntheticCandles({ pairs: PAIRS, bars: 50 });
  assert.throws(() => buildCryptoColumnar({ ...base, candlesByPair: Object.fromEntries(PAIRS.map((p) => [p, []])) }), /CRYPTO_DATA:no-bars-decoded/u);
  assert.throws(() => buildCryptoColumnar({ ...base, candlesByPair: {} }), /CRYPTO_DATA:no-bars-decoded/u);
  assert.throws(() => buildCryptoColumnar({ ...base, candlesByPair: { ...base.candlesByPair, "SOL-USD": [] } }), /CRYPTO_DATA:no-valid-bars/u);
  assert.throws(() => buildCryptoColumnar({ ...base, endMs: HOLDOUT_START_MS }), /CRYPTO_REFUSED_HOLDOUT/u);
  assert.throws(() => buildCryptoColumnar({ ...base, endMs: DEV_TO_MS + H }), /CRYPTO_REFUSED_HOLDOUT/u);
  assert.throws(() => buildCryptoColumnar({ ...base, startMs: DEV_FROM_MS - H }), /CRYPTO_REFUSED_HOLDOUT/u);
  const bad = base.candlesByPair["BTC-USD"]!.map((c, i) => (i === 3 ? { ...c, l: c.h * 2 } : c));
  assert.throws(() => buildCryptoColumnar({ ...base, candlesByPair: { ...base.candlesByPair, "BTC-USD": bad } }), /invalid-candle/u);
  const noBtc = { ...base.candlesByPair };
  delete noBtc["BTC-USD"];
  assert.throws(() => buildCryptoColumnar({ ...base, candlesByPair: noBtc }), /benchmark-missing/u);
});

test("firstValidBarIndex: listing-date honesty; a pair is ineligible until minHistoryBars valid-grid bars precede t", () => {
  const d = syntheticColumnar({ pairs: PAIRS, bars: 1200, listedAt: { "AAVE-USD": 600 } });
  const k = d.pairs.indexOf("AAVE-USD");
  assert.equal(d.columns[k]!.firstValidBarIndex, 600);
  for (let i = 0; i < 600; i += 1) assert.ok(Number.isNaN(d.columns[k]!.close[i]!));
  const f = computeCryptoFeatures(d);
  const spec = { ...DEFAULT_CRYPTO_SEED_SPEC, terms: [{ feature: "mom_12h" as const, weight: 1 }], topK: 4, positiveScoreOnly: false, regimeFilter: { ...DEFAULT_CRYPTO_SEED_SPEC.regimeFilter, enabled: false } };
  const hist = minHistoryBars(3600);
  assert.equal(hist, 168);
  assert.equal(minHistoryBars(900), 672);
  assert.equal(targetWeightsAt(d, f, spec, 600 + hist - 1).target[k], 0, "one bar short of the history floor");
  assert.ok(targetWeightsAt(d, f, spec, 600 + hist).target[k]! > 0, "eligible exactly at the floor");
});

test("features are strictly causal: rewriting every bar after t never changes any feature at <= t", () => {
  const a = syntheticColumnar({ pairs: PAIRS, bars: 2400, seed: 3 });
  const b = syntheticColumnar({ pairs: PAIRS, bars: 2400, seed: 3 });
  const t = 1900;
  for (const c of b.columns)
    for (let i = t + 1; i < b.barCount; i += 1) {
      c.close[i] = c.close[i]! * 3;
      c.open[i] = c.open[i]! * 0.5;
      c.volume[i] = 1e9;
      if (i % 7 === 0) c.validMask[i] = 0;
    }
  const fa = computeCryptoFeatures(a);
  const fb = computeCryptoFeatures(b);
  for (const name of CRYPTO_FEATURES)
    for (let k = 0; k < PAIRS.length; k += 1)
      for (let i = 0; i <= t; i += 1) assert.ok(Object.is(fa.values[name][k]![i], fb.values[name][k]![i]), `${name}[${k}][${i}]`);
  for (const name of REGIME_FEATURES) for (let i = 0; i <= t; i += 1) assert.ok(Object.is(fa.regime[name][i], fb.regime[name][i]), `${name}[${i}]`);
  for (let i = 0; i <= t; i += 1) assert.ok(Object.is(fa.breadth_720h[i], fb.breadth_720h[i]), `breadth_720h[${i}]`);
  // the slow features are actually populated before t (the causality check is not vacuous)
  for (const name of ["mom_720h", "mom_1440h", "vol_adj_mom_336h", "vol_adj_mom_720h", "trend_sma_720h"] as const) assert.ok(Number.isFinite(fa.values[name][0]![t]!), name);
  for (const name of ["btc_trend_720h", "btc_trend_1440h"] as const) assert.ok(Number.isFinite(fa.regime[name][t]!), name);
  assert.ok(Number.isFinite(fa.breadth_720h[t]!));
  // exact lookback definitions (valid bars only): 30d / 60d momentum and 30d SMA trend
  const close = a.columns[0]!.close;
  assert.ok(Math.abs(fa.values.mom_1440h[0]![t]! - (close[t]! / close[t - 1440]! - 1)) < 1e-12);
  assert.ok(Math.abs(fa.values.mom_720h[0]![t]! - (close[t]! / close[t - 720]! - 1)) < 1e-12);
  assert.ok(Number.isNaN(fa.values.mom_1440h[0]![1439]!) && Number.isFinite(fa.values.mom_1440h[0]![1440]!));
  let sma = 0;
  for (let i = t - 719; i <= t; i += 1) sma += close[i]! / 720;
  assert.ok(Math.abs(fa.values.trend_sma_720h[0]![t]! - (close[t]! / sma - 1)) < 1e-9);
  assert.equal(fa.maxLookbackBars, 1441);
});

test("features read valid bars only: a window touching a missing bar is NaN (momentum) or needs >= 80% coverage", () => {
  const d = syntheticColumnar({ pairs: PAIRS, bars: 500, missing: { "ETH-USD": [300] } });
  const f = computeCryptoFeatures(d);
  const k = d.pairs.indexOf("ETH-USD");
  assert.ok(Number.isNaN(f.values.mom_24h[k]![300]!));
  assert.ok(Number.isNaN(f.values.mom_24h[k]![324]!), "t-24 is the missing bar");
  assert.ok(Number.isFinite(f.values.mom_24h[k]![325]!));
  assert.ok(Number.isFinite(f.values.vol_24h[k]![310]!), "one missing return in 24 still >= 80% coverage");
  assert.ok(Number.isNaN(f.values.mom_336h[k]![335]!), "not enough history");
  // validity comes from validMask, not from NaN propagation: a masked bar with a finite close is still unusable
  const e = syntheticColumnar({ pairs: PAIRS, bars: 500 });
  e.columns[k]!.validMask[300] = 0;
  const fe = computeCryptoFeatures(e);
  assert.ok(Number.isNaN(fe.values.mom_24h[k]![300]!));
  assert.ok(Number.isNaN(fe.values.mom_24h[k]![324]!));
  assert.ok(Number.isNaN(fe.values.mom_12h[k]![312]!));
  assert.ok(Number.isNaN(fe.values.vol_24h[k]![300]!));
  const btc = d.columns[d.benchmarkIndex]!;
  assert.ok(Math.abs(f.values.mom_24h[d.benchmarkIndex]![100]! - (btc.close[100]! / btc.close[76]! - 1)) < 1e-15);
  assert.ok(Math.abs(f.values.rel_btc_24h[k]![100]! - (f.values.mom_24h[k]![100]! - f.values.mom_24h[d.benchmarkIndex]![100]!)) < 1e-15);
});
