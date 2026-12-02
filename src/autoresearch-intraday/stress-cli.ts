/**
 * Dev-only stress-test CLI for multi-day (spec v2) intraday candidates (docs/AUTORESEARCH_INTRADAY_DESIGN.md 8.8).
 *
 *   tsx src/autoresearch-intraday/stress-cli.ts --cache <cache-dir> --specs <candidates> --out <report.json>
 *       [--trial-seqs 876,566] [--costs 15,25,35] [--delays 3,6] [--manifest-sha256 <sha>]
 *
 * --specs accepts: a JSON file holding an array of { label, spec } objects (or { candidates: [...] }); a
 * `new-trials.jsonl` (or any intraday trials.jsonl) together with --trial-seqs (each selected trial's v2 spec is
 * re-hashed against its strategyHash and labelled `trial-<seq>`); or the keyword `seeds` (the 12 catalog seeds,
 * labelled by seed name = the default benchmark candidates).
 *
 * Refuses --costs < 15, --delays < 3, a cache inside the repo, holdout / unseal / live / publish arguments and any
 * date argument > 2026-08-26. Loads only the dev-only cache, writes only the aggregate-only report, then re-runs
 * the aggregate-only artifact check on the written file. Never trades, never writes R2, never touches the ledger.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertArtifactFileAggregateOnly } from "../autoresearch-artifact-check";
import { refuseUnsafeIntradayArgs, INTRADAY_ARG } from "../autoresearch-intraday-cli";
import { assertOutsideRepo } from "../autoresearch/forward-data";
import { assertDevSealed } from "../research-baseline-artifact";
import { loadIntradayColumnar } from "./columnar";
import { MD_SEED_TEMPLATES } from "./md-seeds";
import { hashMdSpec, isMdSpec, validateMdSpec } from "./md-spec";
import { formatStressSummary, resolveStressGrid, runMdStress, STRESS_REFUSED, type MdStressReport, type StressCandidate } from "./md-stress";

const REPO_TOP = fileURLToPath(new URL("../..", import.meta.url));

function arg(args: string[], key: string, fallback?: string): string {
  const i = args.indexOf(`--${key}`);
  const v = i < 0 ? fallback : args[i + 1];
  if (v === undefined || v.startsWith("--")) throw new Error(`MISSING_ARG:${key}`);
  return v;
}

const numList = (raw: string, key: string): number[] =>
  raw.split(",").map((x) => {
    const t = x.trim();
    if (!/^\d{1,4}(?:\.\d{1,4})?$/u.test(t)) throw new Error(`${INTRADAY_ARG}:${key}:${t}`);
    return Number(t);
  });

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Candidates from a JSON array / { candidates } file. */
export function candidatesFromJson(text: string): StressCandidate[] {
  const doc = JSON.parse(text) as unknown;
  const arr = Array.isArray(doc) ? doc : isObj(doc) && Array.isArray(doc.candidates) ? doc.candidates : undefined;
  if (!arr) throw new Error(`${STRESS_REFUSED}:specs-not-array`);
  return arr.map((x, i) => {
    if (!isObj(x) || typeof x.label !== "string") throw new Error(`${STRESS_REFUSED}:specs[${i}]:label`);
    return { label: x.label, spec: validateMdSpec(x.spec) };
  });
}

/** Candidates selected by trialSeq from a trials.jsonl / new-trials.jsonl text; each spec must be v2 and match its strategyHash. */
export function candidatesFromTrialsJsonl(text: string, seqs: readonly number[]): StressCandidate[] {
  const bySeq = new Map<number, Record<string, unknown>>();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const r = JSON.parse(line) as unknown;
    if (isObj(r) && Number.isInteger(r.trialSeq)) bySeq.set(r.trialSeq as number, r);
  }
  return seqs.map((q) => {
    const r = bySeq.get(q);
    if (!r) throw new Error(`${STRESS_REFUSED}:trial-not-found:${q}`);
    if (!isMdSpec(r.spec)) throw new Error(`${STRESS_REFUSED}:trial-not-v2:${q}`);
    const spec = validateMdSpec(r.spec);
    if (typeof r.strategyHash !== "string" || !r.strategyHash) throw new Error(`${STRESS_REFUSED}:trial-hash-missing:${q}`);
    if (hashMdSpec(spec) !== r.strategyHash) throw new Error(`${STRESS_REFUSED}:trial-hash-mismatch:${q}`);
    return { label: `trial-${q}`, spec };
  });
}

export const seedCandidates = (): StressCandidate[] => MD_SEED_TEMPLATES.map((t) => ({ label: t.name, spec: t.spec }));

export interface StressCliDeps {
  log?: (s: string) => void;
}

export async function stressMain(args: string[], deps: StressCliDeps = {}): Promise<MdStressReport> {
  refuseUnsafeIntradayArgs(args);
  const log = deps.log ?? ((s: string) => console.log(s));
  const cacheDir = arg(args, "cache");
  assertOutsideRepo(cacheDir, REPO_TOP);
  const out = arg(args, "out");
  const specs = arg(args, "specs");
  const grid = resolveStressGrid(args.includes("--costs") ? numList(arg(args, "costs"), "costs") : undefined, args.includes("--delays") ? numList(arg(args, "delays"), "delays") : undefined);
  let candidates: StressCandidate[];
  if (specs === "seeds") {
    if (args.includes("--trial-seqs")) throw new Error(`${INTRADAY_ARG}:trial-seqs-with-seeds`);
    candidates = seedCandidates();
  } else if (specs.endsWith(".jsonl")) {
    const seqs = numList(arg(args, "trial-seqs"), "trial-seqs");
    candidates = candidatesFromTrialsJsonl(readFileSync(specs, "utf8"), seqs);
  } else {
    if (args.includes("--trial-seqs")) throw new Error(`${INTRADAY_ARG}:trial-seqs-needs-jsonl`);
    candidates = candidatesFromJson(readFileSync(specs, "utf8"));
  }
  const manifest = args.includes("--manifest-sha256") ? arg(args, "manifest-sha256") : undefined;
  const data = loadIntradayColumnar(cacheDir, manifest ? { expectedManifestSha256: manifest } : {});
  const report = runMdStress(data, candidates, { costs: grid.costs, delays: grid.delays });
  assertDevSealed(report);
  mkdirSync(dirname(resolve(out)), { recursive: true });
  writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  // Re-run the aggregate-only artifact check on the file that was actually written.
  assertArtifactFileAggregateOnly(out);
  for (const line of formatStressSummary(report)) log(line);
  log(`autoresearch-intraday-stress: candidates=${report.candidateCount} grid=${grid.costs.join("/")}x${grid.delays.join("/")} evaluatedSessions=${report.evaluatedSessions} heldOutEvaluated=false aggregate-only`);
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await stressMain(process.argv.slice(2));
