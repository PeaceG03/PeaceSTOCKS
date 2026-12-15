// bakeoff500_v2 CLI (PAPER / RESEARCH ONLY, zero orders, no schedule). Commands: spec, mde, dev, replay, holdout (guarded, one touch), forward, check.
//   mde     : power report from dev-window prices only; run and read BEFORE dev.
//   dev     : dev-window sweep of both manifests (aggregate JSON + Markdown to --out-dir, outside the repo). Never fetches past the dev end.
//   replay  : 60-session live-vs-batch replay check, synthetic round trips and Track A plumbing on dev data.
//   holdout : the one-touch confirmatory run of the named primaries. REFUSES unless the clock file names primaries and the confirm token matches; writes a one-touch marker.
//   forward : deterministic forward replay from the committed clock; REFUSES while startDate is null (Auditor has not passed the PR).
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { addDays, assertDate, dataSha256, fetchCryptoData, fetchStockData, fetchStockHistory, lastCompletedUtcDate, lastSettledEtDate } from "./data";
import { assertLaneData, buildTr, normalizeToTr, type LaneData } from "./engine";
import { portfolioCapDate, replayCheck, runForwardLane, syntheticRoundTrip, syntheticTrackAPlumbing, type ForwardLane } from "./live";
import { ALL_VARIANTS, COSTS, FAMILY, MANIFEST_HASHES, PAPER_HEADER, PRIOR_TRIALS, PRIOR_TRIAL_COUNT, PROTOCOL, PROTOCOL_HASH, SEALED_FROM_DATE, STAMPS, WINDOWS, refuse, variantHash, type Market, type Variant } from "./spec";
import { evalVariant, holmFamily, mdeReport, runSweep, type MdeRow, type Summary, type VariantResult } from "./sweep";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const CLOCK_FILE = join(REPO_ROOT, "config", "bakeoff500-forward-clock.json");
export const CLOCK_SCHEMA = "bakeoff500-forward-clock-v2" as const;
export const LANE_KEYS = ["STOCKS_A", "STOCKS_B", "CRYPTO_A", "CRYPTO_B"] as const;
export type LaneKey = (typeof LANE_KEYS)[number];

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
  schema: typeof CLOCK_SCHEMA;
  startDate: string | null;
  manifestHashes: { A: string; B: string };
  protocolHash: string;
  /** Named from the dev sweep BEFORE the holdout is touched; null where no variant passed the dev gate. */
  primaries: Record<LaneKey, string | null>;
  /** Per-strategy halt drawdown (fraction), 1.25 x the primary's own dev max drawdown at 2x costs. */
  haltDrawdown: Record<LaneKey, number | null>;
  note: string;
}
export function readClock(path: string = CLOCK_FILE): ForwardClock {
  let c: ForwardClock;
  try {
    c = JSON.parse(readFileSync(path, "utf8")) as ForwardClock;
  } catch {
    return refuse("forward-clock-file-unreadable");
  }
  if (c.schema !== CLOCK_SCHEMA || (c.startDate !== null && typeof c.startDate !== "string") || !c.primaries || !c.haltDrawdown) return refuse("forward-clock-shape");
  if (c.startDate !== null) assertDate(c.startDate, "clock-start");
  for (const k of LANE_KEYS) {
    const id = c.primaries[k];
    if (id !== null && !ALL_VARIANTS.some((v) => v.id === id)) return refuse("forward-clock-unknown-primary:" + k);
  }
  return c;
}
export function assertClockStarted(c: ForwardClock): string {
  if (c.startDate === null) return refuse("FORWARD_CLOCK_NOT_STARTED:awaiting-auditor-pass");
  if (c.manifestHashes?.A !== MANIFEST_HASHES.A || c.manifestHashes?.B !== MANIFEST_HASHES.B || c.protocolHash !== PROTOCOL_HASH) return refuse("forward-clock-hash-mismatch");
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

const cachePath = (dir: string, market: Market, tag: string): string => join(dir, market.toLowerCase() + "-" + tag + "-data.json");
export interface LoadedData {
  lane: LaneData;
  sha: string;
  source: string;
  reconcile?: unknown;
}
export async function loadResearchData(market: Market, cutoff: string, tag: string, cacheDir?: string): Promise<LoadedData> {
  if (cutoff > WINDOWS[market].holdoutEnd) return refuse("cutoff-past-sealed-boundary");
  if (cacheDir) {
    const p = cachePath(cacheDir, market, tag);
    if (existsSync(p)) {
      const cached = JSON.parse(readFileSync(p, "utf8")) as { lane: LaneData; reconcile?: unknown; source: string };
      assertLaneData(cached.lane);
      if (cached.lane.dates.at(-1)! > cutoff) return refuse("cache-past-cutoff");
      return { lane: cached.lane, sha: dataSha256(cached.lane), source: "cache:" + cached.source, reconcile: cached.reconcile };
    }
  }
  let lane: LaneData;
  let reconcile: unknown;
  let source: string;
  if (market === "STOCKS") {
    const h = await fetchStockHistory({ from: WINDOWS.STOCKS.dataFrom, cutoff });
    lane = h.lane;
    reconcile = { datesDropped: h.datesDropped, perSymbol: h.reconcile };
    source = "yahoo-v8-query1-adjclose-reconciled-with-query2";
  } else {
    lane = await fetchCryptoData({ from: WINDOWS.CRYPTO.dataFrom, cutoff });
    source = "coinbase-exchange-daily-candles";
  }
  if (cacheDir) {
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(cachePath(cacheDir, market, tag), JSON.stringify({ lane, reconcile, source }));
  }
  return { lane, sha: dataSha256(lane), source, reconcile };
}

const hashesMap = (): Record<string, string> => Object.fromEntries(ALL_VARIANTS.map((v) => [v.id, variantHash(v)]));
const r4 = (x: number): number => Math.round(x * 1e4) / 1e4;
const r2 = (x: number): number => Math.round(x * 100) / 100;

export function renderMde(mde: MdeRow[]): string {
  const L = ["# bakeoff500_v2 power / minimum detectable effect (computed BEFORE any strategy result)", "", PAPER_HEADER, "", "Track A: minimum detectable annualized mean excess return at 80% power, one-sided alpha 0.05 (uncorrected) and Holm-corrected over all " + (ALL_VARIANTS.length + PRIOR_TRIAL_COUNT) + " trials. Track B: minimum detectable mean net edge per trade vs the 2x round-trip cost; larger than the cost means INSUFFICIENT POWER (reported, not eligible).", "", "| variant | days | basket daily sd | MDE %/yr (uncorrected) | MDE %/yr (Holm) | exp. trades | MDE bps/trade | 2x round-trip bps | insufficient |", "|---|---|---|---|---|---|---|---|---|"];
  for (const m of mde) L.push("| " + m.id + " | " + m.evalDays + " | " + r4(m.basketDailySd) + " | " + (m.mdeAnnualPctUncorrected === null ? "-" : r2(m.mdeAnnualPctUncorrected)) + " | " + (m.mdeAnnualPctCorrected === null ? "-" : r2(m.mdeAnnualPctCorrected)) + " | " + (m.expectedTrades ?? "-") + " | " + (m.mdePerTradeBps === null ? "-" : r2(m.mdePerTradeBps)) + " | " + (m.roundTripCostBpsAt2x ?? "-") + " | " + m.insufficientPower + " |");
  return L.join("\n") + "\n";
}

export interface DevReport {
  schema: "bakeoff500-dev-report-v2";
  family: typeof FAMILY;
  header: string;
  proven: false;
  liveReady: false;
  paperOnly: true;
  liveOrders: 0;
  sealedHoldoutTouched: false;
  sealedFrom: string;
  manifestHashes: typeof MANIFEST_HASHES;
  protocolHash: string;
  costsAssumed: { stocksBps: number; cryptoMarketBps: number; cryptoLimitBps: number; cryptoFeeTierConfirmed: boolean };
  data: Record<string, { sha256: string; source: string; first: string; last: string; evalFrom: string; reconcile?: unknown }>;
  family_: { newVariants: number; priorTrials: number; priorTrialSources: typeof PRIOR_TRIALS; expectedRawChancePasses: number };
  mde: MdeRow[];
  holm: Array<{ id: string; rawP1x: number; holmP: number; holmSignificant: boolean }>;
  summaries: Summary[];
  primaries: Record<LaneKey, string | null>;
  haltDrawdown: Record<LaneKey, number | null>;
  survivors: string[];
  conclusion: string;
}

export function buildDevReport(inputs: Array<{ market: Market; data: LoadedData; evalFrom: string }>, mde: MdeRow[], summaries: Summary[]): DevReport {
  const holm = holmFamily(summaries.flatMap((s) => s.results.map((r) => ({ id: r.id, rawP1x: r.rawP1x }))));
  const primaries = {} as Record<LaneKey, string | null>;
  const halts = {} as Record<LaneKey, number | null>;
  for (const s of summaries) for (const t of ["A", "B"] as const) {
    const key = (s.market + "_" + t) as LaneKey;
    primaries[key] = s.primaries[t];
    halts[key] = s.primaries[t] ? s.results.find((r) => r.id === s.primaries[t])!.haltDrawdownLevel : null;
  }
  const survivors = summaries.flatMap((s) => s.survivors);
  const conclusion = survivors.length === 0 ? "ZERO_SURVIVORS: no variant cleared the dev gate at 2x costs; default is BUY_AND_HOLD or NOT_VIABLE_AT_THIS_ACCOUNT_SIZE. The forward clock has nothing to follow." : "GATE_PASSERS_ON_DEV: " + survivors.join(", ") + " (selection only; the one-touch holdout decides; expect about " + (ALL_VARIANTS.length * 0.05).toFixed(1) + " raw chance passes among " + ALL_VARIANTS.length + " variants).";
  const data: DevReport["data"] = {};
  for (const i of inputs) data[i.market] = { sha256: i.data.sha, source: i.data.source, first: i.data.lane.dates[0]!, last: i.data.lane.dates.at(-1)!, evalFrom: i.evalFrom, ...(i.data.reconcile ? { reconcile: i.data.reconcile } : {}) };
  return { schema: "bakeoff500-dev-report-v2", family: FAMILY, header: PAPER_HEADER, ...STAMPS, sealedHoldoutTouched: false, sealedFrom: SEALED_FROM_DATE, manifestHashes: MANIFEST_HASHES, protocolHash: PROTOCOL_HASH, costsAssumed: { stocksBps: COSTS.STOCKS.marketBps, cryptoMarketBps: COSTS.CRYPTO.marketBps, cryptoLimitBps: COSTS.CRYPTO.limitBps, cryptoFeeTierConfirmed: COSTS.cryptoFeeTierConfirmed }, data, family_: { newVariants: ALL_VARIANTS.length, priorTrials: PRIOR_TRIAL_COUNT, priorTrialSources: PRIOR_TRIALS, expectedRawChancePasses: ALL_VARIANTS.length * 0.05 }, mde, holm, summaries, primaries, haltDrawdown: halts, survivors, conclusion } as DevReport;
}

export function renderDevMarkdown(r: DevReport): string {
  const L = ["# bakeoff500_v2 dev report (informational; selection only)", "", r.header, "", "Manifest A " + r.manifestHashes.A + ", manifest B " + r.manifestHashes.B + ", protocol " + r.protocolHash, "Crypto fee tier " + (r.costsAssumed.cryptoFeeTierConfirmed ? "confirmed" : "NOT CONFIRMED (assumed Intro tier: 90 bps taker, 50 bps maker)"), "", "**" + r.conclusion + "**", ""];
  for (const [m, d] of Object.entries(r.data)) L.push("- " + m + " data " + d.first + " .. " + d.last + ", eval from " + d.evalFrom + ", sha256 " + d.sha256 + " (" + d.source + ")");
  L.push("", "Family: " + r.family_.newVariants + " new variants + " + r.family_.priorTrials + " earlier trials (p=1 placeholders) in Holm; expected raw chance passes at alpha 0.05 = " + r.family_.expectedRawChancePasses.toFixed(2) + ".", "");
  for (const s of r.summaries) {
    L.push("## " + s.market + " (eval from " + s.evalFrom + ")", "", "| variant | cost | final $ | after-tax $ | Sharpe | maxDD | B&H final $ / Sharpe / maxDD | matched B&H $ | random p90 Sharpe | trades | p(1x) | gate |", "|---|---|---|---|---|---|---|---|---|---|---|---|");
    for (const v of s.results) for (const l of v.legs) L.push("| " + v.id + (v.insufficientPower ? " (INSUFFICIENT POWER)" : "") + " | " + l.mult + "x (" + l.sideBps + " bps " + l.mode + ") | " + r2(l.finalNetUsd) + " | " + r2(l.afterTaxFinalUsd) + " | " + r2(l.sharpe) + " | " + r4(l.maxDrawdown) + " | " + r2(l.bh.finalNetUsd) + " / " + r2(l.bh.sharpe) + " / " + r4(l.bh.maxDrawdown) + " | " + r2(l.bhExposureMatched.finalNetUsd) + " | " + r2(l.randomTiming.sharpeP90) + " | " + l.fills + " | " + (l.mult === 1 ? r4(l.rawBootstrapP) : "-") + " | " + (l.mult === 2 ? String(l.gate.pass) : "-") + " |");
    L.push("", "Primaries: A=" + (s.primaries.A ?? "none") + ", B=" + (s.primaries.B ?? "none"), "");
  }
  return L.join("\n");
}

const FORBIDDEN_TEXT = /(apikey|bearer |authorization|secret|password|api_key)/iu;
export function checkReportText(text: string): void {
  if (FORBIDDEN_TEXT.test(text)) refuse("report-contains-credential-like-text");
  const doc = JSON.parse(text) as Record<string, unknown>;
  if (doc.proven !== false || doc.liveReady !== false || doc.paperOnly !== true || doc.liveOrders !== 0) return refuse("report-stamps");
  if ("sealedHoldoutTouched" in doc && doc.sealedHoldoutTouched !== false) return refuse("report-sealed-holdout-touched");
}

/* ------------------------------- holdout (one touch, guarded) ------------------------------- */
export const holdoutConfirmToken = (): string => "HOLDOUT_ONE_TOUCH_" + MANIFEST_HASHES.A.slice(0, 8) + "_" + MANIFEST_HASHES.B.slice(0, 8);

export interface HoldoutRow {
  lane: LaneKey;
  id: string;
  result: VariantResult;
  pass: boolean;
  threshold: number;
}
/** Holdout verdict for a named primary: the dev gate criteria at 2x costs, with bootstrap p < 0.05 / (number of primaries touched). */
export function holdoutVerdict(lane: LaneKey, r: VariantResult, nPrimaries: number): HoldoutRow {
  const threshold = 0.05 / nPrimaries;
  const l2 = r.legs.find((l) => l.mult === 2)!;
  const g = l2.gate;
  const pass = g.sharpeVsBh && g.drawdownVsBh && g.beatsRandomP90 && g.excessPositive && r.rawP1x < threshold && g.sufficientPower;
  return { lane, id: r.id, result: r, pass, threshold };
}

export async function runHoldout(input: { clockPath?: string; outDir: string; confirm: string; cacheDir?: string; load?: typeof loadResearchData }): Promise<HoldoutRow[]> {
  if (input.confirm !== holdoutConfirmToken()) return refuse("holdout-confirm-token-mismatch");
  const clock = readClock(input.clockPath);
  const named = LANE_KEYS.filter((k) => clock.primaries[k] !== null);
  if (named.length === 0) return refuse("holdout:no-primaries-named");
  const out = assertOutDirSafe(input.outDir);
  const marker = join(out, "holdout-touched.json");
  if (existsSync(marker)) return refuse("holdout-already-touched");
  mkdirSync(out, { recursive: true });
  writeFileSync(marker, JSON.stringify({ touchedFor: named, primaries: clock.primaries, manifestHashes: MANIFEST_HASHES }));
  const load = input.load ?? loadResearchData;
  const rows: HoldoutRow[] = [];
  for (const market of ["STOCKS", "CRYPTO"] as const) {
    const lanes = named.filter((k) => k.startsWith(market));
    if (!lanes.length) continue;
    const data = await load(market, WINDOWS[market].holdoutEnd, "holdout", input.cacheDir);
    const d = data.lane;
    const tr = buildTr(d);
    const startIdx = d.dates.indexOf(WINDOWS[market].holdoutFrom);
    if (startIdx < 0) return refuse("holdout-start-not-in-data");
    for (const k of lanes) {
      const v = ALL_VARIANTS.find((x) => x.id === clock.primaries[k])!;
      const res = evalVariant(v, d, tr, startIdx, d.dates.length - 1, variantHash(v), false);
      rows.push(holdoutVerdict(k, res, named.length));
    }
  }
  return rows;
}

/* ------------------------------- forward ------------------------------- */
export interface ForwardReport {
  schema: "bakeoff500-forward-report-v2";
  family: typeof FAMILY;
  header: string;
  proven: false;
  liveReady: false;
  paperOnly: true;
  liveOrders: 0;
  startDate: string;
  asOfDate: string;
  portfolioCapDate: string | null;
  lanes: Array<Omit<ForwardLane, "equityByDate">>;
  lines: string[];
}

export async function runForward(input: { nowMs: number; apiKey: string; clockPath?: string; fetchStock?: typeof fetchStockData; fetchCrypto?: typeof fetchCryptoData }): Promise<ForwardReport> {
  const clock = readClock(input.clockPath);
  const start = assertClockStarted(clock);
  const named = LANE_KEYS.filter((k) => clock.primaries[k] !== null);
  if (named.length === 0) return refuse("forward:no-primaries-named");
  const stockCut = lastSettledEtDate(input.nowMs);
  const cryptoCut = lastCompletedUtcDate(input.nowMs);
  if (start > stockCut || start > cryptoCut) return refuse("forward-start-date-in-the-future");
  const needStocks = named.some((k) => k.startsWith("STOCKS"));
  const needCrypto = named.some((k) => k.startsWith("CRYPTO"));
  const stocks = needStocks ? normalizeToTr(await (input.fetchStock ?? fetchStockData)({ from: addDays(start, -560), cutoff: stockCut, apiKey: input.apiKey })) : null;
  const crypto = needCrypto ? await (input.fetchCrypto ?? fetchCryptoData)({ from: addDays(start, -420), cutoff: cryptoCut }) : null;
  const run = (capDate: string | null): ForwardLane[] =>
    named.map((k) => {
      const v = ALL_VARIANTS.find((x) => x.id === clock.primaries[k])!;
      const d = (k.startsWith("STOCKS") ? stocks : crypto)!;
      return runForwardLane(k, v, d, start, clock.haltDrawdown[k] ?? 0.4, capDate, named.length);
    });
  let lanes = run(null);
  const cap = portfolioCapDate(lanes);
  if (cap) lanes = run(cap);
  const lines = lanes.flatMap((l) => [l.line, l.monthlyLine]);
  if (cap) lines.push("BAKEOFF500 PORTFOLIO CAP: combined paper equity lost 15% on " + cap + "; every lane halted (still tracked on the scoreboard).");
  return { schema: "bakeoff500-forward-report-v2", family: FAMILY, header: PAPER_HEADER, ...STAMPS, startDate: start, asOfDate: lanes.map((l) => l.asOfDate).sort().at(-1)!, portfolioCapDate: cap, lanes: lanes.map(({ equityByDate: _e, ...rest }) => rest), lines } as ForwardReport;
}

/* ------------------------------- main ------------------------------- */
function writeOut(outDir: string, name: string, text: string): void {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, name), text);
}

export async function main(argv: string[]): Promise<void> {
  const [cmd, ...rest] = argv;
  if (cmd === "spec") {
    console.log("manifestA " + MANIFEST_HASHES.A + "\nmanifestB " + MANIFEST_HASHES.B + "\nprotocol " + PROTOCOL_HASH + "\nvariants " + ALL_VARIANTS.length + "\npriorTrials " + PRIOR_TRIAL_COUNT);
    for (const v of ALL_VARIANTS) console.log(v.id + " " + variantHash(v));
    return;
  }
  if (cmd === "check") {
    const f = parseArgs(rest, ["file"]).get("file");
    if (!f) return refuse("check:--file-required");
    checkReportText(readFileSync(f, "utf8"));
    console.log("bakeoff500 check: aggregate-only report valid");
    return;
  }
  if (cmd === "mde" || cmd === "dev" || cmd === "replay") {
    const a = parseArgs(rest, ["out-dir", "cache-dir"]);
    const outDir = a.get("out-dir") ? assertOutDirSafe(a.get("out-dir")!) : undefined;
    const loaded: Array<{ market: Market; data: LoadedData; evalFrom: string }> = [];
    for (const market of ["STOCKS", "CRYPTO"] as const) {
      const data = await loadResearchData(market, WINDOWS[market].devEnd, "dev", a.get("cache-dir"));
      if (data.lane.dates.at(-1)! > WINDOWS[market].devEnd) return refuse("dev-data-past-dev-end");
      loaded.push({ market, data, evalFrom: data.lane.dates[WINDOWS[market].evalStartSessions]! });
    }
    const mde = loaded.flatMap((l) => mdeReport(l.data.lane, l.market, WINDOWS[l.market].evalStartSessions));
    if (cmd === "mde") {
      const md = renderMde(mde);
      console.log(md);
      if (outDir) {
        writeOut(outDir, "bakeoff500-mde.md", md);
        writeOut(outDir, "bakeoff500-mde.json", JSON.stringify({ schema: "bakeoff500-mde-v2", ...STAMPS, manifestHashes: MANIFEST_HASHES, mde }, null, 2));
      }
      return;
    }
    if (cmd === "replay") {
      const out: unknown[] = [];
      for (const l of loaded) {
        const d = l.data.lane;
        for (const v of ALL_VARIANTS.filter((x) => x.market === l.market)) out.push(replayCheck(v, d, d.dates.length - 1, 60));
      }
      const rt = [syntheticRoundTrip(3), syntheticRoundTrip(90), syntheticRoundTrip(180)];
      const plumb = [...syntheticTrackAPlumbing(ALL_VARIANTS, "STOCKS"), ...syntheticTrackAPlumbing(ALL_VARIANTS, "CRYPTO")];
      const ok = (out as Array<{ ok: boolean }>).every((x) => x.ok) && rt.every((x) => x.ok) && plumb.every((x) => x.ok);
      const text = JSON.stringify({ schema: "bakeoff500-replay-v2", ...STAMPS, sealedHoldoutTouched: false, ok, replay: out, roundTrips: rt, trackAPlumbing: plumb }, null, 2);
      console.log(text);
      if (outDir) writeOut(outDir, "bakeoff500-replay.json", text);
      if (!ok) return refuse("replay-failed");
      return;
    }
    const hashes = hashesMap();
    const summaries = loaded.map((l) => runSweep(l.market, l.data.lane, hashes, mde));
    const report = buildDevReport(loaded, mde, summaries);
    const text = JSON.stringify(report, null, 2);
    checkReportText(text);
    console.log(renderMde(mde));
    console.log(renderDevMarkdown(report));
    if (outDir) {
      writeOut(outDir, "bakeoff500-dev.json", text);
      writeOut(outDir, "bakeoff500-dev.md", renderDevMarkdown(report));
    }
    return;
  }
  if (cmd === "holdout") {
    const a = parseArgs(rest, ["out-dir", "cache-dir", "confirm"]);
    const rows = await runHoldout({ outDir: a.get("out-dir") ?? refuse("holdout:--out-dir-required"), confirm: a.get("confirm") ?? "", ...(a.get("cache-dir") ? { cacheDir: a.get("cache-dir")! } : {}) });
    const text = JSON.stringify({ schema: "bakeoff500-holdout-v2", ...STAMPS, rows }, null, 2);
    checkReportText(text);
    writeOut(assertOutDirSafe(a.get("out-dir")!), "bakeoff500-holdout.json", text);
    console.log(rows.map((r) => r.lane + " " + r.id + " holdout " + (r.pass ? "PASS" : "FAIL")).join("\n"));
    return;
  }
  if (cmd === "forward") {
    const a = parseArgs(rest, ["now-ms", "out-file"]);
    const nowMs = a.get("now-ms") ? Number(a.get("now-ms")) : Date.now();
    const rep = await runForward({ nowMs, apiKey: process.env.MASSIVE_API_KEY ?? "" });
    for (const l of rep.lines) console.log(l);
    const text = JSON.stringify(rep, null, 2);
    checkReportText(text);
    if (a.get("out-file")) writeFileSync(a.get("out-file")!, text);
    return;
  }
  return refuse("usage: spec | mde | dev | replay | holdout | forward | check");
}

export type { Variant };
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
}
