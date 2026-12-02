/**
 * Deterministic columnar cache for the crypto track: a uniform UTC bar grid (granularity seconds)
 * over the dev window, one Float64Array per pair for open / high / low / close / volume (NaN where no
 * candle) and a Uint8Array `validMask`. Pairs keep their own `firstValidBarIndex` (listing-date
 * honesty: nothing before a pair's first real candle is filled, and the simulator only trades a pair
 * once `minHistoryBars` valid-grid bars precede bar t).
 *
 * On disk: `<dir>/manifest.json` + `<dir>/columns.bin` (little-endian, fixed layout). The manifest
 * pins `CRYPTO_CACHE_VERSION`, the venue, the grid, the stamps (`delistedCoverage: "MISSING"`,
 * `survivorshipDisclosure: true`, `heldOutEvaluated: false`), and the SHA-256 of columns.bin; reads
 * verify all of it. Builds fail closed with `CRYPTO_DATA:no-bars-decoded` (no candle at all) or
 * `CRYPTO_DATA:no-valid-bars` (a pair with zero valid grid bars) BEFORE anything is written, and any
 * grid time after the dev window (the sealed holdout) is refused.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Candle } from "./coinbase-client";
import {
  assertDevMs,
  assertGranularity,
  BENCHMARK_PAIR,
  CRYPTO_CACHE_VERSION,
  CRYPTO_DATA,
  DELISTED_COVERAGE,
  isoOf,
  PAIR_PATTERN,
  SURVIVORSHIP_DISCLOSURE,
  VENUE,
  type Granularity,
} from "./config";

export const MANIFEST_FILE = "manifest.json";
export const COLUMNS_FILE = "columns.bin";
export const CRYPTO_CACHE = "CRYPTO_CACHE";

export interface PairColumns {
  open: Float64Array;
  high: Float64Array;
  low: Float64Array;
  close: Float64Array;
  volume: Float64Array;
  validMask: Uint8Array;
  firstValidBarIndex: number;
  validBars: number;
}

export interface CryptoColumnar {
  version: typeof CRYPTO_CACHE_VERSION;
  venue: typeof VENUE;
  granularity: Granularity;
  startMs: number;
  barCount: number;
  pairs: string[];
  columns: PairColumns[];
  benchmarkIndex: number;
  delistedCoverage: typeof DELISTED_COVERAGE;
  survivorshipDisclosure: typeof SURVIVORSHIP_DISCLOSURE;
  heldOutEvaluated: false;
  contentSha256: string;
}

export interface CryptoCacheManifest {
  version: number;
  venue: string;
  granularity: number;
  start: string;
  end: string;
  barCount: number;
  pairs: string[];
  firstValidBarIndex: number[];
  validBars: number[];
  benchmarkPair: string;
  delistedCoverage: string;
  survivorshipDisclosure: boolean;
  heldOutEvaluated: boolean;
  contentSha256: string;
}

export const barTimeMs = (d: Pick<CryptoColumnar, "startMs" | "granularity">, i: number): number => d.startMs + i * d.granularity * 1000;

function serialize(pairs: readonly PairColumns[], barCount: number): Buffer {
  const parts: Buffer[] = [];
  for (const p of pairs) {
    for (const col of [p.open, p.high, p.low, p.close, p.volume]) {
      if (col.length !== barCount) throw new Error(`${CRYPTO_CACHE}:column-length`);
      const b = Buffer.alloc(barCount * 8);
      for (let i = 0; i < barCount; i += 1) b.writeDoubleLE(col[i]!, i * 8);
      parts.push(b);
    }
    parts.push(Buffer.from(p.validMask.buffer, p.validMask.byteOffset, p.validMask.byteLength));
  }
  return Buffer.concat(parts);
}

export const sha256Hex = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");

/** Place validated candles on the uniform grid [startMs, endMs] (inclusive). Fails closed; never writes. */
export function buildCryptoColumnar(input: { granularity: number; startMs: number; endMs: number; candlesByPair: Record<string, readonly Candle[]> }): CryptoColumnar {
  const granularity = assertGranularity(input.granularity);
  const g = granularity * 1000;
  assertDevMs(input.startMs, "cache-start");
  assertDevMs(input.endMs, "cache-end");
  if (input.startMs % g !== 0 || input.endMs % g !== 0 || input.endMs < input.startMs) throw new Error(`${CRYPTO_CACHE}:grid`);
  const barCount = (input.endMs - input.startMs) / g + 1;
  const pairs = Object.keys(input.candlesByPair).sort();
  if (!pairs.length) throw new Error(`${CRYPTO_DATA}:no-bars-decoded`);
  for (const p of pairs) if (!PAIR_PATTERN.test(p)) throw new Error(`${CRYPTO_CACHE}:pair`);
  const benchmarkIndex = pairs.indexOf(BENCHMARK_PAIR);
  if (benchmarkIndex < 0) throw new Error(`${CRYPTO_CACHE}:benchmark-missing`);
  const total = pairs.reduce((n, p) => n + input.candlesByPair[p]!.length, 0);
  if (total === 0) throw new Error(`${CRYPTO_DATA}:no-bars-decoded`);
  const columns: PairColumns[] = pairs.map((p) => {
    const nan = () => new Float64Array(barCount).fill(Number.NaN);
    const col: PairColumns = { open: nan(), high: nan(), low: nan(), close: nan(), volume: nan(), validMask: new Uint8Array(barCount), firstValidBarIndex: -1, validBars: 0 };
    for (const c of input.candlesByPair[p]!) {
      if (c.t < input.startMs || c.t > input.endMs) throw new Error(`${CRYPTO_DATA}:candle-outside-grid`);
      if ((c.t - input.startMs) % g !== 0) throw new Error(`${CRYPTO_DATA}:candle-not-aligned`);
      const ok = [c.o, c.h, c.l, c.c].every((x) => Number.isFinite(x) && x > 0) && Number.isFinite(c.v) && c.v >= 0 && c.l <= Math.min(c.o, c.c) && c.h >= Math.max(c.o, c.c);
      if (!ok) throw new Error(`${CRYPTO_DATA}:invalid-candle`);
      const i = (c.t - input.startMs) / g;
      if (col.validMask[i]) throw new Error(`${CRYPTO_DATA}:duplicate-candle`);
      col.open[i] = c.o;
      col.high[i] = c.h;
      col.low[i] = c.l;
      col.close[i] = c.c;
      col.volume[i] = c.v;
      col.validMask[i] = 1;
      col.validBars += 1;
    }
    col.firstValidBarIndex = col.validMask.indexOf(1);
    if (col.validBars === 0 || col.firstValidBarIndex < 0) throw new Error(`${CRYPTO_DATA}:no-valid-bars`);
    return col;
  });
  const contentSha256 = sha256Hex(serialize(columns, barCount));
  return {
    version: CRYPTO_CACHE_VERSION,
    venue: VENUE,
    granularity,
    startMs: input.startMs,
    barCount,
    pairs,
    columns,
    benchmarkIndex,
    delistedCoverage: DELISTED_COVERAGE,
    survivorshipDisclosure: SURVIVORSHIP_DISCLOSURE,
    heldOutEvaluated: false,
    contentSha256,
  };
}

export function cryptoManifestOf(d: CryptoColumnar): CryptoCacheManifest {
  return {
    version: d.version,
    venue: d.venue,
    granularity: d.granularity,
    start: isoOf(d.startMs),
    end: isoOf(barTimeMs(d, d.barCount - 1)),
    barCount: d.barCount,
    pairs: [...d.pairs],
    firstValidBarIndex: d.columns.map((c) => c.firstValidBarIndex),
    validBars: d.columns.map((c) => c.validBars),
    benchmarkPair: d.pairs[d.benchmarkIndex]!,
    delistedCoverage: d.delistedCoverage,
    survivorshipDisclosure: d.survivorshipDisclosure,
    heldOutEvaluated: false,
    contentSha256: d.contentSha256,
  };
}

/** Structural + stamp + firewall checks of an in-memory columnar (fail closed). */
export function assertCryptoColumnar(d: CryptoColumnar): CryptoColumnar {
  if (d.version !== CRYPTO_CACHE_VERSION) throw new Error(`${CRYPTO_CACHE}:version`);
  if (d.venue !== VENUE) throw new Error(`${CRYPTO_CACHE}:venue`);
  assertGranularity(d.granularity);
  if (d.delistedCoverage !== DELISTED_COVERAGE) throw new Error(`${CRYPTO_CACHE}:delistedCoverage`);
  if (d.survivorshipDisclosure !== true) throw new Error(`${CRYPTO_CACHE}:survivorshipDisclosure`);
  if (d.heldOutEvaluated !== false) throw new Error(`${CRYPTO_CACHE}:heldOutEvaluated`);
  if (!(Number.isInteger(d.barCount) && d.barCount > 0)) throw new Error(`${CRYPTO_CACHE}:barCount`);
  assertDevMs(d.startMs, "cache-start");
  assertDevMs(barTimeMs(d, d.barCount - 1), "cache-end");
  if (d.pairs[d.benchmarkIndex] !== BENCHMARK_PAIR) throw new Error(`${CRYPTO_CACHE}:benchmark`);
  if (d.columns.length !== d.pairs.length) throw new Error(`${CRYPTO_CACHE}:columns`);
  for (const c of d.columns) {
    if (c.validMask.length !== d.barCount || c.close.length !== d.barCount) throw new Error(`${CRYPTO_CACHE}:column-length`);
    if (c.validBars === 0) throw new Error(`${CRYPTO_DATA}:no-valid-bars`);
    if (c.firstValidBarIndex !== c.validMask.indexOf(1)) throw new Error(`${CRYPTO_CACHE}:firstValidBarIndex`);
  }
  return d;
}

/** Write the cache (atomic rename of each file). The in-memory columnar was already validated by build. */
export function writeCryptoCache(dir: string, d: CryptoColumnar): CryptoCacheManifest {
  assertCryptoColumnar(d);
  const bin = serialize(d.columns, d.barCount);
  if (sha256Hex(bin) !== d.contentSha256) throw new Error(`${CRYPTO_CACHE}:content-hash`);
  const manifest = cryptoManifestOf(d);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${COLUMNS_FILE}.tmp`), bin);
  renameSync(join(dir, `${COLUMNS_FILE}.tmp`), join(dir, COLUMNS_FILE));
  writeFileSync(join(dir, `${MANIFEST_FILE}.tmp`), `${JSON.stringify(manifest, null, 2)}\n`);
  renameSync(join(dir, `${MANIFEST_FILE}.tmp`), join(dir, MANIFEST_FILE));
  return manifest;
}

/** Read + verify (version, venue, stamps, dev firewall, SHA-256 of columns.bin, layout, masks). */
export function readCryptoCache(dir: string): CryptoColumnar {
  const mPath = join(dir, MANIFEST_FILE);
  const bPath = join(dir, COLUMNS_FILE);
  if (!existsSync(mPath) || !existsSync(bPath)) throw new Error(`${CRYPTO_CACHE}:missing`);
  const m = JSON.parse(readFileSync(mPath, "utf8")) as CryptoCacheManifest;
  if (m.version !== CRYPTO_CACHE_VERSION) throw new Error(`${CRYPTO_CACHE}:version`);
  if (m.venue !== VENUE) throw new Error(`${CRYPTO_CACHE}:venue`);
  if (m.delistedCoverage !== DELISTED_COVERAGE || m.survivorshipDisclosure !== true || m.heldOutEvaluated !== false) throw new Error(`${CRYPTO_CACHE}:stamps`);
  const granularity = assertGranularity(m.granularity);
  const bin = readFileSync(bPath);
  if (sha256Hex(bin) !== m.contentSha256) throw new Error(`${CRYPTO_CACHE}:content-hash`);
  const n = m.barCount;
  const per = n * 8 * 5 + n;
  if (!(Number.isInteger(n) && n > 0) || bin.length !== per * m.pairs.length) throw new Error(`${CRYPTO_CACHE}:layout`);
  const startMs = Date.parse(m.start);
  const columns: PairColumns[] = m.pairs.map((_p, k) => {
    const off = k * per;
    const f = (j: number): Float64Array => {
      const a = new Float64Array(n);
      for (let i = 0; i < n; i += 1) a[i] = bin.readDoubleLE(off + j * n * 8 + i * 8);
      return a;
    };
    const validMask = new Uint8Array(bin.subarray(off + 5 * n * 8, off + per));
    let validBars = 0;
    for (const x of validMask) {
      if (x !== 0 && x !== 1) throw new Error(`${CRYPTO_CACHE}:mask`);
      validBars += x;
    }
    return { open: f(0), high: f(1), low: f(2), close: f(3), volume: f(4), validMask, firstValidBarIndex: validMask.indexOf(1), validBars };
  });
  const d: CryptoColumnar = {
    version: CRYPTO_CACHE_VERSION,
    venue: VENUE,
    granularity,
    startMs,
    barCount: n,
    pairs: [...m.pairs],
    columns,
    benchmarkIndex: m.pairs.indexOf(m.benchmarkPair),
    delistedCoverage: DELISTED_COVERAGE,
    survivorshipDisclosure: SURVIVORSHIP_DISCLOSURE,
    heldOutEvaluated: false,
    contentSha256: m.contentSha256,
  };
  assertCryptoColumnar(d);
  if (isoOf(barTimeMs(d, n - 1)) !== m.end) throw new Error(`${CRYPTO_CACHE}:end`);
  columns.forEach((c, k) => {
    if (c.firstValidBarIndex !== m.firstValidBarIndex[k] || c.validBars !== m.validBars[k]) throw new Error(`${CRYPTO_CACHE}:manifest-mismatch`);
    for (let i = 0; i < n; i += 1) if (c.validMask[i] ? !(c.close[i]! > 0) : !Number.isNaN(c.close[i]!)) throw new Error(`${CRYPTO_CACHE}:mask-mismatch`);
  });
  return d;
}
