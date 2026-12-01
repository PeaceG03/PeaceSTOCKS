/** Offline only. Evaluates the 13 pre-registered ideas on the development window. No provider, object store, network, or credentials. */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AppendOnlyLog, gitCommittedHead } from "./append-only-log";
import type { HarnessSession } from "./research-costs";
import {
  buildDevFeatureCache,
  computeDevDataManifest,
  streamDevFeatureCache,
  type DevCacheAggregates,
  type DevCacheMeta,
  type DevCacheSession,
} from "./research-dev-cache";
import { dateArg, loadResearchData, researchDataWarning, RESEARCH_LEDGER_DIR, type ResearchMainDeps } from "./research-harness-cli";
import { HeldOutSeal, walkForwardFolds, type FoldConfig } from "./research-folds";
import { ideaListsFromDevFeatureCache, PREREGISTERED_IDEA_IDS, type IdeaSpec } from "./research-idea-scores";
import { deriveScannerLabel, SCANNER_LABEL_IS_DERIVED } from "./research-scanner-label";
import { evaluateStrategy, holmFamily, preregisteredPoolSize, type StrategyConfig, type VariantRecord } from "./research-variants";
import { assertCostFloor, verdictFor } from "./research-verdict";

function arg(args: string[], key: string, fallback?: string): string {
  const i = args.indexOf(`--${key}`);
  const v = i < 0 ? fallback : args[i + 1];
  if (v === undefined || v.startsWith("--")) throw new Error(`MISSING_ARG:${key}`);
  return v;
}

export interface PreregistrationCandidateFile {
  id: string;
  topN: number;
  rebalanceRule: string;
}

export interface PreregistrationFile {
  candidates: PreregistrationCandidateFile[];
}

export const PREREGISTRATION_CONFIG_PATH = new URL("../config/research-preregistration-v1.json", import.meta.url);
export const PREREGISTER_UNVERIFIED = "PREREGISTER_UNVERIFIED";
export const REQUIRED_BASELINE_VARIANTS = 15;
export const REQUIRED_CANDIDATE_COUNT = 13;
export const REQUIRED_HOLM_FAMILY_SIZE = 28;
const DROPPED_IDEA_IDS = ["low_vol_mom_quality_top30", "regime_vol_scaled_mom_top20", "regime_rev_vs_mom_top20"] as const;
const REPO_TOP = fileURLToPath(new URL("..", import.meta.url));
const fileSha256 = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

export function loadPreregisteredIdeaSpecs(raw?: string): IdeaSpec[] {
  const doc = JSON.parse(raw ?? readFileSync(PREREGISTRATION_CONFIG_PATH, "utf8")) as PreregistrationFile;
  const byId = new Map(doc.candidates.map((c) => [c.id, c]));
  const specs: IdeaSpec[] = [];
  for (const id of PREREGISTERED_IDEA_IDS) {
    const row = byId.get(id);
    if (!row) throw new Error(`PREREGISTERED_IDEA_MISSING:${id}`);
    if (!(Number.isInteger(row.topN) && row.topN >= 1)) throw new Error(`INVALID_IDEA_TOP_N:${id}`);
    if (!row.rebalanceRule) throw new Error(`INVALID_IDEA_RULE:${id}`);
    specs.push({ id, topN: row.topN, rebalanceRule: row.rebalanceRule });
  }
  if (doc.candidates.length !== PREREGISTERED_IDEA_IDS.length) throw new Error("PREREGISTERED_IDEA_COUNT");
  return specs;
}

export interface VerifiedPreregistration {
  preregistrationHead: string;
  holmFamilySize: 28;
  baselineVariantsCount: 15;
  candidateCount: 13;
}

interface PreregisterEntry {
  type?: string;
  baselineVariantsCount?: number;
  candidateCount?: number;
  holmFamilySize?: number;
  candidateIds?: string[];
  configPath?: string;
  configSha256?: string;
  docPath?: string;
  docSha256?: string;
}

/**
 * Confirms the committed post-backfill PREREGISTER (m=28) before any prices are opened
 * or any idea is registered/evaluated. Anchored to gitCommittedHead so a tampered or
 * uncommitted rewrite of the log fails closed. In a temp test ledger the anchor is
 * undefined (the file is not in git) and the on-disk head file still guards the chain.
 */
export function verifyCommittedPreregistration(
  ledgerDir: string,
  options: { repoRoot?: string } = {},
): VerifiedPreregistration {
  const path = join(ledgerDir, "preregistration.jsonl");
  if (!existsSync(path)) throw new Error(`${PREREGISTER_UNVERIFIED}:missing-log`);
  const log = new AppendOnlyLog<PreregisterEntry>(path, undefined, { anchor: () => gitCommittedHead(path) });
  const lines = log.read();
  const entries = lines.map((line) => line.entry);
  if (!entries.some((entry) => entry.type === "PEEK_DISCLOSURE")) {
    throw new Error(`${PREREGISTER_UNVERIFIED}:peek-disclosure`);
  }
  const preregLines = lines.filter((line) => line.entry.type === "PREREGISTER");
  const latest = preregLines.at(-1);
  if (!latest) throw new Error(`${PREREGISTER_UNVERIFIED}:preregister`);
  const entry = latest.entry;
  if (entry.baselineVariantsCount !== REQUIRED_BASELINE_VARIANTS) {
    throw new Error(`${PREREGISTER_UNVERIFIED}:baseline-variants:${String(entry.baselineVariantsCount)}`);
  }
  if (entry.candidateCount !== REQUIRED_CANDIDATE_COUNT) {
    throw new Error(`${PREREGISTER_UNVERIFIED}:candidate-count:${String(entry.candidateCount)}`);
  }
  const implied = (entry.baselineVariantsCount ?? 0) + (entry.candidateCount ?? 0);
  const holm = entry.holmFamilySize ?? implied;
  if (holm !== REQUIRED_HOLM_FAMILY_SIZE) {
    throw new Error(`${PREREGISTER_UNVERIFIED}:holm-family-size:${String(holm)}`);
  }
  const ids = entry.candidateIds ?? [];
  if (ids.length !== PREREGISTERED_IDEA_IDS.length || ids.some((id, i) => id !== PREREGISTERED_IDEA_IDS[i])) {
    throw new Error(`${PREREGISTER_UNVERIFIED}:candidate-ids`);
  }
  for (const dropped of DROPPED_IDEA_IDS) {
    if (ids.includes(dropped)) throw new Error(`${PREREGISTER_UNVERIFIED}:dropped-idea:${dropped}`);
  }
  const repoRoot = options.repoRoot ?? REPO_TOP;
  if (!entry.configPath || !entry.configSha256 || !entry.docPath || !entry.docSha256) {
    throw new Error(`${PREREGISTER_UNVERIFIED}:missing-sha`);
  }
  const configPath = join(repoRoot, entry.configPath);
  const docPath = join(repoRoot, entry.docPath);
  if (!existsSync(configPath) || fileSha256(configPath) !== entry.configSha256) {
    throw new Error(`${PREREGISTER_UNVERIFIED}:config-sha256`);
  }
  if (!existsSync(docPath) || fileSha256(docPath) !== entry.docSha256) {
    throw new Error(`${PREREGISTER_UNVERIFIED}:doc-sha256`);
  }
  return {
    preregistrationHead: latest.hash,
    holmFamilySize: REQUIRED_HOLM_FAMILY_SIZE,
    baselineVariantsCount: REQUIRED_BASELINE_VARIANTS,
    candidateCount: REQUIRED_CANDIDATE_COUNT,
  };
}

export async function loadValidatedIdeaDevCache(options: {
  cachePath: string;
  dataRoot: string;
  from: string;
  heldOutStart: string;
}): Promise<{ meta: DevCacheMeta; sessions: DevCacheSession[] }> {
  const manifest = computeDevDataManifest(options.dataRoot, options.from, options.heldOutStart);
  const sessions: DevCacheSession[] = [];
  const meta = await streamDevFeatureCache(options.cachePath, options.heldOutStart, manifest, (session) => {
    sessions.push(session);
  });
  return { meta, sessions };
}

export async function scoreValidatedIdeaDevCache(options: {
  cachePath: string;
  dataRoot: string;
  from: string;
  heldOutStart: string;
  ideas: readonly IdeaSpec[];
}): Promise<{ meta: DevCacheMeta; sessions: HarnessSession[] }> {
  const manifest = computeDevDataManifest(options.dataRoot, options.from, options.heldOutStart);
  return ideaListsFromDevFeatureCache(options.cachePath, options.heldOutStart, manifest, options.ideas);
}

function readAggregates(cachePath: string): DevCacheAggregates | undefined {
  const path = `${cachePath}.aggregates.json`;
  if (!existsSync(path)) return undefined;
  const row = JSON.parse(readFileSync(path, "utf8")) as DevCacheAggregates;
  if (row.devCacheVersion !== 3) throw new Error("DEV_CACHE_INVALID_META");
  return row;
}

export async function ideasMain(args: string[], deps: ResearchMainDeps = {}): Promise<void> {
  for (const flag of ["--ledger", "--variants", "--seal", "--heldout-log", "--variants-log"])
    if (args.includes(flag)) throw new Error(`LEDGER_IS_PINNED:${flag}`);
  if (args.includes("--scanner")) throw new Error(`${SCANNER_LABEL_IS_DERIVED}:git-sha-plus-config-hash`);
  if (args.includes("unseal") || args[0] === "unseal") throw new Error("IDEAS_DEV_ONLY:unseal");
  if (args.some((a) => /holdout-eval/u.test(a))) throw new Error("IDEAS_DEV_ONLY:holdout-eval");
  if (args[0] !== "ideas") throw new Error("EXPECTED_IDEAS");
  const out = arg(args, "out");
  mkdirSync(out, { recursive: true });
  const ledgerDir = deps.ledgerDir ?? RESEARCH_LEDGER_DIR;
  mkdirSync(ledgerDir, { recursive: true });
  // Verify the committed m=28 PREREGISTER before opening prices or registering/evaluating.
  const prereg = verifyCommittedPreregistration(ledgerDir);
  const anchored = (path: string) => ({ anchor: () => gitCommittedHead(path) });
  const sealPath = join(ledgerDir, "heldout.jsonl");
  const variantsPath = join(ledgerDir, "variants.jsonl");
  const seal = new HeldOutSeal(sealPath, undefined, anchored(sealPath));
  const root = arg(args, "data");
  const from = dateArg(arg(args, "from", "2025-03-03"));
  const heldOut = { from: dateArg(arg(args, "heldout-from", "2026-08-27")), to: dateArg(arg(args, "heldout-to", "2026-11-20")) };
  if (!(from < heldOut.from && heldOut.from < heldOut.to)) throw new Error("INVALID_RESEARCH_RANGE");
  const bps = assertCostFloor(Number(arg(args, "bps", "10")));
  const foldsConfig: FoldConfig = {
    trainSessions: Number(arg(args, "train", "63")),
    testSessions: Number(arg(args, "test", "63")),
    embargoSessions: Number(arg(args, "embargo", "2")),
    mode: arg(args, "mode", "rolling") === "expanding" ? "expanding" : "rolling",
  };
  const scanner = deps.scannerLabel ?? deriveScannerLabel();
  const ideas = loadPreregisteredIdeaSpecs();
  const strategies: StrategyConfig[] = ideas.map((idea) => ({
    name: idea.id,
    candidates: [{ kind: "scanner-list", list: idea.id, scanner }],
    costs: { slippageBpsPerSide: bps },
    folds: foldsConfig,
    outcome: "open-to-next-open",
    splits: "as-known",
  }));
  // REGISTER before opening prices. Ideas never call evaluateOnce; the period stays sealed.
  for (const strategy of strategies) seal.register(strategy, heldOut);
  console.log(`loading development data before ${heldOut.from}; held-out reserved, not evaluated`);
  const minBars = Number(arg(args, "min-bars", "1000"));
  if (!(Number.isInteger(minBars) && minBars >= 1)) throw new Error("INVALID_MIN_BARS");
  const cacheArg = args.includes("--cache") ? arg(args, "cache") : undefined;
  let cachePath = cacheArg;
  let aggregates: DevCacheAggregates | undefined;
  if (!cachePath) {
    cachePath = join(mkdtempSync(join(tmpdir(), "ideas-dev-cache-")), "features.jsonl");
    const built = await buildDevFeatureCache({
      dataRoot: root,
      outFile: cachePath,
      from,
      heldOutStart: heldOut.from,
      minBars,
    });
    aggregates = built.aggregates;
  }
  const scored = await scoreValidatedIdeaDevCache({
    cachePath,
    dataRoot: root,
    from,
    heldOutStart: heldOut.from,
    ideas,
  });
  if (scored.meta.version !== 3) throw new Error("DEV_CACHE_INVALID_META");
  aggregates = aggregates ?? readAggregates(cachePath);
  if (!aggregates) {
    const loadedRaw = await loadResearchData(root, from, heldOut.from, minBars);
    aggregates = {
      devCacheVersion: 3,
      tickerDateCollisions: loadedRaw.tickerDateCollisions,
      inactiveBarCount: loadedRaw.inactiveBarCount,
      sessionCount: scored.sessions.length,
    };
  }
  const { tickerDateCollisions, inactiveBarCount } = aggregates;
  console.log(`symbol-date collisions excluded: collidingDates=${tickerDateCollisions.collidingTickerDates} excludedSecurityDates=${tickerDateCollisions.excludedSecurityDates} excludedBars=${tickerDateCollisions.excludedBars}`);
  if (scored.sessions.length < 3) throw new Error("INSUFFICIENT_DEVELOPMENT_DATA");
  const sessions = scored.sessions;
  const folds = walkForwardFolds(sessions.length, foldsConfig);
  const preregPool = preregisteredPoolSize(ledgerDir);
  if (preregPool !== REQUIRED_HOLM_FAMILY_SIZE) {
    throw new Error(`${PREREGISTER_UNVERIFIED}:prereg-pool:${preregPool}`);
  }
  const log = new AppendOnlyLog<VariantRecord>(variantsPath, undefined, anchored(variantsPath));
  const evaluations = strategies.map((s) => evaluateStrategy(sessions, folds, s, log, preregPool));
  const all = log.entries();
  const family = holmFamily(all, preregPool);
  const { variantsTried, familySize } = family;
  if (familySize !== REQUIRED_HOLM_FAMILY_SIZE) {
    throw new Error(`${PREREGISTER_UNVERIFIED}:family-size:${familySize}`);
  }
  const results = evaluations.map((evaluation) => {
    evaluation.variantsTried = variantsTried;
    evaluation.familySize = familySize;
    evaluation.adjustedP = family.adjustedP(evaluation.record.strategyHash);
    const result = { ...evaluation, daily: undefined, verdict: verdictFor(evaluation, undefined) };
    const file = `${evaluation.record.name}.json`;
    writeFileSync(join(out, file), `${JSON.stringify(result, null, 2)}\n`);
    console.log(`${evaluation.record.name}: sessions=${evaluation.record.pooled.sessions} meanNet=${evaluation.record.pooled.meanNet} excessUniverse=${evaluation.record.pooled.excessUniverse.mean} excessSpy=${evaluation.record.pooled.excessSpy.mean} correctedP=${evaluation.adjustedP} positiveFolds=${evaluation.foldsPositive}/${folds.length} verdict=${result.verdict.verdict}`);
    return { file, ...result };
  });
  const report = {
    scanner, from, developmentTo: sessions.at(-1)!.sessionDate, heldOut, heldOutEvaluated: false,
    contaminationWarning: "Reserved for this harness only. These dates were examined by earlier holdout-eval work; they are NOT a pristine final holdout. A genuinely untouched future period is required before improvement claims.",
    dataWarning: researchDataWarning(inactiveBarCount),
    splitKnowledge: "as-known", revisions: "latest stored revisions (not original publication vintages)",
    ledger: {
      dir: ledgerDir === RESEARCH_LEDGER_DIR ? "research-ledger" : "test-ledger",
      variants: log.read().at(-1)?.hash,
      variantRecords: all.length,
      preregistration: prereg.preregistrationHead,
    },
    variantsTried, familySize, holmFamilySize: prereg.holmFamilySize, preregistrationHead: prereg.preregistrationHead,
    devCacheVersion: 3 as const,
    foldsConfig, folds, tickerDateCollisions, results,
  };
  writeFileSync(join(out, "ideas.json"), `${JSON.stringify(report, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await ideasMain(process.argv.slice(2));
