/**
 * Read-only scanner for PUBLIC Coinbase Exchange 1h candles, for the paper picker (trailing window up to the latest
 * COMPLETED hour) and the one-shot holdout (exactly the sealed window plus its warm-up). No API key, no auth header, no
 * cookies, no R2, no dev cache: only `GET https://api.exchange.coinbase.com/products/<PAIR>-USD/candles?...` through the
 * shared allowlist (`candlesUrl` / `assertAllowedUrl`), `redirect: "error"`, a polite rate limit, and 429 / 5xx retries
 * that honour Retry-After. Every row is validated by the shared strict parser; a row for the still-open hour is dropped
 * (never used); anything else malformed or out of range fails closed. The dev client (`fetchCandles`) refuses anything
 * outside the dev window, so this module wraps the same primitives with its own zone guard instead of editing it.
 *
 * Optional `cacheDir` (outside the repo, 0700 / 0600): per-pair validated candles of COMPLETED hours plus the covered
 * range and a SHA-256; reused candles are re-validated, and a candle that changed upstream fails closed.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { candlesUrl, parseCandlesBody, planChunks, retryAfterMs, sortDedupe, type Candle, type FetchLike } from "../autoresearch-crypto/coinbase-client";
import { BENCHMARK_PAIR, CRYPTO_CACHE_VERSION, DELISTED_COVERAGE, DEV_FROM_MS, HOLDOUT_END_MS, HOLDOUT_START_MS, isoOf, minHistoryBars, PAIR_PATTERN, SURVIVORSHIP_DISCLOSURE, VENUE } from "../autoresearch-crypto/config";
import { sha256Hex, type CryptoColumnar, type PairColumns } from "../autoresearch-crypto/columnar-cache";
import { stableJson } from "../append-only-log";
import { assertOutsideRepoReal, ensurePrivateDir, writeFileAtomicPrivate } from "../autoresearch-intraday/paper-fs";
import { GRANULARITY, HOUR_MS, latestCompletedBarMs, LIVE_LOOKBACK_HOURS, refuse, WARMUP_HOURS } from "./stamps";

export const USER_AGENT = "peacestocks-crypto-paper/1 (read-only, public candles)";

export type ScanZone = "paper" | "holdout";

export interface ScanOptions {
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  /** Clock for the completed-hour rule (tests inject it). */
  nowMs?: number;
  minIntervalMs?: number;
  maxRetries?: number;
  backoffBaseMs?: number;
  maxBackoffMs?: number;
  cacheDir?: string;
  repoRoot?: string;
}

export interface ScanStats {
  requests: number;
  retries: number;
  emptyChunks: number;
  inProgressRowsDropped: number;
  cachedPairs: number;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Zone guard: the paper zone ends at the latest completed hour; the holdout zone is exactly [start - warm-up, end]. */
export function assertScanRange(zone: ScanZone, startMs: number, endMs: number, nowMs: number): void {
  if (!(Number.isInteger(startMs) && Number.isInteger(endMs) && endMs >= startMs)) refuse("scan:range");
  if (startMs % HOUR_MS !== 0 || endMs % HOUR_MS !== 0) refuse("scan:range-not-aligned");
  if (startMs < DEV_FROM_MS) refuse("scan:before-dev-from");
  if (endMs > latestCompletedBarMs(nowMs)) refuse("scan:incomplete-hour");
  if (zone === "holdout") {
    if (startMs !== HOLDOUT_START_MS - WARMUP_HOURS * HOUR_MS || endMs !== HOLDOUT_END_MS) refuse("scan:holdout-range");
  } else if (endMs <= HOLDOUT_END_MS) refuse("scan:paper-zone-ends-after-holdout");
}

/** Trailing paper window: max(LIVE_LOOKBACK_HOURS, as-of - inception + warm-up) hours ending at the as-of bar. */
export function planPaperWindow(asOfMs: number, inceptionMs: number): { startMs: number; endMs: number } {
  const startMs = Math.min(asOfMs - (LIVE_LOOKBACK_HOURS - 1) * HOUR_MS, inceptionMs - WARMUP_HOURS * HOUR_MS);
  return { startMs, endMs: asOfMs };
}
export const holdoutWindow = (): { startMs: number; endMs: number } => ({ startMs: HOLDOUT_START_MS - WARMUP_HOURS * HOUR_MS, endMs: HOLDOUT_END_MS });

/** Strict decode; rows for the in-progress hour (>= `openHourMs`) are dropped and counted, never used. */
export function parseCompletedRows(body: string, startMs: number, endMs: number, openHourMs: number): { candles: Candle[]; dropped: number } {
  let rows: unknown;
  try {
    rows = JSON.parse(body);
  } catch {
    return { candles: parseCandlesBody(body, GRANULARITY, startMs, endMs), dropped: 0 }; // throws corrupt-body
  }
  if (!Array.isArray(rows)) return { candles: parseCandlesBody(body, GRANULARITY, startMs, endMs), dropped: 0 }; // throws not-an-array
  const kept = rows.filter((r) => !(Array.isArray(r) && typeof r[0] === "number" && r[0] * 1000 >= openHourMs));
  return { candles: parseCandlesBody(JSON.stringify(kept), GRANULARITY, startMs, endMs), dropped: rows.length - kept.length };
}

async function fetchRange(productId: string, startMs: number, endMs: number, o: Required<Pick<ScanOptions, "fetchImpl" | "sleep" | "minIntervalMs" | "maxRetries" | "backoffBaseMs" | "maxBackoffMs" | "nowMs">>, stats: ScanStats): Promise<Candle[]> {
  const openHourMs = latestCompletedBarMs(o.nowMs) + HOUR_MS;
  const all: Candle[] = [];
  for (const [s, e] of planChunks(startMs, endMs, GRANULARITY)) {
    const url = candlesUrl(productId, GRANULARITY, s, e);
    let attempt = 0;
    for (;;) {
      if (stats.requests > 0) await o.sleep(o.minIntervalMs);
      stats.requests += 1;
      // Public endpoint only: no API key, no auth / cookie header, redirects are errors.
      const res = await o.fetchImpl(url, { headers: { Accept: "application/json", "User-Agent": USER_AGENT }, redirect: "error" });
      if (res.status === 200) {
        const { candles, dropped } = parseCompletedRows(await res.text(), s, e, openHourMs);
        stats.inProgressRowsDropped += dropped;
        if (candles.length === 0) stats.emptyChunks += 1;
        all.push(...candles);
        break;
      }
      if ((res.status === 429 || res.status >= 500) && attempt < o.maxRetries) {
        const wait = retryAfterMs(res.headers.get("retry-after"), o.maxBackoffMs) ?? Math.min(o.maxBackoffMs, o.backoffBaseMs * 2 ** attempt);
        attempt += 1;
        stats.retries += 1;
        await o.sleep(wait);
        continue;
      }
      return refuse(`scan:http-${res.status}`);
    }
  }
  return sortDedupe(all);
}

interface PairCacheFile {
  version: 1;
  granularity: 3600;
  coveredFromMs: number;
  coveredToMs: number;
  rows: number[][];
  sha256: string;
}
const rowsOf = (c: readonly Candle[]): number[][] => c.map((x) => [x.t, x.o, x.h, x.l, x.c, x.v]);
const rowsSha = (rows: number[][]): string => createHash("sha256").update(stableJson(rows)).digest("hex");

function readPairCache(dir: string, pair: string): { from: number; to: number; candles: Candle[] } | undefined {
  const p = join(dir, `${pair}.json`);
  if (!existsSync(p)) return undefined;
  const f = JSON.parse(readFileSync(p, "utf8")) as PairCacheFile;
  if (f.version !== 1 || f.granularity !== GRANULARITY || !Array.isArray(f.rows) || rowsSha(f.rows) !== f.sha256) return refuse("cache:corrupt");
  // re-validate every cached row with the strict wire parser (wire order: time, low, high, open, close, volume)
  const wire = f.rows.map((r) => [r[0]! / 1000, r[3], r[2], r[1], r[4], r[5]]);
  const candles = sortDedupe(parseCandlesBody(JSON.stringify(wire), GRANULARITY, f.coveredFromMs, f.coveredToMs));
  return { from: f.coveredFromMs, to: f.coveredToMs, candles };
}

function writePairCache(dir: string, pair: string, from: number, to: number, candles: readonly Candle[]): void {
  const rows = rowsOf(candles);
  const body: PairCacheFile = { version: 1, granularity: GRANULARITY, coveredFromMs: from, coveredToMs: to, rows, sha256: rowsSha(rows) };
  writeFileAtomicPrivate(join(dir, `${pair}.json`), `${JSON.stringify(body)}\n`);
}

/** Fetch [startMs, endMs] of 1h candles for every pair (zone-guarded), reusing / extending the optional private cache. */
export async function scanPublicCandles(zone: ScanZone, pairs: readonly string[], startMs: number, endMs: number, opts: ScanOptions = {}): Promise<{ candlesByPair: Record<string, Candle[]>; stats: ScanStats }> {
  const nowMs = opts.nowMs ?? Date.now();
  assertScanRange(zone, startMs, endMs, nowMs);
  for (const p of pairs) if (!PAIR_PATTERN.test(p)) refuse("scan:pair");
  if (new Set(pairs).size !== pairs.length || !pairs.includes(BENCHMARK_PAIR)) refuse("scan:universe");
  const o = {
    fetchImpl: opts.fetchImpl ?? ((url: string, init?: Parameters<FetchLike>[1]) => fetch(url, init) as unknown as ReturnType<FetchLike>),
    sleep: opts.sleep ?? defaultSleep,
    minIntervalMs: opts.minIntervalMs ?? 150,
    maxRetries: opts.maxRetries ?? 6,
    backoffBaseMs: opts.backoffBaseMs ?? 500,
    maxBackoffMs: opts.maxBackoffMs ?? 60_000,
    nowMs,
  };
  if (opts.cacheDir !== undefined) {
    assertOutsideRepoReal(opts.cacheDir, opts.repoRoot ?? process.cwd());
    ensurePrivateDir(opts.cacheDir);
  }
  const stats: ScanStats = { requests: 0, retries: 0, emptyChunks: 0, inProgressRowsDropped: 0, cachedPairs: 0 };
  const candlesByPair: Record<string, Candle[]> = {};
  for (const pair of pairs) {
    const cached = opts.cacheDir !== undefined ? readPairCache(opts.cacheDir, pair) : undefined;
    let got: Candle[];
    let from = startMs;
    let to = endMs;
    if (cached && cached.from <= endMs + HOUR_MS && cached.to >= startMs - HOUR_MS) {
      stats.cachedPairs += 1;
      const parts: Candle[] = [...cached.candles];
      if (startMs < cached.from) parts.push(...(await fetchRange(pair, startMs, cached.from - HOUR_MS, o, stats)));
      if (endMs > cached.to) parts.push(...(await fetchRange(pair, cached.to + HOUR_MS, endMs, o, stats)));
      got = sortDedupe(parts); // a candle that changed upstream is a conflicting duplicate: fail closed
      from = Math.min(startMs, cached.from);
      to = Math.max(endMs, cached.to);
    } else got = await fetchRange(pair, startMs, endMs, o, stats);
    if (opts.cacheDir !== undefined) writePairCache(opts.cacheDir, pair, from, to, got);
    candlesByPair[pair] = got.filter((c) => c.t >= startMs && c.t <= endMs);
  }
  return { candlesByPair, stats };
}

/**
 * Engine columnar for a paper / holdout window (same layout and validation as the dev `buildCryptoColumnar`, without its
 * dev-window assertion). In memory only: never written, never cached, never uploaded. `heldOutEvaluated` is the dev-cache
 * type stamp; the zone is carried by the caller's report.
 */
export function buildWindowColumnar(input: { startMs: number; endMs: number; candlesByPair: Record<string, readonly Candle[]> }): CryptoColumnar {
  const g = GRANULARITY * 1000;
  if (input.startMs % g !== 0 || input.endMs % g !== 0 || input.endMs < input.startMs || input.startMs < DEV_FROM_MS) refuse("columnar:grid");
  const barCount = (input.endMs - input.startMs) / g + 1;
  const pairs = Object.keys(input.candlesByPair).sort();
  for (const p of pairs) if (!PAIR_PATTERN.test(p)) refuse("columnar:pair");
  const benchmarkIndex = pairs.indexOf(BENCHMARK_PAIR);
  if (benchmarkIndex < 0) refuse("columnar:benchmark-missing");
  const columns: PairColumns[] = pairs.map((p) => {
    const nan = () => new Float64Array(barCount).fill(Number.NaN);
    const col: PairColumns = { open: nan(), high: nan(), low: nan(), close: nan(), volume: nan(), validMask: new Uint8Array(barCount), firstValidBarIndex: -1, validBars: 0 };
    for (const c of input.candlesByPair[p]!) {
      if (c.t < input.startMs || c.t > input.endMs || (c.t - input.startMs) % g !== 0) refuse("columnar:candle-outside-grid");
      const ok = [c.o, c.h, c.l, c.c].every((x) => Number.isFinite(x) && x > 0) && Number.isFinite(c.v) && c.v >= 0 && c.l <= Math.min(c.o, c.c) && c.h >= Math.max(c.o, c.c);
      if (!ok) refuse("columnar:invalid-candle");
      const i = (c.t - input.startMs) / g;
      if (col.validMask[i]) refuse("columnar:duplicate-candle");
      col.open[i] = c.o;
      col.high[i] = c.h;
      col.low[i] = c.l;
      col.close[i] = c.c;
      col.volume[i] = c.v;
      col.validMask[i] = 1;
      col.validBars += 1;
    }
    col.firstValidBarIndex = col.validMask.indexOf(1);
    if (col.validBars === 0) refuse("columnar:pair-without-bars");
    return col;
  });
  const h = createHash("sha256");
  for (const c of columns) for (const a of [c.open, c.high, c.low, c.close, c.volume]) h.update(Buffer.from(a.buffer, a.byteOffset, a.byteLength));
  return {
    version: CRYPTO_CACHE_VERSION,
    venue: VENUE,
    granularity: GRANULARITY,
    startMs: input.startMs,
    barCount,
    pairs,
    columns,
    benchmarkIndex,
    delistedCoverage: DELISTED_COVERAGE,
    survivorshipDisclosure: SURVIVORSHIP_DISCLOSURE,
    heldOutEvaluated: false,
    contentSha256: h.digest("hex"),
  };
}

export interface SnapshotHealth {
  universeSize: number;
  validAtAsOf: number;
  eligibleHistoryAtAsOf: number;
}

/**
 * Fail closed unless the benchmark has a candle at exactly the as-of bar (not stale) and at least 75% of the universe
 * (and never fewer than `minPairs`) has a valid as-of candle with >= MIN_HISTORY since its first candle.
 */
export function assertFreshSnapshot(d: CryptoColumnar, asOfBar: number, minPairs: number): SnapshotHealth {
  if (!(asOfBar >= 0 && asOfBar < d.barCount)) refuse("snapshot:as-of-outside-window");
  if (d.columns[d.benchmarkIndex]!.validMask[asOfBar] !== 1) refuse("snapshot:benchmark-bar-missing-or-stale");
  const hist = minHistoryBars(GRANULARITY);
  let valid = 0;
  let eligible = 0;
  for (const c of d.columns) {
    if (c.validMask[asOfBar] !== 1) continue;
    valid += 1;
    if (asOfBar - c.firstValidBarIndex >= hist) eligible += 1;
  }
  if (valid < Math.max(minPairs, Math.ceil(0.75 * d.pairs.length)) || eligible < minPairs) refuse(`snapshot:too-few-valid-pairs:${valid}/${d.pairs.length}`);
  return { universeSize: d.pairs.length, validAtAsOf: valid, eligibleHistoryAtAsOf: eligible };
}

export const barIndexOf = (d: Pick<CryptoColumnar, "startMs" | "barCount">, ms: number): number => {
  const i = (ms - d.startMs) / HOUR_MS;
  if (!Number.isInteger(i) || i < 0 || i >= d.barCount) return refuse(`bar-outside-window:${isoOf(ms)}`);
  return i;
};
export { sha256Hex };
