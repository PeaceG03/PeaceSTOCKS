/**
 * eq_intraday_10m_v1 dev CLI (PAPER / RESEARCH ONLY: zero live orders, proven false, liveReady false, sealedHoldoutTouched false).
 *
 *   run   --data-dir <research-r2-sync dir> --out-dir <dir outside the repo> [--tenmin-dir <local mirror of permanent/tenmin-reply-dust>]
 *         [--start-date D] [--end-date D]
 *   check --file <report.json>
 *
 * Order of operations: (1) any end date after 2026-08-26 is refused, (2) the --out-dir is checked (repo path / symlink refused), and only then
 * (3) any data file or store key is opened. 10-minute bars come from a local mirror or, when the read-only R2 env vars exist, from
 * ReadOnlyR2Client (GET / HEAD / LIST only, key allow-list). The report is aggregate-only (no per-day rows, prices or ids).
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ReadOnlyR2Client } from "../r2-read-client";
import { buildDays, decideStatus, evaluateSymbol, toGateMetrics, type DevStatus, type SymbolEvaluation } from "./control";
import { assertDevEnd, assertDevStart, FileReadStore, loadDaily, loadTenMin, type ReadStore, type TenMinLoad } from "./data";
import { FROZEN_SPEC, FROZEN_SPEC_HASH, SPEC_ID, assertFrozenSpec, refuse } from "./spec";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
export const REPORT_SCHEMA = "eq-intraday-10m-dev-report-v1" as const;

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
  "Massive aggregate timestamps are bar START times (verified in src/intraday.ts); the 09:50 bar spans 09:50-10:00 ET and the 15:50 bar 15:50-16:00 ET.",
  "The signal uses the close of the 15:20 bar (known at 15:30:00) and enters at the open of the 15:30 bar; the live feed is 15-minute delayed, so this is a research-only simulation, not an executable live rule.",
  "Prior regular close, dividends and splits come from the daily-bar store and corporate-actions.jsonl (unadjusted daily closes; ex-date cash is subtracted from the prior close).",
  "QQQ and IWM are non-gating replications; only SPY decides the status.",
  "Early-close days are skipped and counted; the skip rate is skipped sessions over calendar trading sessions after the 20-session daily warmup.",
  "proven false, liveReady false: a DEV_PASS would only earn a separately approved, one-shot sealed-holdout run.",
];

export interface SymbolReport {
  symbol: string;
  gating: boolean;
  status: DevStatus;
  gates: SymbolEvaluation["decision"]["gates"];
  reasons: string[];
  coverage: SymbolEvaluation["coverage"];
  tenMin: Omit<TenMinLoad["stats"], never>;
  daily: { rows: number; dividendDates: number; splitDates: number; securityIdCount: number };
  metrics: SymbolEvaluation["metrics"];
}

export interface DevReport {
  schema: typeof REPORT_SCHEMA;
  specId: typeof SPEC_ID;
  specHash: string;
  proven: false;
  liveReady: false;
  liveOrders: 0;
  paperResearchOnly: true;
  sealedHoldoutTouched: false;
  window: { startDate: string; endDate: string; sealedHoldoutFrom: string; spentWindowsExcluded: string[] };
  tenMinSource: "r2-read-only" | "local-mirror" | "none";
  primary: SymbolReport;
  replications: SymbolReport[];
  status: DevStatus;
  caveats: string[];
}

export async function runDev(opts: { dataDir: string; outDir: string; store: ReadStore | undefined; source: DevReport["tenMinSource"]; startDate?: string; endDate?: string; decode?: (b: Uint8Array) => Uint8Array }): Promise<DevReport> {
  const specHash = assertFrozenSpec();
  const startDate = assertDevStart(opts.startDate ?? FROZEN_SPEC.split.devStartDate);
  const endDate = assertDevEnd(opts.endDate ?? FROZEN_SPEC.split.devEndDate);
  const outDir = assertOutDirSafe(opts.outDir);
  const symbols = [FROZEN_SPEC.universe.primary, ...FROZEN_SPEC.universe.nonGatingReplications];
  const daily = await loadDaily(opts.dataDir, symbols, { startDate, endDate });
  const reports: SymbolReport[] = [];
  for (const symbol of symbols) {
    const d = daily.bySymbol.get(symbol)!;
    const ids = new Set(daily.securityIds.get(symbol) ?? []);
    const tm: TenMinLoad = opts.store
      ? await loadTenMin(opts.store, symbol, ids, { startDate, endDate, ...(opts.decode ? { decode: opts.decode } : {}) })
      : { days: new Map(), stats: { rangesSeen: 0, rangesSealed: 0, rangesUnsealed: 0, filesRead: 0, filesSkippedAfterEnd: 0, securityIdMismatchFiles: 0, rowsDroppedAfterCutoff: 0, firstDate: undefined, lastDate: undefined, sessions: 0 } };
    const build = buildDays(d, tm.days, { from: startDate, to: endDate });
    const ev = evaluateSymbol(symbol, symbol === FROZEN_SPEC.universe.primary, build);
    reports.push({ symbol, gating: ev.gating, status: ev.status, gates: ev.decision.gates, reasons: ev.decision.reasons, coverage: ev.coverage, tenMin: tm.stats, daily: { rows: d.rows.size, dividendDates: d.dividends.size, splitDates: d.splits.size, securityIdCount: ids.size }, metrics: ev.metrics });
  }
  const primary = reports[0]!;
  const report: DevReport = {
    schema: REPORT_SCHEMA,
    specId: SPEC_ID,
    specHash,
    proven: false,
    liveReady: false,
    liveOrders: 0,
    paperResearchOnly: true,
    sealedHoldoutTouched: false,
    window: { startDate, endDate, sealedHoldoutFrom: FROZEN_SPEC.split.sealedHoldoutFrom, spentWindowsExcluded: FROZEN_SPEC.split.spentEquitiesWindows.map((w) => `${w.from}..${w.to}`) },
    tenMinSource: opts.source,
    primary,
    replications: reports.slice(1),
    status: primary.status,
    caveats: CAVEATS,
  };
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "eq-intraday-10m-dev.json"), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(outDir, "eq-intraday-10m-dev.md"), renderMarkdown(report));
  return report;
}

const bps = (x: number): string => (Number.isFinite(x) ? `${(x * 1e4).toFixed(2)} bp` : "n/a");
const num = (x: number, d = 2): string => (Number.isFinite(x) ? x.toFixed(d) : "n/a");

export function renderMarkdown(r: DevReport): string {
  const sym = (s: SymbolReport): string[] => {
    const m = s.metrics;
    const c = s.coverage;
    const head = `### ${s.symbol} (${s.gating ? "gating" : "non-gating replication"}): ${s.status}`;
    const cov = `10-minute sessions with any bar ${c.tenMinSessionsWithAnyBar} of ${c.denominator} calendar sessions after warmup (first eligible ${c.firstEligibleDate ?? "n/a"}); skipped ${c.skipped} (${(c.skipRate * 100).toFixed(2)}%): ${Object.entries(c.skips).map(([k, v]) => `${k} ${v}`).join(", ")}; liquidity-ineligible ${c.liquidityIneligible}. 10-minute span ${s.tenMin.firstDate ?? "n/a"}..${s.tenMin.lastDate ?? "n/a"}, ranges sealed ${s.tenMin.rangesSealed}/${s.tenMin.rangesSeen}.`;
    if (!m) return [head, cov, ""];
    return [
      head,
      cov,
      `Valid days ${m.nValid} (signal ${m.nSig}, other ${m.nOther}). M_s ${bps(m.Ms)} (2x: ${bps(m.Ms2x)}), Control B M_all ${bps(m.Mall)} (2x: ${bps(m.Mall2x)}), Control A mean ${bps(m.controlA.mean)}, p95 ${bps(m.controlA.p95)}, p=${num(m.controlA.pValue, 4)}.`,
      `D ${bps(m.D)} (gross signal ${bps(m.meanGrossSignal)} vs other ${bps(m.meanGrossOther)}), NW(5) t(D) ${num(m.ntD.t)} (one-sided p ${num(m.ntD.pOneSided, 4)}); NW t(M_s) ${num(m.ntMs.t)}; bootstrap 95% CI D ${bps(m.bootstrap.D.ci95[0])}..${bps(m.bootstrap.D.ci95[1])}, M_s ${bps(m.bootstrap.Ms.ci95[0])}..${bps(m.bootstrap.Ms.ci95[1])}.`,
      `Halves D: ${bps(m.halves.first)} / ${bps(m.halves.second)}; D without top-5 days: overall ${bps(m.removeTop5.overall)}, signal ${bps(m.removeTop5.signal)}. Ex-ante MDE ${bps(m.mde.value)} (sigma_r ${bps(m.mde.sigmaR)}; ${m.mde.formula}).`,
      `Exits: ${Object.entries(m.exitKinds).map(([k, v]) => `${k} ${v}`).join(", ")}. Gates: ${JSON.stringify(s.gates)}${s.reasons.length ? `; ${s.reasons.join("; ")}` : ""}.`,
      "",
    ];
  };
  return [
    `# ${r.specId} dev report (paper / research only)`,
    "",
    `**Status: ${r.status}** (SPY decides) · proven: false · liveReady: false · live orders: 0 · sealed holdout touched: false`,
    `specHash \`${r.specHash}\` · dev window ${r.window.startDate}..${r.window.endDate} · 10-minute source: ${r.tenMinSource} · spent windows excluded: ${r.window.spentWindowsExcluded.join(", ")}; sealed holdout from ${r.window.sealedHoldoutFrom} (never read).`,
    "",
    ...sym(r.primary),
    ...r.replications.flatMap(sym),
    "## Caveats",
    ...r.caveats.map((c) => `- ${c}`),
    "",
  ].join("\n");
}

const FORBIDDEN_KEYS = /^(ticker|tickers|securityId|securityIds|listingId|price|prices|days|dailyRows)$/u;
const DATE_IN_STRING = /\b(20\d{2}-\d{2}-\d{2})\b/gu;
const ALLOWED_LATE_DATE_KEYS = new Set(["sealedHoldoutFrom", "spentWindowsExcluded"]);

/** Aggregate-only validator: stamps, spec hash, no ids / per-day rows, no date after the dev end outside the declared window fields, status recomputed. */
export function checkReport(text: string): { ok: true } {
  const r = JSON.parse(text) as DevReport;
  if (r.schema !== REPORT_SCHEMA) refuse("check:schema");
  if (r.specId !== SPEC_ID || r.specHash !== FROZEN_SPEC_HASH) refuse("check:spec-hash");
  if (r.proven !== false || r.liveReady !== false || r.liveOrders !== 0 || r.sealedHoldoutTouched !== false || r.paperResearchOnly !== true) refuse("check:stamps");
  if (r.window.endDate > FROZEN_SPEC.split.devEndDate) refuse("check:end-date-after-dev-end");
  let visited = 0;
  const walk = (v: unknown, path: string, key: string): void => {
    visited += 1;
    if (visited > 50_000) refuse("check:too-large");
    if (typeof v === "string") {
      if (/sec_[0-9a-f]{12,}|lst_[0-9a-f]{12,}/u.test(v)) refuse(`check:identifier:${path}`);
      if (!ALLOWED_LATE_DATE_KEYS.has(key) && !path.includes("spentWindowsExcluded")) for (const m of v.matchAll(DATE_IN_STRING)) if (m[1]! > FROZEN_SPEC.split.devEndDate && !/^(?:eq_|spec)/u.test(v)) refuse(`check:date-after-dev-end:${path}`);
    } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`, key));
    else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        if (FORBIDDEN_KEYS.test(k)) refuse(`check:forbidden-key:${path}.${k}`);
        walk(x, `${path}.${k}`, k);
      }
    }
  };
  walk(r, "$", "");
  for (const s of [r.primary, ...r.replications]) {
    for (const d of [s.coverage.firstEligibleDate, s.tenMin.firstDate, s.tenMin.lastDate]) if (typeof d === "string" && d > FROZEN_SPEC.split.devEndDate) refuse("check:coverage-date-after-dev-end");
    if (s.gating !== (s.symbol === FROZEN_SPEC.universe.primary)) refuse("check:gating-flag");
    if (s.metrics) {
      const m = s.metrics;
      const again = decideStatus(toGateMetrics({ skipped: s.coverage.skipped, denominator: s.coverage.denominator }, m));
      if (again.status !== s.status) refuse(`check:status-mismatch:${s.symbol}`);
    } else if (s.status !== "INVALID" && s.status !== "INSUFFICIENT") refuse(`check:status-without-metrics:${s.symbol}`);
  }
  if (r.status !== r.primary.status) refuse("check:status-not-primary");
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
    const f = a.get("file");
    if (!f) return refuse("check:--file required");
    checkReport(readFileSync(f, "utf8"));
    console.log("eq-intraday-10m check: ok (aggregate-only, stamps, spec hash, status recomputed)");
    return;
  }
  if (cmd !== "run") return refuse("usage: run|check");
  const a = parseArgs(rest, ["data-dir", "out-dir", "tenmin-dir", "start-date", "end-date"]);
  const dataDir = a.get("data-dir");
  const outDir = a.get("out-dir");
  if (!dataDir || !outDir) return refuse("run:--data-dir and --out-dir required");
  // Pre-read guards, in this order: dev end, dev start, out-dir. Nothing below has opened a file yet.
  assertDevEnd(a.get("end-date") ?? FROZEN_SPEC.split.devEndDate);
  assertDevStart(a.get("start-date") ?? FROZEN_SPEC.split.devStartDate);
  assertOutDirSafe(outDir);
  const env = process.env;
  let store: ReadStore | undefined;
  let source: DevReport["tenMinSource"] = "none";
  const mirror = a.get("tenmin-dir");
  if (mirror) {
    store = new FileReadStore(mirror);
    source = "local-mirror";
  } else if (env.PEACESTOCKS_R2_ACCOUNT_ID && env.PEACESTOCKS_R2_BUCKET && env.PEACESTOCKS_R2_READ_ACCESS_KEY_ID && env.PEACESTOCKS_R2_READ_SECRET_ACCESS_KEY) {
    const r2 = new ReadOnlyR2Client({ accountId: env.PEACESTOCKS_R2_ACCOUNT_ID, bucket: env.PEACESTOCKS_R2_BUCKET, accessKeyId: env.PEACESTOCKS_R2_READ_ACCESS_KEY_ID, secretAccessKey: env.PEACESTOCKS_R2_READ_SECRET_ACCESS_KEY });
    store = { get: (k) => r2.get(k), head: (k) => r2.head(k), list: (p) => r2.list(p) };
    source = "r2-read-only";
  }
  const startDate = a.get("start-date");
  const endDate = a.get("end-date");
  const report = await runDev({ dataDir, outDir, store, source, ...(startDate ? { startDate } : {}), ...(endDate ? { endDate } : {}) });
  console.log(`eq-intraday-10m dev run: status=${report.status} source=${report.tenMinSource} nSig=${report.primary.metrics?.nSig ?? 0} specHash=${report.specHash}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
}
