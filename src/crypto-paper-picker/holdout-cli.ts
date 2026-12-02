/**
 * One-shot crypto holdout CLI (docs/CRYPTO_PAPER_PICKER.md). PAPER / RESEARCH ONLY.
 *
 *   run   --out <holdout-report.json> --confirm-unseal <UNSEAL-CRYPTO-XXXXXXXX> [--candidate crypto_seq364|crypto_seq100|crypto_seq387|crypto_v2_seq390]
 *         [--cost-bps 50] [--cost-sensitivity-only] [--execution-delay-bars 1] [--universe v1|v2] [--cache-dir <dir>]
 *   check --file <holdout-report.json>
 *
 * `run` refuses a wrong / missing token BEFORE any network access. Stdout carries aggregate lines only.
 */
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { FetchLike } from "../autoresearch-crypto/coinbase-client";
import { assertOutsideRepoReal, writeFileAtomicPrivate } from "../autoresearch-intraday/paper-fs";
import { ensureNewPrivateDir } from "./private-fs";
import { parseDecimal } from "./cli";
import { assertHoldoutReport, assertHoldoutRequest, runCryptoHoldout, type HoldoutReport, type HoldoutRequest } from "./holdout";
import { assertNoLiveOptions, refuse } from "./stamps";

const REPO_TOP = fileURLToPath(new URL("../..", import.meta.url));
const ALLOWED: Record<string, readonly string[]> = {
  run: ["out", "confirm-unseal", "candidate", "cost-bps", "cost-sensitivity-only", "execution-delay-bars", "universe", "cache-dir"],
  check: ["file"],
};

export function parseHoldoutArgs(args: readonly string[]): { command: string; flags: Map<string, string> } {
  const raw: Record<string, unknown> = {};
  for (const a of args) if (a.startsWith("--")) raw[a.slice(2).split("=")[0]!] = true;
  assertNoLiveOptions(raw);
  const [command, ...rest] = args;
  if (!command || !(command in ALLOWED)) return refuse("usage");
  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i]!;
    if (!a.startsWith("--")) return refuse("unexpected-argument");
    const [k, inline] = a.slice(2).split(/=(.*)/su, 2) as [string, string | undefined];
    if (!ALLOWED[command]!.includes(k)) return refuse(`unknown-flag:${k.slice(0, 32)}`);
    if (flags.has(k)) return refuse(`duplicate-flag:${k}`);
    if (k === "cost-sensitivity-only") flags.set(k, inline ?? "true");
    else {
      const v = inline ?? rest[++i];
      if (v === undefined || v.startsWith("--")) return refuse(`missing-value:${k}`);
      flags.set(k, v);
    }
  }
  return { command, flags };
}

export interface HoldoutCliDeps {
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  nowMs?: number;
  repoRoot?: string;
  log?: (line: string) => void;
}

export function reportLines(r: HoldoutReport): string[] {
  return [
    "PAPER / RESEARCH ONLY — NOT PROVEN — ONE-SHOT SEALED HOLDOUT (aggregate)",
    `candidate=${r.candidateId} hash=${r.strategyHash.slice(0, 12)} universe=${r.universeId}(${r.universeSize}) window=${r.window.from}..${r.window.to}`,
    `cost=${r.evalConfig.costBpsPerSide}bps costSensitivityOnly=${r.costSensitivityOnly} delay=${r.evalConfig.executionDelayBars} penalty=${r.evalConfig.untradedEndPenaltyBps}bps`,
    `excessBtcSharpe=${r.metrics.excessBtcSharpe} netSharpe=${r.metrics.netSharpe} return=${r.metrics.totalReturn} btcReturn=${r.metrics.btcTotalReturn} maxDD=${r.metrics.maxDrawdown} psr=${r.metrics.excessBtcPsr}`,
    `decision=${r.decision} proven=false delistedCoverage=${r.delistedCoverage} survivorshipDisclosure=${r.survivorshipDisclosure}`,
  ];
}

export async function runHoldoutCli(args: readonly string[], deps: HoldoutCliDeps = {}): Promise<number> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const { command, flags } = parseHoldoutArgs(args);
  if (command === "check") {
    const file = flags.get("file") ?? refuse("missing-flag:file");
    assertHoldoutReport(JSON.parse(readFileSync(file, "utf8")) as unknown);
    log("crypto holdout report aggregate-only: ok");
    return 0;
  }
  const out = flags.get("out") ?? refuse("missing-flag:out");
  const req: HoldoutRequest = {
    confirmUnseal: flags.get("confirm-unseal") ?? "",
    ...(flags.has("candidate") ? { candidate: flags.get("candidate")! } : {}),
    ...(flags.has("cost-bps") ? { costBpsPerSide: parseDecimal(flags.get("cost-bps")!, "cost-bps") } : {}),
    ...(flags.get("cost-sensitivity-only") === "true" ? { costSensitivityOnly: true } : {}),
    ...(flags.has("execution-delay-bars") ? { executionDelayBars: parseDecimal(flags.get("execution-delay-bars")!, "execution-delay-bars") } : {}),
    ...(flags.has("universe") ? { universe: flags.get("universe")! } : {}),
  };
  assertHoldoutRequest(req); // token + floors, before any filesystem write or network access
  const repoRoot = deps.repoRoot ?? REPO_TOP;
  // Refuse an inside-repo --out (including a symlink that resolves into the repo) before any fetch.
  assertOutsideRepoReal(out, repoRoot);
  const report = await runCryptoHoldout(req, {
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    ...(deps.sleep ? { sleep: deps.sleep, minIntervalMs: 0 } : {}),
    ...(deps.nowMs !== undefined ? { nowMs: deps.nowMs } : {}),
    repoRoot,
    ...(flags.has("cache-dir") ? { cacheDir: flags.get("cache-dir")! } : {}),
  });
  // Create only missing ancestor directories at 0700; never chmod an already-existing parent (e.g. /tmp).
  ensureNewPrivateDir(dirname(out));
  writeFileAtomicPrivate(out, `${JSON.stringify(report, null, 2)}\n`);
  for (const l of reportLines(report)) log(l);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runHoldoutCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e: unknown) => {
      console.error(`::error::${(e as Error).message.slice(0, 200)}`);
      process.exit(1);
    },
  );
}
