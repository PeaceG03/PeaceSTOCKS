// The opt-in v2 (26-pair) crypto dev search: separate ledger + manifest, sync (public allowlisted fetches, point-in-time listing),
// loop / judge gates, CLI refusals and the v1 ledger staying untouched. No network (fake fetch), no stock tracks.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { API_URL_ALLOWLIST_PREFIX, assertCryptoCost, assertExecutionDelay, BENCHMARK_PAIR, DEV_FROM_MS, DEV_TO_MS, minHistoryBars, resolveCryptoEvalConfig, UNIVERSE, UNIVERSE_SIZE } from "./config";
import { readCryptoCache, writeCryptoCache } from "./columnar-cache";
import { computeCryptoFeatures } from "./features";
import { GATE_MAX_HOLM_P, GATE_MIN_DEFLATED_SHARPE } from "./judge";
import {
  CRYPTO_LEDGER_MANIFEST,
  CRYPTO_V1_LEDGER_PROFILE,
  CryptoLedger,
  cryptoLedgerDirProblems,
  cryptoManifestProblems,
  cryptoTrialLineProblems,
  initCryptoLedger,
} from "./ledger";
import { runCryptoLoop } from "./runner";
import { rankPairsAt, simulateCryptoWindow } from "./simulator";
import type { CryptoStrategySpec } from "./spec";
import { fakeFetch, syntheticCandles, syntheticColumnar, wireRows } from "./test-fixtures";
import { UNIVERSE_V2 } from "./universe";
import { assertDefensiveSpec } from "./defensive";
import { runV2 } from "./v2-cli";
import { syncCryptoV2Cache } from "./v2-sync-cli";
import { CRYPTO_V2_LEDGER_MANIFEST, CRYPTO_V2_LEDGER_PROFILE, CRYPTO_V2_LEDGER_REL, CRYPTO_V2_UNIVERSE_SIZE } from "./v2";

const TOP = fileURLToPath(new URL("../../", import.meta.url));
const H = 3_600_000;
const noSleep = async () => {};
const fresh = (profile = CRYPTO_V2_LEDGER_PROFILE): string => {
  const dir = join(mkdtempSync(join(tmpdir(), "crypto-v2-")), profile.rel);
  initCryptoLedger(dir, profile);
  return dir;
};
/** 26-pair data, 8000 bars (>= the 5-fold-valid size the v1 tests use). */
const V2 = syntheticColumnar({ pairs: UNIVERSE_V2, bars: 8000, seed: 23 });

test("v2 ledger manifest: universeSize 26, windows, floors, gates, objective; committed files are the engine's manifest", () => {
  const m = CRYPTO_V2_LEDGER_MANIFEST;
  assert.equal(m.universeSize, 26);
  assert.equal(CRYPTO_V2_UNIVERSE_SIZE, 26);
  assert.equal(UNIVERSE_V2.length, 26);
  assert.equal(m.universeVersion, "v2");
  assert.equal(m.delistedCoverage, "MISSING");
  assert.equal(m.survivorshipDisclosure, true);
  assert.equal(m.heldOutEvaluated, false);
  assert.deepEqual(m.devWindow, { from: "2024-06-01T00:00:00Z", to: "2026-08-26T23:00:00Z" });
  assert.deepEqual(m.sealedHoldoutWindow, { from: "2026-08-27T00:00:00Z", to: "2026-11-20T23:00:00Z" });
  assert.equal(m.costBpsPerSide, 50);
  assert.equal(m.minCostBpsPerSide, 35);
  assert.equal(m.executionDelayBars, 1);
  assert.equal(m.minExecutionDelayBars, 1);
  assert.equal(m.minDeflatedSharpe, 0.5);
  assert.equal(m.maxHolmAdjustedP, 0.5);
  assert.equal(m.minDeflatedSharpe, GATE_MIN_DEFLATED_SHARPE);
  assert.equal(m.maxHolmAdjustedP, GATE_MAX_HOLM_P);
  assert.equal(m.primaryObjective, "excessBtcSharpe");
  const committed = readFileSync(join(TOP, CRYPTO_V2_LEDGER_REL, "manifest.json"), "utf8");
  assert.equal(committed, `${JSON.stringify(m, null, 2)}\n`);
  assert.equal(readFileSync(join(TOP, CRYPTO_V2_LEDGER_REL, "trials.jsonl"), "utf8"), "");
  assert.equal(readFileSync(join(TOP, CRYPTO_V2_LEDGER_REL, "promoted.jsonl"), "utf8"), "");
  assert.match(readFileSync(join(TOP, CRYPTO_V2_LEDGER_REL, "README.md"), "utf8"), /universeSize: 26/u);
});

test("v2 ledger check: the committed empty ledger is valid; the v1 ledger is still valid and still pins 12 pairs", () => {
  assert.deepEqual(cryptoLedgerDirProblems(join(TOP, CRYPTO_V2_LEDGER_REL), CRYPTO_V2_LEDGER_PROFILE).problems, []);
  assert.equal(CRYPTO_LEDGER_MANIFEST.universeSize, 12);
  assert.equal(UNIVERSE_SIZE, 12);
  // the two manifests are not interchangeable
  const v2Text = readFileSync(join(TOP, CRYPTO_V2_LEDGER_REL, "manifest.json"), "utf8");
  const v1Text = readFileSync(join(TOP, "autoresearch-crypto-ledger", "manifest.json"), "utf8");
  assert.deepEqual(cryptoManifestProblems(v2Text), ["manifest:mismatch"], "v1 profile refuses the v2 manifest");
  assert.deepEqual(cryptoManifestProblems(v1Text, CRYPTO_V2_LEDGER_MANIFEST), ["manifest:mismatch"], "v2 profile refuses the v1 manifest");
  assert.deepEqual(cryptoManifestProblems(v2Text, CRYPTO_V2_LEDGER_MANIFEST), []);
  assert.deepEqual(cryptoManifestProblems(undefined, CRYPTO_V2_LEDGER_MANIFEST), ["manifest:missing"]);
  assert.deepEqual(cryptoManifestProblems(v2Text.replace('"universeSize": 26', '"universeSize": 12'), CRYPTO_V2_LEDGER_MANIFEST), ["manifest:mismatch"]);
  assert.deepEqual(cryptoManifestProblems(v2Text.replace('"delistedCoverage": "MISSING"', '"delistedCoverage": "COMPLETE"'), CRYPTO_V2_LEDGER_MANIFEST), ["manifest:mismatch"]);
  assert.deepEqual(cryptoManifestProblems(v2Text.replace('"EXPLORATORY_KEEP"', '"PROVEN"'), CRYPTO_V2_LEDGER_MANIFEST), ["manifest:forbidden-status-PROVEN"]);
});

test("v2 loop: 26-pair data, v2 ledger, 50 bps default, judge gates, records carry universeSize 26 and verify; tamper is refused", () => {
  const dir = fresh();
  let n = 0;
  const summary = runCryptoLoop({ data: V2, ledgerDir: dir, seed: 1, maxTrials: 3, maxSeconds: 600, evalConfig: {}, runId: "v2-test", universe: UNIVERSE_V2, ledgerProfile: CRYPTO_V2_LEDGER_PROFILE, now: () => `2026-12-02T00:00:0${n++ % 10}Z` });
  assert.equal(summary.universeSize, 26);
  assert.equal(summary.trialsThisRun, 3);
  assert.equal(summary.evalConfig.costBpsPerSide, 50, "50 bps default");
  assert.equal(summary.evalConfig.executionDelayBars, 1);
  assert.equal(summary.heldOutEvaluated, false);
  assert.equal(summary.delistedCoverage, "MISSING");
  assert.equal(summary.survivorshipDisclosure, true);
  const { records, problems } = cryptoLedgerDirProblems(dir, CRYPTO_V2_LEDGER_PROFILE);
  assert.deepEqual(problems, []);
  assert.equal(records.length, 3);
  for (const r of records) {
    assert.equal(r.universeSize, 26);
    assert.equal(r.heldOutEvaluated, false);
    assert.ok(r.decision.startsWith("EXPLORATORY_"));
    assert.equal(r.evalConfig.costBpsPerSide, 50);
    // the same gates apply: a reject records no objective; non-reject carries DSR >= 0.5 and Holm p <= 0.5
    if (r.decision === "EXPLORATORY_REJECT_GATE") assert.equal(r.objective, null);
    else {
      assert.ok(r.deflatedSharpe >= 0.5 && r.holmAdjustedP <= 0.5);
      assert.ok(Number.isFinite(r.objective!));
    }
  }
  // a v2 ledger never verifies under the v1 profile (universeSize 26 != 12, manifest differs), and vice versa
  assert.ok(cryptoLedgerDirProblems(dir).problems.length > 0);
  assert.ok(cryptoLedgerDirProblems(dir).problems.some((p) => /universeSize/u.test(p)));
  // resume appends in the same chain (cumulativeSearchTrials never resets)
  const s2 = runCryptoLoop({ data: V2, ledgerDir: dir, seed: 1, maxTrials: 1, maxSeconds: 600, evalConfig: {}, runId: "v2-test-2", universe: UNIVERSE_V2, ledgerProfile: CRYPTO_V2_LEDGER_PROFILE });
  assert.equal(s2.cumulativeSearchTrials, 4);
  assert.equal(s2.startTrialSeq, 3);
  // tamper refusal (edit a line, truncate, drop the head, forge the manifest, fill promoted)
  const tamper = (edit: (d: string) => void, expect: RegExp) => {
    const t = join(mkdtempSync(join(tmpdir(), "crypto-v2-t-")), CRYPTO_V2_LEDGER_REL);
    cpSync(dir, t, { recursive: true });
    edit(t);
    const p = cryptoLedgerDirProblems(t, CRYPTO_V2_LEDGER_PROFILE).problems;
    assert.ok(p.some((x) => expect.test(x)), `${expect}: ${p.join(",")}`);
    assert.throws(() => new CryptoLedger(t, CRYPTO_V2_LEDGER_PROFILE).read(), /CRYPTO_LEDGER_TAMPERED/u);
  };
  tamper((t) => writeFileSync(join(t, "trials.jsonl"), readFileSync(join(t, "trials.jsonl"), "utf8").replace('"EXPLORATORY_', '"EXPLORATORY_X')), /hash|decision/u);
  tamper((t) => writeFileSync(join(t, "trials.jsonl"), readFileSync(join(t, "trials.jsonl"), "utf8").split("\n").slice(1).join("\n")), /prevHash|trialSeq/u);
  tamper((t) => writeFileSync(join(t, "trials.jsonl"), readFileSync(join(t, "trials.jsonl"), "utf8").replace('"universeSize":26', '"universeSize":12')), /hash|universeSize/u);
  tamper((t) => writeFileSync(join(t, "trials.jsonl"), readFileSync(join(t, "trials.jsonl"), "utf8").replace('"costBpsPerSide":50', '"costBpsPerSide":20')), /hash|cost-below-floor/u);
  tamper((t) => writeFileSync(join(t, "manifest.json"), readFileSync(join(t, "manifest.json"), "utf8").replace('"universeSize": 26', '"universeSize": 25')), /manifest/u);
  tamper((t) => writeFileSync(join(t, "promoted.jsonl"), "{}\n"), /promoted/u);
  tamper((t) => writeFileSync(join(t, "trials.jsonl"), `${readFileSync(join(t, "trials.jsonl"), "utf8")}{"x":`), /partial-last-line|not-json/u);
  // a trial line below the cost floor is refused at append time and by the line checker
  const rec = records[0]!;
  assert.ok(cryptoTrialLineProblems({ ...rec, evalConfig: { ...rec.evalConfig, costBpsPerSide: 34 } }, "x", 26).includes("x:cost-below-floor"));
  assert.ok(cryptoTrialLineProblems({ ...rec, evalConfig: { ...rec.evalConfig, executionDelayBars: 0 } }, "x", 26).includes("x:execution-delay-below-floor"));
  assert.ok(cryptoTrialLineProblems({ ...rec, universeSize: 12 }, "x", 26).includes("x:universeSize"));
  assert.deepEqual(cryptoTrialLineProblems(rec, "x", 26).filter((p) => /universe|cost|delay|aggregate/u.test(p)), []);
});

test("v2 loop: universe is enforced both ways; floors (cost < 35, delay < 1) refused; the v1 default is unchanged", () => {
  const v1Data = syntheticColumnar({ bars: 8000, seed: 23 });
  // default (no options) is the v1 12-pair universe + v1 ledger: v2 data is refused, v1 data works as before
  assert.throws(() => runCryptoLoop({ data: V2, ledgerDir: fresh(CRYPTO_V1_LEDGER_PROFILE), seed: 1, maxTrials: 1, maxSeconds: 60, evalConfig: {}, runId: "x" }), /universe-mismatch/u);
  assert.throws(() => runCryptoLoop({ data: v1Data, ledgerDir: fresh(), seed: 1, maxTrials: 1, maxSeconds: 60, evalConfig: {}, runId: "x", universe: UNIVERSE_V2, ledgerProfile: CRYPTO_V2_LEDGER_PROFILE }), /universe-mismatch/u);
  // v2 data into a v1-profile ledger (or v1 data into a v2-profile ledger) cannot append: universeSize is pinned per profile
  assert.throws(() => runCryptoLoop({ data: V2, ledgerDir: fresh(CRYPTO_V1_LEDGER_PROFILE), seed: 1, maxTrials: 1, maxSeconds: 60, evalConfig: {}, runId: "x", universe: UNIVERSE_V2 }), /CRYPTO_LEDGER_TAMPERED/u);
  assert.throws(() => runCryptoLoop({ data: v1Data, ledgerDir: fresh(), seed: 1, maxTrials: 1, maxSeconds: 60, evalConfig: {}, runId: "x", ledgerProfile: CRYPTO_V2_LEDGER_PROFILE }), /CRYPTO_LEDGER_TAMPERED/u);
  for (const cost of [0, 1, 34]) assert.throws(() => runCryptoLoop({ data: V2, ledgerDir: fresh(), seed: 1, maxTrials: 1, maxSeconds: 60, evalConfig: { costBpsPerSide: cost }, runId: "x", universe: UNIVERSE_V2, ledgerProfile: CRYPTO_V2_LEDGER_PROFILE }), /CRYPTO_COST_FLOOR/u, String(cost));
  assert.throws(() => runCryptoLoop({ data: V2, ledgerDir: fresh(), seed: 1, maxTrials: 1, maxSeconds: 60, evalConfig: { executionDelayBars: 0 }, runId: "x", universe: UNIVERSE_V2, ledgerProfile: CRYPTO_V2_LEDGER_PROFILE }), /EXECUTION_DELAY/u);
  assert.equal(resolveCryptoEvalConfig({}).costBpsPerSide, 50);
  assert.equal(assertCryptoCost(35), 35);
  assert.throws(() => assertCryptoCost(34));
  assert.equal(assertExecutionDelay(1, 3600), 1);
  // v1 default still runs and stays at universeSize 12
  const s = runCryptoLoop({ data: v1Data, ledgerDir: fresh(CRYPTO_V1_LEDGER_PROFILE), seed: 1, maxTrials: 1, maxSeconds: 60, evalConfig: {}, runId: "v1" });
  assert.equal(s.universeSize, 12);
});

test("v2 CLI `run`: needs the exact 26-pair cache, refuses cost < 35 / delay < 1 / over-cap budgets, writes an aggregate-only summary", () => {
  const cache = mkdtempSync(join(tmpdir(), "crypto-v2-cache-"));
  writeCryptoCache(cache, V2);
  const v1Cache = mkdtempSync(join(tmpdir(), "crypto-v1-cache-"));
  writeCryptoCache(v1Cache, syntheticColumnar({ bars: 8000, seed: 23 }));
  const base = (c: string, extra: Record<string, string> = {}): string[] => {
    const a = { cache: c, "ledger-dir": fresh(), out: join(mkdtempSync(join(tmpdir(), "crypto-v2-out-")), "summary.json"), seed: "1", "max-trials": "2", "max-seconds": "600", "cost-bps": "50", "execution-delay-bars": "1", "run-id": "v2-cli", ...extra };
    return Object.entries(a).flatMap(([k, v]) => [`--${k}`, v]);
  };
  assert.throws(() => runV2(base(v1Cache)), /cache-is-not-the-v2-universe/u);
  assert.throws(() => runV2(base(cache, { "cost-bps": "34" })), /CRYPTO_COST_FLOOR/u);
  assert.throws(() => runV2(base(cache, { "execution-delay-bars": "0" })), /EXECUTION_DELAY/u);
  assert.throws(() => runV2(base(cache, { "max-trials": "501" })), /budget-above-cap/u);
  assert.throws(() => runV2(base(cache, { "max-seconds": "10801" })), /budget-above-cap/u);
  assert.throws(() => runV2([...base(cache), "--bogus", "1"]), /unknown-flag/u);
  // v1 ledger dir (12-pair manifest) is refused by the v2 run
  const v1Ledger = fresh(CRYPTO_V1_LEDGER_PROFILE);
  assert.throws(() => runV2(base(cache, { "ledger-dir": v1Ledger })), /CRYPTO_LEDGER_TAMPERED/u);
  const args = base(cache);
  runV2(args);
  const out = args[args.indexOf("--out") + 1]!;
  const summary = JSON.parse(readFileSync(out, "utf8")) as Record<string, unknown>;
  assert.equal(summary.universeSize, 26);
  assert.equal(summary.heldOutEvaluated, false);
  assert.doesNotMatch(readFileSync(out, "utf8"), /-USD|PROVEN/u, "aggregate-only: no pair symbols");
  assert.deepEqual(readCryptoCache(cache).pairs, [...UNIVERSE_V2].sort());
});

function servedFetch(listedAt: Record<string, number>, missing: Record<string, readonly number[]>, bars: number) {
  const { candlesByPair } = syntheticCandles({ pairs: UNIVERSE_V2, bars, seed: 5, listedAt, missing });
  const f = fakeFetch((url) => {
    const u = new URL(url);
    const product = u.pathname.split("/")[2]!;
    const s = Date.parse(u.searchParams.get("start")!);
    const e = Date.parse(u.searchParams.get("end")!);
    return { status: 200, body: JSON.stringify(wireRows((candlesByPair[product] ?? []).filter((c) => c.t >= s && c.t <= e))) };
  });
  return { ...f, candlesByPair };
}

test("v2 sync: public allowlisted GETs only (redirect error, no auth), 26 pairs, mid-window listing kept point-in-time, zero forward-fill, no holdout", async () => {
  const BARS = 2400;
  const late = [...UNIVERSE_V2].sort().at(-1)!;
  const holey = UNIVERSE_V2[3]!;
  const listedAt = { [late]: 1500 };
  const missing = { [holey]: [900, 901, 902] };
  const f = servedFetch(listedAt, missing, BARS);
  const out = mkdtempSync(join(tmpdir(), "crypto-v2-sync-"));
  const toMs = DEV_FROM_MS + (BARS - 1) * H;
  const r = await syncCryptoV2Cache({ out, to: new Date(toMs).toISOString().replace(".000Z", "Z"), fetchImpl: f.fetchImpl, sleep: noSleep, minIntervalMs: 0 });
  assert.equal(r.pairsSynced, 26);
  assert.equal(r.barCount, BARS);
  assert.ok(r.requests >= 26 * Math.ceil(BARS / 300));
  assert.ok(f.calls.length >= 26);
  for (const url of f.calls) {
    assert.ok(url.startsWith(API_URL_ALLOWLIST_PREFIX), url);
    assert.match(url, /^https:\/\/api\.exchange\.coinbase\.com\/products\/[A-Z0-9]+-USD\/candles\?granularity=3600&start=/u);
  }
  for (const init of f.inits) {
    assert.equal(init?.redirect, "error");
    assert.deepEqual(Object.keys(init?.headers ?? {}).sort(), ["Accept", "User-Agent"], "zero auth / key headers");
  }
  assert.equal(new Set(f.calls.map((u) => new URL(u).pathname.split("/")[2])).size, 26, "every v2 pair, nothing else");
  for (const url of f.calls) assert.ok(Date.parse(new URL(url).searchParams.get("end")!) <= DEV_TO_MS, "never past the dev window");
  const d = readCryptoCache(out);
  assert.deepEqual(d.pairs, [...UNIVERSE_V2].sort());
  assert.equal(d.pairs[d.benchmarkIndex], BENCHMARK_PAIR);
  const li = d.pairs.indexOf(late);
  assert.equal(d.columns[li]!.firstValidBarIndex, 1500, "listed mid-window: starts at its first candle, no backfill");
  assert.ok(d.columns[li]!.validMask.slice(0, 1500).every((x) => x === 0));
  assert.ok(Number.isNaN(d.columns[li]!.close[0]!));
  const hi = d.pairs.indexOf(holey);
  for (const k of [900, 901, 902]) {
    assert.equal(d.columns[hi]!.validMask[k], 0, `gap ${k} stays a gap`);
    assert.ok(Number.isNaN(d.columns[hi]!.close[k]!), "no forward fill");
  }
  assert.equal(d.heldOutEvaluated, false);
  assert.equal(d.delistedCoverage, "MISSING");
  assert.equal(d.survivorshipDisclosure, true);
  // the sealed holdout and pre-window starts are refused before any request
  const empty = fakeFetch(() => ({ status: 200, body: "[]" }));
  await assert.rejects(syncCryptoV2Cache({ out: "/nonexistent", to: "2026-08-27T00:00:00Z", fetchImpl: empty.fetchImpl, sleep: noSleep }), /CRYPTO_REFUSED_HOLDOUT/u);
  await assert.rejects(syncCryptoV2Cache({ out: "/nonexistent", to: "2026-11-20T23:00:00Z", fetchImpl: empty.fetchImpl, sleep: noSleep }), /CRYPTO_REFUSED_HOLDOUT/u);
  await assert.rejects(syncCryptoV2Cache({ out: "/nonexistent", from: "2024-05-31T23:00:00Z", fetchImpl: empty.fetchImpl, sleep: noSleep }), /./u);
  assert.equal(empty.calls.length, 0);
  // a pair with zero candles in the window fails closed (no silent drop of a universe member)
  const dropped = fakeFetch((url) => ({ status: 200, body: new URL(url).pathname.includes(`/${late}/`) ? "[]" : JSON.stringify(wireRows(f.candlesByPair[new URL(url).pathname.split("/")[2]!]!.slice(0, 5).filter((c) => c.t >= Date.parse(new URL(url).searchParams.get("start")!) && c.t <= Date.parse(new URL(url).searchParams.get("end")!)))) }));
  await assert.rejects(syncCryptoV2Cache({ out: mkdtempSync(join(tmpdir(), "crypto-v2-sync-")), to: new Date(toMs).toISOString().replace(".000Z", "Z"), fetchImpl: dropped.fetchImpl, sleep: noSleep, minIntervalMs: 0 }), /./u);
});

test("v2 point-in-time eligibility: never ranked or held before firstValidBarIndex + 168h (and the term lookback); gaps never forward-filled", () => {
  const LIST = 1200;
  const late = [...UNIVERSE_V2].sort().at(-1)!;
  const holey = "ETH-USD";
  const d = syntheticColumnar({ pairs: UNIVERSE_V2, bars: 2600, seed: 9, listedAt: { [late]: LIST }, missing: { [holey]: [1900, 1901] } });
  const f = computeCryptoFeatures(d);
  const li = d.pairs.indexOf(late);
  const hi = d.pairs.indexOf(holey);
  assert.equal(d.columns[li]!.firstValidBarIndex, LIST);
  // seq387-shaped spec (mom_720h is the longest lookback); regime off so only eligibility is exercised
  const spec: CryptoStrategySpec = {
    version: 1,
    terms: [
      { feature: "atr_pullback_72h", weight: 0.5 },
      { feature: "mom_720h", weight: 0.75 },
    ],
    topK: 6,
    weighting: "equal",
    maxSingleWeight: 0.4,
    positiveScoreOnly: false,
    rebalanceEveryBars: 24,
    minRebalanceDelta: 0,
    rankHysteresis: 0,
    minHoldBars: 0,
    regimeFilter: { enabled: false, feature: "btc_trend_168h", threshold: 0.04, breadthThreshold: null },
    stop: { mode: "none", pct: 0.29 },
  };
  const hist = minHistoryBars(d.granularity);
  assert.equal(hist, 168);
  let first = -1;
  for (let t = 800; t < 2600; t += 1) {
    const { eligible } = rankPairsAt(d, f, spec, t);
    if (eligible.includes(li)) {
      first = t;
      break;
    }
    assert.ok(t < LIST + hist || !eligible.includes(li));
  }
  assert.ok(first >= LIST + Math.max(hist, 720), `first eligible ${first}`);
  for (const t of [1900, 1901]) assert.ok(!rankPairsAt(d, f, spec, t).eligible.includes(hi), `no forward fill at ${t}`);
  const sim = simulateCryptoWindow(d, f, spec, { costBpsPerSide: 50, executionDelayBars: 1 }, { fromBar: 800, toBar: 2599 }, { keepWeights: true });
  for (let t = 800; t <= first; t += 1) assert.equal(sim.weightsAt!(t)[li], 0, `never held at ${t}`);
});

test("v1 files are untouched by v2: the four v1 cache-key files do not mention v2, and UNIVERSE stays the 12-pair list", () => {
  for (const f of ["config.ts", "coinbase-client.ts", "columnar-cache.ts", "sync-cli.ts"]) {
    const t = readFileSync(join(TOP, "src", "autoresearch-crypto", f), "utf8");
    assert.doesNotMatch(t, /UNIVERSE_V2|crypto-v2|v2-sync/u, f);
  }
  assert.equal(UNIVERSE.length, 12);
});

test("v2 CLI `--profile`: default standard (summary unchanged), defensive stamps searchProfile and logs only defensive-compliant seeds, anything else is refused", () => {
  const cache = mkdtempSync(join(tmpdir(), "crypto-v2-cache-prof-"));
  writeCryptoCache(cache, V2);
  const args = (extra: Record<string, string> = {}): string[] => {
    const a = { cache, "ledger-dir": fresh(), out: join(mkdtempSync(join(tmpdir(), "crypto-v2-out-")), "summary.json"), seed: "1", "max-trials": "2", "max-seconds": "600", "cost-bps": "50", "execution-delay-bars": "1", "run-id": "v2-prof", ...extra };
    return Object.entries(a).flatMap(([k, v]) => [`--${k}`, v]);
  };
  const outOf = (a: string[]): Record<string, unknown> => JSON.parse(readFileSync(a[a.indexOf("--out") + 1]!, "utf8")) as Record<string, unknown>;
  assert.throws(() => runV2(args({ profile: "aggressive" })), /profile-must-be-standard-or-defensive/u);
  assert.throws(() => runV2(args({ profile: "" })), /profile-must-be-standard-or-defensive/u);
  const std = args();
  runV2(std);
  assert.equal("searchProfile" in outOf(std), false);
  const explicit = args({ profile: "standard" });
  runV2(explicit);
  assert.equal("searchProfile" in outOf(explicit), false);
  const def = args({ profile: "defensive" });
  runV2(def);
  const s = outOf(def);
  assert.equal(s.searchProfile, "defensive");
  assert.equal(s.heldOutEvaluated, false);
  assert.equal(s.delistedCoverage, "MISSING");
  assert.doesNotMatch(readFileSync(def[def.indexOf("--out") + 1]!, "utf8"), /-USD|PROVEN/u);
  const ledger = readFileSync(join(def[def.indexOf("--ledger-dir") + 1]!, "trials.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { spec: CryptoStrategySpec });
  assert.equal(ledger.length, 2);
  for (const r of ledger) assertDefensiveSpec(r.spec);
});
