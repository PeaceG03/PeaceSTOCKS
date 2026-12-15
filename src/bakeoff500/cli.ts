// bakeoff500_v1 CLI (PAPER / RESEARCH ONLY, zero orders, no schedule). Commands: dev, forward, check, spec.
//   dev     : one-shot dev backtest of one or both lanes; refuses any date past the dev end; aggregate-only JSON + Markdown to --out-dir (outside the repo).
//   forward : deterministic replay from the committed forward clock (config/bakeoff500-forward-clock.json); REFUSES while startDate is null (Auditor has not
//             passed the PR) or when the clock's specHashes differ from the code; prints one line per lane for the daily paper report.
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { addDays, assertDate, fetchCryptoData, fetchStockData, lastCompletedUtcDate, lastSettledEtDate } from "./data";
import { assertLaneData, type LaneData } from "./engine";
import { REPORT_HEADER, buildDevReport, decide, forwardLane, FORWARD_REPORT_SCHEMA, type DevReport, type Decision, type ForwardLane } from "./report";
import { BAKEOFF_FAMILY, CRYPTO_SPEC, DEV_END_DATE, LANE_SPECS, SPEC_HASHES, STAMPS, STOCK_SPEC, refuse, type LaneId } from "./spec";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const CLOCK_FILE = join(REPO_ROOT, "config", "bakeoff500-forward-clock.json");

export function assertOutDirSafe(outDir: string, repoRoot: string = REPO_ROOT): string {
  const abs = resolve(outDir);
  if (existsSync(abs) && lstatSync(abs).isSymbolicLink()) return refuse("out-dir-symlink");
  let probe = abs;
  while (!existsSync(probe) && dirname(probe) !== probe) probe = dirname(probe);
  const real = join(realpathSync(probe), relative(probe, abs));
  const rel = relative(realpathSync(repoRoot), real);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) return refuse("out-dir-in-repo");
  return abs;
}

export interface ForwardClock {
  schema: "bakeoff500-forward-clock-v1";
  startDate: string | null;
  specHashes: { STOCKS: string; CRYPTO: string };
  note: string;
}

export function readClock(path: string = CLOCK_FILE): ForwardClock {
  let c: ForwardClock;
  try {
    c = JSON.parse(readFileSync(path, "utf8")) as ForwardClock;
  } catch {
    return refuse("forward-clock-file-unreadable");
  }
  if (c.schema !== "bakeoff500-forward-clock-v1" || (c.startDate !== null && typeof c.startDate !== "string")) return refuse("forward-clock-shape");
  if (c.startDate !== null) assertDate(c.startDate, "clock-start");
  return c;
}

/** The forward clock must NOT start until a human-reviewed commit sets a start date that pins both spec hashes. */
export function assertClockStarted(c: ForwardClock): string {
  if (c.startDate === null) return refuse("FORWARD_CLOCK_NOT_STARTED:awaiting-auditor-pass");
  if (c.specHashes?.STOCKS !== SPEC_HASHES.STOCKS || c.specHashes?.CRYPTO !== SPEC_HASHES.CRYPTO) return refuse("forward-clock-spec-hash-mismatch");
  return c.startDate;
}

function parseArgs(argv: string[], allowed: string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i];
    const v = argv[i + 1];
    if (!k?.startsWith("--") || v === undefined || !allowed.includes(k.slice(2))) return refuse("bad-args:" + (k ?? ""));
    out.set(k.slice(2), v);
  }
  return out;
}

const cachePath = (dir: string, lane: LaneId): string => join(dir, lane.toLowerCase() + "-dev-data.json");

async function loadDevData(lane: LaneId, cacheDir: string | undefined): Promise<{ data: LaneData; source: string }> {
  if (cacheDir) {
    const p = cachePath(cacheDir, lane);
    if (existsSync(p)) {
      const data = JSON.parse(readFileSync(p, "utf8")) as LaneData;
      assertLaneData(data);
      if (data.dates.at(-1)! > DEV_END_DATE) return refuse("cache-past-dev-end");
      return { data, source: "cache" };
    }
  }
  const data = lane === "STOCKS" ? await fetchStockData({ from: STOCK_SPEC.data.dataFrom, cutoff: DEV_END_DATE, apiKey: process.env.MASSIVE_API_KEY ?? "" }) : await fetchCryptoData({ from: CRYPTO_SPEC.data.dataFrom, cutoff: DEV_END_DATE });
  if (cacheDir) {
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(cachePath(cacheDir, lane), JSON.stringify(data));
  }
  return { data, source: lane === "STOCKS" ? "massive-live-fetch" : "coinbase-live-fetch" };
}

export function renderDevMarkdown(r: DevReport): string {
  const L = ["# " + r.laneId + " dev report: " + r.devGate.verdict + " (informational)", "", REPORT_HEADER, "", "specHash " + r.specHash, "dataSha256 " + r.dataSha256 + " (" + r.dataSource + ")", "window " + r.window.dataFirstDate + " .. " + r.window.dataLastDate + ", eval from " + r.window.evalStartDate + " (" + r.window.evalSessions + " sessions); sealed holdout from " + r.window.sealedHoldoutFrom + " not touched", ""];
  L.push("| cost | final $ | P&L $ | maxDD % | round trips | win % | avg hold | mean $/mo | median $/mo | buy&hold EW $ | ref B&H $ | random p50 / p90 $ | >B&H | >p90 |", "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const x of r.results) {
    const s = x.strategy;
    L.push("| " + x.multiplier + "x (" + x.costBpsPerSide + " bps) | " + s.finalNetUsd + " | " + s.netPnlUsd + " | " + s.maxDrawdownPct + " | " + s.roundTrips + " | " + s.winRatePct + " | " + s.avgHoldSessions + " | " + s.meanMonthlyUsd + " | " + s.medianMonthlyUsd + " | " + x.buyHoldEwFinalNetUsd + " | " + x.buyHoldRefFinalNetUsd + " | " + (x.random ? x.random.p50Usd + " / " + x.random.p90Usd : "n/a") + " | " + x.beatsBuyHoldEw + " | " + x.beatsRandomP90 + " |");
  }
  L.push("", "Caveats:", ...r.caveats.map((c) => "- " + c), "");
  return L.join("\n");
}

const FORBIDDEN_TEXT = /(apikey|bearer |authorization|secret|password|api_key)/iu;
export function checkReportText(text: string): void {
  if (FORBIDDEN_TEXT.test(text)) refuse("report-contains-credential-like-text");
  const doc = JSON.parse(text) as Record<string, unknown>;
  const lanes = (Array.isArray(doc.lanes) ? doc.lanes : [doc]) as Array<Record<string, unknown>>;
  if (doc.proven !== false || doc.liveReady !== false || doc.paperOnly !== true || doc.liveOrders !== 0) return refuse("report-stamps");
  if ("sealedHoldoutTouched" in doc && doc.sealedHoldoutTouched !== false) return refuse("report-sealed-holdout-touched");
  if (!lanes.length) return refuse("report-no-lanes");
}

export interface ForwardReport {
  schema: typeof FORWARD_REPORT_SCHEMA;
  family: typeof BAKEOFF_FAMILY;
  header: string;
  proven: false;
  liveReady: false;
  paperOnly: true;
  liveOrders: 0;
  startDate: string;
  asOfDate: string;
  lanes: ForwardLane[];
  decision: Decision;
  lines: string[];
}

export async function runForward(input: { nowMs: number; apiKey: string; clockPath?: string; fetchStock?: typeof fetchStockData; fetchCrypto?: typeof fetchCryptoData }): Promise<ForwardReport> {
  const start = assertClockStarted(readClock(input.clockPath));
  const stockCut = lastSettledEtDate(input.nowMs);
  const cryptoCut = lastCompletedUtcDate(input.nowMs);
  if (start > stockCut || start > cryptoCut) return refuse("forward-start-date-in-the-future");
  const fs = input.fetchStock ?? fetchStockData;
  const fc = input.fetchCrypto ?? fetchCryptoData;
  const stocks = await fs({ from: addDays(start, -140), cutoff: stockCut, apiKey: input.apiKey });
  const crypto = await fc({ from: addDays(start, -90), cutoff: cryptoCut });
  const lanes = [forwardLane("STOCKS", stocks, start), forwardLane("CRYPTO", crypto, start)];
  const decision = decide(lanes);
  return { schema: FORWARD_REPORT_SCHEMA, family: BAKEOFF_FAMILY, header: REPORT_HEADER, ...STAMPS, startDate: start, asOfDate: lanes.map((l) => l.asOfDate).sort().at(-1)!, lanes, decision, lines: [...lanes.map((l) => l.line), "BAKEOFF500 " + decision.text] } as ForwardReport;
}

export async function main(argv: string[]): Promise<void> {
  const [cmd, ...rest] = argv;
  if (cmd === "spec") {
    for (const l of ["STOCKS", "CRYPTO"] as const) console.log(LANE_SPECS[l].id + " " + SPEC_HASHES[l]);
    return;
  }
  if (cmd === "check") {
    const a = parseArgs(rest, ["file"]);
    const f = a.get("file");
    if (!f) return refuse("check:--file-required");
    checkReportText(readFileSync(f, "utf8"));
    console.log("bakeoff500 check: aggregate-only report valid");
    return;
  }
  if (cmd === "dev") {
    const a = parseArgs(rest, ["lane", "out-dir", "cache-dir"]);
    const outDir = a.get("out-dir");
    if (!outDir) return refuse("dev:--out-dir-required");
    assertOutDirSafe(outDir);
    const cacheDir = a.get("cache-dir");
    if (cacheDir) assertOutDirSafe(cacheDir);
    const which = a.get("lane") ?? "both";
    const lanes: LaneId[] = which === "stocks" ? ["STOCKS"] : which === "crypto" ? ["CRYPTO"] : which === "both" ? ["STOCKS", "CRYPTO"] : refuse("dev:--lane");
    mkdirSync(outDir, { recursive: true });
    for (const lane of lanes) {
      const { data, source } = await loadDevData(lane, cacheDir);
      const report = buildDevReport(lane, data, source);
      const base = join(outDir, "bakeoff500-dev-" + lane.toLowerCase());
      writeFileSync(base + ".json", JSON.stringify(report, null, 2) + "\n");
      writeFileSync(base + ".md", renderDevMarkdown(report));
      checkReportText(readFileSync(base + ".json", "utf8"));
      console.log("bakeoff500 dev " + lane + ": " + report.devGate.verdict + " specHash=" + report.specHash);
    }
    return;
  }
  if (cmd === "forward") {
    const a = parseArgs(rest, ["out-dir"]);
    const outDir = a.get("out-dir");
    if (!outDir) return refuse("forward:--out-dir-required");
    assertOutDirSafe(outDir);
    const rep = await runForward({ nowMs: Date.now(), apiKey: process.env.MASSIVE_API_KEY ?? "" });
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "bakeoff500-forward.json"), JSON.stringify(rep, null, 2) + "\n");
    writeFileSync(join(outDir, "bakeoff500-forward.md"), [REPORT_HEADER, "", ...rep.lines.map((l) => "- " + l), ""].join("\n"));
    checkReportText(readFileSync(join(outDir, "bakeoff500-forward.json"), "utf8"));
    for (const l of rep.lines) console.log(l);
    return;
  }
  return refuse("usage:dev|forward|check|spec");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
}
