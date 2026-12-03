/**
 * Read-only sync of the v3 pre-2024 deep-history Coinbase Exchange public candles (26-pair v2 universe) into a DEDICATED v3 columnar cache.
 *   tsx src/autoresearch-crypto/v3-sync-cli.ts --out <cacheDir> [--min-interval-ms 150]
 * Window (fixed, not configurable): 2020-11-01T00:00:00Z .. 2024-05-31T23:00:00Z (1464h warm-up + the 2021-01-01..2024-05-31 sealed back-holdout).
 * Public GET requests only (no API key, strict allowlist, redirect "error"); every time outside that window is refused, so the dev window
 * (>= 2024-06-01) and the spent forward holdout are unreachable from here. `--out` must be outside the repo.
 *
 * Late-listed pairs: a chunk before a pair's first Coinbase candle is an empty 200 reply; those bars are stored as missing (NaN, validMask 0),
 * never zero-filled, forward-filled or back-filled, so the pair is uninvestable until `minHistoryBars` valid bars exist. A pair with no
 * candle at all in the window is dropped (counted, not named). The sync fails closed unless BTC-USD (benchmark / regime anchor) is >= 99.5%
 * complete and >= 8 pairs are investable at 2021-01-01T00:00:00Z. Prints aggregate counts only (no pair symbols, no prices).
 *
 * Does not modify, and only reads (imports) the pure helpers of, config.ts / coinbase-client.ts / columnar-cache.ts / universe.ts: those stay
 * byte-identical because they pin the v1 / v2 dev cache keys and their dev-window firewall. This file carries the v3 fetch loop and cache format.
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { intFlag, parseFlags, strFlag } from "./cli-args";
import { candlesUrl, parseCandlesBody, planChunks, retryAfterMs, sortDedupe, type Candle, type FetchLike } from "./coinbase-client";
import { barTimeMs, sha256Hex, type CryptoColumnar, type PairColumns } from "./columnar-cache";
import { BENCHMARK_PAIR, CRYPTO_CACHE_VERSION, DELISTED_COVERAGE, isoOf, minHistoryBars, PAIR_PATTERN, SURVIVORSHIP_DISCLOSURE, VENUE } from "./config";
import {
  assertV3Ms,
  CRYPTO_V3_BTC_MIN_VALID_FRACTION,
  CRYPTO_V3_CACHE_VERSION,
  CRYPTO_V3_MIN_CORE_PAIRS,
  CRYPTO_V3_PRE2024_EVAL_END,
  CRYPTO_V3_PRE2024_EVAL_END_MS,
  CRYPTO_V3_PRE2024_EVAL_START,
  CRYPTO_V3_PRE2024_UNIVERSE,
  CRYPTO_V3_PRE2024_WARMUP_START,
  CRYPTO_V3_PRE2024_WARMUP_START_MS,
  CRYPTO_V3_TOTAL_BARS,
  CRYPTO_V3_WARMUP_BARS,
  refuseV3,
} from "./v3-config";

export const V3_CACHE_KIND = "crypto-v3-pre2024-cache";
export const V3_MANIFEST_FILE = "manifest.json";
export const V3_COLUMNS_FILE = "columns.bin";
const GRANULARITY = 3600 as const;
const REPO_TOP = fileURLToPath(new URL("../..", import.meta.url));

/* ------------------------------ outside-repo guard (same semantics as the paper tracks' assertOutsideRepoReal) ------------------------------ */

function realResolve(p: string): string {
  let cur = resolve(p);
  const rest: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(cur);
      return rest.length ? join(real, ...rest.reverse()) : real;
    } catch {
      let isLink = false;
      try {
        isLink = lstatSync(cur).isSymbolicLink();
      } catch {
        /* does not exist: keep climbing */
      }
      if (isLink) return refuseV3("dangling-symlink");
      const parent = dirname(cur);
      if (parent === cur) return resolve(p);
      rest.push(basename(cur));
      cur = parent;
    }
  }
}

/** Refuse any target that resolves (through symlinks) to the repo root or anything inside it. */
export function assertOutsideRepoReal(target: string, repoRoot: string = REPO_TOP): void {
  const rel = relative(realResolve(repoRoot), realResolve(target));
  if (rel === "" || (rel !== ".." && !rel.startsWith("../"))) refuseV3("inside-repo");
}

/* ------------------------------ v3 fetch (same primitives as the dev client, v3 window guard) ------------------------------ */

export interface FetchV3Options {
  productId: string;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  minIntervalMs?: number;
  maxRetries?: number;
  backoffBaseMs?: number;
  maxBackoffMs?: number;
}
export interface FetchV3Result {
  candles: Candle[];
  requests: number;
  retries: number;
  emptyChunks: number;
}
const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Every candle of one product over the whole v3 grid, read-only. An empty chunk (pre-listing / gap) is allowed and counted, never filled. */
export async function fetchCandlesV3(o: FetchV3Options): Promise<FetchV3Result> {
  const startMs = assertV3Ms(CRYPTO_V3_PRE2024_WARMUP_START_MS, "fetch-start");
  const endMs = assertV3Ms(CRYPTO_V3_PRE2024_EVAL_END_MS, "fetch-end");
  const fetchImpl: FetchLike = o.fetchImpl ?? ((url, init) => fetch(url, init) as unknown as ReturnType<FetchLike>);
  const sleep = o.sleep ?? defaultSleep;
  const minIntervalMs = o.minIntervalMs ?? 150;
  const maxRetries = o.maxRetries ?? 6;
  const base = o.backoffBaseMs ?? 500;
  const maxBackoffMs = o.maxBackoffMs ?? 60_000;
  let requests = 0;
  let retries = 0;
  let emptyChunks = 0;
  const all: Candle[] = [];
  for (const [s, e] of planChunks(startMs, endMs, GRANULARITY)) {
    assertV3Ms(s, "chunk-start");
    assertV3Ms(e, "chunk-end");
    const url = candlesUrl(o.productId, GRANULARITY, s, e);
    let attempt = 0;
    for (;;) {
      if (requests > 0) await sleep(minIntervalMs);
      requests += 1;
      const res = await fetchImpl(url, { headers: { Accept: "application/json", "User-Agent": "peacestocks-crypto-research/1 (read-only, v3 pre2024)" }, redirect: "error" });
      if (res.status === 200) {
        const rows = parseCandlesBody(await res.text(), GRANULARITY, s, e);
        if (rows.length === 0) emptyChunks += 1;
        all.push(...rows);
        break;
      }
      if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) {
        const wait = retryAfterMs(res.headers.get("retry-after"), maxBackoffMs) ?? Math.min(maxBackoffMs, base * 2 ** attempt);
        attempt += 1;
        retries += 1;
        await sleep(wait);
        continue;
      }
      return refuseV3(`http-${res.status}`);
    }
  }
  return { candles: sortDedupe(all), requests, retries, emptyChunks };
}

/* ------------------------------ v3 columnar (tolerates late-listed / missing series) ------------------------------ */

export interface V3Coverage {
  universeSize: number;
  pairsWithAnyData: number;
  pairsWithoutData: number;
  pairsActiveAtEvalStart: number;
  pairsActiveAtEvalEnd: number;
  /** Pairs whose first Coinbase candle is after the warm-up start (late-listed: leading bars are missing, never filled). */
  pairsListedAfterWarmupStart: number;
  barCount: number;
  evalBarCount: number;
  validBarsTotal: number;
  btcMissingBarsInEval: number;
}

export const v3EvalFromBar = (): number => CRYPTO_V3_WARMUP_BARS;
export const v3EvalToBar = (): number => CRYPTO_V3_TOTAL_BARS - 1;

/**
 * Place validated candles on the v3 hourly grid [2020-11-01T00:00:00Z, 2024-05-31T23:00:00Z]. Pairs without a single candle are dropped
 * (counted in `pairsWithoutData`), every other pair keeps NaN / validMask 0 where it has no candle. Fails closed; never writes.
 */
export function buildV3Columnar(input: { candlesByPair: Record<string, readonly Candle[]>; universeSize?: number }): { d: CryptoColumnar; coverage: V3Coverage } {
  const startMs = CRYPTO_V3_PRE2024_WARMUP_START_MS;
  const endMs = CRYPTO_V3_PRE2024_EVAL_END_MS;
  const g = GRANULARITY * 1000;
  const barCount = CRYPTO_V3_TOTAL_BARS;
  const given = Object.keys(input.candlesByPair).sort();
  for (const p of given) if (!PAIR_PATTERN.test(p)) refuseV3("pair");
  if (!given.includes(BENCHMARK_PAIR)) refuseV3("benchmark-missing");
  const built: Array<[string, PairColumns]> = [];
  for (const p of given) {
    const nan = () => new Float64Array(barCount).fill(Number.NaN);
    const col: PairColumns = { open: nan(), high: nan(), low: nan(), close: nan(), volume: nan(), validMask: new Uint8Array(barCount), firstValidBarIndex: -1, validBars: 0 };
    for (const c of input.candlesByPair[p]!) {
      assertV3Ms(c.t, "candle");
      if (c.t < startMs || c.t > endMs || (c.t - startMs) % g !== 0) refuseV3("candle-outside-grid");
      const ok = [c.o, c.h, c.l, c.c].every((x) => Number.isFinite(x) && x > 0) && Number.isFinite(c.v) && c.v >= 0 && c.l <= Math.min(c.o, c.c) && c.h >= Math.max(c.o, c.c);
      if (!ok) refuseV3("invalid-candle");
      const i = (c.t - startMs) / g;
      if (col.validMask[i]) refuseV3("duplicate-candle");
      col.open[i] = c.o;
      col.high[i] = c.h;
      col.low[i] = c.l;
      col.close[i] = c.c;
      col.volume[i] = c.v;
      col.validMask[i] = 1;
      col.validBars += 1;
    }
    col.firstValidBarIndex = col.validMask.indexOf(1);
    if (col.validBars > 0) built.push([p, col]);
    else if (p === BENCHMARK_PAIR) refuseV3("benchmark-no-bars");
  }
  const pairs = built.map(([p]) => p);
  const columns = built.map(([, c]) => c);
  const d: CryptoColumnar = {
    version: CRYPTO_CACHE_VERSION,
    venue: VENUE,
    granularity: GRANULARITY,
    startMs,
    barCount,
    pairs,
    columns,
    benchmarkIndex: pairs.indexOf(BENCHMARK_PAIR),
    delistedCoverage: DELISTED_COVERAGE,
    survivorshipDisclosure: SURVIVORSHIP_DISCLOSURE,
    heldOutEvaluated: false,
    contentSha256: sha256Hex(serializeV3(columns, barCount)),
  };
  const coverage = v3CoverageOf(d, input.universeSize ?? given.length);
  assertV3Completeness(d, coverage);
  return { d, coverage };
}

export function v3CoverageOf(d: CryptoColumnar, universeSize: number): V3Coverage {
  const from = v3EvalFromBar();
  const to = v3EvalToBar();
  const hist = minHistoryBars(d.granularity);
  const active = (c: PairColumns, t: number): boolean => c.validMask[t] === 1 && c.firstValidBarIndex >= 0 && t - c.firstValidBarIndex >= hist;
  const btc = d.columns[d.benchmarkIndex]!;
  let btcMissing = 0;
  for (let t = from; t <= to; t += 1) if (!btc.validMask[t]) btcMissing += 1;
  return {
    universeSize,
    pairsWithAnyData: d.pairs.length,
    pairsWithoutData: universeSize - d.pairs.length,
    pairsActiveAtEvalStart: d.columns.filter((c) => active(c, from)).length,
    pairsActiveAtEvalEnd: d.columns.filter((c) => active(c, to)).length,
    pairsListedAfterWarmupStart: d.columns.filter((c) => c.firstValidBarIndex > 0).length,
    barCount: d.barCount,
    evalBarCount: to - from + 1,
    validBarsTotal: d.columns.reduce((n, c) => n + c.validBars, 0),
    btcMissingBarsInEval: btcMissing,
  };
}

/** BTC-USD (benchmark / regime anchor) must be >= 99.5% complete and a core of >= 8 pairs must be investable at the eval start. */
export function assertV3Completeness(d: CryptoColumnar, coverage: V3Coverage = v3CoverageOf(d, d.pairs.length)): void {
  if (d.benchmarkIndex < 0 || d.pairs[d.benchmarkIndex] !== BENCHMARK_PAIR) refuseV3("benchmark-missing");
  const btc = d.columns[d.benchmarkIndex]!;
  if (btc.validBars / d.barCount < CRYPTO_V3_BTC_MIN_VALID_FRACTION) refuseV3("benchmark-incomplete");
  if (coverage.btcMissingBarsInEval / coverage.evalBarCount > 1 - CRYPTO_V3_BTC_MIN_VALID_FRACTION) refuseV3("benchmark-incomplete-in-eval");
  if (btc.firstValidBarIndex < 0 || btc.firstValidBarIndex > 24) refuseV3("benchmark-late-start");
  if (coverage.pairsActiveAtEvalStart < CRYPTO_V3_MIN_CORE_PAIRS) refuseV3(`core-pairs-below-${CRYPTO_V3_MIN_CORE_PAIRS}`);
}

/* ------------------------------ v3 cache (own format; never the v1 / v2 dev cache) ------------------------------ */

function serializeV3(columns: readonly PairColumns[], barCount: number): Buffer {
  const parts: Buffer[] = [];
  for (const p of columns) {
    for (const col of [p.open, p.high, p.low, p.close, p.volume]) {
      if (col.length !== barCount) refuseV3("column-length");
      const b = Buffer.alloc(barCount * 8);
      for (let i = 0; i < barCount; i += 1) b.writeDoubleLE(col[i]!, i * 8);
      parts.push(b);
    }
    parts.push(Buffer.from(p.validMask.buffer, p.validMask.byteOffset, p.validMask.byteLength));
  }
  return Buffer.concat(parts);
}

export interface V3CacheManifest {
  kind: typeof V3_CACHE_KIND;
  version: number;
  venue: string;
  granularity: number;
  warmupStart: string;
  evalStart: string;
  evalEnd: string;
  barCount: number;
  warmupBars: number;
  universeSize: number;
  pairs: string[];
  firstValidBarIndex: number[];
  validBars: number[];
  benchmarkPair: string;
  delistedCoverage: string;
  survivorshipDisclosure: boolean;
  contentSha256: string;
}

export function writeV3Cache(dir: string, built: { d: CryptoColumnar; coverage: V3Coverage }): V3CacheManifest {
  const { d, coverage } = built;
  assertV3Completeness(d, coverage);
  const bin = serializeV3(d.columns, d.barCount);
  if (sha256Hex(bin) !== d.contentSha256) refuseV3("content-hash");
  const manifest: V3CacheManifest = {
    kind: V3_CACHE_KIND,
    version: CRYPTO_V3_CACHE_VERSION,
    venue: d.venue,
    granularity: d.granularity,
    warmupStart: CRYPTO_V3_PRE2024_WARMUP_START,
    evalStart: CRYPTO_V3_PRE2024_EVAL_START,
    evalEnd: CRYPTO_V3_PRE2024_EVAL_END,
    barCount: d.barCount,
    warmupBars: CRYPTO_V3_WARMUP_BARS,
    universeSize: coverage.universeSize,
    pairs: [...d.pairs],
    firstValidBarIndex: d.columns.map((c) => c.firstValidBarIndex),
    validBars: d.columns.map((c) => c.validBars),
    benchmarkPair: d.pairs[d.benchmarkIndex]!,
    delistedCoverage: d.delistedCoverage,
    survivorshipDisclosure: d.survivorshipDisclosure,
    contentSha256: d.contentSha256,
  };
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${V3_COLUMNS_FILE}.tmp`), bin);
  renameSync(join(dir, `${V3_COLUMNS_FILE}.tmp`), join(dir, V3_COLUMNS_FILE));
  writeFileSync(join(dir, `${V3_MANIFEST_FILE}.tmp`), `${JSON.stringify(manifest, null, 2)}\n`);
  renameSync(join(dir, `${V3_MANIFEST_FILE}.tmp`), join(dir, V3_MANIFEST_FILE));
  chmodSync(join(dir, V3_COLUMNS_FILE), 0o600);
  chmodSync(join(dir, V3_MANIFEST_FILE), 0o600);
  return manifest;
}

export const v3CacheExists = (dir: string): boolean => existsSync(join(dir, V3_MANIFEST_FILE)) && existsSync(join(dir, V3_COLUMNS_FILE));

/** Read + verify (kind, version, venue, stamps, v3 window, SHA-256, layout, masks, completeness). Fails closed on any mismatch. */
export function readV3Cache(dir: string): { d: CryptoColumnar; coverage: V3Coverage } {
  if (!v3CacheExists(dir)) return refuseV3("cache-missing");
  const m = JSON.parse(readFileSync(join(dir, V3_MANIFEST_FILE), "utf8")) as V3CacheManifest;
  if (m.kind !== V3_CACHE_KIND || m.version !== CRYPTO_V3_CACHE_VERSION) refuseV3("cache-version");
  if (m.venue !== VENUE || m.granularity !== GRANULARITY) refuseV3("cache-venue");
  if (m.delistedCoverage !== DELISTED_COVERAGE || m.survivorshipDisclosure !== true) refuseV3("cache-stamps");
  if (m.warmupStart !== CRYPTO_V3_PRE2024_WARMUP_START || m.evalStart !== CRYPTO_V3_PRE2024_EVAL_START || m.evalEnd !== CRYPTO_V3_PRE2024_EVAL_END || m.barCount !== CRYPTO_V3_TOTAL_BARS) refuseV3("cache-window");
  if (!Array.isArray(m.pairs) || m.pairs.some((p) => !PAIR_PATTERN.test(p)) || !m.pairs.includes(BENCHMARK_PAIR)) refuseV3("cache-pairs");
  const bin = readFileSync(join(dir, V3_COLUMNS_FILE));
  if (sha256Hex(bin) !== m.contentSha256) refuseV3("cache-content-hash");
  const n = m.barCount;
  const per = n * 8 * 5 + n;
  if (bin.length !== per * m.pairs.length) refuseV3("cache-layout");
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
      if (x !== 0 && x !== 1) refuseV3("cache-mask");
      validBars += x;
    }
    return { open: f(0), high: f(1), low: f(2), close: f(3), volume: f(4), validMask, firstValidBarIndex: validMask.indexOf(1), validBars };
  });
  columns.forEach((c, k) => {
    if (c.validBars === 0 || c.firstValidBarIndex !== m.firstValidBarIndex[k] || c.validBars !== m.validBars[k]) refuseV3("cache-manifest-mismatch");
    for (let i = 0; i < n; i += 1) if (c.validMask[i] ? !(c.close[i]! > 0) : !Number.isNaN(c.close[i]!)) refuseV3("cache-mask-mismatch");
  });
  const d: CryptoColumnar = {
    version: CRYPTO_CACHE_VERSION,
    venue: VENUE,
    granularity: GRANULARITY,
    startMs: CRYPTO_V3_PRE2024_WARMUP_START_MS,
    barCount: n,
    pairs: [...m.pairs],
    columns,
    benchmarkIndex: m.pairs.indexOf(m.benchmarkPair),
    delistedCoverage: DELISTED_COVERAGE,
    survivorshipDisclosure: SURVIVORSHIP_DISCLOSURE,
    heldOutEvaluated: false,
    contentSha256: m.contentSha256,
  };
  if (d.pairs[d.benchmarkIndex] !== BENCHMARK_PAIR || barTimeMs(d, n - 1) !== CRYPTO_V3_PRE2024_EVAL_END_MS || isoOf(barTimeMs(d, n - 1)) !== m.evalEnd) refuseV3("cache-end");
  const coverage = v3CoverageOf(d, m.universeSize);
  assertV3Completeness(d, coverage);
  return { d, coverage };
}

/* ------------------------------ sync ------------------------------ */

export interface V3SyncResult {
  coverage: V3Coverage;
  requests: number;
  retries: number;
  emptyChunks: number;
  contentSha256: string;
}

export async function syncCryptoV3Cache(input: { out: string; fetchImpl?: FetchLike; sleep?: (ms: number) => Promise<void>; minIntervalMs?: number; repoRoot?: string }): Promise<V3SyncResult> {
  assertOutsideRepoReal(input.out, input.repoRoot ?? REPO_TOP);
  const candlesByPair: Record<string, Candle[]> = {};
  let requests = 0;
  let retries = 0;
  let emptyChunks = 0;
  for (const productId of CRYPTO_V3_PRE2024_UNIVERSE) {
    const r = await fetchCandlesV3({
      productId,
      ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
      ...(input.sleep ? { sleep: input.sleep } : {}),
      ...(input.minIntervalMs !== undefined ? { minIntervalMs: input.minIntervalMs } : {}),
    });
    candlesByPair[productId] = r.candles;
    requests += r.requests;
    retries += r.retries;
    emptyChunks += r.emptyChunks;
  }
  const built = buildV3Columnar({ candlesByPair, universeSize: CRYPTO_V3_PRE2024_UNIVERSE.length });
  writeV3Cache(input.out, built);
  return { coverage: built.coverage, requests, retries, emptyChunks, contentSha256: built.d.contentSha256 };
}

export function v3SyncLine(r: V3SyncResult): string {
  const c = r.coverage;
  return `crypto v3 sync: window=${CRYPTO_V3_PRE2024_WARMUP_START}..${CRYPTO_V3_PRE2024_EVAL_END} evalFrom=${CRYPTO_V3_PRE2024_EVAL_START} universe=${c.universeSize} pairsWithAnyData=${c.pairsWithAnyData} pairsWithoutData=${c.pairsWithoutData} pairsListedAfterWarmupStart=${c.pairsListedAfterWarmupStart} pairsActiveAt2021Start=${c.pairsActiveAtEvalStart} pairsActiveAt2024End=${c.pairsActiveAtEvalEnd} bars=${c.barCount} evalBars=${c.evalBarCount} validBars=${c.validBarsTotal} btcMissingEvalBars=${c.btcMissingBarsInEval} requests=${r.requests} retries=${r.retries} emptyChunks=${r.emptyChunks} contentSha256=${r.contentSha256}`;
}

async function main(): Promise<void> {
  const flags = parseFlags(process.argv.slice(2), ["out", "min-interval-ms"]);
  const r = await syncCryptoV3Cache({ out: strFlag(flags, "out"), minIntervalMs: intFlag(flags, "min-interval-ms", 150) });
  console.log(v3SyncLine(r));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  });
}
