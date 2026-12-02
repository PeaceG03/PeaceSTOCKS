/**
 * Columnar `Float64Array` intraday store: sessions x MAX_BARS(39) x slots(top-500) for the intraday
 * autoresearch engine. Index of (session s, bar b, slot k) = (s * 39 + b) * slots + k.
 *
 * - Slots are anonymous per session: slot k of session s is the k-th name of that session's strictly
 *   point-in-time liquidity ranking (trailing 20-session daily dollar volume from sessions <= D-1).
 *   The store holds NO security IDs or tickers (it does hold bar prices, so it lives outside the repo and
 *   is never uploaded). The only cross-session identity is the anonymous link (cache v3):
 *   `prevSlot[s * slots + k]` = the slot of the SAME name in session s - 1 (-1 when it was not in s - 1's
 *   universe, or for s = 0), and `prevPriceFactor[s * slots + k]` = the product of split factors effective in
 *   (date[s - 1], date[s]] (multiply a session s - 1 price by it to put it on session s's share basis; NaN
 *   when a split record is unusable, which breaks the link). Prices are split-adjusted ONLY: cash dividends are NOT
 *   adjusted (disclosed; an ex-dividend drop reads as a small loss on a carried position). The flat-by-close v1 engine ignores both; the
 *   multi-day engine (`md-*.ts`) carries positions and cross-session features along them.
 * - `valid` is 1 only for a `VALID_TRADED` bar; `NO_TRADE` / `HALTED` / `PROVIDER_MISSING` / bars past a
 *   half-day close are 0 with NaN prices (NO_TRADE keeps volume 0).
 * - `volZ` (vol_z_interval_20d) is precomputed by the builder from SPLIT-ADJUSTED interval volumes of
 *   sessions <= D-1 only (never session D's own history beyond bar t, never a later session).
 * - Every other feature is derived in memory at load (`deriveIntradayFeatures`) from bars <= t of the
 *   same session only.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  assertIntradayDevDate,
  DELISTED_COVERAGE,
  HALF_DAY_BARS,
  INTRADAY_CACHE_VERSION,
  INTRADAY_ZONE,
  MAX_BARS,
  MIN_EXECUTION_DELAY_BARS,
  SURVIVORSHIP_DISCLOSURE,
} from "./constants";
import { INTRADAY_FEATURES, type IntradayFeature } from "./spec";

export const INTRADAY_CACHE_KIND = "autoresearch-intraday-columnar";
export const INTRADAY_CACHE_INVALID = "INTRADAY_CACHE_INVALID";

export interface IntradayColumnarMeta {
  kind: typeof INTRADAY_CACHE_KIND;
  cacheVersion: typeof INTRADAY_CACHE_VERSION;
  zone: "dev";
  delistedCoverage: typeof DELISTED_COVERAGE;
  survivorshipDisclosure: typeof SURVIVORSHIP_DISCLOSURE;
  heldOutEvaluated: false;
  sessionCount: number;
  slots: number;
  maxBars: typeof MAX_BARS;
  dates: string[];
  manifestSha256?: string;
  /** Aggregate build counts only (no per-name data). */
  coverage?: Record<string, number>;
}

export interface IntradayColumnar extends IntradayColumnarMeta {
  barCount: Int32Array;
  slotFilled: Uint8Array;
  open: Float64Array;
  high: Float64Array;
  low: Float64Array;
  close: Float64Array;
  vwap: Float64Array;
  volume: Float64Array;
  valid: Uint8Array;
  volZ: Float64Array;
  /** Daily SPY open -> close per session (NaN when missing); optional secondary benchmark. */
  spySession: Float64Array;
  /** Slot of the same name in session s - 1 (-1 = no link), per s * slots + k. */
  prevSlot: Int32Array;
  /** Split factor product effective in (date[s - 1], date[s]] for the link (NaN = unusable), per s * slots + k. */
  prevPriceFactor: Float64Array;
}

export const cell = (slots: number, s: number, b: number, k: number): number => (s * MAX_BARS + b) * slots + k;

export function allocateIntradayColumnar(dates: readonly string[], slots: number, meta: Partial<IntradayColumnarMeta> = {}): IntradayColumnar {
  for (const d of dates) assertIntradayDevDate(d, "cache-session");
  const S = dates.length;
  const n = S * MAX_BARS * slots;
  const nan = (): Float64Array => new Float64Array(n).fill(Number.NaN);
  return {
    kind: INTRADAY_CACHE_KIND,
    cacheVersion: INTRADAY_CACHE_VERSION,
    zone: "dev",
    delistedCoverage: DELISTED_COVERAGE,
    survivorshipDisclosure: SURVIVORSHIP_DISCLOSURE,
    heldOutEvaluated: false,
    sessionCount: S,
    slots,
    maxBars: MAX_BARS,
    dates: [...dates],
    ...(meta.manifestSha256 ? { manifestSha256: meta.manifestSha256 } : {}),
    ...(meta.coverage ? { coverage: meta.coverage } : {}),
    barCount: new Int32Array(S).fill(MAX_BARS),
    slotFilled: new Uint8Array(S * slots),
    open: nan(),
    high: nan(),
    low: nan(),
    close: nan(),
    vwap: nan(),
    volume: nan(),
    valid: new Uint8Array(n),
    volZ: nan(),
    spySession: new Float64Array(S).fill(Number.NaN),
    prevSlot: new Int32Array(S * slots).fill(-1),
    prevPriceFactor: new Float64Array(S * slots).fill(Number.NaN),
  };
}

/** Fail-closed structural + firewall checks (zone dev, stamps, every date <= 2026-08-26, 39/21 bars). */
export function assertIntradayColumnar(data: IntradayColumnar): IntradayColumnar {
  const bad = (why: string): never => {
    throw new Error(`${INTRADAY_CACHE_INVALID}:${why}`);
  };
  if (data.kind !== INTRADAY_CACHE_KIND) bad("kind");
  if (data.cacheVersion !== INTRADAY_CACHE_VERSION) bad("version");
  if (data.zone !== "dev") throw new Error(`${INTRADAY_ZONE}:dev-only:${String(data.zone)}`);
  if (data.delistedCoverage !== DELISTED_COVERAGE) bad("delistedCoverage");
  if (data.survivorshipDisclosure !== true) bad("survivorshipDisclosure");
  if (data.heldOutEvaluated !== false) bad("heldOutEvaluated");
  if (data.maxBars !== MAX_BARS) bad("maxBars");
  if (data.dates.length !== data.sessionCount) bad("sessionCount");
  for (let s = 0; s < data.dates.length; s += 1) {
    assertIntradayDevDate(data.dates[s]!, "cache-session");
    if (s > 0 && !(data.dates[s]! > data.dates[s - 1]!)) bad("dates-not-increasing");
    const bc = data.barCount[s]!;
    if (bc !== MAX_BARS && bc !== HALF_DAY_BARS) bad(`barCount:${bc}`);
  }
  const n = data.sessionCount * MAX_BARS * data.slots;
  for (const name of ["open", "high", "low", "close", "vwap", "volume", "volZ"] as const) if (data[name].length !== n) bad(`length:${name}`);
  if (data.valid.length !== n || data.slotFilled.length !== data.sessionCount * data.slots || data.spySession.length !== data.sessionCount) bad("length");
  if (!(data.prevSlot instanceof Int32Array) || data.prevSlot.length !== data.sessionCount * data.slots) bad("length:prevSlot");
  if (!(data.prevPriceFactor instanceof Float64Array) || data.prevPriceFactor.length !== data.sessionCount * data.slots) bad("length:prevPriceFactor");
  for (let s = 0; s < data.sessionCount; s += 1) {
    // Two slots linking to the SAME previous slot would clone one carried position (double-counting it).
    const claimed = new Uint8Array(data.slots);
    for (let k = 0; k < data.slots; k += 1) {
      const p = data.prevSlot[s * data.slots + k]!;
      if (p === -1) continue;
      if (p >= 0 && p < data.slots) {
        if (claimed[p]) bad("prevSlot:duplicate");
        claimed[p] = 1;
      }
      // a link only points one session back, at a filled slot, from a filled slot, with a usable factor
      if (s === 0 || p < 0 || p >= data.slots || !data.slotFilled[s * data.slots + k] || !data.slotFilled[(s - 1) * data.slots + p]) bad("prevSlot");
      if (!(data.prevPriceFactor[s * data.slots + k]! > 0)) bad("prevPriceFactor");
    }
  }
  return data;
}

const ARRAYS = ["barCount", "slotFilled", "open", "high", "low", "close", "vwap", "volume", "valid", "volZ", "spySession", "prevSlot", "prevPriceFactor"] as const;
type ArrayName = (typeof ARRAYS)[number];

function metaOf(data: IntradayColumnar): IntradayColumnarMeta {
  return {
    kind: data.kind,
    cacheVersion: data.cacheVersion,
    zone: data.zone,
    delistedCoverage: data.delistedCoverage,
    survivorshipDisclosure: data.survivorshipDisclosure,
    heldOutEvaluated: false,
    sessionCount: data.sessionCount,
    slots: data.slots,
    maxBars: data.maxBars,
    dates: data.dates,
    ...(data.manifestSha256 ? { manifestSha256: data.manifestSha256 } : {}),
    ...(data.coverage ? { coverage: data.coverage } : {}),
  };
}

/** Writes meta.json + one raw little-endian file per array (+ sha256 of each in meta). */
export function saveIntradayColumnar(dir: string, data: IntradayColumnar): void {
  assertIntradayColumnar(data);
  mkdirSync(dir, { recursive: true });
  const sums: Record<string, string> = {};
  for (const name of ARRAYS) {
    const arr = data[name];
    const bytes = Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);
    writeFileSync(join(dir, `${name}.bin`), bytes);
    sums[name] = createHash("sha256").update(bytes).digest("hex");
  }
  writeFileSync(join(dir, "meta.json"), `${JSON.stringify({ ...metaOf(data), arraySha256: sums }, null, 1)}\n`);
}

export function loadIntradayColumnar(dir: string, options: { expectedManifestSha256?: string } = {}): IntradayColumnar {
  const metaPath = join(dir, "meta.json");
  if (!existsSync(metaPath)) throw new Error(`${INTRADAY_CACHE_INVALID}:meta-missing`);
  const meta = JSON.parse(readFileSync(metaPath, "utf8")) as IntradayColumnarMeta & { arraySha256: Record<string, string> };
  if (options.expectedManifestSha256 !== undefined && meta.manifestSha256 !== options.expectedManifestSha256) throw new Error(`${INTRADAY_CACHE_INVALID}:manifest-mismatch`);
  const read = (name: ArrayName): Buffer => {
    const bytes = readFileSync(join(dir, `${name}.bin`));
    if (createHash("sha256").update(bytes).digest("hex") !== meta.arraySha256?.[name]) throw new Error(`${INTRADAY_CACHE_INVALID}:checksum:${name}`);
    return bytes;
  };
  const f64 = (name: ArrayName): Float64Array => {
    const b = read(name);
    const copy = new Uint8Array(b.byteLength);
    copy.set(b);
    return new Float64Array(copy.buffer);
  };
  const u8 = (name: ArrayName): Uint8Array => new Uint8Array(read(name));
  const i32 = (name: ArrayName): Int32Array => {
    const b = read(name);
    const copy = new Uint8Array(b.byteLength);
    copy.set(b);
    return new Int32Array(copy.buffer);
  };
  const { arraySha256: _sums, ...rest } = meta;
  return assertIntradayColumnar({
    ...rest,
    barCount: i32("barCount"),
    slotFilled: u8("slotFilled"),
    open: f64("open"),
    high: f64("high"),
    low: f64("low"),
    close: f64("close"),
    vwap: f64("vwap"),
    volume: f64("volume"),
    valid: u8("valid"),
    volZ: f64("volZ"),
    spySession: f64("spySession"),
    prevSlot: i32("prevSlot"),
    prevPriceFactor: f64("prevPriceFactor"),
  });
}

/** In-memory derived columns (never persisted). */
export interface IntradayDerived {
  /** Close of the latest VALID_TRADED bar <= b of the same session (NaN before the first trade). */
  lastClose: Float64Array;
  features: Map<IntradayFeature, Float64Array>;
  /** Equal-weight top-500 benchmark per session (fixed clock rule, gross, see benchmarkSession). */
  ewSession: Float64Array;
}

/**
 * Same-session, completed-bar features at bar t (inputs: bars 0..t of session s only; vol z from the
 * builder's sessions <= D-1 statistics). Missing inputs give NaN (excluded downstream, never 0).
 */
export function deriveIntradayFeatures(data: IntradayColumnar): IntradayDerived {
  const N = data.slots;
  const S = data.sessionCount;
  const n = S * MAX_BARS * N;
  const lastClose = new Float64Array(n).fill(Number.NaN);
  const f = new Map<IntradayFeature, Float64Array>();
  for (const name of INTRADAY_FEATURES) f.set(name, new Float64Array(n).fill(Number.NaN));
  const retOpen = f.get("ret_since_open")!;
  const cvw = f.get("close_vs_vwap")!;
  const m3 = f.get("mom_3bar")!;
  const m6 = f.get("mom_6bar")!;
  const vz = f.get("vol_z_interval_20d")!;
  const rng = f.get("intraday_range_ratio")!;
  const rel = f.get("rel_strength_ew500")!;
  for (let s = 0; s < S; s += 1) {
    const B = data.barCount[s]!;
    for (let k = 0; k < N; k += 1) {
      if (!data.slotFilled[s * N + k]) continue;
      let first = Number.NaN;
      let last = Number.NaN;
      let pv = 0;
      let vv = 0;
      let hi = Number.NEGATIVE_INFINITY;
      let lo = Number.POSITIVE_INFINITY;
      for (let b = 0; b < B; b += 1) {
        const i = cell(N, s, b, k);
        if (data.valid[i]) {
          const o = data.open[i]!;
          const c = data.close[i]!;
          if (Number.isNaN(first)) first = o;
          last = c;
          const vol = data.volume[i]!;
          const typical = Number.isFinite(data.vwap[i]!) ? data.vwap[i]! : (data.high[i]! + data.low[i]! + c) / 3;
          if (vol > 0 && Number.isFinite(typical)) {
            pv += typical * vol;
            vv += vol;
          }
          if (data.high[i]! > hi) hi = data.high[i]!;
          if (data.low[i]! < lo) lo = data.low[i]!;
        }
        lastClose[i] = last;
        if (first > 0 && last > 0) {
          retOpen[i] = last / first - 1;
          if (hi >= lo) rng[i] = (hi - lo) / first;
        }
        if (vv > 0 && last > 0) cvw[i] = last / (pv / vv) - 1;
        if (b >= 3) {
          const p = lastClose[cell(N, s, b - 3, k)]!;
          if (p > 0 && last > 0) m3[i] = last / p - 1;
        }
        if (b >= 6) {
          const p = lastClose[cell(N, s, b - 6, k)]!;
          if (p > 0 && last > 0) m6[i] = last / p - 1;
        }
        vz[i] = data.volZ[i]!;
      }
    }
    for (let b = 0; b < B; b += 1) {
      let sum = 0;
      let cnt = 0;
      for (let k = 0; k < N; k += 1) {
        const v = retOpen[cell(N, s, b, k)]!;
        if (Number.isFinite(v)) {
          sum += v;
          cnt += 1;
        }
      }
      if (!cnt) continue;
      const mean = sum / cnt;
      for (let k = 0; k < N; k += 1) {
        const i = cell(N, s, b, k);
        if (Number.isFinite(retOpen[i]!)) rel[i] = retOpen[i]! - mean;
      }
    }
  }
  const ewSession = new Float64Array(S);
  for (let s = 0; s < S; s += 1) ewSession[s] = benchmarkSession(data, lastClose, s);
  return { lastClose, features: f, ewSession };
}

/**
 * Equal-weight top-500 intraday benchmark for session s (fixed clock rule, gross of costs): every
 * slot VALID_TRADED at open(3) (the earliest fill of a decision at bar 0's close), exited at the
 * open of the final RTH bar, or at the last traded close when that bar is untraded. 0 when empty.
 */
export function benchmarkSession(data: IntradayColumnar, lastClose: Float64Array, s: number): number {
  const N = data.slots;
  const last = data.barCount[s]! - 1;
  const entryBar = MIN_EXECUTION_DELAY_BARS;
  let sum = 0;
  let cnt = 0;
  for (let k = 0; k < N; k += 1) {
    if (!data.slotFilled[s * N + k]) continue;
    const ie = cell(N, s, entryBar, k);
    if (!data.valid[ie]) continue;
    const entry = data.open[ie]!;
    const ix = cell(N, s, last, k);
    const exit = data.valid[ix] ? data.open[ix]! : lastClose[cell(N, s, last - 1, k)]!;
    if (!(entry > 0 && exit > 0)) continue;
    sum += exit / entry - 1;
    cnt += 1;
  }
  return cnt ? sum / cnt : 0;
}
