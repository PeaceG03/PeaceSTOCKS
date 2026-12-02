/**
 * Daily paper trade picker + paper ledger (docs/AUTORESEARCH_INTRADAY_DESIGN.md 8.11): (a) parity with the production engine,
 * (b) zero lookahead, (c) BUY / SELL / STOP / sizing / cost accuracy for frozen seq 876, (d) append-only ledger integrity,
 * (e) paper-only guardrails and aggregate-only logs, (f) workflow policy.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cell, type IntradayColumnar } from "./columnar";
import { MAX_BARS } from "./constants";
import { computeMdFeatures } from "./md-features";
import { FROZEN_HOLDOUT_SPEC, FROZEN_HOLDOUT_STRATEGY_HASH, HOLDOUT_EVAL_CONFIG } from "./md-holdout";
import { simulateMdWindow, type MdDecisionSnapshot } from "./md-simulator";
import { hashMdSpec, validateMdSpec, type MdStrategySpec } from "./md-spec";
import {
  appendPaperLedger,
  assertPaperAggregateOnly,
  assertPaperDate,
  assertPaperOnlyOptions,
  formatPaperPickSheetMarkdown,
  formatPaperSummaryLines,
  PAPER_DEFAULT_CAPITAL,
  PAPER_STAMPS,
  resolvePaperSpec,
  runPaperPicker,
  truncateColumnar,
  verifyPaperLedgerText,
  nextTradingSession,
  type PaperDataset,
  type PaperLedgerRowCore,
} from "./paper-md";
import { PAPER_DAILY_FROM, paperGuard, paperRanges } from "./paper-md-data";
import { paperMain, parsePaperArgs } from "./paper-picker-cli";
import { cloneColumnar, linkedRandomColumnar } from "./test-fixtures";

/** `count` consecutive NYSE sessions starting at `start` (us-calendar rules). */
function tradingSessions(start: string, count: number): string[] {
  const out = [start];
  while (out.length < count) out.push(nextTradingSession(out.at(-1)!));
  return out;
}

const SESSIONS = 40;
const SLOTS = 30;
const S0 = 12; // 12 * 39 = 468 warmup bars >= 396
const spec = FROZEN_HOLDOUT_SPEC;
const cfg = HOLDOUT_EVAL_CONFIG;

function dataset(engine?: IntradayColumnar): PaperDataset {
  const e = engine ?? linkedRandomColumnar({ sessions: SESSIONS, slots: SLOTS, seed: 876, driftScale: 0.0004 });
  return {
    dates: tradingSessions("2026-11-23", e.sessionCount),
    engine: e,
    slotIds: Array.from({ length: e.sessionCount }, () => Array.from({ length: SLOTS }, (_, k) => `PSEC${String(k).padStart(3, "0")}`)),
    symbols: new Map(Array.from({ length: SLOTS }, (_, k) => [`PSEC${String(k).padStart(3, "0")}`, `ZQ${String.fromCharCode(65 + (k % 26))}${Math.floor(k / 26)}X`] as const)),
  };
}
const DS = dataset();
const dateOf = (s: number): string => DS.dates[s]!;
const run = (s: number, ds: PaperDataset = DS, extra: Partial<Parameters<typeof runPaperPicker>[0]> = {}) => runPaperPicker({ dataset: ds, date: ds.dates[s]!, inceptionDate: ds.dates[S0]!, ...extra });

function decisionAt(data: IntradayColumnar, from: number, to: number, at: number): MdDecisionSnapshot {
  let snap: MdDecisionSnapshot | undefined;
  simulateMdWindow(data, computeMdFeatures(data), spec, cfg, from, to, { decisionBar: (x) => void (x.s === at ? (snap = x) : undefined) });
  return snap!;
}

// ---------------------------------------------------------------------------------------------------------------- (a)
test("(a) observer is passive: simulateMdWindow returns the identical trace with and without it", () => {
  const f = computeMdFeatures(DS.engine);
  const plain = simulateMdWindow(DS.engine, f, spec, cfg, S0, SESSIONS - 1);
  let calls = 0;
  const seen = simulateMdWindow(DS.engine, f, spec, cfg, S0, SESSIONS - 1, { decisionBar: () => void (calls += 1), sessionEnd: () => void (calls += 1) });
  assert.deepStrictEqual(seen, plain);
  assert.ok(calls >= 2 * (SESSIONS - S0) - 1);
});

test("(a) parity: ledger fills and daily returns equal simulateMdWindow / computeMdFeatures bit-for-bit", () => {
  const sD = 34;
  const r = run(sD);
  const view = truncateColumnar(DS.engine, sD + 1);
  const independent = simulateMdWindow(view, computeMdFeatures(view), spec, cfg, S0, sD);
  assert.deepStrictEqual(r.trace, independent, "picker trace == production engine trace");
  // Completed sessions are also identical to the engine run on ALL data (longer window): prefix stable, never revised.
  const full = simulateMdWindow(DS.engine, computeMdFeatures(DS.engine), spec, cfg, S0, SESSIONS - 1);
  assert.equal(r.ledgerRows.length, sD - S0);
  let eq = 1;
  r.ledgerRows.forEach((row, i) => {
    const t = full.sessions[i]!;
    assert.equal(row.date, dateOf(S0 + i));
    assert.equal(row.netReturn, t.net);
    assert.equal(row.grossReturn, t.gross);
    assert.equal(row.ewReturn, t.ew);
    assert.equal(row.excessReturn, t.net - t.ew);
    assert.equal(row.turnover, t.turnover);
    assert.equal(row.costFraction, t.cost);
    assert.equal(row.entries, t.entries);
    assert.equal(row.exits, t.exits);
    assert.equal(row.stopExits, t.stopExits);
    assert.equal(row.untradedCloseExits, t.untradedCloseExits);
    eq *= 1 + t.net;
    assert.ok(Math.abs(row.equity - PAPER_DEFAULT_CAPITAL * eq) <= 1e-12 * PAPER_DEFAULT_CAPITAL);
  });
  // Features on the causal cut equal the full-data features for every cell <= D.
  const fCut = computeMdFeatures(view);
  const fAll = computeMdFeatures(DS.engine);
  const cells = (sD + 1) * MAX_BARS * SLOTS;
  for (const name of Object.keys(fCut.values) as Array<keyof typeof fCut.values>) assert.deepStrictEqual(fCut.values[name].slice(0, cells), fAll.values[name].slice(0, cells), name);
  // The plan's targets are the engine's own pending orders at D's decision bar (same in a longer window).
  const snap = decisionAt(DS.engine, S0, SESSIONS - 1, sD);
  for (const p of r.sheet.picks) {
    const k = Number(p.securityId.slice(4));
    const want = snap.stopPending.has(k) ? 0 : snap.pending.get(k)?.w ?? snap.weightsBefore[k]!;
    assert.ok(Math.abs(p.targetWeight - want) <= 1e-9, p.action);
    assert.ok(Math.abs(p.currentWeight - snap.weightsBefore[k]!) <= 1e-9);
  }
});

// ---------------------------------------------------------------------------------------------------------------- (b)
test("(b) zero lookahead: perturbing every session after D (and D after its decision bar) changes nothing", () => {
  const sD = 27;
  const base = run(sD);
  const e = cloneColumnar(DS.engine);
  const N = SLOTS;
  for (let s = sD; s < SESSIONS; s += 1)
    for (let b = s === sD ? spec.schedule.decisionBar + 1 : 0; b < MAX_BARS; b += 1)
      for (let k = 0; k < N; k += 1) {
        const i = cell(N, s, b, k);
        const m = 1 + 0.5 * Math.sin(i);
        for (const arr of [e.open, e.high, e.low, e.close, e.vwap]) arr[i] = arr[i]! * m;
        e.volume[i] = e.volume[i]! * 3;
        e.volZ[i] = -e.volZ[i]!;
      }
  for (let s = sD + 1; s < SESSIONS; s += 1) e.spySession[s] = 0.5;
  const moved = run(sD, { ...DS, engine: e });
  assert.deepStrictEqual(moved.sheet, base.sheet);
  assert.deepStrictEqual(moved.ledgerRows, base.ledgerRows);
  assert.deepStrictEqual(moved.summary, base.summary);
  // Sanity: the perturbation is real (a later date's ledger does move).
  assert.notDeepStrictEqual(run(sD + 3, { ...DS, engine: e }).ledgerRows, run(sD + 3).ledgerRows);
});

// ---------------------------------------------------------------------------------------------------------------- (c)
test("(c) seq 876 on inception day: 22 equal-weight BUYs, notional / shares / stop / delay / cost exact", () => {
  const r = run(S0);
  assert.equal(r.sheet.strategyHash, FROZEN_HOLDOUT_STRATEGY_HASH);
  assert.equal(r.sheet.rebalanceDay, true);
  assert.equal(r.sheet.rebalanceApplied, true);
  assert.equal(r.sheet.picks.length, 22);
  assert.equal(r.ledgerRows.length, 0);
  for (const p of r.sheet.picks) {
    const k = Number(p.securityId.slice(4));
    const price = DS.engine.close[cell(SLOTS, S0, 18, k)]!;
    assert.equal(p.action, "BUY");
    assert.equal(p.ticker, DS.symbols.get(p.securityId));
    assert.ok(Math.abs(p.targetWeight - 1 / 22) <= 1e-9, "equal weight 1/22 (< 0.06 cap)");
    assert.ok(Math.abs(p.targetNotional - PAPER_DEFAULT_CAPITAL / 22) <= 0.01);
    assert.equal(p.targetShares, Math.floor(PAPER_DEFAULT_CAPITAL / 22 / price + 1e-9));
    assert.equal(p.currentShares, 0);
    assert.equal(p.tradeShares, p.targetShares);
    assert.ok(Math.abs(p.referencePrice - price) <= 1e-6);
    assert.equal(p.stopPct, 0.15);
    assert.ok(Math.abs(p.stopPrice! - price * 0.85) <= 1e-6);
    assert.equal(p.executionDelayBars, 3);
    assert.equal(p.fillBar, 21);
    assert.equal(p.expectedCostBps, 15);
    assert.ok(p.signalRank! >= 1 && p.signalRank! <= 22, "picked names are the top-22 production ranks");
    assert.equal(typeof p.signalScore, "number");
  }
  assert.equal(r.summary.actionCounts.buy, 22);
  // The next session's ledger row: cost = 15 bps of traded value (no penalty), gross - net = cost.
  const next = run(S0 + 1).ledgerRows[0]!;
  assert.ok(next.turnover > 0.99 && next.turnover <= 1);
  assert.ok(Math.abs(next.costFraction - next.turnover * 15e-4) <= 1e-12);
  assert.ok(Math.abs(next.grossReturn - next.netReturn - next.costFraction) <= 1e-15);
  assert.equal(next.entries, 22);
  assert.equal(next.openPositionCount, 22);
});

test("(c) STOP_EXIT: a 30% drop at bar 17 triggers the 15% trailing stop, pending fill at bar 20 (after the decision bar)", () => {
  const e = cloneColumnar(DS.engine);
  const held = run(S0).sheet.picks.map((p) => Number(p.securityId.slice(4)));
  const k = held[0]!;
  const s = S0 + 3;
  for (let b = 17; b < MAX_BARS; b += 1) {
    const i = cell(SLOTS, s, b, k);
    for (const arr of [e.open, e.high, e.low, e.close, e.vwap]) arr[i] = arr[i]! * 0.7;
  }
  for (let t = s + 1; t < SESSIONS; t += 1) for (let b = 0; b < MAX_BARS; b += 1) {
    const i = cell(SLOTS, t, b, k);
    for (const arr of [e.open, e.high, e.low, e.close, e.vwap]) arr[i] = arr[i]! * 0.7;
  }
  const ds = { ...DS, engine: e };
  const r = run(s, ds);
  const p = r.sheet.picks.find((x) => x.securityId === DS.slotIds[s]![k])!;
  assert.equal(p.action, "STOP_EXIT");
  assert.equal(p.targetWeight, 0);
  assert.equal(p.targetShares, 0);
  assert.equal(p.expectedCostBps, 15);
  assert.equal(r.summary.actionCounts.stopExit, 1);
  const after = run(s + 1, ds).ledgerRows.at(-1)!;
  assert.equal(after.date, dateOf(s));
  assert.ok(after.stopExits >= 1, "the stop filled on session D (bar 20)");
  assert.ok(after.openPositionCount <= 21);
});

test("(c) rebalance day S0+10: SELL / BUY / HOLD semantics and the engine's own weights", () => {
  const r = run(S0 + 10);
  assert.equal(r.sheet.rebalanceDay, true);
  for (const p of r.sheet.picks) {
    if (p.action === "BUY") assert.ok(p.currentWeight === 0 && p.targetWeight > 0);
    if (p.action === "SELL") assert.ok(p.currentWeight > 0 && p.targetWeight === 0 && p.targetShares === 0);
    if (p.action === "HOLD") assert.ok(p.currentWeight > 0 && p.targetWeight > 0 && p.targetShares === p.currentShares);
    if (p.action === "REBALANCE") assert.ok(p.currentWeight > 0 && p.targetWeight > 0 && p.targetShares !== p.currentShares);
    assert.ok(p.targetWeight <= spec.weighting.maxSingleWeight + 1e-12);
  }
  const off = run(S0 + 5);
  assert.equal(off.sheet.rebalanceDay, false);
  for (const p of off.sheet.picks) assert.ok(p.action === "HOLD" || p.action === "STOP_EXIT", p.action);
});

// ---------------------------------------------------------------------------------------------------------------- (d)
test("(d) append-only ledger: chain verifies, idempotent re-run, rejects tamper / backdate / duplicate / revision", () => {
  const first = appendPaperLedger("", run(20).ledgerRows);
  assert.equal(first.appended, 8);
  assert.deepStrictEqual(verifyPaperLedgerText(first.text).problems, []);
  assert.equal(appendPaperLedger(first.text, run(20).ledgerRows).appended, 0, "same day again: nothing new");
  const second = appendPaperLedger(first.text, run(25).ledgerRows);
  assert.equal(second.appended, 5);
  assert.ok(second.text.startsWith(first.text), "strict append");
  const lines = second.text.trimEnd().split("\n");
  // Tamper with a prior row's return.
  const t = JSON.parse(lines[3]!);
  t.netReturn += 0.01;
  const tampered = [...lines.slice(0, 3), JSON.stringify(t), ...lines.slice(4)].join("\n") + "\n";
  assert.ok(verifyPaperLedgerText(tampered).problems.some((p) => p.includes("tampered")));
  assert.throws(() => appendPaperLedger(tampered, run(26).ledgerRows), /ledger-invalid/u);
  // Deleted row, duplicated session, backdated row, stamp edits.
  assert.ok(verifyPaperLedgerText([...lines.slice(0, 2), ...lines.slice(3)].join("\n") + "\n").problems.some((p) => p.includes("broken-chain")));
  assert.ok(verifyPaperLedgerText([...lines, lines.at(-1)].join("\n") + "\n").problems.length > 0);
  const proven = JSON.parse(lines[0]!);
  proven.proven = true;
  assert.ok(verifyPaperLedgerText([JSON.stringify(proven), ...lines.slice(1)].join("\n") + "\n").problems.some((p) => p.includes("stamp-proven")));
  const rows = run(25).ledgerRows;
  const back: PaperLedgerRowCore = { ...rows[rows.length - 1]!, date: "2026-11-24", netReturn: 0.5 };
  assert.throws(() => appendPaperLedger(second.text, [back]), /ledger-row-revised|backdated/u);
  const revised = rows.map((r, i) => (i === 2 ? { ...r, netReturn: r.netReturn + 1e-6 } : r));
  assert.throws(() => appendPaperLedger(second.text, revised), /ledger-row-revised/u);
  assert.throws(() => appendPaperLedger(second.text, run(30, DS, { capital: 50_000 }).ledgerRows), /revised|inception-changed/u);
  // A recomputed ledger from more data never revises prior rows.
  assert.deepStrictEqual(run(30).ledgerRows.slice(0, rows.length), rows);
});

// ---------------------------------------------------------------------------------------------------------------- (e)
test("(e) guardrails: honesty stamps everywhere; live / broker / proven flags and bad specs are refused", () => {
  const r = run(22);
  for (const obj of [r.sheet, r.summary, ...r.ledgerRows]) for (const [k, v] of Object.entries(PAPER_STAMPS)) assert.equal((obj as unknown as Record<string, unknown>)[k], v, k);
  for (const bad of [{ live: true }, { broker: "alpaca" }, { mode: "LIVE" }, { proven: true }, { liveReady: true }, { sealedHoldoutCleared: true }, { paperOnly: false }, { executeOrders: true }, { status: "PROVEN" }, { delistedCoverage: "FULL" }])
    assert.throws(() => assertPaperOnlyOptions(bad), /INTRADAY_PAPER_REFUSED/u, JSON.stringify(bad));
  assert.doesNotThrow(() => assertPaperOnlyOptions({ mode: "PAPER_SHADOW_ONLY", paperOnly: true, proven: false, live: false }));
  assert.throws(() => run(22, DS, { options: { live: true } }), /live-or-promotion-flag/u);
  for (const argv of [["run", "--live"], ["run", "--proven", "x"], ["run", "--broker", "x"], ["run", "--execute"], ["check-ledger", "--ledger", "/tmp/x", "--live-ready"]])
    assert.throws(() => parsePaperArgs(argv), /INTRADAY_PAPER_REFUSED/u, argv.join(" "));
  assert.throws(() => parsePaperArgs(["run", "--date", "2026-12-01", "--inception", "x", "--data-dir", "/tmp/a", "--out-dir", "/tmp/b", "--spec-file", "/tmp/s.json"]), /go-together/u);
  // Spec resolution fails closed.
  assert.equal(resolvePaperSpec().strategyHash, FROZEN_HOLDOUT_STRATEGY_HASH);
  assert.throws(() => resolvePaperSpec({ expectedStrategyHash: "0".repeat(64) }), /strategy-hash-mismatch/u);
  const custom: MdStrategySpec = validateMdSpec({ ...JSON.parse(JSON.stringify(FROZEN_HOLDOUT_SPEC)), selection: { topK: 10, rankHysteresis: 2 }, weighting: { mode: "equal", maxSingleWeight: 0.1 } });
  assert.throws(() => resolvePaperSpec({ spec: custom }), /needs-expected-hash/u);
  assert.throws(() => resolvePaperSpec({ spec: custom, expectedStrategyHash: FROZEN_HOLDOUT_STRATEGY_HASH }), /strategy-hash-mismatch/u);
  assert.throws(() => resolvePaperSpec({ spec: { version: 2, holding: "multi_day" }, expectedStrategyHash: "a".repeat(64) }), /invalid-spec/u);
  const ok = run(S0, DS, { spec: custom, expectedStrategyHash: hashMdSpec(custom) });
  assert.equal(ok.sheet.frozenSeq876, false);
  assert.equal(ok.sheet.picks.length, 10);
  // Date guards: no dev / holdout session, enough warmup, D must be a cached session.
  assert.throws(() => assertPaperDate("2026-11-20", "x"), /holdout-end/u);
  assert.throws(() => runPaperPicker({ dataset: { ...DS, dates: tradingSessions("2026-11-02", SESSIONS) }, date: "2026-12-01", inceptionDate: "2026-11-23" }), /holdout-end/u);
  assert.throws(() => runPaperPicker({ dataset: DS, date: dateOf(20), inceptionDate: dateOf(5) }), /insufficient-warmup/u);
  assert.throws(() => runPaperPicker({ dataset: DS, date: "2026-11-28", inceptionDate: dateOf(S0) }), /not-a-cached-session/u);
  assert.throws(() => runPaperPicker({ dataset: DS, date: dateOf(S0), inceptionDate: dateOf(S0 + 1) }), /inception-after-target/u);
  assert.throws(() => run(22, DS, { capital: -1 }), /capital/u);
  // Paper data guard: cached sessions only after the holdout end and <= D; lookback inputs (dev end, D].
  const g = paperGuard("2026-12-10");
  assert.throws(() => g("2026-11-20", "cache-session"), /holdout-end/u);
  assert.throws(() => g("2026-12-11", "cache-session"), /after-target-date/u);
  assert.doesNotThrow(() => g("2026-11-23", "cache-session"));
  assert.doesNotThrow(() => g("2026-11-10", "bar-session"));
  assert.throws(() => g("2025-12-31", "bar-session"));
  assert.throws(() => g("2026-12-11", "range-session"));
  assert.ok(PAPER_DAILY_FROM > "2026-01-01");
  assert.ok(paperRanges("2026-12-10").every((x) => x.calendarFrom <= "2026-12-10"));
});

test("(e) aggregate-only: summary / ledger / stdout carry zero tickers, ids or prices; pick sheet is private and outside the repo", async () => {
  const r = run(24);
  const names = [...DS.symbols.keys(), ...DS.symbols.values()];
  assertPaperAggregateOnly(r.summary, names);
  for (const row of r.ledgerRows) assertPaperAggregateOnly(row, names);
  const leaky = { ...r.summary, extra: { ticker: "ZQA0X" } };
  assert.throws(() => assertPaperAggregateOnly(leaky, names));
  assert.throws(() => assertPaperAggregateOnly({ ...r.summary, note: `buy ${[...DS.symbols.values()][0]}` }, names), /contains-a-ticker/u);
  const md = formatPaperPickSheetMarkdown(r.sheet, r.ledgerRows);
  assert.ok(md.includes("PAPER_SHADOW_ONLY") && md.includes(r.sheet.picks[0]!.ticker), "private sheet has the tickers");
  const tmp = mkdtempSync(join(tmpdir(), "paper-picker-"));
  try {
    const logs: string[] = [];
    const out = join(tmp, "out");
    const argv = ["run", "--date", dateOf(24), "--inception", dateOf(S0), "--data-dir", join(tmp, "data"), "--out-dir", out];
    await paperMain(argv, { log: (s) => logs.push(s), loadData: async () => DS });
    await paperMain(["run", "--date", dateOf(26), "--inception", dateOf(S0), "--data-dir", join(tmp, "data"), "--out-dir", out], { log: (s) => logs.push(s), loadData: async () => DS });
    const text = logs.join("\n");
    for (const n of names) assert.ok(!text.includes(n), "stdout never names a security");
    assert.ok(!/\$\d|referencePrice|stopPrice/u.test(text));
    for (const l of formatPaperSummaryLines(r.summary)) assert.ok(!names.some((n) => l.includes(n)));
    const files = readdirSync(out).sort();
    assert.deepStrictEqual(files, [`pick-sheet-${dateOf(24)}.json`, `pick-sheet-${dateOf(24)}.md`, `pick-sheet-${dateOf(26)}.json`, `pick-sheet-${dateOf(26)}.md`, "paper-ledger.jsonl", `summary-${dateOf(24)}.json`, `summary-${dateOf(26)}.json`].sort());
    assert.equal(statSync(join(out, `pick-sheet-${dateOf(24)}.json`)).mode & 0o777, 0o600);
    const summaryText = readFileSync(join(out, `summary-${dateOf(26)}.json`), "utf8");
    for (const n of names) assert.ok(!summaryText.includes(n));
    const ledgerText = readFileSync(join(out, "paper-ledger.jsonl"), "utf8");
    for (const n of names) assert.ok(!ledgerText.includes(n));
    assert.deepStrictEqual(verifyPaperLedgerText(ledgerText).problems, []);
    assert.equal(verifyPaperLedgerText(ledgerText).rows.length, 26 - S0);
    const checked = await paperMain(["check-ledger", "--ledger", join(out, "paper-ledger.jsonl")], { log: () => undefined });
    assert.deepStrictEqual(checked, { rows: 26 - S0 });
    writeFileSync(join(out, "paper-ledger.jsonl"), ledgerText.replace(/"netReturn":(-?[0-9.e-]+)/u, '"netReturn":0.123'));
    await assert.rejects(() => paperMain(["check-ledger", "--ledger", join(out, "paper-ledger.jsonl")], { log: () => undefined }), /ledger-invalid/u);
    // Private outputs can never be written inside the repo.
    await assert.rejects(() => paperMain(["run", "--date", dateOf(24), "--inception", dateOf(S0), "--data-dir", join(tmp, "data"), "--out-dir", "src/tmp-paper"], { loadData: async () => DS }), /inside-repo/u);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------------------------- (f)
test("(f) paper modules: no network write, broker or subprocess path; only the CLI's sync uses the READ-only R2 client", () => {
  for (const f of ["paper-md.ts", "paper-md-data.ts", "paper-fs.ts", "paper-picker-cli.ts"]) {
    const src = readFileSync(join("src/autoresearch-intraday", f), "utf8");
    assert.ok(!/\bfetch\(|https?:\/\/|r2-write|R2WriteClient|PutObject|putObject|child_process|\.put\(/u.test(src), `${f}: no network write / subprocess`);
    if (f !== "paper-picker-cli.ts") assert.ok(!/process\.env|r2-read-client|ReadOnlyR2Client/u.test(src), `${f}: no env / R2 client`);
  }
  const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> };
  assert.equal(pkg.scripts["autoresearch:intraday-paper-picker"], "tsx src/autoresearch-intraday/paper-picker-cli.ts");
});
