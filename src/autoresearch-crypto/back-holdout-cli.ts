/**
 * One-shot sealed pre-2024 bear-market back-holdout CLI (docs/CRYPTO_PAPER_PICKER.md). PAPER / RESEARCH ONLY.
 *
 *   run   --out <back-holdout-report.json> --candidate crypto_v2_def_seq308 --unseal-token <UNSEAL-CRYPTO-PRE2024-XXXXXXXX>
 *         --cache-dir <v3 cache dir> [--cost-bps 50] [--cost-sensitivity-only] [--execution-delay-bars 1]
 *   check --file <back-holdout-report.json>
 *
 * `run` validates the candidate, the exact token, the cost / delay floors and that `--out` / `--cache-dir` are outside the repo BEFORE any network
 * access, cache read or simulation. It reads the v3 cache in `--cache-dir` (synced by v3-sync-cli.ts); only if that cache is missing does it sync
 * the public Coinbase candles into it first (read-only, v3 window only). Stdout carries aggregate lines only (no pair names, no prices).
 */
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { FetchLike } from "./coinbase-client";
import { assertBackHoldoutReport, assertBackHoldoutRequest, evaluateBackHoldout, refuseBack, type BackHoldoutReport, type BackHoldoutRequest } from "./back-holdout";
import { assertOutsideRepoReal, readV3Cache, syncCryptoV3Cache, v3CacheExists } from "./v3-sync-cli";

const REPO_TOP = fileURLToPath(new URL("../..", import.meta.url));
const ALLOWED: Record<string, readonly string[]> = {
  run: ["out", "candidate", "unseal-token", "cache-dir", "cost-bps", "cost-sensitivity-only", "execution-delay-bars"],
  check: ["file"],
};
/** Option / flag names that would mean live trading, broker access, keys, or a status upgrade: always refused. */
const LIVE_KEY = /^(live\w*|broker\w*|order\w*|placeOrders?|submit|execute|trade|realMoney|apiKey|apiSecret|secret|passphrase|token|auth|promote|proven|liveReady)$/iu;

export function parseBackHoldoutArgs(args: readonly string[]): { command: string; flags: Map<string, string> } {
  for (const a of args) {
    if (!a.startsWith("--")) continue;
    const bare = a.slice(2).split("=")[0]!.replace(/-([a-z])/gu, (_m, c: string) => c.toUpperCase());
    if (LIVE_KEY.test(bare)) return refuseBack(`live-or-promotion-flag:${bare.slice(0, 32)}`);
  }
  const [command, ...rest] = args;
  if (!command || !(command in ALLOWED)) return refuseBack("usage");
  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i]!;
    if (!a.startsWith("--")) return refuseBack("unexpected-argument");
    const [k, inline] = a.slice(2).split(/=(.*)/su, 2) as [string, string | undefined];
    if (!ALLOWED[command]!.includes(k)) return refuseBack(`unknown-flag:${k.slice(0, 32)}`);
    if (flags.has(k)) return refuseBack(`duplicate-flag:${k}`);
    if (k === "cost-sensitivity-only") flags.set(k, inline ?? "true");
    else {
      const v = inline ?? rest[++i];
      if (v === undefined || v.startsWith("--")) return refuseBack(`missing-value:${k}`);
      flags.set(k, v);
    }
  }
  return { command, flags };
}

function parseDecimal(v: string, name: string): number {
  if (!/^\d{1,6}(\.\d{1,4})?$/u.test(v)) return refuseBack(`not-a-number:${name}`);
  return Number(v);
}

/** Create only missing ancestors at 0700; never chmod an already-existing directory (e.g. /tmp). */
function ensureNewPrivateDir(dir: string): void {
  const missing: string[] = [];
  let cur = resolve(dir);
  for (;;) {
    if (existsSync(cur)) break;
    missing.push(cur);
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  for (const d of missing.reverse()) {
    mkdirSync(d, { mode: 0o700 });
    chmodSync(d, 0o700);
  }
}

function writeFileAtomicPrivate(path: string, data: string): void {
  const tmp = `${path}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
  const bytes = Buffer.from(data, "utf8");
  let fd: number | undefined;
  try {
    fd = openSync(tmp, "wx", 0o600);
    let off = 0;
    while (off < bytes.length) off += writeSync(fd, bytes, off, bytes.length - off);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, path);
    chmodSync(path, 0o600);
  } catch (e) {
    if (fd !== undefined) closeSync(fd);
    rmSync(tmp, { force: true });
    throw e;
  }
}

export interface BackHoldoutCliDeps {
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  repoRoot?: string;
  log?: (line: string) => void;
}

export function reportLines(r: BackHoldoutReport): string[] {
  const m = r.metrics;
  return [
    "PAPER / RESEARCH ONLY — NOT PROVEN — NOT LIVE-READY — ONE-SHOT SEALED PRE-2024 BACK-HOLDOUT (aggregate)",
    `candidate=${r.candidateId} hash=${r.strategyHash.slice(0, 12)} universe=${r.universeId}(${r.universeSize}) window=${r.window.from}..${r.window.to} warmupFrom=${r.warmup.from}`,
    `cost=${r.evalConfig.costBpsPerSide}bps costSensitivityOnly=${r.costSensitivityOnly} delay=${r.evalConfig.executionDelayBars} penalty=${r.evalConfig.untradedEndPenaltyBps}bps`,
    `totalReturnNet=${m.totalReturnNet} btcReturn=${m.btcBenchmarkTotalReturn} ewReturn=${m.ewBenchmarkTotalReturn} netSharpe=${m.netSharpe} excessBtcSharpe=${m.excessBtcSharpe} excessEwSharpe=${m.excessEwSharpe} maxDD=${m.maxDrawdown} rawP=${m.rawP}`,
    `meanInvested=${m.meanInvestedWeight} annualizedTurnover=${m.annualizedTurnover} costFraction=${m.totalCostFraction} trades=${m.tradeCount} stopExits=${m.stopExitCount} regimeOffFraction=${m.regimeOffBarFraction}`,
    ...r.annual.map((a) => `year=${a.period} strategy=${a.strategyReturn} btc=${a.btcReturn} ew=${a.ewReturn} maxDD=${a.strategyMaxDrawdown} btcMaxDD=${a.btcMaxDrawdown} excessBtcSharpe=${a.excessBtcSharpe} meanInvested=${a.meanInvestedWeight}`),
    `coverage pairsWithAnyData=${r.dataCoverage.pairsWithAnyData} pairsActiveAt2021Start=${r.dataCoverage.pairsActiveAtEvalStart} pairsActiveAt2024End=${r.dataCoverage.pairsActiveAtEvalEnd}`,
    `decision=${r.decision} proven=false liveReady=false delistedCoverage=${r.delistedCoverage} survivorshipDisclosure=${r.survivorshipDisclosure} spentForTuning=true`,
  ];
}

export async function runBackHoldoutCli(args: readonly string[], deps: BackHoldoutCliDeps = {}): Promise<number> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const { command, flags } = parseBackHoldoutArgs(args);
  if (command === "check") {
    const file = flags.get("file") ?? refuseBack("missing-flag:file");
    assertBackHoldoutReport(JSON.parse(readFileSync(file, "utf8")) as unknown);
    log("crypto back-holdout report aggregate-only: ok");
    return 0;
  }
  const out = flags.get("out") ?? refuseBack("missing-flag:out");
  const cacheDir = flags.get("cache-dir") ?? refuseBack("missing-flag:cache-dir");
  const repoRoot = deps.repoRoot ?? REPO_TOP;
  const req: BackHoldoutRequest = {
    unsealToken: flags.get("unseal-token") ?? "",
    out,
    repoRoot,
    ...(flags.has("candidate") ? { candidate: flags.get("candidate")! } : {}),
    ...(flags.has("cost-bps") ? { costBps: parseDecimal(flags.get("cost-bps")!, "cost-bps") } : {}),
    ...(flags.get("cost-sensitivity-only") === "true" ? { costSensitivityOnly: true } : {}),
    ...(flags.has("execution-delay-bars") ? { executionDelayBars: parseDecimal(flags.get("execution-delay-bars")!, "execution-delay-bars") } : {}),
  };
  // Candidate, token, floors and the inside-repo --out refusal: all before any fetch, cache read, file write or simulation.
  const resolved = assertBackHoldoutRequest(req);
  assertOutsideRepoReal(cacheDir, repoRoot);
  if (!v3CacheExists(cacheDir))
    await syncCryptoV3Cache({
      out: cacheDir,
      repoRoot,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      ...(deps.sleep ? { sleep: deps.sleep, minIntervalMs: 0 } : {}),
    });
  const { d, coverage } = readV3Cache(cacheDir);
  const report = evaluateBackHoldout(d, resolved, coverage);
  ensureNewPrivateDir(dirname(out));
  writeFileAtomicPrivate(out, `${JSON.stringify(report, null, 2)}\n`);
  for (const l of reportLines(report)) log(l);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runBackHoldoutCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e: unknown) => {
      console.error(`::error::${(e as Error).message.slice(0, 200)}`);
      process.exit(1);
    },
  );
}
