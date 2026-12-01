/**
 * Synthetic SYN-style fixtures for the intraday autoresearch tests. Anonymous slots, generated
 * prices only (no real securities, no market data).
 */
import { mulberry32 } from "../autoresearch/mutator";
import { allocateIntradayColumnar, cell, type IntradayColumnar } from "./columnar";
import { MAX_BARS } from "./constants";

/** `count` consecutive weekdays starting at `start` (synthetic session labels). */
export function weekdays(start: string, count: number): string[] {
  const out: string[] = [];
  let t = Date.parse(`${start}T00:00:00Z`);
  while (out.length < count) {
    const d = new Date(t);
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) out.push(d.toISOString().slice(0, 10));
    t += 86_400_000;
  }
  return out;
}

/** Sets one VALID_TRADED bar. */
export function setBar(data: IntradayColumnar, s: number, b: number, k: number, o: number, c: number, extra: { high?: number; low?: number; volume?: number } = {}): void {
  const i = cell(data.slots, s, b, k);
  data.valid[i] = 1;
  data.open[i] = o;
  data.close[i] = c;
  data.high[i] = extra.high ?? Math.max(o, c);
  data.low[i] = extra.low ?? Math.min(o, c);
  data.vwap[i] = (o + c) / 2;
  data.volume[i] = extra.volume ?? 1000;
  data.volZ[i] = 0;
}

/** Marks one bar untraded (NO_TRADE: volume 0, NaN prices). */
export function untrade(data: IntradayColumnar, s: number, b: number, k: number): void {
  const i = cell(data.slots, s, b, k);
  data.valid[i] = 0;
  data.open[i] = Number.NaN;
  data.close[i] = Number.NaN;
  data.high[i] = Number.NaN;
  data.low[i] = Number.NaN;
  data.vwap[i] = Number.NaN;
  data.volume[i] = 0;
}

/** Flat synthetic data: every slot trades every bar at `price` (open = close). */
export function flatColumnar(opts: { sessions?: number; slots?: number; price?: number; barCounts?: number[]; start?: string } = {}): IntradayColumnar {
  const S = opts.sessions ?? 1;
  const N = opts.slots ?? 5;
  const data = allocateIntradayColumnar(weekdays(opts.start ?? "2025-02-03", S), N);
  for (let s = 0; s < S; s += 1) {
    data.barCount[s] = opts.barCounts?.[s] ?? MAX_BARS;
    for (let k = 0; k < N; k += 1) {
      data.slotFilled[s * N + k] = 1;
      for (let b = 0; b < data.barCount[s]!; b += 1) setBar(data, s, b, k, opts.price ?? 100, opts.price ?? 100);
    }
  }
  return data;
}

/** Overwrites slot k from bar `from` onwards (open and close) with `price`. */
export function stepPrice(data: IntradayColumnar, s: number, k: number, from: number, price: number): void {
  for (let b = from; b < data.barCount[s]!; b += 1) setBar(data, s, b, k, price, price);
}

/** Random-walk synthetic data with occasional untraded bars and half days. */
export function randomColumnar(opts: { sessions?: number; slots?: number; seed?: number; halfDayEvery?: number; untradedRate?: number; start?: string; driftScale?: number } = {}): IntradayColumnar {
  const S = opts.sessions ?? 30;
  const N = opts.slots ?? 40;
  const rng = mulberry32(opts.seed ?? 7);
  const normal = (): number => {
    const u = Math.max(1e-12, rng());
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rng());
  };
  const data = allocateIntradayColumnar(weekdays(opts.start ?? "2025-01-06", S), N);
  for (let s = 0; s < S; s += 1) {
    const B = opts.halfDayEvery && s % opts.halfDayEvery === opts.halfDayEvery - 1 ? 21 : MAX_BARS;
    data.barCount[s] = B;
    data.spySession[s] = 0.002 * normal();
    const market = new Float64Array(B).map(() => 0.0008 * normal());
    for (let k = 0; k < N; k += 1) {
      data.slotFilled[s * N + k] = 1;
      let p = 20 + 80 * rng();
      const drift = (opts.driftScale ?? 0.0003) * normal(); // persistent within a session (plantable momentum)
      for (let b = 0; b < B; b += 1) {
        const o = p * (1 + 0.0005 * normal());
        const c = o * (1 + market[b]! + drift + 0.003 * normal());
        p = c;
        if (rng() < (opts.untradedRate ?? 0.02)) {
          untrade(data, s, b, k);
          continue;
        }
        const i = cell(N, s, b, k);
        setBar(data, s, b, k, o, c, { high: Math.max(o, c) * (1 + 0.002 * rng()), low: Math.min(o, c) * (1 - 0.002 * rng()), volume: Math.round(500 + 2000 * rng()) });
        data.volZ[i] = normal();
      }
    }
  }
  return data;
}
