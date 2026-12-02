/** Deterministic synthetic fixtures for the crypto tests (no network). Not a test file. */
import { mulberry32 } from "../autoresearch/mutator";
import { buildCryptoColumnar, type CryptoColumnar } from "./columnar-cache";
import type { Candle } from "./coinbase-client";
import { DEV_FROM_MS, UNIVERSE } from "./config";

export interface FixtureOptions {
  pairs?: readonly string[];
  bars?: number;
  seed?: number;
  startMs?: number;
  granularity?: 900 | 3600;
  /** pair -> first bar index with a candle (listing date) */
  listedAt?: Record<string, number>;
  /** pair -> bar indexes with no candle */
  missing?: Record<string, readonly number[]>;
  /** pair -> per-bar drift */
  drift?: Record<string, number>;
  /** override close path: pair -> function(bar) -> close */
  path?: Record<string, (i: number) => number>;
}

export function syntheticCandles(opts: FixtureOptions = {}): { candlesByPair: Record<string, Candle[]>; startMs: number; endMs: number; granularity: 900 | 3600 } {
  const pairs = opts.pairs ?? UNIVERSE;
  const bars = opts.bars ?? 2400;
  const g = opts.granularity ?? 3600;
  const startMs = opts.startMs ?? DEV_FROM_MS;
  const endMs = startMs + (bars - 1) * g * 1000;
  const candlesByPair: Record<string, Candle[]> = {};
  pairs.forEach((p, k) => {
    const rng = mulberry32((opts.seed ?? 7) * 1000 + k);
    const miss = new Set(opts.missing?.[p] ?? []);
    const first = opts.listedAt?.[p] ?? 0;
    const drift = opts.drift?.[p] ?? 0.00002 * (k - 5);
    let c = 100 + 10 * k;
    const out: Candle[] = [];
    for (let i = 0; i < bars; i += 1) {
      const o = c;
      const custom = opts.path?.[p];
      c = custom ? custom(i) : Math.max(0.01, c * Math.exp(drift + 0.01 * (rng() - 0.5) * 2));
      if (i < first || miss.has(i)) continue;
      const hi = Math.max(o, c) * (1 + 0.002 * rng());
      const lo = Math.min(o, c) * (1 - 0.002 * rng());
      out.push({ t: startMs + i * g * 1000, o, h: hi, l: lo, c, v: 1000 + 500 * rng() });
    }
    candlesByPair[p] = out;
  });
  return { candlesByPair, startMs, endMs, granularity: g };
}

export function syntheticColumnar(opts: FixtureOptions = {}): CryptoColumnar {
  return buildCryptoColumnar(syntheticCandles(opts));
}

/** Coinbase wire rows `[time, low, high, open, close, volume]`, newest first. */
export const wireRows = (candles: readonly Candle[]): number[][] => [...candles].reverse().map((c) => [c.t / 1000, c.l, c.h, c.o, c.c, c.v]);

export interface FakeResponse {
  status: number;
  body?: string;
  headers?: Record<string, string>;
}

export function fakeFetch(handler: (url: string, n: number) => FakeResponse): { fetchImpl: (url: string, init?: { headers?: Record<string, string>; redirect?: "error" }) => Promise<{ status: number; headers: { get(name: string): string | null }; text(): Promise<string> }>; calls: string[]; inits: Array<{ headers?: Record<string, string>; redirect?: "error" } | undefined> } {
  const calls: string[] = [];
  const inits: Array<{ headers?: Record<string, string>; redirect?: "error" } | undefined> = [];
  return {
    calls,
    inits,
    fetchImpl: async (url: string, init?: { headers?: Record<string, string>; redirect?: "error" }) => {
      calls.push(url);
      inits.push(init);
      const r = handler(url, calls.length);
      const headers = Object.fromEntries(Object.entries(r.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
      return { status: r.status, headers: { get: (name: string) => headers[name.toLowerCase()] ?? null }, text: async () => r.body ?? "" };
    },
  };
}
