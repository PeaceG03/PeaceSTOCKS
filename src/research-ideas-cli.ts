/** Offline only. Evaluates the 13 pre-registered ideas on the development window. No provider, object store, network, or credentials. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { AppendOnlyLog, gitCommittedHead } from "./append-only-log";
import { extractDevCacheSession, type DevCacheSession } from "./research-dev-cache";
import { dateArg, loadResearchData, researchDataWarning, RESEARCH_LEDGER_DIR, type ResearchMainDeps } from "./research-harness-cli";
import { splitDatesById } from "./research-harness-data";
import { HeldOutSeal, walkForwardFolds, type FoldConfig } from "./research-folds";
import { ideaListsForSessions, PREREGISTERED_IDEA_IDS, type IdeaSpec } from "./research-idea-scores";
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
  const { history, master, actions, tickerDateCollisions, inactiveBarCount } = await loadResearchData(root, from, heldOut.from, minBars);
  console.log(`symbol-date collisions excluded: collidingDates=${tickerDateCollisions.collidingTickerDates} excludedSecurityDates=${tickerDateCollisions.excludedSecurityDates} excludedBars=${tickerDateCollisions.excludedBars}`);
  const indexes = history.sessions.map((d, i) => [d, i] as const).filter(([d]) => d >= from);
  if (indexes.length < 3) throw new Error("INSUFFICIENT_DEVELOPMENT_DATA");
  const splitDates = splitDatesById(actions);
  const extracted: Array<DevCacheSession | undefined> = [];
  const dates: string[] = [];
  for (const [k, [d, i]] of indexes.entries()) {
    dates.push(d);
    const got = extractDevCacheSession(master, history, i, heldOut.from, { splitActions: actions }, splitDates);
    extracted.push(got);
    if (k % 25 === 0) console.log(`development progress ${k + 1}/${indexes.length}; aggregate only`);
  }
  const filled = ideaListsForSessions(
    extracted.map((got, k) => got ?? { sessionDate: dates[k]!, entryDate: dates[k]!, exitDate: dates[k]!, universeSize: 0, universeMean: 0, candidates: [] }),
    ideas,
  );
  // Trailing days without an exit stay as empty placeholders so fold construction matches the baseline.
  const sessions = filled.map((session, k) => (extracted[k] ? session : { sessionDate: dates[k]!, universeSize: 0, universeMean: 0, lists: {} }));
  const folds = walkForwardFolds(sessions.length, foldsConfig);
  const preregPool = preregisteredPoolSize(ledgerDir);
  const log = new AppendOnlyLog<VariantRecord>(variantsPath, undefined, anchored(variantsPath));
  const evaluations = strategies.map((s) => evaluateStrategy(sessions, folds, s, log, preregPool));
  const all = log.entries();
  const family = holmFamily(all, preregPool);
  const { variantsTried, familySize } = family;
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
    ledger: { dir: ledgerDir === RESEARCH_LEDGER_DIR ? "research-ledger" : "test-ledger", variants: log.read().at(-1)?.hash, variantRecords: all.length },
    variantsTried, familySize, foldsConfig, folds, tickerDateCollisions, results,
  };
  writeFileSync(join(out, "ideas.json"), `${JSON.stringify(report, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await ideasMain(process.argv.slice(2));
