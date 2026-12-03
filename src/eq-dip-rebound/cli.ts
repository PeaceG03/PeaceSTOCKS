/**
 * eq_dip_rebound_v1 dev CLI (PAPER / RESEARCH ONLY: zero live orders, proven false, liveReady false).
 *
 *   run   --data-dir <dir> --out-dir <dir outside the repo> [--start-date D] [--end-date D] [--delisted-catalog-file F]
 *   check --file <report.json>
 *
 * Sealed-holdout guard: any end date after the frozen dev end (2026-08-26) is refused before a file is opened. The delisted catalog is read
 * through ReadOnlyR2Client (GET/HEAD only, manifest key allow-list) when the read-only R2 env vars exist; otherwise delistedCoverage is
 * MISSING and the verdict fails closed. The report is aggregate-only (no tickers, security ids or prices).
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { catalogManifestKey } from "../delisted-survivorship/store";
import { ReadOnlyR2Client } from "../r2-read-client";
import { summarize, scanMarket, type Summary } from "./control";
import { assertDevEnd, assertDevStart, loadMarket, type LoadStats } from "./data";
import { MISSING_CATALOG, readDelistedCatalog, survivorshipAudit, type DelistedCatalog, type SurvivorshipAudit } from "./delisted";
import { simulatePortfolio, type PortfolioReport } from "./simulator";
import { FROZEN_SPEC, FROZEN_SPEC_HASH, SPEC_ID, assertFrozenSpec, refuse } from "./spec";
import { decideVerdict } from "./stats";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
export const REPORT_SCHEMA = "eq-dip-rebound-dev-report-v1" as const;

export interface DevReport {
  schema: typeof REPORT_SCHEMA;
  specId: typeof SPEC_ID;
  specHash: string;
  proven: false;
  liveReady: false;
  liveOrders: 0;
  paperResearchOnly: true;
  sealedHoldoutTouched: false;
  window: { startDate: string; endDate: string; firstScanDate: string | undefined; lastScanDate: string | undefined; sealedHoldoutFrom: string; spentWindowsExcluded: string[] };
  data: LoadStats;
  universe: { scanDates: number; avgEligible: number; avgTier1: number; avgTier2: number; everEligible: number; counts: Record<string, number> };
  signals: { qualifying: number; taken: number; earningsProxySkippedCount: number; earningsCalendarAvailable: false; tradeExitReasons: Record<string, number> };
  portfolio: PortfolioReport;
  survivorship: SurvivorshipAudit;
  summary: Summary;
  verdict: Summary["verdict"]["verdict"];
  caveats: string[];
}

export function assertOutDirSafe(outDir: string, repoRoot: string = REPO_ROOT): string {
  const abs = resolve(outDir);
  if (existsSync(abs) && lstatSync(abs).isSymbolicLink()) return refuse(`out-dir-symlink:${outDir}`);
  let probe = abs;
  while (!existsSync(probe) && dirname(probe) !== probe) probe = dirname(probe);
  const real = join(realpathSync(probe), relative(probe, abs));
  const repoReal = realpathSync(repoRoot);
  const rel = relative(repoReal, real);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) return refuse(`out-dir-in-repo:${outDir}`);
  return abs;
}

export const CAVEATS = [
  "R2 daily bars start 2024-10-07; with >= 252 prior bars the first signal date is about 2025-10, so the dev window is roughly ten months of one regime.",
  "At most two calendar years (2025, 2026) enter the dev-year rule; the primary non-overlapping sample is small, so the stamped MDE is large next to the +0.0025 gate.",
  "No earnings calendar is stored: the proxy skips signals whose day-t 1-day return is below -15% and logs the count.",
  "assetType separates STOCK from ETF only; ADRs and funds-as-stocks cannot be excluded.",
  "Delisted bars come from the daily-bar store (grouped-daily includes later-delisted names); acquisitions cannot be told from failures, so delistings exit at the last traded price.",
  "Daily-only run: the optional 10-minute first-bar cost calibration was not applied.",
  "proven false, liveReady false: a DEV_PASS only earns one later, separately approved, one-shot sealed-holdout run.",
];

export async function runDev(opts: { dataDir: string; outDir: string; startDate?: string; endDate?: string; catalog: DelistedCatalog }): Promise<DevReport> {
  const specHash = assertFrozenSpec();
  const startDate = assertDevStart(opts.startDate ?? FROZEN_SPEC.split.devStartDate);
  const endDate = assertDevEnd(opts.endDate ?? FROZEN_SPEC.split.devEndDate);
  const outDir = assertOutDirSafe(opts.outDir);
  const loaded = await loadMarket(opts.dataDir, { startDate, endDate });
  const scan = scanMarket(loaded.market);
  const audit = survivorshipAudit({ catalog: opts.catalog, windowFrom: scan.universe.firstScanDate, windowTo: endDate, loadedIds: loaded.loadedIds, everEligibleIds: scan.universe.everEligibleIds, inactiveIds: loaded.inactiveIds });
  const summary = summarize(scan, audit.delistedCoverage);
  const portfolio = simulatePortfolio(scan.portfolioTrades, loaded.market.sessions.length);
  const u = scan.universe;
  const report: DevReport = {
    schema: REPORT_SCHEMA,
    specId: SPEC_ID,
    specHash,
    proven: false,
    liveReady: false,
    liveOrders: 0,
    paperResearchOnly: true,
    sealedHoldoutTouched: false,
    window: { startDate, endDate, firstScanDate: u.firstScanDate, lastScanDate: u.lastScanDate, sealedHoldoutFrom: FROZEN_SPEC.split.sealedHoldout.from, spentWindowsExcluded: FROZEN_SPEC.split.spentEquitiesWindows.map((w) => `${w.from}..${w.to}`) },
    data: loaded.stats,
    universe: { scanDates: u.scanDates, avgEligible: u.avgEligible, avgTier1: u.avgTier1, avgTier2: u.avgTier2, everEligible: u.everEligible, counts: { ...u.counts } },
    signals: { qualifying: scan.signalsQualifying, taken: scan.signalsTaken, earningsProxySkippedCount: scan.earningsProxySkippedCount, earningsCalendarAvailable: false, tradeExitReasons: scan.tradeReasons },
    portfolio,
    survivorship: audit,
    summary,
    verdict: summary.verdict.verdict,
    caveats: CAVEATS,
  };
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "eq-dip-rebound-dev.json"), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(outDir, "eq-dip-rebound-dev.md"), renderMarkdown(report));
  return report;
}

const pct = (x: number): string => (Number.isFinite(x) ? `${(x * 100).toFixed(3)}%` : "n/a");
const num = (x: number, d = 2): string => (Number.isFinite(x) ? x.toFixed(d) : "n/a");

export function renderMarkdown(r: DevReport): string {
  const s = r.summary;
  const row = (name: string, c: Summary["primary"]["vsA"], m: number): string => `| ${name} | ${c.n} | ${pct(c.mean)} | ${pct(c.se)} | ${num(c.t)} | ${pct(c.ci95[0])}..${pct(c.ci95[1])} | ${pct(m)} |`;
  return [
    `# ${r.specId} dev report (paper / research only)`,
    "",
    `**Verdict: ${r.verdict}** · proven: false · liveReady: false · live orders: 0 · sealed holdout touched: false`,
    `specHash \`${r.specHash}\``,
    `Dev window ${r.window.startDate}..${r.window.endDate} (first scan ${r.window.firstScanDate ?? "n/a"}, last ${r.window.lastScanDate ?? "n/a"}); sealed holdout from ${r.window.sealedHoldoutFrom} (never read); spent windows excluded: ${r.window.spentWindowsExcluded.join(", ")}.`,
    "",
    "## Primary (non-overlapping every 5th scan date, phase 0, 1x costs)",
    "| vs | dates | mean net excess/trade | SE | clustered t | 95% CI | MDE (2.8 x SE) |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    row("Control A (matched random)", s.primary.vsA, s.primary.mdeVsA),
    row("Control B (equal-weight universe)", s.primary.vsB, s.primary.mdeVsB),
    "",
    `Mean net per trade: signal ${pct(s.primary.meanSignalNet)}, Control A ${pct(s.primary.meanControlANet)}, Control B ${pct(s.primary.meanControlBNet)}. At 2x costs: excess vs A ${pct(s.primaryTwoX.vsA.mean)}, vs B ${pct(s.primaryTwoX.vsB.mean)}.`,
    "",
    "## Secondary diagnostics (all signal dates)",
    `Newey-West lag 5: vs A t=${num(s.secondary.neweyWestVsA.t)} (SE ${pct(s.secondary.neweyWestVsA.se)}), vs B t=${num(s.secondary.neweyWestVsB.t)} (SE ${pct(s.secondary.neweyWestVsB.se)}).`,
    `Block bootstrap (block ${s.secondary.bootstrapVsA.blockSize}, ${s.secondary.bootstrapVsA.resamples} resamples) 95% CI: vs A ${pct(s.secondary.bootstrapVsA.ci95[0])}..${pct(s.secondary.bootstrapVsA.ci95[1])}, vs B ${pct(s.secondary.bootstrapVsB.ci95[0])}..${pct(s.secondary.bootstrapVsB.ci95[1])}.`,
    "",
    "## Per calendar year (primary sample, 1x costs)",
    "| year | dates | excess vs A | excess vs B |",
    "| --- | --- | --- | --- |",
    ...s.perYear.map((y) => `| ${y.year} | ${y.n} | ${pct(y.vsA)} | ${pct(y.vsB)} |`),
    `Positive years vs A ${s.positiveYears.vsA}/${s.devYears}, vs B ${s.positiveYears.vsB}/${s.devYears} (required ${s.verdict.requiredPositiveYears}).`,
    "",
    "## Exploratory SPY regime (not a gate)",
    `SPY > SMA200: primary n=${s.regime.spyAboveSma200.primaryN}, excess vs A ${pct(s.regime.spyAboveSma200.primaryVsA)}, vs B ${pct(s.regime.spyAboveSma200.primaryVsB)}. SPY <= SMA200: primary n=${s.regime.spyAtOrBelowSma200.primaryN}, excess vs A ${pct(s.regime.spyAtOrBelowSma200.primaryVsA)}, vs B ${pct(s.regime.spyAtOrBelowSma200.primaryVsB)}.`,
    "",
    "## Universe, signals, survivorship",
    `Scan dates ${r.universe.scanDates}; avg eligible ${num(r.universe.avgEligible, 0)} (tier 1 ${num(r.universe.avgTier1, 0)}, tier 2 ${num(r.universe.avgTier2, 0)}); ever eligible ${r.universe.everEligible}.`,
    `Qualifying signals ${r.signals.qualifying}, taken ${r.signals.taken}, earnings-proxy skipped ${r.signals.earningsProxySkippedCount} (no earnings calendar available).`,
    `Exit reasons: ${Object.entries(r.signals.tradeExitReasons).map(([k, v]) => `${k} ${v}`).join(", ") || "none"}.`,
    `delistedCoverage **${r.survivorship.delistedCoverage}** (${r.survivorship.reason}); required delisted ${r.survivorship.delistedRequired}, with bars ${r.survivorship.delistedWithBars} (${pct(r.survivorship.delistedCoverageShare)}); delisted ever eligible ${r.survivorship.delistedEverEligible} (${pct(r.survivorship.delistedShareOfEverEligible)} of ever eligible); master-INACTIVE ever eligible ${r.survivorship.masterInactiveEverEligible} (${pct(r.survivorship.masterInactiveShareOfEverEligible)}).`,
    `Cash account (1/20 slots, T+1): entries taken ${r.portfolio.entriesTaken}, skipped unsettled ${r.portfolio.entriesSkippedUnsettledCash}, skipped no cash ${r.portfolio.entriesSkippedNoCash}, avg utilization ${pct(r.portfolio.avgCashUtilization)}, total return ${pct(r.portfolio.totalReturn)}.`,
    "",
    `Gate: ${JSON.stringify(s.verdict.gates)}. ${s.verdict.reasons.length ? `Reasons: ${s.verdict.reasons.join("; ")}.` : "All gates pass."}`,
    "",
    "## Caveats",
    ...r.caveats.map((c) => `- ${c}`),
    "",
  ].join("\n");
}

const FORBIDDEN_KEYS = /^(ticker|tickers|symbol|symbols|securityId|securityIds|listingId|price|prices|picks)$/u;
const WALK_LIMIT = 100_000;

/** Aggregate-only validator: stamps, spec hash, dev end, no identifiers, verdict recomputed from the stored numbers. */
export function checkReport(text: string): { ok: true } {
  const r = JSON.parse(text) as DevReport;
  if (r.schema !== REPORT_SCHEMA) refuse("check:schema");
  if (r.specId !== SPEC_ID || r.specHash !== FROZEN_SPEC_HASH) refuse("check:spec-hash");
  if (r.proven !== false || r.liveReady !== false || r.liveOrders !== 0 || r.sealedHoldoutTouched !== false || r.paperResearchOnly !== true) refuse("check:stamps");
  if (r.window.endDate > FROZEN_SPEC.split.devEndDate) refuse("check:end-date-after-dev-end");
  if (r.window.lastScanDate !== undefined && r.window.lastScanDate > FROZEN_SPEC.split.devEndDate) refuse("check:scan-date-after-dev-end");
  let visited = 0;
  const walk = (v: unknown, path: string): void => {
    visited += 1;
    if (visited > WALK_LIMIT) refuse("check:too-large");
    if (typeof v === "string") {
      if (/sec_[0-9a-f]{12,}|lst_[0-9a-f]{12,}/u.test(v)) refuse(`check:identifier:${path}`);
    } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
    else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        if (FORBIDDEN_KEYS.test(k)) refuse(`check:forbidden-key:${path}.${k}`);
        walk(x, `${path}.${k}`);
      }
    }
  };
  walk(r, "$");
  const s = r.summary;
  const again = decideVerdict({ primary: [s.primary.vsA, s.primary.vsB], twoX: [s.primaryTwoX.vsA.mean, s.primaryTwoX.vsB.mean], positiveYears: [s.positiveYears.vsA, s.positiveYears.vsB], devYears: s.devYears, delistedCoverage: r.survivorship.delistedCoverage });
  if (again.verdict !== r.verdict || s.verdict.verdict !== r.verdict) refuse("check:verdict-mismatch");
  if (r.survivorship.delistedCoverage === "MISSING" && r.verdict !== "DEV_KILL") refuse("check:missing-coverage-not-killed");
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
    console.log("eq-dip-rebound check: ok (aggregate-only, stamps, spec hash, verdict recomputed)");
    return;
  }
  if (cmd !== "run") return refuse("usage: run|check");
  const a = parseArgs(rest, ["data-dir", "out-dir", "start-date", "end-date", "delisted-catalog-file"]);
  const dataDir = a.get("data-dir");
  const outDir = a.get("out-dir");
  if (!dataDir || !outDir) return refuse("run:--data-dir and --out-dir required");
  assertDevEnd(a.get("end-date") ?? FROZEN_SPEC.split.devEndDate);
  assertOutDirSafe(outDir);
  let catalog: DelistedCatalog = MISSING_CATALOG("no-catalog-source");
  const file = a.get("delisted-catalog-file");
  const env = process.env;
  if (file) {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as DelistedCatalog["listings"];
    catalog = { present: parsed.length > 0, listings: parsed, ...(parsed.length ? {} : { reason: "catalog-file-empty" }) };
  } else if (env.PEACESTOCKS_R2_ACCOUNT_ID && env.PEACESTOCKS_R2_BUCKET && env.PEACESTOCKS_R2_READ_ACCESS_KEY_ID && env.PEACESTOCKS_R2_READ_SECRET_ACCESS_KEY) {
    const r2 = new ReadOnlyR2Client({ accountId: env.PEACESTOCKS_R2_ACCOUNT_ID, bucket: env.PEACESTOCKS_R2_BUCKET, accessKeyId: env.PEACESTOCKS_R2_READ_ACCESS_KEY_ID, secretAccessKey: env.PEACESTOCKS_R2_READ_SECRET_ACCESS_KEY });
    catalog = await readDelistedCatalog({ get: (key) => (key === catalogManifestKey() ? r2.get(key) : Promise.reject(new Error("EQ_DIP_REFUSED:key-not-allow-listed"))) });
  }
  const startDate = a.get("start-date");
  const endDate = a.get("end-date");
  const report = await runDev({ dataDir, outDir, catalog, ...(startDate ? { startDate } : {}), ...(endDate ? { endDate } : {}) });
  console.log(`eq-dip-rebound dev run: verdict=${report.verdict} delistedCoverage=${report.survivorship.delistedCoverage} dates=${report.summary.nonOverlappingDateCount} specHash=${report.specHash}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
}
