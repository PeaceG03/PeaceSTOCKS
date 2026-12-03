// PR #179: four strictly causal defensive-only features, the unreachable-re-entry spec guard, defensive breadth / concentration exploration,
// and the stronger defensive seed set. The standard profile (features, seeds, mutation ops) must be untouched.
import assert from "node:assert/strict";
import test from "node:test";
import type { CryptoColumnar } from "./columnar-cache";
import { hoursToBars } from "./config";
import { assertDefensiveSpec, DEFENSIVE_BREADTH_THRESHOLD_VALUES, DEFENSIVE_TOP_K_MAX, DEFENSIVE_TOP_K_MIN, defensiveSpecProblems } from "./defensive";
import { computeCryptoFeatures, CRYPTO_FEATURES, DEFENSIVE_ONLY_FEATURES, MAX_LOOKBACK_HOURS, NEW_FEATURE_LOOKBACK_HOURS, STANDARD_SEARCH_FEATURES } from "./features";
import { attemptCompoundChild, applyCryptoMutation, mutationOpsFor, proposeCryptoChild, trialRng } from "./mutator";
import { CRYPTO_SEED_TEMPLATES, DEFENSIVE_SEED_TEMPLATES, seedCatalogFor } from "./seeds";
import { canonicalizeCryptoSpec, hashCryptoSpec, validateCryptoSpec, type CryptoStrategySpec } from "./spec";
import { syntheticColumnar } from "./test-fixtures";

const NEW4 = ["rel_btc_336h", "rel_btc_720h", "breakout_720h", "downside_adj_mom_336h"] as const;
const PAIRS = ["BTC-USD", "ETH-USD", "SOL-USD", "AAVE-USD"];
const mk = (): CryptoColumnar => syntheticColumnar({ pairs: PAIRS, bars: 2400, seed: 5 });
const T = 1900;
const fin = (x: number): boolean => Number.isFinite(x);
const near = (a: number, b: number, tol = 1e-12): void => assert.ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(b)), `${a} vs ${b}`);

// ---- the four features -------------------------------------------------------------------------------------------------------------

test("the four new features are defensive-only: standard pool is still the original 22, lookbacks stay inside the embargo window", () => {
  assert.equal(STANDARD_SEARCH_FEATURES.length, 22);
  for (const f of NEW4) {
    assert.ok((CRYPTO_FEATURES as readonly string[]).includes(f), f);
    assert.ok((DEFENSIVE_ONLY_FEATURES as readonly string[]).includes(f), f);
    assert.ok(!(STANDARD_SEARCH_FEATURES as readonly string[]).includes(f), f);
    assert.ok(NEW_FEATURE_LOOKBACK_HOURS[f] <= MAX_LOOKBACK_HOURS, f);
  }
  assert.equal(MAX_LOOKBACK_HOURS, 1440);
  assert.deepEqual([...CRYPTO_FEATURES.slice(0, 24)], [...STANDARD_SEARCH_FEATURES, "downside_vol_168h", "drawdown_336h"]);
  // standard seeds never use them; the defensive set does
  const used = (cat: typeof CRYPTO_SEED_TEMPLATES): Set<string> => new Set(cat.flatMap((t) => t.spec.terms.map((x) => x.feature)));
  for (const f of NEW4) {
    assert.ok(!used(seedCatalogFor("standard")).has(f), `standard seeds use ${f}`);
    assert.ok(used(seedCatalogFor("defensive")).has(f), `defensive seeds cover ${f}`);
  }
  validateCryptoSpec({ ...DEFENSIVE_SEED_TEMPLATES[0]!.spec, terms: NEW4.map((feature) => ({ feature, weight: 0.5 })) });
});

test("rel_btc_336h / rel_btc_720h: simple-return strength vs BTC (existing rel_btc_* convention), exactly 0 for BTC itself", () => {
  const d = mk();
  const f = computeCryptoFeatures(d);
  const b = (h: number): number => hoursToBars(h, d.granularity);
  const bi = d.benchmarkIndex;
  for (const [name, h] of [["rel_btc_336h", 336], ["rel_btc_720h", 720]] as const) {
    let finite = 0;
    for (let k = 0; k < PAIRS.length; k += 1)
      for (let t = 0; t < d.barCount; t += 1) {
        const c = d.columns[k]!;
        const btc = d.columns[bi]!;
        const ok = t >= b(h) && c.validMask[t] && c.validMask[t - b(h)] && btc.validMask[t] && btc.validMask[t - b(h)];
        const want = ok ? c.close[t]! / c.close[t - b(h)]! - 1 - (btc.close[t]! / btc.close[t - b(h)]! - 1) : Number.NaN;
        const got = f.values[name][k]![t]!;
        assert.equal(fin(got), fin(want), `${name}[${k}][${t}] finiteness`);
        if (fin(want)) {
          near(got, want);
          finite += 1;
          if (k === bi) assert.equal(got, 0);
        }
      }
    assert.ok(finite > 1000, `${name} has finite values`);
    // consistent with the momentum features it is built from
    const m = f.values[h === 336 ? "mom_336h" : "mom_720h"];
    for (const t of [T, T - 100])
      if (fin(m[1]![t]!) && fin(m[bi]![t]!)) near(f.values[name][1]![t]!, m[1]![t]! - m[bi]![t]!);
  }
});

test("breakout_720h: the breakout_336h formula over 720 bars (position in the trailing range, in [-0.5, 0.5]); NaN during warm-up", () => {
  const d = mk();
  const f = computeCryptoFeatures(d);
  const h = hoursToBars(720, d.granularity);
  for (let k = 0; k < PAIRS.length; k += 1) {
    const c = d.columns[k]!;
    let seen = 0;
    for (let t = 0; t < d.barCount; t += 1) {
      const got = f.values.breakout_720h[k]![t]!;
      if (t < h - 1) {
        assert.ok(!fin(got), `warm-up ${k}/${t}`);
        continue;
      }
      if (!fin(got)) continue;
      assert.ok(got >= -0.5 - 1e-12 && got <= 0.5 + 1e-12);
      if (t % 97 === 0 && c.validMask[t]) {
        let lo = Infinity;
        let hi = -Infinity;
        for (let i = t - h + 1; i <= t; i += 1) {
          if (!c.validMask[i]) continue;
          lo = Math.min(lo, c.low[i]!);
          hi = Math.max(hi, c.high[i]!);
        }
        near(got, Math.min(0.5, Math.max(-0.5, (c.close[t]! - lo) / (hi - lo) - 0.5)));
        seen += 1;
      }
    }
    assert.ok(seen > 5, `pair ${k} checked ${seen} bars`);
  }
});

test("downside_adj_mom_336h: mom_336h per unit of downside semideviation (same scaling / guard as vol_adj_mom_*): NaN unless mom is finite and downside vol > 0", () => {
  const d = mk();
  const f = computeCryptoFeatures(d);
  let finite = 0;
  for (let k = 0; k < PAIRS.length; k += 1)
    for (let t = 0; t < d.barCount; t += 1) {
      const m = f.values.mom_336h[k]![t]!;
      const dv = f.values.downside_vol_168h[k]![t]!;
      const got = f.values.downside_adj_mom_336h[k]![t]!;
      if (fin(m) && fin(dv) && dv > 0) {
        near(got, m / (dv * Math.sqrt(hoursToBars(336, d.granularity))));
        finite += 1;
      } else assert.ok(!fin(got), `${k}/${t} must be NaN`);
    }
  assert.ok(finite > 1000);
  // sign follows momentum (the denominator is positive)
  for (let t = T; t < T + 50; t += 1) if (fin(f.values.downside_adj_mom_336h[1]![t]!)) assert.equal(Math.sign(f.values.downside_adj_mom_336h[1]![t]!), Math.sign(f.values.mom_336h[1]![t]!));
});

test("all four are strictly causal: rewriting every bar (OHLCV + validity) after t leaves values at <= t bit-identical", () => {
  const fa = computeCryptoFeatures(mk());
  for (const boundary of [T, T - 400, 900]) {
    const b = mk();
    for (const c of b.columns)
      for (let i = boundary + 1; i < b.barCount; i += 1) {
        c.close[i] = c.close[i]! * 3;
        c.open[i] = c.open[i]! * 0.5;
        c.high[i] = c.high[i]! * 2;
        c.low[i] = c.low[i]! * 0.1;
        c.volume[i] = 1e9;
        if (i % 5 === 0) c.validMask[i] = 0;
      }
    const fb = computeCryptoFeatures(b);
    for (const name of NEW4) {
      for (let k = 0; k < PAIRS.length; k += 1) for (let i = 0; i <= boundary; i += 1) assert.ok(Object.is(fa.values[name][k]![i], fb.values[name][k]![i]), `${name}[${k}][${i}] boundary ${boundary}`);
      // the comparison is not vacuous: the future really changed
      if (boundary >= 900 + 1) assert.ok(PAIRS.some((_, k) => !Object.is(fa.values[name][k]![boundary + 20], fb.values[name][k]![boundary + 20])), `${name} future differs`);
    }
  }
});

// ---- unreachable re-entry spec guard -----------------------------------------------------------------------------------------------

const BASE = DEFENSIVE_SEED_TEMPLATES.find((t) => t.name === "def_lowdownvol_voladj_mom")!.spec;
const withRegime = (patch: Partial<CryptoStrategySpec["regimeFilter"]>): CryptoStrategySpec => ({ ...BASE, regimeFilter: { ...BASE.regimeFilter, ...patch } });

test("spec guard: maxBtcDrawdown720h + regimeExitBuffer > 0 is refused (btc_dd_720h <= 0 can never reach it), the boundary == 0 is allowed", () => {
  // boundary: -0.04 + 0.04 = 0 -> allowed; -0.04 + 0.05 = +0.01 -> refused
  const ok = validateCryptoSpec(withRegime({ maxBtcDrawdown720h: -0.04, regimeExitBuffer: 0.04 }));
  assert.equal(ok.regimeFilter.maxBtcDrawdown720h, -0.04);
  assert.throws(() => validateCryptoSpec(withRegime({ maxBtcDrawdown720h: -0.04, regimeExitBuffer: 0.05 })), /unreachable-reentry\(maxBtcDrawdown720h -0.04 \+ regimeExitBuffer 0.05 > 0/u);
  for (const [dd, buf, allowed] of [
    [-0.1, 0.06, true],
    [-0.1, 0.1, true],
    [-0.02, 0.02, true],
    [-0.02, 0.03, false],
    [-0.03, 0.1, false],
    [-0.05, 0.06, false],
    [-0.3, 0.1, true],
  ] as const) {
    const spec = withRegime({ maxBtcDrawdown720h: dd, regimeExitBuffer: buf });
    if (allowed) validateCryptoSpec(spec);
    else assert.throws(() => validateCryptoSpec(spec), /CRYPTO_SPEC_INVALID:regimeFilter-unreachable-reentry/u, `${dd} + ${buf}`);
  }
  // no buffer / null buffer / no breaker: nothing to refuse (zero drift)
  validateCryptoSpec(withRegime({ maxBtcDrawdown720h: -0.02 }));
  validateCryptoSpec(withRegime({ maxBtcDrawdown720h: -0.02, regimeExitBuffer: null }));
  validateCryptoSpec(withRegime({ maxBtcDrawdown720h: -0.02, regimeExitBuffer: 0 }));
  const noBreaker = withRegime({ regimeExitBuffer: 0.1 });
  delete noBreaker.regimeFilter.maxBtcDrawdown720h;
  validateCryptoSpec(noBreaker);
  // the same unreachable state when the regime FEATURE is btc_dd_720h: threshold + buffer must also be <= 0
  validateCryptoSpec(withRegime({ feature: "btc_dd_720h", threshold: -0.1, regimeExitBuffer: 0.1 }));
  assert.throws(() => validateCryptoSpec(withRegime({ feature: "btc_dd_720h", threshold: -0.05, regimeExitBuffer: 0.06 })), /unreachable-reentry\(btc_dd_720h threshold/u);
  // a trend regime with a positive threshold + buffer is perfectly reachable
  validateCryptoSpec(withRegime({ feature: "btc_trend_720h", threshold: 0.04, regimeExitBuffer: 0.06 }));
});

// ---- defensive breadth / concentration exploration --------------------------------------------------------------------------------

test("defensive profile: breadth gate explores {off, .3, .4, .5, .6}; topK explores 2..5 (cap lifted so the book stays investable); standard profile unchanged", () => {
  assert.deepEqual([...DEFENSIVE_BREADTH_THRESHOLD_VALUES], [null, 0.3, 0.4, 0.5, 0.6]);
  assert.equal(DEFENSIVE_TOP_K_MIN, 2);
  assert.equal(DEFENSIVE_TOP_K_MAX, 5);
  const seenBreadth = new Set<number | null>();
  const seenTopK = new Set<number>();
  for (const t of DEFENSIVE_SEED_TEMPLATES) {
    for (let i = 0; i < 400; i += 1) {
      const rng = trialRng(7, i);
      const child = applyCryptoMutation(t.spec, "adjust_breadth_filter", rng, "defensive");
      assert.ok((DEFENSIVE_BREADTH_THRESHOLD_VALUES as readonly (number | null)[]).includes(child.regimeFilter.breadthThreshold), `breadth ${child.regimeFilter.breadthThreshold}`);
      assert.notEqual(child.regimeFilter.breadthThreshold, t.spec.regimeFilter.breadthThreshold, "always a different value");
      seenBreadth.add(child.regimeFilter.breadthThreshold);
      const k = applyCryptoMutation(t.spec, "adjust_top_k", trialRng(9, i), "defensive");
      assert.ok(k.topK >= 2 && k.topK <= 5, `topK ${k.topK}`);
      assert.ok(k.topK * k.maxSingleWeight >= 1 - 1e-9, "fully investable");
      validateCryptoSpec(k);
      seenTopK.add(k.topK);
    }
  }
  assert.deepEqual([...seenBreadth].sort((a, b) => (a ?? 0) - (b ?? 0)), [null, 0.3, 0.4, 0.5, 0.6]);
  assert.deepEqual([...seenTopK].sort(), [2, 3, 4, 5]);
  // standard profile: the ORIGINAL breadth walk (0.5 on first enable, +-0.1 steps) and topK 1..6 range are untouched
  const std = CRYPTO_SEED_TEMPLATES[0]!.spec;
  const noBreadth = { ...std, regimeFilter: { ...std.regimeFilter, breadthThreshold: null } };
  assert.equal(applyCryptoMutation(noBreadth, "adjust_breadth_filter", trialRng(1, 1), "standard").regimeFilter.breadthThreshold, 0.5);
  const withBreadth = { ...std, regimeFilter: { ...std.regimeFilter, breadthThreshold: 0.5 } };
  for (let i = 0; i < 100; i += 1) {
    const b = applyCryptoMutation(withBreadth, "adjust_breadth_filter", trialRng(3, i), "standard").regimeFilter.breadthThreshold;
    assert.ok(b === null || Math.abs(b - 0.4) < 1e-9 || Math.abs(b - 0.6) < 1e-9, `standard breadth walk ${b}`);
  }
  const topKs = new Set<number>();
  for (let i = 0; i < 300; i += 1) topKs.add(applyCryptoMutation({ ...std, topK: 1, maxSingleWeight: 1 }, "adjust_top_k", trialRng(2, i), "standard").topK);
  assert.ok(topKs.has(1) && topKs.has(2));
});

// ---- the 8 defensive seeds ----------------------------------------------------------------------------------------------------------

test("8 defensive seeds: all assertDefensiveSpec-compliant, pairwise distinct, diverse (topK 2/3/4/5, equal + inverse_vol, 240h + 336h, 10-18% stops, hysteresis + cooldowns, a breadth gate) and seed 0 is not a prior winner", () => {
  const seeds = DEFENSIVE_SEED_TEMPLATES;
  assert.equal(seeds.length, 8);
  assert.equal(seedCatalogFor("defensive"), seeds);
  assert.equal(new Set(seeds.map((s) => hashCryptoSpec(s.spec))).size, 8);
  for (const s of seeds) {
    assert.deepEqual(defensiveSpecProblems(s.spec), [], s.name);
    assertDefensiveSpec(s.spec);
    assert.equal(JSON.stringify(canonicalizeCryptoSpec(s.spec)), JSON.stringify(s.spec), `${s.name} canonical`);
    assert.ok(s.spec.stop.pct >= 0.1 - 1e-9 && s.spec.stop.pct <= 0.18 + 1e-9, `${s.name} stop ${s.spec.stop.pct}`);
    assert.ok([240, 336, 168].includes(s.spec.rebalanceEveryBars));
  }
  assert.notEqual(hashCryptoSpec(seeds[0]!.spec), "77b6f9203681d45d2d1c70560277ea61977e740211446d4cd6af3ebd1f7057a8");
  const set = <T>(f: (s: CryptoStrategySpec) => T): Set<T> => new Set(seeds.map((s) => f(s.spec)));
  assert.deepEqual([...set((s) => s.topK)].sort(), [2, 3, 4, 5]);
  assert.deepEqual([...set((s) => s.weighting)].sort(), ["equal", "inverse_vol"]);
  assert.ok(set((s) => s.rebalanceEveryBars).has(240) && set((s) => s.rebalanceEveryBars).has(336));
  assert.ok(set((s) => s.stop.mode).has("fixed") && set((s) => s.stop.mode).has("trailing"));
  assert.ok(seeds.some((s) => (s.spec.regimeFilter.regimeExitBuffer ?? 0) > 0), "hysteresis");
  assert.ok(seeds.some((s) => (s.spec.regimeFilter.regimeCooldownBars ?? 0) > 0), "regime cooldown");
  assert.ok(seeds.some((s) => (s.spec.stopCooldownBars ?? 0) > 0), "stop cooldown");
  assert.ok(seeds.some((s) => s.spec.regimeFilter.breadthThreshold !== null), "breadth gate");
  // the three requested archetypes
  const feats = (n: number): string[] => seeds[n]!.spec.terms.map((t) => t.feature);
  assert.deepEqual(feats(0), ["resid_mom_168h", "trend_sma_720h", "vol_168h"]);
  assert.deepEqual(feats(1), ["breakout_720h", "downside_vol_168h", "rel_btc_336h"]);
  assert.ok(seeds[1]!.spec.regimeFilter.regimeExitBuffer! > 0 && seeds[1]!.spec.regimeFilter.regimeCooldownBars! > 0);
  assert.deepEqual(feats(2), ["downside_adj_mom_336h", "drawdown_336h", "rel_btc_720h"]);
  assert.ok(seeds[2]!.spec.regimeFilter.breadthThreshold !== null && seeds[2]!.spec.stop.mode === "trailing" && (seeds[2]!.spec.stopCooldownBars ?? 0) > 0);
  // the standard catalog is untouched (its own hashes are pinned by the zero-drift digest and the frozen-candidate tests)
  assert.equal(CRYPTO_SEED_TEMPLATES.length, 14);
  assert.equal(CRYPTO_SEED_TEMPLATES.some((t) => t.spec.regimeFilter.exitOnRegimeOff === true || t.spec.stopCooldownBars !== undefined), false);
});

// ---- random-mutation invariant ---------------------------------------------------------------------------------------------------

test("defensive random-mutation invariant: 0 violations over single, compound and random-walk children, including every new feature, breadth and topK move", () => {
  let violations = 0;
  let checked = 0;
  const newFeatureSeen = new Set<string>();
  const breadthSeen = new Set<number | null>();
  const topKSeen = new Set<number>();
  const check = (spec: CryptoStrategySpec, label: string): void => {
    checked += 1;
    const problems = defensiveSpecProblems(spec);
    // grid-level invariants of the profile (beyond assertDefensiveSpec): topK 2..5, breadth on the defensive grid, valid + canonical
    if (spec.topK < 2 || spec.topK > 5) problems.push(`topK-${spec.topK}`);
    if (!(DEFENSIVE_BREADTH_THRESHOLD_VALUES as readonly (number | null)[]).includes(spec.regimeFilter.breadthThreshold)) problems.push("breadth-off-grid");
    if (JSON.stringify(canonicalizeCryptoSpec(spec)) !== JSON.stringify(spec)) problems.push("not-canonical");
    for (const t of spec.terms) if ((NEW4 as readonly string[]).includes(t.feature)) newFeatureSeen.add(t.feature);
    breadthSeen.add(spec.regimeFilter.breadthThreshold);
    topKSeen.add(spec.topK);
    if (problems.length) {
      violations += 1;
      assert.fail(`${label}: ${problems.join(",")}`);
    }
  };
  const seen = new Set<string>();
  for (const t of DEFENSIVE_SEED_TEMPLATES) check(t.spec, `seed ${t.name}`);
  // 1) every op on every seed
  for (const t of DEFENSIVE_SEED_TEMPLATES)
    for (const op of mutationOpsFor("defensive"))
      for (let i = 0; i < 25; i += 1) {
        let child: CryptoStrategySpec;
        try {
          child = canonicalizeCryptoSpec(validateCryptoSpec(applyCryptoMutation(t.spec, op, trialRng(11, i), "defensive")));
        } catch {
          continue; // an invalid child is skipped by the search (never evaluated)
        }
        if (defensiveSpecProblems(child).length === 0) check(child, `${t.name}/${op}`);
      }
  // 2) the real proposer (validity + profile filtered) as a long random walk, plus compound children
  let cur = DEFENSIVE_SEED_TEMPLATES[2]!.spec;
  for (let i = 0; i < 1500; i += 1) {
    const rng = trialRng(21, i);
    const c = i % 5 === 4 ? attemptCompoundChild(cur, rng, "defensive") : proposeCryptoChild(cur, rng, seen, "defensive");
    if (!c) continue;
    assertDefensiveSpec(c.spec);
    check(c.spec, `walk ${i} ${c.mutationOp}`);
    seen.add(hashCryptoSpec(c.spec));
    cur = c.spec;
    if (i % 250 === 249) cur = DEFENSIVE_SEED_TEMPLATES[(i / 250) % 8 | 0]!.spec;
  }
  assert.equal(violations, 0);
  assert.ok(checked > 2000, `checked ${checked}`);
  assert.ok(newFeatureSeen.size === 4, `new features reached by mutation: ${[...newFeatureSeen]}`);
  assert.ok(breadthSeen.size >= 4 && topKSeen.size === 4, `breadth ${[...breadthSeen]} topK ${[...topKSeen]}`);
});

test("standard profile never proposes the new features, the defensive-only ops, or whipsaw fields on a standard parent", () => {
  const std = CRYPTO_SEED_TEMPLATES;
  const seen = new Set<string>();
  for (const t of std) {
    let cur = t.spec;
    for (let i = 0; i < 300; i += 1) {
      const c = proposeCryptoChild(cur, trialRng(5, i), seen, "standard");
      if (!c) continue;
      seen.add(hashCryptoSpec(c.spec));
      for (const term of c.spec.terms) assert.ok(!(DEFENSIVE_ONLY_FEATURES as readonly string[]).includes(term.feature), `${c.mutationOp} ${term.feature}`);
      assert.equal(c.spec.stopCooldownBars, undefined);
      assert.equal(c.spec.regimeFilter.regimeExitBuffer, undefined);
      assert.equal(c.spec.regimeFilter.regimeCooldownBars, undefined);
      cur = c.spec;
    }
  }
});
