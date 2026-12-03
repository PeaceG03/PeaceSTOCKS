/**
 * Crypto paper picker CLI, PAPER / RESEARCH ONLY (docs/CRYPTO_PAPER_PICKER.md). No broker, no keys, no orders.
 *
 *   run           --out-dir <dir> [--candidate crypto_seq364|crypto_seq100|crypto_seq387|crypto_v2_seq390|crypto_v2_def_seq308 | --spec-file <f> --expected-strategy-hash <sha>]
 *                 [--universe v1|v2] [--inception <hour UTC>] [--as-of <hour UTC>] [--notional-usd 10000]
 *                 [--cost-bps 50] [--cost-sensitivity-only] [--ledger-dir <dir>] [--cache-dir <dir>] [--dry-run true|false]
 *   verify        --ledger-dir <dir>
 *   check-summary --file <summary.json>
 *
 * `run` fetches PUBLIC Coinbase 1h candles up to the latest COMPLETED hour, replays the production engine and writes, ONLY under
 * --out-dir (real path outside the repo, 0700; files 0600): the PRIVATE pick sheet (`pick-sheet-<asOf>.md/.json`, pair names and
 * prices) and the aggregate `summary-<asOf>.json`. Stdout carries the aggregate summary only (never pair names or prices).
 * With `--dry-run false` and `--ledger-dir`, the aggregate entry is appended (idempotent per (asOf, strategyHash)).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { FetchLike } from "../autoresearch-crypto/coinbase-client";
import { computeCryptoFeatures } from "../autoresearch-crypto/features";
import { resolveUniverse } from "../autoresearch-crypto/universe";
import { assertOutsideRepoReal, writeFileAtomicPrivate } from "../autoresearch-intraday/paper-fs";
import { ensureNewPrivateDir } from "./private-fs";
import { resolveCandidate } from "./candidates";
import { appendEntry, checkpointsFor, entryCoreFromSummary, initLedger, readLedger } from "./ledger";
import { assertPaperSummary, DEFAULT_NOTIONAL_USD, renderPickSheetMarkdown, runCryptoPaperPicker, type PaperSummary } from "./picker";
import { assertFreshSnapshot, barIndexOf, buildWindowColumnar, planPaperWindow, scanPublicCandles } from "./scanner";
import { assertNoLiveOptions, DEFAULT_PAPER_INCEPTION, HOUR_MS, latestCompletedBarMs, PAPER_ZONE_FROM_MS, parseHourUtc, refuse, resolveCost, resolveEngine } from "./stamps";
import { existsSync } from "node:fs";

const REPO_TOP = fileURLToPath(new URL("../..", import.meta.url));
const ALLOWED: Record<string, readonly string[]> = {
  run: ["out-dir", "candidate", "spec-file", "expected-strategy-hash", "universe", "inception", "as-of", "notional-usd", "cost-bps", "cost-sensitivity-only", "ledger-dir", "cache-dir", "dry-run"],
  verify: ["ledger-dir"],
  "check-summary": ["file"],
};
const BOOLEAN = new Set(["cost-sensitivity-only"]);

export function parseArgs(args: readonly string[]): { command: string; flags: Map<string, string> } {
  const raw: Record<string, unknown> = {};
  for (const a of args) if (a.startsWith("--")) raw[a.slice(2).split("=")[0]!] = true;
  assertNoLiveOptions(raw); // live / broker / key / promotion flags are refused before anything else
  const [command, ...rest] = args;
  if (!command || !(command in ALLOWED)) return refuse("usage");
  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i]!;
    if (!a.startsWith("--")) return refuse(`unexpected-argument`);
    const [k, inline] = a.slice(2).split(/=(.*)/su, 2) as [string, string | undefined];
    if (!ALLOWED[command]!.includes(k)) return refuse(`unknown-flag:${k.slice(0, 32)}`);
    if (flags.has(k)) return refuse(`duplicate-flag:${k}`);
    if (BOOLEAN.has(k)) flags.set(k, inline ?? "true");
    else {
      const v = inline ?? rest[++i];
      if (v === undefined || v.startsWith("--")) return refuse(`missing-value:${k}`);
      flags.set(k, v);
    }
  }
  return { command, flags };
}

/** Strict positive plain decimal (no hex / exponent / sign / NaN). */
export function parseDecimal(text: string, role: string): number {
  if (!/^\d+(?:\.\d+)?$/u.test(text)) return refuse(`${role}:not-a-plain-decimal`);
  return Number(text);
}

export interface CliDeps {
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  nowMs?: number;
  repoRoot?: string;
  log?: (line: string) => void;
}

export function summaryLines(s: PaperSummary): string[] {
  return [
    "PAPER / RESEARCH ONLY — NOT PROVEN — ZERO LIVE ORDERS",
    `asOf=${s.asOfBarUtc} candidate=${s.candidateId} hash=${s.strategyHash.slice(0, 12)} universe=${s.universeId}(${s.universeSize}) regime=${s.regime}`,
    `rebalanceDue=${s.rebalanceDue} applied=${s.rebalanceApplied} buy=${s.actionCounts.buy} sell=${s.actionCounts.sell} hold=${s.actionCounts.hold} stopExit=${s.actionCounts.stopExit}`,
    `held ${s.heldCountBefore}->${s.heldCountAfter} invested ${s.investedWeightBefore}->${s.investedWeightAfter} turnover=${s.expectedTurnover} fee$=${s.expectedFeeUsd} equity$=${s.equityUsd}`,
    `equityMultiple=${s.equityMultiple} btcMultiple=${s.btcMultiple} ewMultiple=${s.ewMultiple} cost=${s.costBpsPerSide}bps costSensitivityOnly=${s.costSensitivityOnly} dryRun=${s.dryRun}`,
    `proven=false paperOnly=true delistedCoverage=${s.delistedCoverage} survivorshipDisclosure=${s.survivorshipDisclosure}`,
  ];
}

export async function runCli(args: readonly string[], deps: CliDeps = {}): Promise<number> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const repoRoot = deps.repoRoot ?? REPO_TOP;
  const { command, flags } = parseArgs(args);
  if (command === "verify") {
    const dir = flags.get("ledger-dir") ?? refuse("missing-flag:ledger-dir");
    log(`crypto paper ledger verified: entries=${readLedger(dir).length}`);
    return 0;
  }
  if (command === "check-summary") {
    const file = flags.get("file") ?? refuse("missing-flag:file");
    assertPaperSummary(JSON.parse(readFileSync(file, "utf8")) as unknown);
    log("crypto paper summary aggregate-only: ok");
    return 0;
  }
  // run
  const outDir = flags.get("out-dir") ?? refuse("missing-flag:out-dir");
  assertOutsideRepoReal(outDir, repoRoot);
  const dryRun = (flags.get("dry-run") ?? "true") === "true" ? true : flags.get("dry-run") === "false" ? false : refuse("dry-run:not-boolean");
  const ledgerDir = flags.get("ledger-dir");
  if (!dryRun && ledgerDir === undefined) refuse("dry-run-false-needs-ledger-dir");
  const cacheDir = flags.get("cache-dir");
  const sensitivity = flags.get("cost-sensitivity-only") === "true";
  const cost = resolveCost(flags.has("cost-bps") ? parseDecimal(flags.get("cost-bps")!, "cost-bps") : undefined, sensitivity);
  const engine = resolveEngine(cost, 1);
  const notional = flags.has("notional-usd") ? parseDecimal(flags.get("notional-usd")!, "notional-usd") : DEFAULT_NOTIONAL_USD;
  const candidate = resolveCandidate({
    ...(flags.has("candidate") ? { candidate: flags.get("candidate")! } : {}),
    ...(flags.has("spec-file") ? { specFile: flags.get("spec-file")! } : {}),
    ...(flags.has("expected-strategy-hash") ? { expectedHash: flags.get("expected-strategy-hash")! } : {}),
    ...(flags.has("universe") ? { universe: flags.get("universe")! } : {}),
  });
  const nowMs = deps.nowMs ?? Date.now();
  const asOfMs = flags.has("as-of") ? parseHourUtc(flags.get("as-of"), "as-of") : latestCompletedBarMs(nowMs);
  if (asOfMs > latestCompletedBarMs(nowMs)) refuse("as-of-incomplete-hour");
  const inceptionMs = flags.has("inception") ? parseHourUtc(flags.get("inception"), "inception") : Date.parse(DEFAULT_PAPER_INCEPTION);
  if (inceptionMs < PAPER_ZONE_FROM_MS) refuse("inception-before-paper-zone");
  if (!(asOfMs > inceptionMs)) refuse("as-of-not-after-inception");
  let ledgerEntries = [] as ReturnType<typeof readLedger>;
  if (ledgerDir !== undefined) {
    if (!dryRun && !existsSync(join(ledgerDir, "manifest.json"))) initLedger(ledgerDir);
    if (existsSync(join(ledgerDir, "manifest.json"))) ledgerEntries = readLedger(ledgerDir);
  }
  const pairs = resolveUniverse(candidate.universe);
  const { startMs, endMs } = planPaperWindow(asOfMs, inceptionMs);
  const { candlesByPair } = await scanPublicCandles("paper", pairs, startMs, endMs, {
    nowMs,
    repoRoot,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    ...(deps.sleep ? { sleep: deps.sleep, minIntervalMs: 0 } : {}),
    ...(cacheDir !== undefined ? { cacheDir } : {}),
  });
  const data = buildWindowColumnar({ startMs, endMs, candlesByPair });
  assertFreshSnapshot(data, barIndexOf(data, asOfMs), candidate.spec.topK + 1);
  const run = runCryptoPaperPicker({
    data,
    features: computeCryptoFeatures(data),
    candidate,
    asOfMs,
    inceptionMs,
    notionalUsd: notional,
    cost,
    engine,
    checkpoints: checkpointsFor(ledgerEntries, candidate.strategyHash, new Date(inceptionMs).toISOString().replace(".000Z", "Z"), candidate.universe),
    dryRun,
  });
  ensureNewPrivateDir(outDir);
  const stamp = run.sheet.asOfBarUtc.replace(/[-:]/gu, "");
  writeFileAtomicPrivate(join(outDir, `pick-sheet-${stamp}.json`), `${JSON.stringify(run.sheet, null, 2)}\n`);
  writeFileAtomicPrivate(join(outDir, `pick-sheet-${stamp}.md`), renderPickSheetMarkdown(run.sheet));
  writeFileAtomicPrivate(join(outDir, `summary-${stamp}.json`), `${JSON.stringify(run.summary, null, 2)}\n`);
  if (!dryRun) appendEntry(ledgerDir!, entryCoreFromSummary(run.summary));
  for (const l of summaryLines(run.summary)) log(l);
  void HOUR_MS;
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e: unknown) => {
      console.error(`::error::${(e as Error).message.slice(0, 200)}`);
      process.exit(1);
    },
  );
}
