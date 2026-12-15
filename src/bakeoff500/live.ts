/**
 * bakeoff500_v2 paper plumbing (PAPER / RESEARCH ONLY, zero orders, no broker). Three checks and the forward report lines:
 *  - replayCheck: the last N sessions run twice, once as a batch backtest and once day by day on data truncated to each completed close through the SAME
 *    liveStep the forward run uses; signal values, target weights, trade / no-trade days and equity must agree exactly.
 *  - syntheticRoundTrip: forced buy then sell on a synthetic price path, with the fee / cash arithmetic checked against a closed form.
 *  - forwardLines: the per-lane daily line ($ vs each control), halts and the monthly context line. Aggregate numbers only.
 */
import { rawTest } from "../crypto-paper-picker/arena-stats";
import { Book, buildTr, buyHold, evaluatorFor, liveStep, mean, newLive, randomTimingNull, sharpe, simulate, truncate, type Evaluator, type LaneData, type LiveState, type SimOpts, type TrIndex } from "./engine";
import { COSTS, PERIODS_PER_YEAR, PROTOCOL, START_CAPITAL_USD, refuse, type Market, type Variant } from "./spec";
import { gateMode, sideBps } from "./sweep";

export interface ReplayResult {
  id: string;
  days: number;
  signalMismatches: number;
  targetMismatches: number;
  tradeNoTradeMismatches: number;
  tradeDays: number;
  equityMaxAbsDiffUsd: number;
  ok: boolean;
}

const sameArr = (a: readonly number[], b: readonly number[]): boolean => a.length === b.length && a.every((x, k) => Math.abs(x - b[k]!) <= 1e-9 * Math.max(1, Math.abs(x)));

export function replayCheck(v: Variant, d: LaneData, endIdx: number, days: number, costMult = 1, evOverride?: Evaluator): ReplayResult {
  const startIdx = endIdx - days + 1;
  if (startIdx < 1) return refuse("replay-window");
  const ev = evOverride ?? evaluatorFor(v);
  const mode = gateMode(v);
  const o: SimOpts = { costBps: sideBps(v, mode) * costMult, mode, startIdx };
  const batch = simulate(d, buildTr(d), ev, { ...o, endIdx });
  const live = newLive(d.assets);
  for (let t = startIdx; t <= endIdx; t += 1) {
    const dt = truncate(d, t);
    liveStep(live, dt, buildTr(dt), ev, t, o);
  }
  let sig = 0, tgt = 0, trade = 0, tradeDays = 0, eq = 0;
  for (let k = 0; k < days; k += 1) {
    const be = batch.evals[k]!, le = live.evals[k]!;
    if (!sameArr(be.signals, le.signals)) sig += 1;
    if ((be.target === undefined) !== (le.target === undefined) || (be.target && le.target && !sameArr(be.target, le.target))) tgt += 1;
    const bt = k > 0 && !sameArr(batch.path[k]!, batch.path[k - 1]!);
    const lt = k > 0 && !sameArr(live.path[k]!, live.path[k - 1]!);
    if (bt) tradeDays += 1;
    if (bt !== lt) trade += 1;
    eq = Math.max(eq, Math.abs(batch.equity[k]! - live.equity[k]!));
  }
  return { id: v.id, days, signalMismatches: sig, targetMismatches: tgt, tradeNoTradeMismatches: trade, tradeDays, equityMaxAbsDiffUsd: eq, ok: sig === 0 && tgt === 0 && trade === 0 && eq < 1e-6 };
}

export interface RoundTripResult {
  ok: boolean;
  fees: number;
  cashAfter: number;
  expectedCash: number;
  units: number;
  checks: string[];
}
/** Forced buy then sell on a flat synthetic path: end cash must equal 500 (1-c)/(1+c) with fees equal to the closed form. */
export function syntheticRoundTrip(costBps: number): RoundTripResult {
  const n = 12;
  const flat = Array.from({ length: n }, () => 100);
  const dates = Array.from({ length: n }, (_, k) => "2030-01-" + String(k + 1).padStart(2, "0"));
  const d: LaneData = { dates, assets: ["SYN"], o: { SYN: flat }, c: { SYN: flat }, div: { SYN: flat.map(() => 0) } };
  const tr = buildTr(d);
  const ev: Evaluator = (i) => (i === 2 ? { signals: [1], target: [1] } : i === 5 ? { signals: [0], target: [0] } : { signals: [0] });
  const sim = simulate(d, tr, ev, { costBps, startIdx: 0 });
  const c = costBps / 10_000;
  const expectedCash = (START_CAPITAL_USD * (1 - c)) / (1 + c);
  const expectedFees = START_CAPITAL_USD * (1 - 1 / (1 + c)) + (START_CAPITAL_USD / (1 + c)) * c;
  const checks: string[] = [];
  const close = (a: number, b: number): boolean => Math.abs(a - b) < 1e-9;
  if (!close(sim.finalNetUsd, expectedCash)) checks.push("final-cash-mismatch");
  if (!close(sim.fees, expectedFees)) checks.push("fee-mismatch");
  if (sim.fills !== 2 || sim.sells !== 1) checks.push("fill-count");
  if (sim.equity.some((x) => !(x > 0))) checks.push("non-positive-equity");
  return { ok: checks.length === 0, fees: sim.fees, cashAfter: sim.finalNetUsd, expectedCash, units: sim.heldAtEnd[0] ?? 0, checks };
}

/** Every Track A variant must make at least one buy and one sell on a synthetic rise-then-fall path of its own universe, with sane cash. */
export function syntheticTrackAPlumbing(variants: readonly Variant[], market: Market): Array<{ id: string; fills: number; sells: number; ok: boolean }> {
  const n = 900;
  const dates: string[] = [];
  const t0 = Date.parse("2020-01-01T00:00:00Z");
  for (let k = 0; k < n; k += 1) dates.push(new Date(t0 + k * 86_400_000).toISOString().slice(0, 10));
  const path = (shift: number): number[] => Array.from({ length: n }, (_, k) => 100 * Math.exp(k < 450 ? 0.003 * k : 0.003 * 450 - 0.004 * (k - 450)) * (1 + (k < 450 ? 0.01 : 0.25) * Math.sin((k + shift) / 3)));
  const out: Array<{ id: string; fills: number; sells: number; ok: boolean }> = [];
  for (const v of variants.filter((x) => x.track === "A" && x.market === market)) {
    const d: LaneData = { dates, assets: [...v.universe], o: {}, c: {}, div: {} };
    v.universe.forEach((a, k) => {
      const c = path(k * 7);
      d.c[a] = c;
      d.o[a] = c.map((x, i) => (i === 0 ? x : c[i - 1]!));
      d.div[a] = c.map(() => 0);
    });
    const s = simulate(d, buildTr(d), evaluatorFor(v), { costBps: sideBps(v, gateMode(v)), mode: gateMode(v), startIdx: 270 });
    out.push({ id: v.id, fills: s.fills, sells: s.sells, ok: s.fills >= 2 && s.sells >= 1 && s.equity.every((x) => x > 0) && s.finalNetUsd > 0 });
  }
  return out;
}

/* ------------------------------- forward ------------------------------- */
export type VerdictKind = "PLUMBING_CHECK" | "TOO_EARLY" | "ELIMINATION_CANDIDATE" | "PASSING_SO_FAR" | "PROMOTION_CANDIDATE";

export interface ForwardLane {
  key: string;
  variantId: string;
  market: Market;
  track: "A" | "B";
  asOfDate: string;
  days: number;
  finalUsd: number;
  finalUsd2x: number;
  bhUsd: number;
  matchedUsd: number;
  randomP50Usd: number | null;
  randomP90Usd: number | null;
  fills: number;
  bootstrapP: number | null;
  halted: boolean;
  haltedDate: string | null;
  feeDragFlag: boolean;
  monthUsd: number;
  verdict: VerdictKind;
  line: string;
  monthlyLine: string;
  equityByDate: Map<string, number>;
}

/** Track A promotion needs daily-net-return block-bootstrap significance vs the exposure-matched control (alpha = 0.05 / number of primaries, Holm-style across primaries) and no trade-count minimum; Track B needs at least 30 trades and 8 weeks. */
export function verdictOf(track: "A" | "B", days: number, fills: number, beatsBh: boolean, beatsRandom: boolean, bootstrapP: number | null = null, alpha = 0.05): VerdictKind {
  if (days < 7) return "PLUMBING_CHECK";
  const need = track === "B" ? 8 * 7 : 26 * 7;
  if (days < 42) return "TOO_EARLY";
  const pass = beatsBh && beatsRandom;
  if (!pass) return "ELIMINATION_CANDIDATE";
  if (days >= need && (track === "A" ? bootstrapP !== null && bootstrapP < alpha : fills >= 30)) return "PROMOTION_CANDIDATE";
  return "PASSING_SO_FAR";
}

const usd = (x: number): string => (x < 0 ? "-$" : "$") + Math.abs(x).toFixed(2);
const signed = (x: number): string => (x < 0 ? "-$" : "+$") + Math.abs(x).toFixed(2);

export function runForwardLane(key: string, v: Variant, d: LaneData, startDate: string, haltDrawdown: number, haltAtDate: string | null, nPrimaries = 1): ForwardLane {
  const startIdx = d.dates.indexOf(startDate);
  if (startIdx < 1) return refuse("forward-start-not-in-data:" + startDate);
  const endIdx = d.dates.length - 1;
  const mode = gateMode(v);
  const tr = buildTr(d);
  const ev = evaluatorFor(v);
  const P = PERIODS_PER_YEAR[v.market];
  const haltAtIdx = haltAtDate ? d.dates.findIndex((x) => x >= haltAtDate) : -1;
  const run = (mult: number): { sim: ReturnType<typeof simulate>; bps: number } => {
    const bps = sideBps(v, mode) * mult;
    const o: SimOpts = { costBps: bps, mode, startIdx, endIdx, haltDrawdown, ...(haltAtIdx >= 0 ? { haltAtIdx } : {}) };
    // the forward run steps the same liveStep day by day on truncated data (the live paper path)
    const st: LiveState = newLive(d.assets);
    for (let t = startIdx; t <= endIdx; t += 1) {
      const dt = truncate(d, t);
      liveStep(st, dt, buildTr(dt), ev, t, o);
    }
    const sim = simulate(d, tr, ev, o);
    if (Math.abs(sim.equity[sim.equity.length - 1]! - st.equity[st.equity.length - 1]!) > 1e-6) refuse("forward-live-batch-divergence:" + key);
    return { sim, bps };
  };
  const r1 = run(1);
  const r2 = run(2);
  const days = endIdx - startIdx + 1;
  const bh = buyHold(d, tr, v.universe, 1, r1.bps, startIdx, endIdx);
  const meanExp = mean(r1.sim.exposure);
  const bhx = buyHold(d, tr, v.universe, Math.min(1, Math.max(0, meanExp)), r1.bps, startIdx, endIdx);
  const nul = days >= 20 ? randomTimingNull(d, tr, r1.sim.path, r1.bps, startIdx, P, sharpe(r1.sim.rets, P), 1234567, PROTOCOL.controls.nullShifts) : null;
  const finalClose = r1.sim.equity[r1.sim.equity.length - 1]!;
  const beatsBh = sharpe(r1.sim.rets, P) > sharpe(bh.rets, P) && r1.sim.maxDrawdown < bh.maxDrawdown;
  const beatsRandom = nul !== null && sharpe(r1.sim.rets, P) > nul.sharpeP90;
  const grossGains = r1.sim.realizedNet + r1.sim.fees;
  const feeDrag = r1.sim.fills >= 10 && grossGains > 0 && r1.sim.fees > 0.5 * grossGains;
  const asOf = d.dates[endIdx]!;
  const eqByDate = new Map<string, number>(r1.sim.equity.map((x, k) => [d.dates[startIdx + k]!, x] as const));
  const monthStartEq = (() => {
    const mkey = asOf.slice(0, 7);
    let prev: number = START_CAPITAL_USD;
    for (let k = 0; k < r1.sim.equity.length; k += 1) {
      if (d.dates[startIdx + k]!.slice(0, 7) === mkey) break;
      prev = r1.sim.equity[k]!;
    }
    return prev;
  })();
  const bootstrapP = days >= 42 ? rawTest([{ daily: r1.sim.rets.map((x, k) => x - bhx.rets[k]!), seed: key + "|forward-boot" }], 5000, PROTOCOL.significance.blockDays).pValue : null;
  const verdict = verdictOf(v.track, days, r1.sim.fills, beatsBh, beatsRandom, bootstrapP, 0.05 / Math.max(1, nPrimaries));
  const randomStr = nul ? ", random p50 " + usd(nul.finalP50) + " (" + signed(finalClose - nul.finalP50) + ")" : ", random n/a (<20d)";
  const line = "BAKEOFF500 " + key + " " + v.id + " day " + days + " " + asOf + ": " + usd(finalClose) + " (" + signed(finalClose - START_CAPITAL_USD) + "; 2x fees " + usd(r2.sim.equity[r2.sim.equity.length - 1]!) + ") vs B&H " + usd(bh.equity[bh.equity.length - 1]!) + " (" + signed(finalClose - bh.equity[bh.equity.length - 1]!) + "), matched B&H " + usd(bhx.equity[bhx.equity.length - 1]!) + " (" + signed(finalClose - bhx.equity[bhx.equity.length - 1]!) + ")" + randomStr + " | fills " + r1.sim.fills + (bootstrapP !== null ? " | boot p " + bootstrapP.toFixed(3) : "") + (r1.sim.haltedAtIdx !== null ? " | HALTED " + d.dates[r1.sim.haltedAtIdx] : "") + (feeDrag ? " | FEE-DRAG FLAG" : "") + " | " + verdict;
  const monthUsd = finalClose - monthStartEq;
  const monthlyLine = "BAKEOFF500 " + key + " month-to-date " + signed(monthUsd) + " on $500 (context only, not a gate: $10-50/month needs a roughly 2-10% month; a strategy that earns 10-20% a year makes about $4-8 a month on $500).";
  return { key, variantId: v.id, market: v.market, track: v.track, asOfDate: asOf, days, finalUsd: finalClose, finalUsd2x: r2.sim.equity[r2.sim.equity.length - 1]!, bhUsd: bh.equity[bh.equity.length - 1]!, matchedUsd: bhx.equity[bhx.equity.length - 1]!, randomP50Usd: nul?.finalP50 ?? null, randomP90Usd: nul?.finalP90 ?? null, fills: r1.sim.fills, bootstrapP, halted: r1.sim.haltedAtIdx !== null, haltedDate: r1.sim.haltedAtIdx !== null ? d.dates[r1.sim.haltedAtIdx]! : null, feeDragFlag: feeDrag, monthUsd, verdict, line, monthlyLine, equityByDate: eqByDate };
}

/** First date at which the combined paper equity of all lanes has lost 15% of the combined starting capital (carry-forward on non-trading days), or null. */
export function portfolioCapDate(lanes: ReadonlyArray<{ equityByDate: Map<string, number> }>): string | null {
  const dates = [...new Set(lanes.flatMap((l) => [...l.equityByDate.keys()]))].sort();
  const last: number[] = lanes.map(() => START_CAPITAL_USD);
  for (const dt of dates) {
    lanes.forEach((l, k) => {
      const v = l.equityByDate.get(dt);
      if (v !== undefined) last[k] = v;
    });
    if (last.reduce((a, b) => a + b, 0) <= START_CAPITAL_USD * lanes.length * 0.85) return dt;
  }
  return null;
}
export { COSTS };
