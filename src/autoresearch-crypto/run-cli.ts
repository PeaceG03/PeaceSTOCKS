/**
 * Bounded dev-only crypto autoresearch run on a ledger directory (a temp copy in CI):
 *   tsx src/autoresearch-crypto/run-cli.ts --cache <dir> --ledger-dir <dir> --out <summary.json>
 *     --seed N --max-trials N --max-seconds N --cost-bps N --execution-delay-bars N --run-id ID [--prior-trials N]
 * Refuses cost < 35 bps/side and delay < 1 bar (< 2 below 1h). `--prior-trials` defaults to 0 when omitted (the committed
 * v1 ledger is empty, and `.github/workflows/autoresearch-crypto.yml` is protected / not modified, so a CI copy still starts
 * at N=1 unless the flag is passed). Writes an aggregate-only summary.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { intFlag, parseFlags, strFlag } from "./cli-args";
import { readCryptoCache } from "./columnar-cache";
import { assertCryptoCost, assertExecutionDelay, MIN_UNTRADED_END_PENALTY_BPS } from "./config";
import { assertCryptoAggregateOnly } from "./ledger";
import { runCryptoLoop } from "./runner";

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const flags = parseFlags(process.argv.slice(2), ["cache", "ledger-dir", "out", "seed", "max-trials", "max-seconds", "cost-bps", "execution-delay-bars", "run-id", "prior-trials"]);
  const data = readCryptoCache(strFlag(flags, "cache"));
  const costBpsPerSide = assertCryptoCost(intFlag(flags, "cost-bps"));
  const executionDelayBars = assertExecutionDelay(intFlag(flags, "execution-delay-bars"), data.granularity);
  const maxTrials = intFlag(flags, "max-trials");
  const maxSeconds = intFlag(flags, "max-seconds");
  if (maxTrials > 500 || maxSeconds > 10_800) throw new Error("CRYPTO_CLI:budget-above-cap");
  const runId = strFlag(flags, "run-id");
  const priorTrials = intFlag(flags, "prior-trials", 0);
  const summary = runCryptoLoop({
    data,
    ledgerDir: strFlag(flags, "ledger-dir"),
    seed: intFlag(flags, "seed"),
    maxTrials,
    maxSeconds,
    evalConfig: { granularity: data.granularity, costBpsPerSide, executionDelayBars, untradedEndPenaltyBps: MIN_UNTRADED_END_PENALTY_BPS },
    runId,
    priorTrials,
  });
  assertCryptoAggregateOnly(summary, "summary");
  const out = strFlag(flags, "out");
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(summary, null, 2)}\n`);
  console.log(
    `crypto autoresearch: trials=${summary.trialsThisRun} cumulative=${summary.cumulativeSearchTrials} keep=${summary.decisions.EXPLORATORY_KEEP} revert=${summary.decisions.EXPLORATORY_REVERT} reject=${summary.decisions.EXPLORATORY_REJECT_GATE} stop=${summary.stopReason} heldOutEvaluated=false`,
  );
}
