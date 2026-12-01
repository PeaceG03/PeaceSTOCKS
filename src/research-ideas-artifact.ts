/**
 * Aggregate-only ideas artifact and GitHub step summary. Reuses the baseline
 * validators (no tickers, IDs, FIGIs, or bars; development window stays sealed).
 */
import { pathToFileURL } from "node:url";
import { writeBaselineSummary } from "./research-baseline-artifact";

export {
  AGGREGATE_ONLY_LEAK,
  DEV_BASELINE_NOT_SEALED,
  assertAggregateOnly,
  assertDevSealed,
} from "./research-baseline-artifact";

export const IDEAS_SUMMARY_TITLE = "PeaceSTOCKS Development Ideas (read-only)";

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
  return writeBaselineSummary({ inFile, env, title: IDEAS_SUMMARY_TITLE, ...(outFile ? { outFile } : {}) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  researchIdeasSummaryMain();
}
