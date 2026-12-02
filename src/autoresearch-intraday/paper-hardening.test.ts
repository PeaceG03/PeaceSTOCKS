/**
 * Paper picker hardening + daily usability (docs/AUTORESEARCH_INTRADAY_DESIGN.md 8.12): M1 real-path outside-repo check, M2
 * 0700 / 0600 permissions under umask 022, M3 atomic writes, strict --capital, ledger session contiguity, REBALANCE vs HOLD,
 * open current-month (tenmin-daily) + top-500 loading without a sealed manifest, the Markdown sheet, and the workflow policy.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { assertDispatchOnly, assertReadOnlyResearchWorkflow, workflowJobs, workflowTriggers } from "../autoresearch-workflow-policy";
import { cell } from "./columnar";
import { MAX_BARS } from "./constants";
import { assertOutsideRepoReal, ensurePrivateDir, realResolve, writeFileAtomicPrivate } from "./paper-fs";
import {
  appendPaperLedger,
  assertPaperAggregateOnly,
  formatPaperPickSheetMarkdown,
  isTradingSession,
  nextTradingSession,
  runPaperPicker,
  truncateColumnar,
  verifyPaperLedgerText,
  type PaperDataset,
} from "./paper-md";
import { allowedPaperSyncKey, loadPaperDataset, syncPaperData } from "./paper-md-data";
import { mirrorToDisk, NOT_DONE_DAY, PAPER_FIXTURE_IDS, PAPER_FIXTURE_INCEPTION, PAPER_FIXTURE_N, paperFixtureSymbol, paperRemoteFixture } from "./paper-md-fixture";
import { paperMain, parsePaperArgs, parsePaperCapital } from "./paper-picker-cli";
import { linkedRandomColumnar } from "./test-fixtures";

const REPO = resolve(".");
const tradingSessions = (start: string, count: number): string[] => {
  const out = [start];
  while (out.length < count) out.push(nextTradingSession(out.at(-1)!));
  return out;
};
const synthetic = (): PaperDataset => {
  const e = linkedRandomColumnar({ sessions: 40, slots: 30, seed: 876, driftScale: 0.0004 });
  const ids = Array.from({ length: 30 }, (_, k) => `PSEC${String(k).padStart(3, "0")}`);
  return { dates: tradingSessions("2026-11-23", 40), engine: e, slotIds: Array.from({ length: 40 }, () => ids), symbols: new Map(ids.map((id, k) => [id, `ZT${k}Q`] as const)) };
};
const DS = synthetic();

// ------------------------------------------------------------------------------------------------------------- M1
test("M1: real-path outside-repo check refuses a symlink into the repo and a <repo>/..privateX sibling-looking path", () => {
  const tmp = mkdtempSync(join(tmpdir(), "paper-m1-"));
  try {
    const fakeRepo = join(tmp, "repo");
    mkdirSync(join(fakeRepo, "src"), { recursive: true });
    symlinkSync(join(fakeRepo, "src"), join(tmp, "lnk"));
    assert.throws(() => assertOutsideRepoReal(join(tmp, "lnk", "newa", "newb"), fakeRepo), /inside-repo/u, "symlink into the repo + new segments");
    assert.throws(() => assertOutsideRepoReal(join(fakeRepo, "..privateX", "o"), fakeRepo), /inside-repo/u, "a child literally named ..privateX");
    assert.throws(() => assertOutsideRepoReal(fakeRepo, fakeRepo), /inside-repo/u);
    assert.throws(() => assertOutsideRepoReal(join(fakeRepo, "a", "b"), fakeRepo), /inside-repo/u);
    // The repo reached through a symlinked root is still the repo.
    symlinkSync(fakeRepo, join(tmp, "repo-link"));
    assert.throws(() => assertOutsideRepoReal(join(fakeRepo, "x"), join(tmp, "repo-link")), /inside-repo/u);
    // A dangling symlink could later be pointed into the repo: refused.
    symlinkSync(join(tmp, "nowhere"), join(tmp, "dangling"));
    assert.throws(() => realResolve(join(tmp, "dangling", "x")), /dangling-symlink/u);
    // Real outside paths pass (including the repo's parent and siblings).
    assert.doesNotThrow(() => assertOutsideRepoReal(join(tmp, "out", "a"), fakeRepo));
    assert.doesNotThrow(() => assertOutsideRepoReal(join(tmp, "repoX", "o"), fakeRepo));
    assert.doesNotThrow(() => assertOutsideRepoReal(tmp, fakeRepo));
    // The real repo: the CLI refuses an out-dir symlinked into it.
    symlinkSync(join(REPO, "src"), join(tmp, "repo-src"));
    assert.throws(() => assertOutsideRepoReal(join(tmp, "repo-src", "newa", "newb"), REPO), /inside-repo/u);
    assert.throws(() => assertOutsideRepoReal(join(REPO, "..privateX", "o"), REPO), /inside-repo/u);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------------------------------------------- M2 + M3
test("M2: under umask 022 the out-dir is 0700 and every private file is 0600", () => {
  const old = process.umask(0o022);
  const tmp = mkdtempSync(join(tmpdir(), "paper-m2-"));
  try {
    const dir = join(tmp, "a", "private");
    ensurePrivateDir(dir);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    mkdirSync(join(tmp, "loose"), { mode: 0o755 });
    ensurePrivateDir(join(tmp, "loose"));
    assert.equal(statSync(join(tmp, "loose")).mode & 0o777, 0o700, "a pre-existing out-dir is tightened");
    writeFileAtomicPrivate(join(dir, "f.json"), "{}\n");
    assert.equal(statSync(join(dir, "f.json")).mode & 0o777, 0o600);
    writeFileSync(join(dir, "old.md"), "x", { mode: 0o644 });
    writeFileAtomicPrivate(join(dir, "old.md"), "y");
    assert.equal(statSync(join(dir, "old.md")).mode & 0o777, 0o600, "an overwritten 0644 file ends 0600");
  } finally {
    process.umask(old);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("M3: atomic write via <path>.tmp.<pid>.<random> + rename; a crash before the rename leaves the old ledger intact", () => {
  const tmp = mkdtempSync(join(tmpdir(), "paper-m3-"));
  try {
    const file = join(tmp, "paper-ledger.jsonl");
    const runA = runPaperPicker({ dataset: DS, date: DS.dates[20]!, inceptionDate: DS.dates[12]! });
    const good = appendPaperLedger("", runA.ledgerRows).text;
    writeFileAtomicPrivate(file, good);
    const runB = runPaperPicker({ dataset: DS, date: DS.dates[24]!, inceptionDate: DS.dates[12]! });
    const next = appendPaperLedger(good, runB.ledgerRows).text;
    let seenTmp = "";
    assert.throws(() =>
      writeFileAtomicPrivate(file, next, {
        beforeRename: (t) => {
          seenTmp = t;
          assert.match(t, new RegExp(`^${file.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\.tmp\\.${process.pid}\\.[0-9a-f]{12}$`, "u"));
          assert.equal(readFileSync(t, "utf8"), next, "temp file fully written before the rename");
          assert.equal(statSync(t).mode & 0o777, 0o600);
          throw new Error("simulated crash");
        },
      }),
    /simulated crash/u);
    assert.equal(readFileSync(file, "utf8"), good, "old ledger untouched");
    assert.deepStrictEqual(verifyPaperLedgerText(readFileSync(file, "utf8")).problems, [], "no partial-last-line");
    assert.ok(!existsSync(seenTmp), "temp file cleaned up");
    assert.deepStrictEqual(readdirSync(tmp), ["paper-ledger.jsonl"]);
    writeFileAtomicPrivate(file, next);
    assert.deepStrictEqual(verifyPaperLedgerText(readFileSync(file, "utf8")).problems, []);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("M3 via the CLI: a crash on the last (ledger) write leaves the previous ledger valid; reports never half-written", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "paper-m3cli-"));
  try {
    const out = join(tmp, "out");
    const base = ["run", "--inception", DS.dates[12]!, "--data-dir", join(tmp, "data"), "--out-dir", out];
    await paperMain(["run", "--date", DS.dates[18]!, ...base.slice(1)], { log: () => undefined, loadData: async () => DS });
    const ledger = join(out, "paper-ledger.jsonl");
    const before = readFileSync(ledger, "utf8");
    await assert.rejects(
      () => paperMain(["run", "--date", DS.dates[22]!, ...base.slice(1)], { log: () => undefined, loadData: async () => DS, writeHooks: { beforeRename: (t) => { if (t.includes("paper-ledger")) throw new Error("crash"); } } }),
      /crash/u,
    );
    assert.equal(readFileSync(ledger, "utf8"), before);
    assert.deepStrictEqual(verifyPaperLedgerText(before).problems, []);
    assert.ok(readdirSync(out).every((f) => !f.includes(".tmp.")), "no temp leftovers");
    for (const f of readdirSync(out)) assert.equal(statSync(join(out, f)).mode & 0o777, 0o600, f);
    assert.equal(statSync(out).mode & 0o777, 0o700);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------------------------------------- strict capital
test("strict --capital: plain positive decimals only", () => {
  for (const ok of ["100000", "2500.50", "1", "0.5", "1000000000"]) assert.equal(parsePaperCapital(ok), Number(ok), ok);
  for (const bad of ["0x10", "1e5", "1E5", "NaN", "Infinity", "-100", "+100", "0", "0.0", "", " 100", "100 ", "1,000", "null", "1000000001", ".5", "5.", "١٠٠"])
    assert.throws(() => parsePaperCapital(bad), /INTRADAY_PAPER_ARG:capital/u, JSON.stringify(bad));
  assert.throws(() => parsePaperCapital(undefined), /capital/u);
  assert.throws(() => parsePaperArgs(["run", "--date", "2026-12-10", "--inception", "2026-12-09", "--data-dir", "/tmp/a", "--out-dir", "/tmp/b", "--capital", "0x10"]), /capital/u);
});

// ---------------------------------------------------------------------------------------------- ledger contiguity
test("ledger session contiguity: first row is inception, each next row is the next NYSE session (no skipped trading days)", () => {
  assert.equal(nextTradingSession("2026-11-25"), "2026-11-27", "Thanksgiving skipped");
  assert.equal(nextTradingSession("2026-12-24"), "2026-12-28", "Christmas + weekend skipped");
  assert.equal(nextTradingSession("2026-12-31"), "2027-01-04", "New Year skipped");
  assert.equal(isTradingSession("2026-11-26"), false);
  const rows = runPaperPicker({ dataset: DS, date: DS.dates[24]!, inceptionDate: DS.dates[12]! }).ledgerRows;
  const full = appendPaperLedger("", rows);
  assert.deepStrictEqual(full.rows.map((r) => r.date), DS.dates.slice(12, 24));
  // A gap (a skipped trading day) is refused on append ...
  assert.throws(() => appendPaperLedger("", [...rows.slice(0, 3), ...rows.slice(4)]), /ledger-session-gap/u);
  assert.throws(() => appendPaperLedger(appendPaperLedger("", rows.slice(0, 3)).text, rows.slice(4)), /ledger-session-gap/u);
  // ... and a first row other than the inception session.
  assert.throws(() => appendPaperLedger("", rows.slice(1)), /first-row-not-inception/u);
  // ... and caught by the verifier on an existing file (rows re-chained so only the gap is wrong).
  const lines = full.text.trimEnd().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  const gapped = appendPaperLedger("", rows.slice(0, 2)).text + `${JSON.stringify({ ...lines[3]!, seq: 2, prevHash: JSON.parse(full.text.split("\n")[1]!).rowHash })}\n`;
  assert.ok(verifyPaperLedgerText(gapped).problems.some((p) => p.includes("session-gap")));
  // The dataset itself must be contiguous NYSE sessions.
  assert.throws(() => runPaperPicker({ dataset: { ...DS, dates: [...DS.dates.slice(0, 5), ...tradingSessions(nextTradingSession(DS.dates[5]!), 35)] }, date: DS.dates[20]!, inceptionDate: DS.dates[12]! }), /session-gap-before/u);
});

// ---------------------------------------------------------------------------------------------- REBALANCE vs HOLD
test("REBALANCE (held, share count changes) vs HOLD (held, unchanged share count)", () => {
  let sawRebalance = false;
  let sawHold = false;
  for (const s of [22, 32]) {
    const r = runPaperPicker({ dataset: DS, date: DS.dates[s]!, inceptionDate: DS.dates[12]! });
    assert.equal(r.sheet.rebalanceDay, true);
    for (const p of r.sheet.picks) {
      if (p.action === "REBALANCE") {
        sawRebalance = true;
        assert.ok(p.currentWeight > 0 && p.targetWeight > 0 && p.tradeShares !== 0 && p.targetShares !== p.currentShares);
      }
      if (p.action === "HOLD") {
        sawHold = true;
        assert.ok(p.currentWeight > 0 && p.targetWeight > 0 && p.tradeShares === 0);
      }
    }
    assert.equal(r.summary.actionCounts.rebalance, r.sheet.picks.filter((p) => p.action === "REBALANCE").length);
  }
  assert.ok(sawRebalance, "a rebalance day resizes held names");
  const quiet = runPaperPicker({ dataset: DS, date: DS.dates[25]!, inceptionDate: DS.dates[12]! });
  for (const p of quiet.sheet.picks) if (p.action !== "STOP_EXIT") {
    assert.equal(p.action, "HOLD", "non-rebalance day: unchanged shares are HOLD");
    sawHold = true;
  }
  assert.ok(sawHold);
});

// ------------------------------------------------------------------------------------------------ Markdown sheet
test("Markdown pick sheet: NOT PROVEN header, date, hash, capital, action table, assumptions and ledger summary", () => {
  const r = runPaperPicker({ dataset: DS, date: DS.dates[22]!, inceptionDate: DS.dates[12]! });
  const md = formatPaperPickSheetMarkdown(r.sheet, r.ledgerRows);
  assert.match(md, /^# PAPER \/ SHADOW ONLY — NOT PROVEN — pick sheet for 2026-12-/u);
  assert.ok(md.includes(r.sheet.strategyHash) && md.includes("(frozen seq 876)"));
  assert.match(md, /\| Paper capital \| \$100,000\.00 /u);
  assert.match(md, /Execution delay: 3 ten-minute bars .* costs 15 bps per side; .* penalty 50 bps/u);
  assert.match(md, /\| Action \| Ticker \| Weight now → target \| Shares now → target \(trade\) \| Ref price \| Stop price \(pct\) \| Score \(rank\) \| Cost bps \|/u);
  const rows = md.split("\n").filter((l) => /^\| \*\*(BUY|REBALANCE|SELL|STOP_EXIT|HOLD)\*\* \|/u.test(l));
  assert.equal(rows.length, r.sheet.picks.length);
  const order = rows.map((l) => /\*\*([A-Z_]+)\*\*/u.exec(l)![1]!);
  const rank = ["BUY", "REBALANCE", "SELL", "STOP_EXIT", "HOLD"];
  assert.deepStrictEqual(order, [...order].sort((a, b) => rank.indexOf(a) - rank.indexOf(b)), "grouped BUY, REBALANCE, SELL, STOP_EXIT, HOLD");
  for (const p of r.sheet.picks) assert.ok(md.includes(`| ${p.ticker} |`));
  assert.match(md, /## Paper ledger\n\| Sessions \| Through \| Equity \| Cumulative \| Equal-weight \| Excess \| Max drawdown \| Stop-outs \| Costs \|/u);
  assert.match(md, /mode PAPER_SHADOW_ONLY; paperOnly true; proven false; liveReady false; sealedHoldoutCleared false; delistedCoverage MISSING; survivorshipDisclosure true/u);
  const first = runPaperPicker({ dataset: DS, date: DS.dates[12]!, inceptionDate: DS.dates[12]! });
  assert.match(formatPaperPickSheetMarkdown(first.sheet, first.ledgerRows), /No completed paper session yet/u);
});

// -------------------------------------------------------------------- open current-month + top500 + sync + causality
test("daily usability: open Nov-Dec range (tenmin-daily objects, NO sealed manifest), top-500 lookback, sync, zero lookahead", async () => {
  const remote = await paperRemoteFixture();
  const tmp = mkdtempSync(join(tmpdir(), "paper-open-"));
  try {
    const root = join(tmp, "mirror");
    await mirrorToDisk(remote, root);
    assert.ok(!existsSync(join(root, "permanent/tenmin-reply-dust/2026-11-01_2026-12-31/manifest.json")), "the current range is NOT sealed");
    const ds = await loadPaperDataset(root, "2026-12-31", { n: PAPER_FIXTURE_N });
    assert.equal(ds.meta.sessionDate, "2026-12-22", "last completed session before the not-done day");
    assert.ok(ds.meta.droppedOpenSessions >= 1);
    assert.ok(!ds.dates.includes(NOT_DONE_DAY) && ds.dates.every((d) => d > "2026-11-20" && d <= "2026-12-22"));
    assert.equal(ds.dates[0], "2026-11-23");
    assert.ok(ds.meta.counts.openDailySessions > 0 && ds.meta.counts.sealedRangeSessions > 0, "open daily objects + sealed Sep-Oct lookback");
    assert.ok(ds.engine.coverage!.validBars! > 0);
    // Top-500 source for the lookback days <= 2026-11-20 gives the same bars here (the fixture stores identical replies).
    const top = await loadPaperDataset(root, "2026-12-31", { n: PAPER_FIXTURE_N, source: "top500" });
    assert.ok(top.meta.counts.top500Sessions > 0 && top.meta.counts.sealedRangeSessions === 0);
    assert.deepStrictEqual(top.engine.close, ds.engine.close);
    assert.deepStrictEqual(top.engine.volZ, ds.engine.volZ);
    // Zero lookahead: as of an earlier date, the cached sessions are an exact prefix (nothing later read).
    const early = await loadPaperDataset(root, "2026-12-18", { n: PAPER_FIXTURE_N });
    assert.equal(early.meta.sessionDate, "2026-12-18");
    assert.deepStrictEqual(truncateColumnar(ds.engine, early.engine.sessionCount).close, early.engine.close);
    assert.deepStrictEqual(truncateColumnar(ds.engine, early.engine.sessionCount).volZ, early.engine.volZ);
    // A real daily pick sheet on open current-month data.
    const run = runPaperPicker({ dataset: ds, date: ds.meta.sessionDate, inceptionDate: PAPER_FIXTURE_INCEPTION });
    assert.equal(run.sheet.date, "2026-12-22");
    assert.ok(run.sheet.picks.length > 0 && run.sheet.picks.every((p) => p.ticker === paperFixtureSymbol(p.securityId)));
    assert.equal(run.ledgerRows.length, ds.dates.indexOf("2026-12-22") - ds.dates.indexOf(PAPER_FIXTURE_INCEPTION));
    assertPaperAggregateOnly(run.summary, [...PAPER_FIXTURE_IDS, ...PAPER_FIXTURE_IDS.map(paperFixtureSymbol)]);
    const N = ds.engine.slots;
    const k = Number(PAPER_FIXTURE_IDS.indexOf(run.sheet.picks[0]!.securityId));
    assert.ok(ds.slotIds.at(-1)!.includes(run.sheet.picks[0]!.securityId) && k >= 0 && Number.isFinite(ds.engine.close[cell(N, ds.engine.sessionCount - 1, 18, ds.slotIds.at(-1)!.indexOf(run.sheet.picks[0]!.securityId))]!));
    void MAX_BARS;
    // Read-only sync of exactly the paper inputs reproduces the dataset.
    const logs: string[] = [];
    const dest = join(tmp, "synced");
    const counts = await syncPaperData({ reader: remote, dest, date: "2026-12-31", repoRoot: REPO, n: PAPER_FIXTURE_N, log: (s) => logs.push(s) });
    assert.ok(counts.openDailyIndexes! > 0 && counts.sealedRanges! === 1 && counts.pages! > 0);
    assert.ok(!existsSync(join(dest, "permanent/daily-bars/2026-05.jsonl")), "months outside the paper window are never synced");
    const again = await loadPaperDataset(dest, "2026-12-31", { n: PAPER_FIXTURE_N });
    assert.deepStrictEqual(again.engine.close, ds.engine.close);
    assert.deepStrictEqual(again.dates, ds.dates);
    for (const id of [...PAPER_FIXTURE_IDS, ...PAPER_FIXTURE_IDS.map(paperFixtureSymbol)]) assert.ok(!logs.join("\n").includes(id));
    assert.equal(allowedPaperSyncKey("permanent/tenmin-reply-dust/2026-11-01_2026-12-31/daily/2026-12-01.json", "2026-12-31"), true);
    assert.equal(allowedPaperSyncKey("permanent/tenmin-reply-dust/2026-07-01_2026-08-31/manifest.json", "2026-12-31"), false);
    assert.equal(allowedPaperSyncKey("permanent/daily-bars/2026-05.jsonl", "2026-12-31"), false);
    assert.equal(allowedPaperSyncKey("permanent/../secret", "2026-12-31"), false);
    await assert.rejects(() => syncPaperData({ reader: remote, dest: join(REPO, "tmp-paper-sync"), date: "2026-12-31", repoRoot: REPO }), /inside-repo/u);
    await assert.rejects(() => loadPaperDataset(root, "2026-11-20"), /holdout-end/u);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------- workflow policy
test("intraday-paper-picker.yml: dispatch-only, no schedule, main only, contents read, no ${{ }} in run bodies, aggregate-only artifact", () => {
  const file = ".github/workflows/intraday-paper-picker.yml";
  const c = readFileSync(file, "utf8");
  assertDispatchOnly(file, c);
  assertReadOnlyResearchWorkflow(file, c);
  assert.deepStrictEqual([...workflowTriggers(c).matchAll(/^ {2}([a-z_]+):/gmu)].map((m) => m[1]), ["workflow_dispatch"]);
  assert.doesNotMatch(c, /^\s*schedule:/mu);
  assert.doesNotMatch(c, /cron/u);
  assert.match(c, /\npermissions:\n {2}contents: read\n/u);
  assert.doesNotMatch(c, /contents: write|id-token|pull-requests: write|actions: write/u);
  const jobs = workflowJobs(c);
  assert.deepStrictEqual(jobs.map((j) => j.name), ["intraday-paper-picker"]);
  assert.match(c, /\n {4}if: \$\{\{ github\.ref == 'refs\/heads\/main' \}\}\n/u);
  assert.match(c, /\n {4}environment: site\n/u);
  // Zero ${{ }} inside any run: body (inputs only through env:).
  const lines = c.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^(\s*)(?:- )?run: ?(.*)$/u.exec(lines[i]!);
    if (!m) continue;
    const indent = m[1]!.length;
    const body = [m[2]!];
    for (let j = i + 1; j < lines.length && (lines[j]!.trim() === "" || lines[j]!.search(/\S/u) > indent + 2); j += 1) body.push(lines[j]!);
    assert.ok(!body.join("\n").includes("${{"), `run body at line ${i + 1}`);
  }
  // Read-only R2, no write secret, no Massive key, no push, no dispatch, no ledger commit.
  assert.doesNotMatch(c, /R2_ACCESS_KEY_ID|R2_SECRET_ACCESS_KEY|MASSIVE_API_KEY|git push|gh workflow run|gh pr|git commit/u);
  assert.match(c, /paper-picker-cli\.ts sync --date "\$AS_OF_DATE" --data-dir "\$RUNNER_TEMP\/intraday-paper-data" --tenmin-source "\$TENMIN_SOURCE"/u);
  assert.match(c, /--out-dir "\$RUNNER_TEMP\/intraday-paper-private"/u);
  // The artifact folder only receives the aggregate summary + ledger, each re-checked; the pick sheet never leaves the runner temp.
  assert.match(c, /check-summary --file "\$f"/u);
  assert.match(c, /check-ledger --ledger intraday-paper-picker-report\/paper-ledger\.jsonl/u);
  assert.match(c, /path: intraday-paper-picker-report\/\n/u);
  assert.doesNotMatch(c, /path: .*intraday-paper-private/u);
  assert.ok(c.indexOf("Aggregate-only + honesty-stamp artifact check") < c.indexOf("Upload aggregate paper summary"));
  assert.doesNotMatch(c, /unseal|holdout-eval|confirm/iu);
  // health.yml stays the ONLY scheduled workflow.
  const scheduled = readdirSync(".github/workflows").filter((f) => /^on:[\s\S]*?^ {2}schedule:/mu.test(readFileSync(join(".github/workflows", f), "utf8").split(/^jobs:/mu)[0]!));
  assert.deepStrictEqual(scheduled, ["health.yml"]);
});
