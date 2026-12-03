/** Deterministic offline fixtures for the crypto paper picker tests (no network). Not a test file. */
import type { Candle, FetchLike } from "../autoresearch-crypto/coinbase-client";
import { UNIVERSE } from "../autoresearch-crypto/config";
import { HOUR_MS } from "./stamps";

export type PricePath = (hourIndex: number) => number;

/** Smooth oscillation per pair plus optional pulses (short crashes that trip stops). Always positive. */
export function pathFor(pair: string, k: number): PricePath {
  const base = 100 + 10 * k;
  const crash = pair === "ETH-USD" ? 150 : pair === "SOL-USD" ? 230 : 0;
  return (h) => {
    let p = base * (1 + 0.15 * Math.sin(h / (60 + 7 * k) + k) + 0.03 * Math.sin(h / 5.3 + k));
    if (crash && h % crash < 6) p *= 0.75;
    return p;
  };
}

export function candlesFor(pair: string, k: number, startMs: number, endMs: number, listedAtMs = 0): Candle[] {
  const f = pathFor(pair, k);
  const out: Candle[] = [];
  for (let t = Math.max(startMs, listedAtMs); t <= endMs; t += HOUR_MS) {
    const h = t / HOUR_MS;
    const o = f(h - 1);
    const c = f(h);
    out.push({ t, o, h: Math.max(o, c) * 1.002, l: Math.min(o, c) * 0.998, c, v: 1000 + (h % 17) });
  }
  return out;
}

export interface FakeOptions {
  pairs?: readonly string[];
  listedAt?: Record<string, number>;
  /** Replace a response body by (pair, call number). */
  override?: (pair: string, n: number) => { status: number; body?: string; headers?: Record<string, string> } | undefined;
}

export interface FakeCoinbase {
  fetchImpl: FetchLike;
  calls: string[];
  inits: Array<Parameters<FetchLike>[1]>;
  sleeps: number[];
  sleep: (ms: number) => Promise<void>;
}

/** Fake public Coinbase: serves candles for `/products/<PAIR>/candles?granularity&start&end` (newest first, wire order). */
export function fakeCoinbase(opts: FakeOptions = {}): FakeCoinbase {
  const pairs = opts.pairs ?? UNIVERSE;
  const calls: string[] = [];
  const inits: Array<Parameters<FetchLike>[1]> = [];
  const sleeps: number[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push(url);
    inits.push(init);
    const u = new URL(url);
    const pair = /^\/products\/([A-Z0-9-]+)\/candles$/u.exec(u.pathname)![1]!;
    const o = opts.override?.(pair, calls.length);
    if (o) {
      const headers = Object.fromEntries(Object.entries(o.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
      return { status: o.status, headers: { get: (n: string) => headers[n.toLowerCase()] ?? null }, text: async () => o.body ?? "" };
    }
    const k = pairs.indexOf(pair);
    const start = Date.parse(u.searchParams.get("start")!);
    const end = Date.parse(u.searchParams.get("end")!);
    const rows = k < 0 ? [] : candlesFor(pair, k, start, end, opts.listedAt?.[pair] ?? 0);
    const body = JSON.stringify([...rows].reverse().map((c) => [c.t / 1000, c.l, c.h, c.o, c.c, c.v]));
    return { status: 200, headers: { get: () => null }, text: async () => body };
  };
  return { fetchImpl, calls, inits, sleeps, sleep: async (ms) => void sleeps.push(ms) };
}

/** Deterministic synthetic completed daily BTC bars (fixed anchor .. last completed day before `asOfMs`) for the weekly BTC arena strategies. */
export function syntheticWeeklyBars(asOfMs: number, opts: { drift?: number; wave?: number; startPrice?: number } = {}): Array<{ t: number; o: number; c: number }> {
  const DAY = 86_400_000;
  const startMs = Date.parse("2026-12-06T00:00:00Z") - 230 * DAY;
  const lastOpen = Math.floor(asOfMs / DAY) * DAY - DAY;
  const drift = opts.drift ?? 0.0012;
  const wave = opts.wave ?? 0.4;
  const out: Array<{ t: number; o: number; c: number }> = [];
  let prev = opts.startPrice ?? 20_000;
  for (let t = startMs, i = 0; t <= lastOpen; t += DAY, i += 1) {
    const c = (opts.startPrice ?? 20_000) * Math.exp(drift * i + wave * Math.sin(i / 37));
    const o = prev * (1 + 0.002 * Math.sin(i * 1.7));
    out.push({ t, o, c });
    prev = c;
  }
  return out;
}
