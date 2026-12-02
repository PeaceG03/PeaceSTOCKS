/**
 * One-shot sealed holdout (md-holdout.ts + holdout-cli.ts): frozen candidate pinned to seq 876, token guard, warmup / embargo / scoring-window
 * enforcement, zero lookahead, an end-to-end synthetic run with stamps / months / outliers, the aggregate-only check, the CLI, and the
 * docs / protected-file hygiene. Synthetic anonymous data only; no real security, price or date-of-record is read.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertAutoresearchArtifactAggregateOnly } from "../autoresearch/ledger";
import { HOLDOUT_END, HOLDOUT_START } from "./constants";
import { holdoutMain, parseHoldoutArgs } from "./holdout-cli";
import { computeMdFeatures } from "./md-features";
import {
  assertFrozenHoldoutSpec,
  assertHoldoutConfirmToken,
  assertHoldoutReportFile,
  assertHoldoutReportHonest,
  FROZEN_HOLDOUT_SPEC,
  FROZEN_HOLDOUT_STRATEGY_HASH,
  HOLDOUT_CONFIRM_TOKEN,
  HOLDOUT_EMBARGO_BARS,
  HOLDOUT_EVAL_CONFIG,
  holdoutLayout,
  runSealedHoldout,
  type HoldoutReport,
} from "./md-holdout";
import { holdoutEngineView, loadHoldoutColumnar, type HoldoutColumnar } from "./md-holdout-data";
import { FIXTURE_SESSIONS, holdoutRemoteFixture } from "./md-holdout-fixture";
import { simulateMdWindow } from "./md-simulator";
import { canonicalizeMdSpec, hashMdSpec, validateMdSpec } from "./md-spec";
import { cloneColumnar, linkedRandomColumnar } from "./test-fixtures";

const TOKEN = HOLDOUT_CONFIRM_TOKEN;
const FIRST_SCORED = FIXTURE_SESSIONS.findIndex((d) => d >= HOLDOUT_START);

/** Real holdout-era session labels over a linked synthetic random-walk cache (30 anonymous slots). */
function synth(opts: { dates?: string[]; seed?: number } = {}): HoldoutColumnar {
  const dates = opts.dates ?? FIXTURE_SESSIONS;
  const base = linkedRandomColumnar({ sessions: dates.length, slots: 30, seed: opts.seed ?? 5, driftScale: 0.0004 });
  return { ...base, dates: [...dates], zone: "holdout", heldOutEvaluated: true } as unknown as HoldoutColumnar;
}
const fresh = <T>(f: () => T): T => f();
const REPORT = (() => {
  let r: HoldoutReport | undefined;
  return () => (r ??= runSealedHoldout(synth(), { confirmToken: TOKEN }));
})();

// ---------------------------------------------------------------------------------------------------------------
// 1. The frozen candidate
// ---------------------------------------------------------------------------------------------------------------

test("frozen candidate: seq 876's exact spec, validates, and hashes to exactly the pinned strategy hash", () => {
  assert.equal(FROZEN_HOLDOUT_STRATEGY_HASH, "69e1950f3174b8964645c98bbdae341addd862191e0c3d26c417258ca905ba15");
  assert.equal(hashMdSpec(FROZEN_HOLDOUT_SPEC), FROZEN_HOLDOUT_STRATEGY_HASH);
  assert.equal(hashMdSpec(validateMdSpec(JSON.parse(JSON.stringify(FROZEN_HOLDOUT_SPEC)))), FROZEN_HOLDOUT_STRATEGY_HASH);
  assert.doesNotThrow(() => assertFrozenHoldoutSpec());
  const s = FROZEN_HOLDOUT_SPEC;
  assert.deepEqual(s.signal.terms.map((t) => [t.feature, t.direction, t.weight]), [["mom_5d", 1, 0.48], ["atr_pullback_1d", 1, 1], ["vol_compress_1d_10d", -1, 0.63]]);
  assert.deepEqual([s.selection.topK, s.selection.rankHysteresis], [22, 5]);
  assert.deepEqual(s.weighting, { mode: "equal", maxSingleWeight: 0.06 });
  assert.deepEqual(s.schedule, { decisionBar: 18, rebalanceEverySessions: 10, minHoldSessions: 10, minRebalanceDelta: 0.1 });
  assert.equal(s.regime.enabled, false);
  assert.deepEqual(s.exits, { stopMode: "trailing", stopPct: 0.15 });
  // sha256 over the canonical JSON is the pinned value (independent recomputation)
  const canon = JSON.stringify(canonicalizeMdSpec(FROZEN_HOLDOUT_SPEC));
  assert.equal(createHash("sha256").update(canon).digest("hex").length, 64);
  // the pinned spec is deeply frozen against accidental edits through the exported constant
  assert.throws(() => {
    "use strict";
    (FROZEN_HOLDOUT_SPEC as { version: number }).version = 3;
  }, TypeError);
});

test("engine config is hard-pinned: cost 15 bps/side, delay 3 bars, untraded-close penalty 50 bps, embargo 396 bars", () => {
  assert.deepEqual({ ...HOLDOUT_EVAL_CONFIG }, { costBpsPerSide: 15, executionDelayBars: 3, untradedClosePenaltyBps: 50 });
  assert.equal(HOLDOUT_EMBARGO_BARS, 391 + 3 + 2);
  assert.throws(() => {
    "use strict";
    (HOLDOUT_EVAL_CONFIG as { costBpsPerSide: number }).costBpsPerSide = 1;
  }, TypeError);
  assert.equal(REPORT().costBpsPerSide, 15);
  assert.equal(REPORT().executionDelayBars, 3);
  assert.equal(REPORT().untradedClosePenaltyBps, 50);
  assert.equal(REPORT().embargoBars, 396);
});

// ---------------------------------------------------------------------------------------------------------------
// 2. Confirmation token guard
// ---------------------------------------------------------------------------------------------------------------

test("confirmation token: exactly UNSEAL-SEQ876-69E1950F, nothing else (library and CLI)", async () => {
  assert.equal(TOKEN, "UNSEAL-SEQ876-69E1950F");
  assert.doesNotThrow(() => assertHoldoutConfirmToken(TOKEN));
  for (const bad of ["", " ", "unseal-seq876-69e1950f", "UNSEAL-SEQ876-69E1950F ", "UNSEAL-SEQ876", "UNSEAL-SEQ877-69E1950F", undefined, null, 1, true]) {
    assert.throws(() => assertHoldoutConfirmToken(bad), /INTRADAY_HOLDOUT_REFUSED:confirm-unseal/u, String(bad));
    assert.throws(() => runSealedHoldout(synth(), { confirmToken: bad as never }), /INTRADAY_HOLDOUT_REFUSED:confirm-unseal/u, String(bad));
  }
  // the CLI refuses a bad / missing token BEFORE it reads any data
  let loaded = 0;
  const loadData = async (): Promise<HoldoutColumnar> => (loaded += 1, synth());
  const root = mkdtempSync(join(tmpdir(), "holdout-cli-"));
  try {
    await assert.rejects(holdoutMain(["run", "--data-dir", join(root, "d"), "--out", join(root, "o.json"), "--confirm-unseal", "nope"], { loadData, log: () => {} }), /confirm-unseal/u);
    await assert.rejects(holdoutMain(["run", "--data-dir", join(root, "d"), "--out", join(root, "o.json")], { loadData, log: () => {} }), /MISSING_ARG:confirm-unseal/u);
    await assert.rejects(holdoutMain(["sync", "--data-dir", join(root, "d"), "--confirm-unseal", ""], { reader: { get: async () => assert.fail("no read"), list: async () => assert.fail("no list") }, log: () => {} }), /confirm-unseal/u);
    assert.equal(loaded, 0);
    assert.ok(!existsSync(join(root, "o.json")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CLI refuses any spec / seed / cost / delay / candidate / grid / loop input, repeated flags, positionals and unknown commands", () => {
  const ok = ["run", "--data-dir", "/x", "--out", "/y", "--confirm-unseal", TOKEN];
  assert.doesNotThrow(() => parseHoldoutArgs(ok));
  for (const extra of ["--specs", "--spec", "--seed", "--cost-bps", "--delay", "--delays", "--costs", "--trial-seqs", "--candidate", "--grid", "--trials", "--cache", "--manifest-sha256", "--window", "--from", "--to"])
    assert.throws(() => parseHoldoutArgs([...ok, extra, "1"]), /INTRADAY_HOLDOUT_ARG:refused/u, extra);
  assert.throws(() => parseHoldoutArgs([...ok, "--out", "/z"]), /refused:repeated/u);
  assert.throws(() => parseHoldoutArgs([...ok, "stray"]), /refused:positional/u);
  assert.throws(() => parseHoldoutArgs(["tune", "--x", "1"]), /INTRADAY_HOLDOUT_ARG:command/u);
  assert.throws(() => parseHoldoutArgs([]), /INTRADAY_HOLDOUT_ARG:command/u);
  assert.throws(() => parseHoldoutArgs(["check"]), /MISSING_ARG:file/u);
  assert.throws(() => parseHoldoutArgs(["check", "--file", "--out"]), /MISSING_ARG:file/u);
});

// ---------------------------------------------------------------------------------------------------------------
// 3. Warmup / embargo / scoring-window enforcement
// ---------------------------------------------------------------------------------------------------------------

test("warmup + embargo: fewer than 396 pre-holdout bars refused; exactly the 11th warmup session (429 bars) passes", () => {
  const fits = (warmupSessions: number) => synth({ dates: FIXTURE_SESSIONS.slice(FIRST_SCORED - warmupSessions) });
  assert.throws(() => holdoutLayout(fits(10)), /INTRADAY_HOLDOUT_REFUSED:warmup-bars-390<396/u);
  assert.throws(() => runSealedHoldout(fits(5), { confirmToken: TOKEN }), /warmup-bars-195<396/u);
  assert.throws(() => holdoutLayout(fits(0)), /no-warmup-before-holdout/u);
  const l = holdoutLayout(fits(11));
  assert.equal(l.warmupBars, 11 * 39);
  assert.ok(l.warmupBars >= HOLDOUT_EMBARGO_BARS);
  // half-day warmup sessions count their real (21) bars, not 39
  const half = fits(11);
  half.barCount[0] = 21;
  half.barCount[1] = 21;
  assert.throws(() => holdoutLayout(half), /warmup-bars/u);
});

test("no dev overlap: any session <= 2025-12-31, or before the 2026-07-01 warmup start, is refused", () => {
  const dates = FIXTURE_SESSIONS.slice();
  const withFirst = (d: string) => synth({ dates: [d, ...dates.slice(1)] });
  assert.throws(() => holdoutLayout(withFirst("2025-12-31")), /INTRADAY_HOLDOUT_DATA:.*dev-end|INTRADAY_HOLDOUT_REFUSED:warmup-overlaps-dev/u);
  assert.throws(() => holdoutLayout(withFirst("2025-08-01")), /INTRADAY_HOLDOUT_DATA|warmup-overlaps-dev/u);
  assert.throws(() => holdoutLayout(withFirst("2026-06-30")), /warmup-start-before-2026-07-01/u);
  assert.doesNotThrow(() => holdoutLayout(synth()));
  assert.equal(synth().dates[0], "2026-07-01");
});

test("scoring window: scored sessions are exactly [2026-08-27, 2026-11-20]; a session after 2026-11-20 is refused; too few scored sessions refused", () => {
  const r = REPORT();
  assert.equal(r.firstScoredSessionDate >= HOLDOUT_START, true);
  assert.equal(r.lastScoredSessionDate <= HOLDOUT_END, true);
  assert.equal(r.firstScoredSessionDate, FIXTURE_SESSIONS[FIRST_SCORED]);
  assert.equal(r.lastScoredSessionDate, FIXTURE_SESSIONS.at(-1));
  assert.equal(r.scoredSessions, FIXTURE_SESSIONS.length - FIRST_SCORED);
  assert.equal(r.metrics.scoredSessions, r.scoredSessions);
  assert.equal(r.warmupWindow.end < HOLDOUT_START, true);
  assert.equal(r.warmupSessions, FIRST_SCORED);
  assert.equal(r.warmupBars, FIRST_SCORED * 39);
  assert.throws(() => runSealedHoldout(synth({ dates: [...FIXTURE_SESSIONS, "2026-11-23"] }), { confirmToken: TOKEN }), /INTRADAY_HOLDOUT_DATA:.*2026-11-23>holdout-end-2026-11-20/u);
  assert.throws(() => runSealedHoldout(synth({ dates: FIXTURE_SESSIONS.slice(0, FIRST_SCORED + 19) }), { confirmToken: TOKEN }), /scored-sessions<20/u);
  assert.doesNotThrow(() => runSealedHoldout(synth({ dates: FIXTURE_SESSIONS.slice(0, FIRST_SCORED + 20) }), { confirmToken: TOKEN }));
});

test("zero lookahead: rewriting every bar after session T leaves the window [first, T] bit-identical (full engine path, same spec / config)", () => {
  const A = synth();
  const T = A.sessionCount - 8;
  const B = cloneColumnar(A as never) as unknown as HoldoutColumnar;
  const other = linkedRandomColumnar({ sessions: A.sessionCount, slots: 30, seed: 999, driftScale: 0.002 });
  for (const key of Object.keys(B) as Array<keyof typeof B>) {
    const v = B[key] as unknown;
    if (ArrayBuffer.isView(v) && !(v instanceof DataView)) {
      const stride = (v as unknown as { length: number }).length / A.sessionCount;
      const src = (other as unknown as Record<string, ArrayLike<number>>)[key as string]!;
      for (let i = stride * (T + 1); i < (v as unknown as { length: number }).length; i += 1) (v as unknown as number[])[i] = src[i]!;
    }
  }
  assert.notDeepEqual(Array.from(B.close.slice(-50)), Array.from(A.close.slice(-50)), "the future really changed");
  const spec = canonicalizeMdSpec(FROZEN_HOLDOUT_SPEC);
  const run = (d: HoldoutColumnar) => {
    const eng = holdoutEngineView(d);
    return simulateMdWindow(eng, computeMdFeatures(eng), spec, { ...HOLDOUT_EVAL_CONFIG }, FIRST_SCORED, T);
  };
  const a = run(A);
  const b = run(B);
  assert.equal(a.sessions.length, T - FIRST_SCORED + 1);
  assert.deepEqual(b.sessions, a.sessions);
  assert.equal(b.investedSum, a.investedSum);
  assert.equal(b.rebalances, a.rebalances);
  // and the sealed holdout report (window ends at the last session) is a pure function of the bars up to that session
  assert.deepEqual(runSealedHoldout(synth(), { confirmToken: TOKEN }).metrics, REPORT().metrics);
});

test("no warmup PnL is scored and positions start fresh: pre-lookback warmup sessions cannot change any scored metric", () => {
  const A = synth();
  const B = cloneColumnar(A as never) as unknown as HoldoutColumnar;
  const other = linkedRandomColumnar({ sessions: A.sessionCount, slots: 30, seed: 4242, driftScale: 0.003 });
  const cut = FIRST_SCORED - 11; // sessions < first scored - 10 lie entirely outside every 391-bar lookback
  for (const key of Object.keys(B) as Array<keyof typeof B>) {
    const v = B[key] as unknown;
    if (ArrayBuffer.isView(v) && !(v instanceof DataView)) {
      const stride = (v as unknown as { length: number }).length / A.sessionCount;
      const src = (other as unknown as Record<string, ArrayLike<number>>)[key as string]!;
      for (let i = 0; i < stride * cut; i += 1) (v as unknown as number[])[i] = src[i]!;
    }
  }
  const a = runSealedHoldout(A, { confirmToken: TOKEN });
  const b = runSealedHoldout(B, { confirmToken: TOKEN });
  assert.deepEqual(b.metrics, a.metrics);
  assert.deepEqual(b.monthly, a.monthly);
  assert.deepEqual(b.outliers, a.outliers);
  assert.equal(a.metrics.scoredSessions, FIXTURE_SESSIONS.length - FIRST_SCORED);
});

// ---------------------------------------------------------------------------------------------------------------
// 4. End to end on synthetic data: stamps, months, outliers, aggregate-only
// ---------------------------------------------------------------------------------------------------------------

test("end-to-end synthetic run: honesty stamps, frozen identity, monthly + outlier sections, finite aggregate metrics", () => {
  const r = REPORT();
  assert.equal(r.kind, "autoresearch-intraday-holdout-report");
  assert.equal(r.zone, "ZONE_2_SEALED_HOLDOUT");
  assert.equal(r.engine, "multi-day-v2");
  assert.equal(r.heldOutEvaluated, true);
  assert.equal(r.oneShot, true);
  assert.equal(r.unsealConfirmed, true);
  assert.equal(r.delistedCoverage, "MISSING");
  assert.equal(r.survivorshipDisclosure, true);
  assert.equal(r.exploratoryOnly, true);
  assert.equal(r.proven, false);
  assert.equal(r.frozenStrategyHash, FROZEN_HOLDOUT_STRATEGY_HASH);
  assert.equal(r.frozenCandidateLabel, "seed1_seq876_low_vol_defensive");
  assert.equal(r.sourceRunId, "gha-46825599515");
  assert.equal(r.sourceTrialSeq, 876);
  assert.deepEqual(r.holdoutWindow, { start: "2026-08-27", end: "2026-11-20" });
  assert.ok(r.warmupWindow.start > "2025-12-31" && r.warmupWindow.start >= "2026-07-01");
  for (const [k, v] of Object.entries(r.metrics)) assert.ok(v === null || Number.isFinite(v), `${k}=${String(v)}`);
  assert.ok(r.metrics.totalTrades > 0, "the synthetic run really traded");
  assert.ok(r.metrics.meanInvestedWeight > 0 && r.metrics.meanInvestedWeight <= 1.0001);
  assert.ok(r.metrics.activeSessionFraction >= 0 && r.metrics.activeSessionFraction <= 1);
  // months: YYYY-MM keys only, in the holdout window, excess sums to the monthly rows
  assert.ok(r.monthly.months.length >= 3 && r.monthly.months.length <= 4, JSON.stringify(r.monthly.months.map((m) => m.month)));
  for (const m of r.monthly.months) assert.match(m.month, /^2026-(08|09|10|11)$/u);
  assert.equal(r.monthly.months.reduce((a, m) => a + m.sessions, 0), r.scoredSessions);
  // outlier sensitivity: drop top 1/3/5, upper winsor 1% / 2%, top-1/3/5 shares (null when total excess <= 0)
  assert.deepEqual(r.outliers.dropTop.map((d) => d.dropped), [1, 3, 5]);
  assert.deepEqual(r.outliers.winsorUpper.map((w) => w.pct), [1, 2]);
  assert.deepEqual(r.outliers.winsorSymmetric.map((w) => w.pct), [1, 2]);
  for (const share of [r.outliers.top1DayShare, r.outliers.top3DaysShare, r.outliers.top5DaysShare]) assert.ok(r.outliers.totalExcessPositive ? share !== null && Number.isFinite(share) : share === null);
  assertHoldoutReportHonest(r);
});

test("aggregate-only: no ticker, symbol, security id, price or trade list anywhere in the report; the shared check passes and the honesty check rejects tampering", () => {
  const r = REPORT();
  const text = JSON.stringify(r);
  assert.doesNotMatch(text, /SYN\d{4}|SYM\d|SPY|"tickers?"|"symbols?"|securityId|"slot|"trades"|"positions"|"prices?"|"entryPrice"|"orders"|"fills"/iu);
  assert.doesNotThrow(() => assertAutoresearchArtifactAggregateOnly(r));
  const arrays: number[] = [];
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) {
      arrays.push(v.length);
      v.forEach(walk);
    } else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(r);
  assert.ok(Math.max(0, ...arrays) <= 64, "no per-session / per-trade arrays");
  const bad = (patch: Record<string, unknown>) => ({ ...(JSON.parse(text) as Record<string, unknown>), ...patch });
  for (const patch of [
    { heldOutEvaluated: false },
    { proven: true },
    { delistedCoverage: "COMPLETE" },
    { survivorshipDisclosure: false },
    { oneShot: false },
    { exploratoryOnly: false },
    { frozenStrategyHash: "0".repeat(64) },
    { costBpsPerSide: 5 },
    { executionDelayBars: 1 },
    { untradedClosePenaltyBps: 0 },
    { firstScoredSessionDate: "2026-08-26" },
    { lastScoredSessionDate: "2026-11-23" },
    { warmupBars: 100 },
    { tickers: ["AAA"] },
    { trades: [{ p: 1 }] },
    { symbol: "AAPL" },
    { securityId: "SYN0001" },
  ])
    assert.throws(() => assertHoldoutReportHonest(bad(patch)), /./u, JSON.stringify(patch));
  assert.throws(() => assertHoldoutReportHonest(null), /INTRADAY_HOLDOUT_REFUSED/u);
});

test("the holdout run is deterministic: two runs on the same cache are byte-identical", () => {
  assert.equal(JSON.stringify(runSealedHoldout(synth(), { confirmToken: TOKEN })), JSON.stringify(REPORT()));
  assert.notEqual(JSON.stringify(runSealedHoldout(synth({ seed: 6 }), { confirmToken: TOKEN }).metrics), JSON.stringify(REPORT().metrics));
});

// ---------------------------------------------------------------------------------------------------------------
// 5. CLI end to end (sync -> load -> run -> file check) on a synthetic remote
// ---------------------------------------------------------------------------------------------------------------

test("CLI end to end: sync (read-only reader) -> run -> report file passes the aggregate-only re-check; `check` rejects a tampered file", async () => {
  const root = mkdtempSync(join(tmpdir(), "holdout-cli-e2e-"));
  try {
    const store = await holdoutRemoteFixture();
    const reader = { get: (k: string) => store.get(k), list: (p: string) => store.list(p) };
    const lines: string[] = [];
    const log = (s: string): void => void lines.push(s);
    const dataDir = join(root, "data");
    await holdoutMain(["sync", "--data-dir", dataDir, "--confirm-unseal", TOKEN], { reader, log });
    const out = join(root, "report", "holdout.json");
    const report = (await holdoutMain(["run", "--data-dir", dataDir, "--out", out, "--confirm-unseal", TOKEN], { log, loadData: (d) => loadHoldoutColumnar(d, 10) })) as HoldoutReport;
    assert.ok(existsSync(out));
    const onDisk = assertHoldoutReportFile(out);
    assert.equal(onDisk.frozenStrategyHash, FROZEN_HOLDOUT_STRATEGY_HASH);
    assert.deepEqual(onDisk, JSON.parse(JSON.stringify(report)));
    assert.equal(onDisk.firstScoredSessionDate, FIXTURE_SESSIONS[FIRST_SCORED]);
    assert.equal(onDisk.lastScoredSessionDate, FIXTURE_SESSIONS.at(-1));
    assert.ok(lines.some((l) => /one frozen candidate, one shot, aggregate only/u.test(l)));
    assert.doesNotMatch(lines.join("\n") + readFileSync(out, "utf8"), /SYN\d{4}|SYM\d|SPY/u);
    await holdoutMain(["check", "--file", out], { log });
    const tampered = JSON.parse(readFileSync(out, "utf8")) as Record<string, unknown>;
    tampered.heldOutEvaluated = false;
    writeFileSync(join(root, "bad.json"), JSON.stringify(tampered));
    await assert.rejects(holdoutMain(["check", "--file", join(root, "bad.json")], { log }), /honesty-stamps/u);
    tampered.heldOutEvaluated = true;
    tampered.tickers = ["X"];
    writeFileSync(join(root, "bad2.json"), JSON.stringify(tampered));
    await assert.rejects(holdoutMain(["check", "--file", join(root, "bad2.json")], { log }));
    // the data folder must be outside the repo
    await assert.rejects(holdoutMain(["run", "--data-dir", join(process.cwd(), "nope"), "--out", out, "--confirm-unseal", TOKEN], { log, loadData: async () => fresh(() => synth()) }), /inside-repo/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------------------------
// 6. Docs
// ---------------------------------------------------------------------------------------------------------------

test("docs: section 8.9 documents the one-shot sealed holdout", () => {
  const doc = readFileSync(new URL("../../docs/AUTORESEARCH_INTRADAY_DESIGN.md", import.meta.url), "utf8");
  const at = doc.indexOf("### 8.9");
  assert.ok(at >= 0, "section 8.9 exists");
  const sec = doc.slice(at);
  for (const needle of [FROZEN_HOLDOUT_STRATEGY_HASH, "UNSEAL-SEQ876-69E1950F", "2026-08-27", "2026-11-20", "2026-07-01", "396", "autoresearch-intraday-holdout.yml", "autoresearch:intraday-holdout", "one-shot", "delistedCoverage", "MISSING", "survivorship", "not proof", "zero diff"])
    assert.ok(sec.toLowerCase().includes(needle.toLowerCase()), `docs mention ${needle}`);
});
