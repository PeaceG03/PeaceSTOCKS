/**
 * Aggregate-only baseline artifact and GitHub step summary.
 *
 * Refuses to write a summary or output copy when the report contains per-security fields
 * (tickers, security IDs, FIGIs, prices/bars) or when the development run evaluated the
 * sealed held-out window (>= 2026-08-27).
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const AGGREGATE_ONLY_LEAK = "AGGREGATE_ONLY_LEAK";
export const DEV_BASELINE_NOT_SEALED = "DEV_BASELINE_NOT_SEALED";
export const DEFAULT_HELDOUT_START = "2026-08-27";

const FORBIDDEN_KEY =
  /^(securityIds?|tickers?|symbols?|currentSymbol|figis?|compositeFigi|shareClassFigi|cusip|isin|ids|open|close|high|low|volume|price|candidates)$/iu;
const FORBIDDEN_TEXT = /\b(securityId|currentSymbol|ticker|figi|cusip|isin)\b/iu;
const FIGI_TOKEN = /\bBBG[A-Z0-9]{9,}\b/u;

export function assertAggregateOnly(value: unknown, path = "$"): void {
  if (typeof value === "string") {
    if (FORBIDDEN_TEXT.test(value) || FIGI_TOKEN.test(value)) {
      throw new Error(`${AGGREGATE_ONLY_LEAK}:${path}`);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const [i, item] of value.entries()) assertAggregateOnly(item, `${path}[${i}]`);
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (FORBIDDEN_KEY.test(key)) throw new Error(`${AGGREGATE_ONLY_LEAK}:${path}.${key}`);
      assertAggregateOnly(item, `${path}.${key}`);
    }
  }
}

interface DateWindow {
  from: string;
  to: string;
}

function asWindow(value: unknown): DateWindow | undefined {
  if (!value || typeof value !== "object") return undefined;
  const from = (value as { from?: unknown }).from;
  const to = (value as { to?: unknown }).to;
  if (typeof from !== "string" || typeof to !== "string") return undefined;
  return { from, to };
}

function assertWindowBeforeHeldOut(window: DateWindow | undefined, heldOutFrom: string, label: string): void {
  if (!window) return;
  if (window.from >= heldOutFrom) throw new Error(`${DEV_BASELINE_NOT_SEALED}:${label}.from:${window.from}`);
  if (window.to >= heldOutFrom) throw new Error(`${DEV_BASELINE_NOT_SEALED}:${label}.to:${window.to}`);
}

export function assertDevSealed(report: unknown): void {
  if (!report || typeof report !== "object") throw new Error(`${DEV_BASELINE_NOT_SEALED}:not-object`);
  const record = report as Record<string, unknown>;
  if (record.heldOutEvaluated !== false) throw new Error(`${DEV_BASELINE_NOT_SEALED}:heldOutEvaluated`);
  const heldOut = asWindow(record.heldOut);
  if (!heldOut) throw new Error(`${DEV_BASELINE_NOT_SEALED}:heldOut`);
  if (heldOut.from > DEFAULT_HELDOUT_START) {
    throw new Error(`${DEV_BASELINE_NOT_SEALED}:heldout-from:${heldOut.from}`);
  }
  if (typeof record.developmentTo !== "string" || record.developmentTo >= heldOut.from) {
    throw new Error(`${DEV_BASELINE_NOT_SEALED}:developmentTo:${String(record.developmentTo)}`);
  }
  if (typeof record.from === "string" && record.from >= heldOut.from) {
    throw new Error(`${DEV_BASELINE_NOT_SEALED}:from:${record.from}`);
  }
  const results = record.results;
  if (!Array.isArray(results)) return;
  for (const [i, result] of results.entries()) {
    const folds = (result as { record?: { folds?: unknown } } | undefined)?.record?.folds;
    if (!Array.isArray(folds)) continue;
    for (const [j, fold] of folds.entries()) {
      const row = fold as { train?: unknown; testWindow?: unknown };
      assertWindowBeforeHeldOut(asWindow(row.train), heldOut.from, `results[${i}].folds[${j}].train`);
      assertWindowBeforeHeldOut(asWindow(row.testWindow), heldOut.from, `results[${i}].folds[${j}].testWindow`);
    }
  }
}

function fmt(value: number | null | undefined, digits = 4): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "n/a";
  return value.toFixed(digits);
}

export function formatBaselineSummaryMarkdown(report: {
  title?: string;
  scanner?: string;
  from?: string;
  developmentTo?: string;
  heldOut?: { from?: string; to?: string };
  heldOutEvaluated?: boolean;
  variantsTried?: number;
  familySize?: number;
  excludedBySplitAdjust?: number;
  tickerDateCollisions?: { collidingTickerDates?: number; excludedSecurityDates?: number; excludedBars?: number };
  foldsConfig?: { trainSessions?: number; testSessions?: number; embargoSessions?: number; mode?: string };
  results?: Array<{
    file?: string;
    record?: {
      name?: string;
      pooled?: {
        sessions?: number;
        meanNet?: number;
        excessUniverse?: { mean?: number };
        excessSpy?: { mean?: number };
        maxDrawdownNet?: number;
      };
    };
    adjustedP?: number;
    foldsPositive?: number;
    verdict?: { verdict?: string } | string;
  }>;
}): string {
  const heldOutFrom = report.heldOut?.from ?? DEFAULT_HELDOUT_START;
  const heldOutTo = report.heldOut?.to ?? "";
  const folds = report.foldsConfig;
  const collisions = report.tickerDateCollisions;
  const lines: string[] = [
    `# ${report.title ?? "PeaceSTOCKS Development Baseline (read-only)"}`,
    "",
    `- **Scanner label:** \`${report.scanner ?? "unknown"}\``,
    `- **Development window:** \`${report.from ?? "unknown"}..${report.developmentTo ?? "unknown"}\``,
    `- **Held-out window (sealed, not evaluated):** \`${heldOutFrom}..${heldOutTo}\``,
    `- **Held-out evaluated:** **${report.heldOutEvaluated === false ? "false" : "unexpected"}**`,
    `- **Variants tried:** ${report.variantsTried ?? "n/a"}`,
    ...(report.familySize === undefined ? [] : [`- **Holm family size:** ${report.familySize}`]),
    `- **Folds:** train ${folds?.trainSessions ?? "n/a"} / test ${folds?.testSessions ?? "n/a"} / embargo ${folds?.embargoSessions ?? "n/a"} (${folds?.mode ?? "n/a"})`,
    `- **Excluded by split adjust (name-sessions):** ${report.excludedBySplitAdjust ?? "n/a"}`,
    ...(collisions
      ? [
          `- **Colliding symbol-dates excluded:** ${collisions.collidingTickerDates ?? "n/a"} dates, ${collisions.excludedSecurityDates ?? "n/a"} security-dates, ${collisions.excludedBars ?? "n/a"} bars`,
        ]
      : []),
    "",
    "## List results (aggregates only)",
    "",
    "| List | Sessions | Mean net | Excess universe | Excess SPY | Max DD net | Corrected p | Positive folds | Verdict |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---|",
  ];
  for (const result of report.results ?? []) {
    const name = result.record?.name ?? result.file ?? "unknown";
    const pooled = result.record?.pooled;
    const verdict = typeof result.verdict === "string" ? result.verdict : result.verdict?.verdict ?? "n/a";
    lines.push(
      `| ${name} | ${pooled?.sessions ?? "n/a"} | ${fmt(pooled?.meanNet)} | ${fmt(pooled?.excessUniverse?.mean)} | ${fmt(pooled?.excessSpy?.mean)} | ${fmt(pooled?.maxDrawdownNet)} | ${fmt(result.adjustedP)} | ${result.foldsPositive ?? "n/a"} | ${verdict} |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

export function writeBaselineSummary(options: {
  inFile: string;
  env?: NodeJS.ProcessEnv;
  outFile?: string;
  title?: string;
}): { heldOutEvaluated: false } {
  const report: unknown = JSON.parse(readFileSync(options.inFile, "utf8"));
  assertAggregateOnly(report);
  assertDevSealed(report);
  const body = report as Parameters<typeof formatBaselineSummaryMarkdown>[0];
  const markdown = formatBaselineSummaryMarkdown(options.title ? { ...body, title: options.title } : body);
  assertAggregateOnly(markdown);
  const env = options.env ?? process.env;
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${markdown}\n`, "utf8");
  if (options.outFile) writeFileSync(options.outFile, `${JSON.stringify(report, null, 2)}\n`);
  console.log(markdown);
  return { heldOutEvaluated: false };
}

function arg(args: string[], key: string, fallback?: string): string {
  const i = args.indexOf(`--${key}`);
  const v = i < 0 ? fallback : args[i + 1];
  if (v === undefined || v.startsWith("--")) throw new Error(`MISSING_ARG:${key}`);
  return v;
}

export function researchBaselineSummaryMain(
  args: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): { heldOutEvaluated: false } {
  const inFile = arg(args, "in");
  const outFile = args.includes("--out") ? arg(args, "out") : undefined;
  return writeBaselineSummary({ inFile, env, ...(outFile ? { outFile } : {}) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  researchBaselineSummaryMain();
}
