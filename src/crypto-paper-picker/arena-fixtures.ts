/** Deterministic offline synthetic v2 window for the arena tests (no network). Not a test file. */
import type { Candle } from "../autoresearch-crypto/coinbase-client";
import type { CryptoColumnar } from "../autoresearch-crypto/columnar-cache";
import { UNIVERSE_V2 } from "../autoresearch-crypto/universe";
import { buildWindowColumnar, planPaperWindow } from "./scanner";
import { HOUR_MS } from "./stamps";

export const FIXTURE_INCEPTION_MS = Date.parse("2026-11-21T00:00:00Z");

export interface SyntheticOptions {
  /** Forward days between inception and the as-of bar. */
  days?: number;
  /** Day (from inception) on which BTC crashes ~35% over 20 hours and stays down ~400 hours; null = no crash. */
  btcCrashDay?: number | null;
  /** Daily drift of every pair's trend (fraction per hour is drift/24). */
  slope?: number;
}

/** Trending pairs with small oscillations (risk-on), plus an optional BTC crash (risk-off, stop exit, later re-entry). */
export function syntheticArenaData(opts: SyntheticOptions = {}): { data: CryptoColumnar; asOfMs: number; inceptionMs: number } {
  const days = opts.days ?? 120;
  const crashDay = opts.btcCrashDay === undefined ? 40 : opts.btcCrashDay;
  const slope = opts.slope ?? 0.0004;
  const inceptionMs = FIXTURE_INCEPTION_MS;
  const asOfMs = inceptionMs + days * 24 * HOUR_MS;
  const { startMs, endMs } = planPaperWindow(asOfMs, inceptionMs);
  const crashH = crashDay === null ? Number.POSITIVE_INFINITY : (inceptionMs - startMs) / HOUR_MS + crashDay * 24;
  const candlesByPair: Record<string, Candle[]> = {};
  UNIVERSE_V2.forEach((pair, k) => {
    const f = (h: number): number => {
      let p = (100 + 10 * k) * (1 + slope * h + 0.01 * Math.sin(h / (30 + k) + k));
      if (pair === "BTC-USD" && h >= crashH && h < crashH + 400) p *= 1 - 0.35 * Math.min(1, (h - crashH) / 20);
      return p;
    };
    const out: Candle[] = [];
    for (let t = startMs; t <= endMs; t += HOUR_MS) {
      const h = (t - startMs) / HOUR_MS;
      const o = f(h - 1);
      const c = f(h);
      out.push({ t, o, h: Math.max(o, c) * 1.001, l: Math.min(o, c) * 0.999, c, v: 1000 });
    }
    candlesByPair[pair] = out;
  });
  return { data: buildWindowColumnar({ startMs, endMs, candlesByPair }), asOfMs, inceptionMs };
}
