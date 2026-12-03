// etf_trend_rot_v1 dev run: refuses sealed dates and unsafe --out-dir BEFORE any fetch; aggregate-only JSON + Markdown report.
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MAX_CAGR_DIFF_BPS, reconcileSymbol, type EtfReconcile } from "./reconcile";
import { buildCalendar, decideGates, evaluateAll, type CaseDetail, type FullEvaluation, type GateInput, type Gates, type Prices } from "./simulator";
import { ASSETS, DEV_END_DATE, FROZEN_SPEC, FROZEN_SPEC_HASH, SPEC_ID, assertDevDate, assertFrozenSpec, refuse, type Asset } from "./spec";
import { fetchBothSources, type FetchOptions } from "./sources";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const REPORT_SCHEMA = "etf-trend-rot-dev-report-v1" as const;

export function assertOutDirSafe(outDir: string, repoRoot: string = REPO_ROOT): string {
  const abs = resolve(outDir);
  if (existsSync(abs) && lstatSync(abs).isSymbolicLink()) return refuse(`out-dir-symlink:${outDir}`);
  let probe = abs;
  while (!existsSync(probe) && dirname(probe) !== probe) probe = dirname(probe);
  const real = join(realpathSync(probe), relative(probe, abs));
  const rel = relative(realpathSync(repoRoot), real);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) return refuse(`out-dir-in-repo:${outDir}`);
  return abs;
}

export const CAVEATS = [
  "Both sources are Yahoo Finance endpoints (query1 adjclose vs query2 raw close + dividend events rebuilt by us): this checks the vendor's adjustment arithmetic, not the vendor's data. No second vendor is reachable without an API key or a bot-check bypass.",
  "First decision month is derived from data (10 month-end closes for all six ETFs, counting GLD's partial first month), not assumed.",
  "The last execution is the first trading day of 2019-12; the final period is marked at the last 2019 close. No 2020 row is requested or read.",
  "Max drawdown and Sharpe use execution-date period returns, not daily returns.",
  "The tax statistic is informational and not gating.",
  "proven false, liveReady false: a DEV_PASS would only earn a separately approved, one-shot sealed-holdout run.",
] as const;

export interface DevReport {
  schema: typeof REPORT_SCHEMA;
  specId: typeof SPEC_ID;
  specHash: string;
  proven: false;
  liveReady: false;
  liveOrders: 0;
  paperResearchOnly: true;
  sealedHoldoutTouched: false;
  window: { endDate: string; sealedHoldout: string };
  sources: { a: string; b: string; independence: string; requests: number; maxCagrDiffBps: number };
  data: { perEtf: EtfReconcile[]; firstDateByEtf: Record<string, string>; rowsDroppedAfterCutoff: number; nullRows: number; reconciliationOk: boolean };
  calendar: Pick<FullEvaluation, "firstCommonDate" | "commonTradingDays" | "firstDecisionMonth" | "firstExecDate" | "finalMarkDate" | "decisionsCount" | "calendarDays"> | null;
  results: { x1: CaseDetail; x2: CaseDetail; ex2008: FullEvaluation["ex2008"]; tax: FullEvaluation["tax"]; avgMonthlyTurnover: number; onShare: Record<string, number>; gateInput: GateInput } | null;
  gates: Gates | null;
  reasons: string[];
  status: "DATA_DIVERGENCE" | "DEV_PASS" | "DEV_KILL";
  caveats: string[];
}

export interface RunOptions {
  outDir: string;
  rawDir?: string;
  endDate?: string;
  fetchOptions?: FetchOptions;
}

export async function runDev(opts: RunOptions): Promise<DevReport> {
  const endDate = assertDevDate(opts.endDate ?? DEV_END_DATE, "end-date"); // first: before any fetch or file access
  const specHash = assertFrozenSpec();
  const outDir = assertOutDirSafe(opts.outDir);
  const rawDir = opts.rawDir ? assertOutDirSafe(opts.rawDir) : undefined;
  const src = await fetchBothSources(endDate, opts.fetchOptions);
  if (rawDir) {
    mkdirSync(rawDir, { recursive: true });
    for (const s of ASSETS) {
      writeFileSync(join(rawDir, `A_${s}.json`), src.rawA.get(s)!);
      writeFileSync(join(rawDir, `B_${s}.json`), src.rawB.get(s)!);
    }
  }
  // series for the simulation: source A adjclose on dates present in BOTH sources
  const prices = {} as Prices;
  const firstDateByEtf: Record<string, string> = {};
  for (const s of ASSETS) {
    const a = src.a.get(s)!;
    const bDates = new Set(src.b.get(s)!.rows.map((r) => r.date));
    prices[s] = new Map(a.rows.filter((r) => bDates.has(r.date)).map((r) => [r.date, r.adjclose] as const));
    firstDateByEtf[s] = a.rows[0]?.date ?? "none";
  }
  const cal = buildCalendar(prices);
  let evaluation: FullEvaluation | undefined;
  let perEtf: EtfReconcile[] = [];
  let reconciliationOk = false;
  let dropped = 0;
  let nulls = 0;
  for (const s of ASSETS) {
    dropped += src.a.get(s)!.droppedAfterCutoff + src.b.get(s)!.droppedAfterCutoff;
    nulls += src.a.get(s)!.nullRows + src.b.get(s)!.nullRows;
  }
  if (cal.months.length >= 12) {
    // the dev window for the CAGR comparison is first execution date .. final mark
    const first = cal.firstDay[10]!;
    const last = cal.dates.at(-1)!;
    perEtf = ASSETS.map((s) => reconcileSymbol(s, src.a.get(s)!, src.b.get(s)!, first, last));
    reconciliationOk = perEtf.every((e) => e.ok);
    if (reconciliationOk) evaluation = evaluateAll(prices, cal);
  }
  const decision = evaluation ? decideGates(evaluation.gateInput) : undefined;
  const report: DevReport = {
    schema: REPORT_SCHEMA,
    specId: SPEC_ID,
    specHash,
    proven: false,
    liveReady: false,
    liveOrders: 0,
    paperResearchOnly: true,
    sealedHoldoutTouched: false,
    window: { endDate, sealedHoldout: FROZEN_SPEC.split.sealedHoldout },
    sources: { a: FROZEN_SPEC.data.sourceA, b: FROZEN_SPEC.data.sourceB, independence: FROZEN_SPEC.data.independence, requests: ASSETS.length * 2, maxCagrDiffBps: MAX_CAGR_DIFF_BPS },
    data: { perEtf, firstDateByEtf, rowsDroppedAfterCutoff: dropped, nullRows: nulls, reconciliationOk },
    calendar: evaluation
      ? { firstCommonDate: evaluation.firstCommonDate, commonTradingDays: evaluation.commonTradingDays, firstDecisionMonth: evaluation.firstDecisionMonth, firstExecDate: evaluation.firstExecDate, finalMarkDate: evaluation.finalMarkDate, decisionsCount: evaluation.decisionsCount, calendarDays: evaluation.calendarDays }
      : null,
    results: evaluation ? { x1: evaluation.cases.x1, x2: evaluation.cases.x2, ex2008: evaluation.ex2008, tax: evaluation.tax, avgMonthlyTurnover: evaluation.avgMonthlyTurnover, onShare: evaluation.onShare, gateInput: evaluation.gateInput } : null,
    gates: decision?.gates ?? null,
    reasons: decision?.reasons ?? (reconciliationOk ? [] : ["two-source reconciliation failed closed"]),
    status: decision ? decision.status : "DATA_DIVERGENCE",
    caveats: [...CAVEATS],
  };
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "etf-trend-rot-dev.json"), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(outDir, "etf-trend-rot-dev.md"), renderMarkdown(report));
  return report;
}

const pct = (x: number): string => (Number.isFinite(x) ? `${(x * 100).toFixed(2)}%` : "NaN");
const num = (x: number, d = 3): string => (Number.isFinite(x) ? x.toFixed(d) : "NaN");

export function renderMarkdown(r: DevReport): string {
  const L: string[] = [`# etf_trend_rot_v1 dev report: ${r.status}`, "", `specHash \`${r.specHash}\``, `proven ${r.proven}, liveReady ${r.liveReady}, sealedHoldoutTouched ${r.sealedHoldoutTouched}, dev end ${r.window.endDate}`, ""];
  L.push("## Two-source reconciliation", "", `Source A: ${r.sources.a}`, `Source B: ${r.sources.b}`, `Independence: ${r.sources.independence}`, "", "| ETF | first date | dates A | dates B | sym diff | CAGR A | CAGR B | diff bps/yr | ok |", "|---|---|---|---|---|---|---|---|---|");
  for (const e of r.data.perEtf) L.push(`| ${e.symbol} | ${r.data.firstDateByEtf[e.symbol]} | ${e.datesA} | ${e.datesB} | ${e.dateSymmetricDifference} | ${pct(e.cagrA)} | ${pct(e.cagrB)} | ${num(e.diffBpsPerYear, 3)} | ${e.ok} |`);
  L.push("", `rows dropped after the dev end: ${r.data.rowsDroppedAfterCutoff}; null rows: ${r.data.nullRows}`, "");
  if (r.calendar && r.results) {
    const c = r.calendar;
    L.push("## Calendar", "", `first common date ${c.firstCommonDate}; ${c.commonTradingDays} common trading days; first decision month ${c.firstDecisionMonth}; first execution ${c.firstExecDate}; final mark ${c.finalMarkDate}; ${c.decisionsCount} periods; ${c.calendarDays} calendar days`, "");
    for (const k of ["x1", "x2"] as const) {
      const x = r.results[k];
      L.push(`## ${k === "x1" ? "3 bps/side (1x)" : "6 bps/side (2x)"}`, "", "| series | CAGR | Sharpe (excess SHY) | Sharpe raw | max DD | total return |", "|---|---|---|---|---|---|");
      for (const [n, m] of [["strategy", x.strat], ["SPY buy and hold", x.spy], ["60/40", x.sixty], ["5-ETF EW no trend", x.ew], ["SHY", x.shy]] as const) L.push(`| ${n} | ${pct(m.cagr)} | ${num(m.sharpe)} | ${num(m.sharpeRaw)} | ${pct(m.mdd)} | ${pct(m.totalReturn)} |`);
      L.push("", `timing null (${x.nullShifts} exact circular shifts): p90 ${num(x.nullP90)}, p-value ${num(x.nullP, 4)}, mean ${num(x.nullShiftSharpes.mean)}, max ${num(x.nullShiftSharpes.max)}`, "");
    }
    L.push("## Other", "", `2008 removed (${r.results.ex2008.periodsRemoved} periods): strategy Sharpe ${num(r.results.ex2008.strat)} vs 60/40 ${num(r.results.ex2008.sixty)}`, `avg monthly turnover (sum |dw|): ${num(r.results.avgMonthlyTurnover)}`, `share of realized positive gains held < 365 days (informational): ${pct(r.results.tax.shortTermShareOfPositiveGains)}`, `ON share: ${Object.entries(r.results.onShare).map(([k, v]) => `${k} ${pct(v)}`).join(", ")}`, "");
  }
  L.push("## Gates", "", r.gates ? Object.entries(r.gates).map(([k, v]) => `- ${k}: ${v ? "pass" : "FAIL"}`).join("\n") : "- not evaluated (data check failed closed)", "", ...r.reasons.map((x) => `- ${x}`), "", "## Caveats", ...r.caveats.map((c) => `- ${c}`), "");
  return L.join("\n");
}

const FORBIDDEN_KEYS = /^(prices|series|rows|days|dailyRows|monthlyReturns|periods|weights)$/u;
const DATE_IN_STRING = /\b(20\d{2}-\d{2}-\d{2})\b/gu;

/** Aggregate-only validator: stamps, spec hash, no per-day or per-period series, no date after the dev end, status recomputed from the stored gate inputs. */
export function checkReport(text: string): { ok: true } {
  const r = JSON.parse(text) as DevReport;
  if (r.schema !== REPORT_SCHEMA) refuse("check:schema");
  if (r.specId !== SPEC_ID || r.specHash !== FROZEN_SPEC_HASH) refuse("check:spec-hash");
  if (r.proven !== false || r.liveReady !== false || r.liveOrders !== 0 || r.sealedHoldoutTouched !== false || r.paperResearchOnly !== true) refuse("check:stamps");
  if (typeof r.window?.endDate !== "string" || r.window.endDate > DEV_END_DATE) refuse("check:end-date-after-dev-end");
  let visited = 0;
  const walk = (v: unknown, path: string): void => {
    visited += 1;
    if (visited > 20_000) refuse("check:too-large");
    if (typeof v === "string") {
      for (const m of v.matchAll(DATE_IN_STRING)) if (m[1]! > DEV_END_DATE) refuse(`check:date-after-dev-end:${path}`);
    } else if (Array.isArray(v)) {
      if (v.length > 200) refuse(`check:array-too-long:${path}`);
      v.forEach((x, i) => walk(x, `${path}[${i}]`));
    } else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        if (FORBIDDEN_KEYS.test(k)) refuse(`check:forbidden-key:${path}.${k}`);
        walk(x, `${path}.${k}`);
      }
    }
  };
  walk(r, "$");
  if (r.data.rowsDroppedAfterCutoff < 0 || !Number.isInteger(r.data.rowsDroppedAfterCutoff)) refuse("check:dropped-count");
  if (r.status === "DATA_DIVERGENCE") {
    if (r.results !== null || r.gates !== null || r.data.reconciliationOk) refuse("check:divergence-shape");
  } else {
    if (!r.results || !r.gates || !r.data.reconciliationOk || !r.data.perEtf.every((e) => e.ok && e.diffBpsPerYear <= MAX_CAGR_DIFF_BPS)) return refuse("check:status-without-evaluation");
    const again = decideGates(r.results.gateInput);
    if (again.status !== r.status || JSON.stringify(again.gates) !== JSON.stringify(r.gates)) refuse("check:status-mismatch");
  }
  return { ok: true };
}

function parseArgs(argv: string[], allowed: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i];
    const v = argv[i + 1];
    if (!k || !k.startsWith("--") || !allowed.includes(k.slice(2)) || v === undefined) return refuse(`unknown-or-incomplete-arg:${k ?? ""}`);
    out.set(k.slice(2), v);
  }
  return out;
}

export async function main(argv: string[]): Promise<void> {
  const [cmd, ...rest] = argv;
  if (cmd === "check") {
    const a = parseArgs(rest, ["file"]);
    const file = a.get("file");
    if (!file) return refuse("check:--file-required");
    checkReport(readFileSync(file, "utf8"));
    console.log("etf-trend-rot check: aggregate-only report valid");
    return;
  }
  if (cmd !== "run") return refuse("usage:run|check");
  const a = parseArgs(rest, ["out-dir", "raw-dir", "end-date"]);
  const endDate = a.get("end-date");
  if (endDate !== undefined) assertDevDate(endDate, "end-date"); // before anything else
  const outDir = a.get("out-dir");
  if (!outDir) return refuse("run:--out-dir-required");
  assertOutDirSafe(outDir);
  const rawDir = a.get("raw-dir");
  const report = await runDev({ outDir, ...(rawDir ? { rawDir } : {}), ...(endDate ? { endDate } : {}) });
  console.log(`etf-trend-rot dev run: status=${report.status} specHash=${report.specHash}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
}
