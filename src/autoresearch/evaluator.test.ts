import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { DevCacheSession } from "../research-dev-cache";
import { columnarFromSessions, loadColumnarDevCache } from "./columnar";
import { capWeights, decideWeights, evaluateSpec, simulateRange, volQuantile } from "./evaluator";
import { syntheticSessions, weekdays } from "./fixture";
import { cloneSpec, LEGACY_SPECS, type StrategySpec } from "./spec";

const meta = (over: Record<string, unknown> = {}) => ({ kind: "dev-cache-meta", version: 3, from: "2024-06-03", heldOutStart: "2026-08-27", sessionCount: 0, manifest: { manifestSha256: "abc" }, ...over });
function writeCache(sessions: readonly DevCacheSession[], metaOver: Record<string, unknown> = {}): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "ar-cache-"));
  const path = join(dir, "features.jsonl");
  writeFileSync(path, [JSON.stringify(meta(metaOver)), ...sessions.map((s) => JSON.stringify({ kind: "session", ...s }))].join("\n") + "\n");
  return { dir, path };
}
const heldAt = (d: ReturnType<typeof decideWeights>, t: number): Array<[number, number]> => {
  const out: Array<[number, number]> = [];
  for (let k = d.heldOffsets[t]!; k < d.heldOffsets[t + 1]!; k += 1) out.push([d.heldSec[k]!, d.heldW[k]!]);
  return out;
};

test("holdout firewall: any session/entry/exit >= 2026-08-27 is refused (memory and stream)", async () => {
  const s = syntheticSessions({ sessions: 10, securities: 12 });
  for (const field of ["sessionDate", "entryDate", "exitDate"] as const) {
    const bad = s.map((x) => ({ ...x }));
    bad[9] = { ...bad[9]!, [field]: "2026-08-27" };
    if (field === "sessionDate") bad[9] = { ...bad[9]!, entryDate: "2026-08-27", exitDate: "2026-08-27" };
    assert.throws(() => columnarFromSessions(bad), /AUTORESEARCH_REFUSED_HOLDOUT/u);
    const { dir, path } = writeCache(bad);
    try {
      await assert.rejects(loadColumnarDevCache(path), /AUTORESEARCH_REFUSED_HOLDOUT/u);
      // Truncating with devTo does not bypass the firewall.
      await assert.rejects(loadColumnarDevCache(path, { devTo: "2024-06-05" }), /AUTORESEARCH_REFUSED_HOLDOUT/u);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  assert.throws(() => columnarFromSessions(s, "2026-09-01"), /AUTORESEARCH_REFUSED_HOLDOUT/u);
  await assert.rejects(loadColumnarDevCache("/nonexistent", { devTo: "2026-08-27" }), /AUTORESEARCH_REFUSED_HOLDOUT/u);
  await assert.rejects(loadColumnarDevCache("/nonexistent", { devTo: "2026-11-20" }), /AUTORESEARCH_REFUSED_HOLDOUT/u);
});

test("stream loader: DevCacheMeta v3 only, heldOutStart <= 2026-08-27, manifest pinned, streamed (no readFileSync)", async () => {
  const s = syntheticSessions({ sessions: 12, securities: 12 });
  for (const [over, re] of [[{ version: 2 }, /AUTORESEARCH_DEV_CACHE:version/u], [{ heldOutStart: "2026-09-01" }, /AUTORESEARCH_REFUSED_HOLDOUT/u]] as const) {
    const { dir, path } = writeCache(s, over);
    try {
      await assert.rejects(loadColumnarDevCache(path), re);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const { dir, path } = writeCache(s);
  try {
    await assert.rejects(loadColumnarDevCache(path, { expectedManifestSha256: "other" }), /manifest-mismatch/u);
    const got = await loadColumnarDevCache(path, { expectedManifestSha256: "abc" });
    const mem = columnarFromSessions(s);
    assert.equal(got.sessionCount, 12);
    assert.deepEqual([...got.outcomes].map(String), [...mem.outcomes].map(String));
    assert.ok(got.featureColumns.get("VOLATILITY_20D") instanceof Float64Array);
    assert.ok(!got.featureColumns.has("spyReturn20d"), "market-level features are not loaded");
    const trimmed = await loadColumnarDevCache(path, { devTo: s[5]!.sessionDate });
    assert.equal(trimmed.sessionCount, 6);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const src = readFileSync(new URL("./columnar.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /readFileSync/u);
  assert.match(src, /createReadStream/u);
  assert.match(src, /createInterface/u);
});

test("cost floor: evaluateSpec / simulateRange refuse < 10 bps/side", () => {
  const data = columnarFromSessions(syntheticSessions());
  for (const bps of [9.99, 5, 0]) assert.throws(() => evaluateSpec(data, LEGACY_SPECS.hyst25_invvol, { costBpsPerSide: bps }), /AUTORESEARCH_COST_FLOOR/u);
  const d = decideWeights(data, LEGACY_SPECS.hyst25_invvol);
  assert.throws(() => simulateRange(data, d, { start: 0, end: 5 }, 9), /AUTORESEARCH_COST_FLOOR/u);
  const a = evaluateSpec(data, LEGACY_SPECS.hyst25_invvol, { costBpsPerSide: 10 });
  const b = evaluateSpec(data, LEGACY_SPECS.hyst25_invvol, { costBpsPerSide: 20 });
  assert.ok(Math.abs(b.metrics.meanCost - 2 * a.metrics.meanCost) < 1e-15);
});

test("full weight-change turnover: sum |w_t - w_{t-1}| * bps, first session buys all, last sells all", () => {
  const data = columnarFromSessions(syntheticSessions());
  const spec = cloneSpec(LEGACY_SPECS.hyst25_invvol_voltarget_10);
  const d = decideWeights(data, spec);
  const days = simulateRange(data, d, { start: 70, end: 90 }, 10);
  const w = (t: number) => new Map(heldAt(d, t).filter(([, x]) => x > 0));
  for (let i = 0; i < days.length; i += 1) {
    const t = 70 + i;
    const now = w(t);
    const prev = i === 0 ? new Map<number, number>() : w(t - 1);
    let expected = 0;
    for (const s of new Set([...now.keys(), ...prev.keys()])) expected += Math.abs((now.get(s) ?? 0) - (prev.get(s) ?? 0));
    if (t === 90) for (const x of now.values()) expected += x;
    assert.ok(Math.abs(days[i]!.turnover - expected) < 1e-12, `turnover t=${t}`);
    assert.ok(Math.abs(days[i]!.cost - expected * 0.001) < 1e-15);
  }
});

test("missing / NaN / non-finite features are excluded, never coerced to 0 or low vol", () => {
  const sessions = syntheticSessions({ sessions: 30, securities: 40, missingFeatureRate: 0, missingOutcomeRate: 0, emptySessionIndexes: [] });
  // Make one name the best momentum name every day but with a missing / NaN / Infinity vol.
  for (const [t, s] of sessions.entries()) {
    const c = s.candidates.find((x) => x.securityId === "SYN0000");
    if (!c) continue;
    c.features.MOMENTUM_60D = 10;
    c.features.RETURN_20D = 10;
    c.features.VOLATILITY_20D = t % 3 === 0 ? null : t % 3 === 1 ? Number.NaN : Number.POSITIVE_INFINITY;
  }
  const data = columnarFromSessions(sessions);
  for (const spec of [LEGACY_SPECS.hysteresis_hold_top25, LEGACY_SPECS.hyst25_invvol, LEGACY_SPECS.lowvol_q50_comp_hyst25_ew, LEGACY_SPECS.risk_adj_comp_hyst25_ew]) {
    const d = decideWeights(data, spec);
    for (let k = 0; k < d.heldSec.length; k += 1) assert.notEqual(d.heldSec[k], 0, "name with invalid vol never held");
  }
  // Same name with a valid tiny vol IS eligible (so the exclusion above is about missingness).
  for (const s of sessions) {
    const c = s.candidates.find((x) => x.securityId === "SYN0000");
    if (c) c.features.VOLATILITY_20D = 0.13;
  }
  const d2 = decideWeights(columnarFromSessions(sessions), LEGACY_SPECS.lowvol_q50_comp_hyst25_ew);
  assert.ok([...d2.heldSec].includes(0));
});

test("missing outcome contributes 0 to gross with no survivor renormalization; exposure unchanged", () => {
  const sessions = syntheticSessions({ missingOutcomeRate: 0.15 });
  const data = columnarFromSessions(sessions);
  const d = decideWeights(data, LEGACY_SPECS.hyst25_invvol);
  const days = simulateRange(data, d, { start: 65, end: 127 }, 10);
  let sawMissing = 0;
  for (const [i, day] of days.entries()) {
    const t = 65 + i;
    let g = 0;
    let exposure = 0;
    for (let k = d.heldOffsets[t]!; k < d.heldOffsets[t + 1]!; k += 1) {
      exposure += d.heldW[k]!;
      if (Number.isFinite(d.heldR[k]!)) g += d.heldW[k]! * d.heldR[k]!;
      else sawMissing += 1;
    }
    assert.ok(Math.abs(day.gross - g) < 1e-15);
    if (d.heldOffsets[t + 1]! > d.heldOffsets[t]!) assert.ok(Math.abs(exposure - 1) < 1e-12, "fully invested, not renormalized");
  }
  assert.ok(sawMissing > 0);
});

test("weight bounds: long-only, sum <= 1, every w <= maxSingleWeight; cap is a no-op when not binding", () => {
  const w = Float64Array.from([0.5, 0.3, 0.1, 0.05, 0.05]);
  const c = capWeights(w, 0.2);
  assert.ok(Math.max(...c) <= 0.2 + 1e-15);
  assert.ok(c.reduce((a, b) => a + b, 0) <= 1 + 1e-12);
  assert.ok([...c].every((x) => x >= 0));
  const three = capWeights(Float64Array.from([1 / 3, 1 / 3, 1 / 3]), 0.2);
  assert.deepEqual([...three], [0.2, 0.2, 0.2], "excess stays in 0% cash, never levered");
  const fine = Float64Array.from([0.1, 0.1, 0.1]);
  assert.equal(capWeights(fine, 0.2), fine);
  assert.throws(() => capWeights(fine, 0.25), /CAP_INVALID/u);
  const data = columnarFromSessions(syntheticSessions());
  for (const mode of ["equal", "invvol", "rank"] as const) {
    const s = cloneSpec(LEGACY_SPECS.hysteresis_hold_top25);
    s.weighting.mode = mode;
    s.weighting.maxSingleWeight = 0.05;
    s.selection = { topK: 20, exitRank: 24 };
    const d = decideWeights(data, s);
    for (let t = 0; t < data.sessionCount; t += 1) {
      let sum = 0;
      for (const [, x] of heldAt(d, t)) {
        assert.ok(x >= 0 && x <= 0.05 + 1e-15, `${mode}: w=${x}`);
        sum += x;
      }
      assert.ok(sum <= 1 + 1e-12);
    }
  }
});

test("vol quantile at 0.5 equals the Round 3 median bit-for-bit", () => {
  const odd = Float64Array.from([0.1, 0.2, 0.3]);
  assert.equal(volQuantile(odd, 0.5), 0.2);
  const even = Float64Array.from([0.1, 0.2, 0.3, 0.7]);
  assert.equal(volQuantile(even, 0.5), (0.2 + 0.3) / 2);
});

for (const cadence of [1, 5, 10] as const) {
  test(`rebalance cadence ${cadence}: decisions only on t % ${cadence} === 0; no trades (zero turnover) on other sessions`, () => {
    const data = columnarFromSessions(syntheticSessions({ emptySessionIndexes: [] }));
    const spec = cloneSpec(LEGACY_SPECS.hyst25_invvol_voltarget_10);
    spec.rebalanceCadence = cadence;
    const d = decideWeights(data, spec);
    const days = simulateRange(data, d, { start: 65, end: 127 }, 10);
    assert.equal(d.driftMode, cadence > 1);
    let changes = 0;
    for (let t = 66; t < 127; t += 1) {
      const same = JSON.stringify(heldAt(d, t)) === JSON.stringify(heldAt(d, t - 1));
      if (t % cadence !== 0) {
        // Same names every non-rebalance day; the weights only drift (see the drift tests).
        assert.deepEqual(heldAt(d, t).map(([s]) => s), heldAt(d, t - 1).map(([s]) => s), `t=${t} membership held`);
        assert.equal(days[t - 65]!.turnover, 0, `t=${t} no trades, no cost`);
        assert.equal(days[t - 65]!.cost, 0);
      } else if (!same) changes += 1;
    }
    assert.ok(changes > 0);
  });
}

/** Tiny deterministic dataset: `secs` names, constant features (stable ranks), caller-controlled outcomes. */
function tiny(secs: number, n: number, outcome: (i: number, t: number) => number | null): DevCacheSession[] {
  const dates = weekdays("2025-03-03", n);
  return dates.map((sessionDate, t) => {
    const trailing = t >= n - 2;
    return {
      sessionDate,
      entryDate: trailing ? sessionDate : dates[t + 1]!,
      exitDate: trailing ? sessionDate : dates[t + 2]!,
      universeSize: secs,
      universeMean: 0,
      spy: 0,
      candidates: Array.from({ length: secs }, (_, i) => ({
        securityId: `T${String(i).padStart(2, "0")}`,
        features: { MOMENTUM_60D: 1 - i * 0.01, VOLATILITY_20D: 0.2 },
        improvement: null,
        extra: {} as never,
        outcome: outcome(i, t),
      })),
    };
  });
}
const eqSpec = (cadence: 1 | 5 | 10, maxSingleWeight = 0.2): StrategySpec => ({
  version: 1,
  signal: { kind: "blend", terms: [{ feature: "MOMENTUM_60D", direction: 1, weight: 1, transform: "z" }], requirePositiveSignal: false },
  eligibility: {},
  selection: { topK: 10, exitRank: 12 },
  rebalanceCadence: cadence,
  weighting: { mode: "equal", maxSingleWeight },
  volFloorAnnualized: 0.05,
});
/** The drift formula, written independently of the engine: w' = max(0, w (1 + r)) / V, V = 1 + sum w r. */
function driftOnce(w: number[], r: Array<number | null>): number[] {
  const rr = r.map((x) => (x === null || !Number.isFinite(x) ? 0 : x));
  const V = 1 + w.reduce((s, x, i) => s + x * rr[i]!, 0);
  return w.map((x, i) => Math.max(0, x * (1 + rr[i]!)) / V);
}
const unequal = (i: number, t: number): number => 0.02 * Math.sin(i + 1 + t) + (i % 3 === 0 ? 0.01 : -0.004);

for (const cadence of [5, 10] as const) {
  test(`B1 cadence ${cadence}: held weights DRIFT between rebalances (w' = w(1+r)/V) with 0 turnover, then rebalance turnover = sum |target - drifted|`, () => {
    const data = columnarFromSessions(tiny(12, 40, unequal));
    const d = decideWeights(data, eqSpec(cadence));
    const days = simulateRange(data, d, { start: 0, end: 30 }, 10);
    const held = (t: number) => heldAt(d, t);
    // 12 names, topK 10: the same 10 names (ties by ordinal) at every rebalance; target = 0.1 each.
    for (const [, w] of held(0)) assert.ok(Math.abs(w - 0.1) < 1e-15);
    let sawDriftDays = 0;
    // t = 30 is the range end (close-out sale adds sum w), so check sessions 1..29.
    for (let t = 1; t <= 29; t += 1) {
      const prev = held(t - 1);
      const expected = driftOnce(prev.map(([, w]) => w), [...Array(prev.length).keys()].map((k) => d.heldR[d.heldOffsets[t - 1]! + k]!));
      if (t % cadence !== 0) {
        sawDriftDays += 1;
        // weights visibly drift (unequal returns) ...
        const cur = held(t).map(([, w]) => w);
        for (const [k, w] of cur.entries()) assert.ok(Math.abs(w - expected[k]!) < 1e-15, `t=${t} drifted weight`);
        assert.ok(Math.max(...cur) - Math.min(...cur) > 1e-4, `t=${t} weights are no longer equal`);
        assert.ok(cur.reduce((a, b) => a + b, 0) <= 1 + 1e-12);
        // ... with zero turnover and zero cost.
        assert.equal(days[t]!.turnover, 0);
        assert.equal(days[t]!.cost, 0);
      } else {
        // Rebalance: membership and target weights are UNCHANGED (0.1 each) yet turnover is strictly > 0,
        // exactly sum |target - drifted| (winners grew, losers shrank), charged at 10 bps/side.
        for (const [, w] of held(t)) assert.ok(Math.abs(w - 0.1) < 1e-15);
        const exp = expected.reduce((s, w) => s + Math.abs(0.1 - w), 0);
        assert.ok(exp > 1e-4);
        assert.ok(Math.abs(days[t]!.turnover - exp) < 1e-12, `t=${t} turnover ${days[t]!.turnover} vs ${exp}`);
        assert.ok(days[t]!.turnover > 0);
        assert.ok(Math.abs(days[t]!.cost - exp * 0.001) < 1e-14);
      }
    }
    assert.ok(sawDriftDays >= 20);
  });

  test(`B1 cadence ${cadence}: cash drifts as c/V; missing outcome => r = 0, never renormalized onto survivors`, () => {
    // 4 names at cap 0.2 => weights 0.2 each, 20% cash. Name 1 has a missing outcome on every day.
    const data = columnarFromSessions(tiny(4, 30, (i, t) => (i === 1 ? null : i === 0 ? 0.05 : -0.02 + 0.001 * t)));
    const d = decideWeights(data, eqSpec(cadence));
    for (let t = 1; t < cadence; t += 1) {
      const prev = heldAt(d, t - 1).map(([, w]) => w);
      const r = [0.05, null, -0.02 + 0.001 * (t - 1), -0.02 + 0.001 * (t - 1)];
      const V = 1 + 0.2 * 0.05 + 0.2 * 0 + 0.2 * r[2]! + 0.2 * r[3]!;
      const cur = heldAt(d, t).map(([, w]) => w);
      assert.deepEqual(prev, t === 1 ? [0.2, 0.2, 0.2, 0.2] : prev);
      if (t === 1) {
        for (const [k, w] of cur.entries()) assert.ok(Math.abs(w - (0.2 * (1 + (r[k] ?? 0))) / V) < 1e-15);
        assert.ok(Math.abs(cur[1]! - 0.2 / V) < 1e-15, "missing outcome: r = 0 exactly");
        assert.ok(Math.abs(1 - cur.reduce((a, b) => a + b, 0) - 0.2 / V) < 1e-12, "cash drifts to c / V");
        assert.ok(cur.reduce((a, b) => a + b, 0) < 1, "no ex-post renormalization of survivors");
      }
    }
  });
}

test("B1 cadence 1 keeps the daily-harness convention (no drift mode); wipe-out V <= 0 zeroes the portfolio", () => {
  const d1 = decideWeights(columnarFromSessions(tiny(12, 20, unequal)), eqSpec(1));
  assert.equal(d1.driftMode, false);
  assert.equal(d1.entrySec.length, 0);
  const wipe = decideWeights(columnarFromSessions(tiny(12, 20, () => -1)), eqSpec(5));
  for (let t = 1; t < 5; t += 1) assert.ok(heldAt(wipe, t).every(([, w]) => w === 0), "V = 0 => weights 0");
  const data = columnarFromSessions(tiny(12, 20, () => -1));
  const days = simulateRange(data, wipe, { start: 0, end: 12 }, 10);
  assert.ok(days.every((x) => Number.isFinite(x.net) && x.turnover >= 0));
});

function perturbAfter(sessions: DevCacheSession[], D: number): DevCacheSession[] {
  const out = JSON.parse(JSON.stringify(sessions)) as DevCacheSession[];
  for (const [t, s] of out.entries()) {
    for (const c of s.candidates) {
      // Outcomes of D-1 and D settle on/after D+1: unknown when D is decided. Features of t > D are the future.
      if (t >= D - 1) c.outcome = c.outcome === null ? 0.5 : -c.outcome * 7 + 0.3;
      if (t > D) for (const k of Object.keys(c.features)) c.features[k] = Math.random();
    }
    if (t > D) s.universeMean = 9;
  }
  return out;
}

test("lookahead perturbation: future features and unsettled outcomes never change what is DECIDED at D (cadence 1, 5, 10)", () => {
  const sessions = syntheticSessions({ emptySessionIndexes: [] });
  for (const cadence of [1, 5, 10] as const) {
    for (const base of [LEGACY_SPECS.hyst25_invvol_voltarget_10, LEGACY_SPECS.lowvol_q50_comp_hyst25_invvol, LEGACY_SPECS.risk_adj_comp_hyst25_ew]) {
      const spec: StrategySpec = cloneSpec(base);
      spec.rebalanceCadence = cadence;
      for (const D of [100, 201, 290]) {
        const a = decideWeights(columnarFromSessions(sessions), spec);
        const b = decideWeights(columnarFromSessions(perturbAfter(sessions, D)), spec);
        for (let t = 0; t <= D; t += 1) {
          // Membership is never a function of any outcome or future feature.
          assert.deepEqual(heldAt(b, t).map(([s]) => s), heldAt(a, t).map(([s]) => s), `cadence=${cadence} D=${D} t=${t} membership`);
          // Target weights (rebalance sessions) are decisions at D: identical. At cadence 1 every session is one.
          if (t % cadence === 0) assert.deepEqual(heldAt(b, t), heldAt(a, t), `cadence=${cadence} D=${D} t=${t} target`);
          // Drifted holdings on non-rebalance sessions are accounting from RETURNS ALREADY REALIZED when the
          // session starts (r_{t-1}); perturbation only touches outcomes of sessions >= D-1, so t <= D-1 is unchanged.
          if (t <= D - 1) assert.deepEqual(heldAt(b, t), heldAt(a, t), `cadence=${cadence} D=${D} t=${t} drifted`);
        }
      }
    }
  }
});

test("vol target warm-up (< 20 settled returns) keeps scale 1.0, then scales into 0% cash", () => {
  const data = columnarFromSessions(syntheticSessions({ emptySessionIndexes: [] }));
  const d = decideWeights(data, LEGACY_SPECS.hyst25_voltarget_10);
  const exposure = (t: number) => heldAt(d, t).reduce((s, [, w]) => s + w, 0);
  // Session s settles at exit s+2, so at D = t exactly t - 1 sessions are settled: warm-up covers t <= 20.
  for (let t = 0; t <= 20; t += 1) assert.ok(Math.abs(exposure(t) - 1) < 1e-12, `warm-up t=${t}`);
  assert.ok([...Array(200).keys()].some((k) => exposure(100 + k) < 0.999));
});

test("aggregate coverage metrics: active fraction, holdings on active days, invested weight", () => {
  const data = columnarFromSessions(syntheticSessions({ sessions: 385, emptySessionIndexes: [100, 101, 102] }));
  const r = evaluateSpec(data, LEGACY_SPECS.hyst25_voltarget_10, { costBpsPerSide: 10 });
  assert.equal(r.metrics.folds, 5);
  assert.ok(r.metrics.activeSessionFraction < 1 && r.metrics.activeSessionFraction > 0.9);
  assert.ok(r.metrics.meanHoldingsOnActiveDays >= 25);
  assert.ok(r.metrics.meanInvestedWeight < 1);
  assert.equal(r.metrics.perFold.length, 5);
  assert.ok(weekdays("2024-06-03", 3).length === 3);
});
