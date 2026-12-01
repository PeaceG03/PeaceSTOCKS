/**
 * Aggregate-only ideas artifact and GitHub step summary. Reuses the baseline
 * validators (no tickers, IDs, FIGIs, or bars; development window stays sealed)
 * and additionally requires Holm family size 28 (Round 1), 32 (Round 2) or 36 (Round 3) and DevCacheMeta v3.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { assertAggregateOnly, assertDevSealed, writeBaselineSummary } from "./research-baseline-artifact";

export {
  AGGREGATE_ONLY_LEAK,
  DEV_BASELINE_NOT_SEALED,
  assertAggregateOnly,
  assertDevSealed,
} from "./research-baseline-artifact";

export const IDEAS_SUMMARY_TITLE = "PeaceSTOCKS Development Ideas (read-only)";
export const IDEAS_FAMILY_SIZE = "IDEAS_FAMILY_SIZE";
export const IDEAS_DEV_CACHE = "IDEAS_DEV_CACHE";

export function assertIdeasReport(report: unknown): void {
  assertAggregateOnly(report);
  assertDevSealed(report);
  if (!report || typeof report !== "object") throw new Error(`${IDEAS_FAMILY_SIZE}:not-object`);
  const record = report as Record<string, unknown>;
  if (record.heldOutEvaluated !== false) throw new Error("DEV_BASELINE_NOT_SEALED:heldOutEvaluated");
  const family = record.familySize;
  const holm = record.holmFamilySize;
  if (family !== 28 && family !== 32 && family !== 36) throw new Error(`${IDEAS_FAMILY_SIZE}:${String(family)}`);
  if (holm !== family) throw new Error(`${IDEAS_FAMILY_SIZE}:holm:${String(holm)}`);
  if (record.devCacheVersion !== 3) throw new Error(`${IDEAS_DEV_CACHE}:${String(record.devCacheVersion)}`);
}

function arg(args: string[], key: string, fallback?: string): string {
  const i = args.indexOf(`--${key}`);
  const v = i < 0 ? fallback : args[i + 1];
  if (v === undefined || v.startsWith("--")) throw new Error(`MISSING_ARG:${key}`);
  return v;
}

export function researchIdeasSummaryMain(
  args: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): { heldOutEvaluated: false } {
  const inFile = arg(args, "in");
  const outFile = args.includes("--out") ? arg(args, "out") : undefined;
  const report: unknown = JSON.parse(readFileSync(inFile, "utf8"));
  assertIdeasReport(report);
  return writeBaselineSummary({ inFile, env, title: IDEAS_SUMMARY_TITLE, ...(outFile ? { outFile } : {}) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  researchIdeasSummaryMain();
}
