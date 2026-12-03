/**
 * Bounded dev-only run of the v2 (26-pair) crypto autoresearch loop. (The ledger check is src/autoresearch-crypto-v2-ledger-check.ts.)
 *   tsx src/autoresearch-crypto/v2-cli.ts run --cache <dir> --ledger-dir <dir> --out <summary.json> --seed N --max-trials N --max-seconds N
 *                                         --cost-bps N --execution-delay-bars N --run-id ID [--profile standard|defensive]
 * `run` refuses cost < 35 bps/side and delay < 1 bar; the cache must hold exactly the 26 v2 pairs; the ledger must carry the v2
 * manifest (universeSize 26). `--profile` (default standard) selects the search profile: "defensive" is the opt-in bear-market-safe
 * profile (see defensive.ts); "standard" is bit-identical to before. Writes an aggregate-only summary. The sealed holdout is never touched.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { intFlag, parseFlags, strFlag } from "./cli-args";
import { readCryptoCache } from "./columnar-cache";
import { assertCryptoCost, assertExecutionDelay, MIN_UNTRADED_END_PENALTY_BPS } from "./config";
import { DEFAULT_SEARCH_PROFILE, isSearchProfile } from "./defensive";
import { assertCryptoAggregateOnly } from "./ledger";
import { runCryptoLoop } from "./runner";
import { CRYPTO_V2_LEDGER_PROFILE } from "./v2";
import { UNIVERSE_V2 } from "./universe";

export function runV2(argv: readonly string[]): void {
  const flags = parseFlags(argv, ["cache", "ledger-dir", "out", "seed", "max-trials", "max-seconds", "cost-bps", "execution-delay-bars", "run-id", "profile"]);
  const data = readCryptoCache(strFlag(flags, "cache"));
  if (JSON.stringify(data.pairs) !== JSON.stringify([...UNIVERSE_V2].sort())) throw new Error("CRYPTO_V2_CLI:cache-is-not-the-v2-universe");
  const costBpsPerSide = assertCryptoCost(intFlag(flags, "cost-bps"));
  const executionDelayBars = assertExecutionDelay(intFlag(flags, "execution-delay-bars"), data.granularity);
  const profile = flags.get("profile") ?? DEFAULT_SEARCH_PROFILE;
  if (!isSearchProfile(profile)) throw new Error("CRYPTO_V2_CLI:profile-must-be-standard-or-defensive");
  const maxTrials = intFlag(flags, "max-trials");
  const maxSeconds = intFlag(flags, "max-seconds");
  if (maxTrials > 500 || maxSeconds > 10_800) throw new Error("CRYPTO_CLI:budget-above-cap");
  const summary = runCryptoLoop({
    data,
    ledgerDir: strFlag(flags, "ledger-dir"),
    seed: intFlag(flags, "seed"),
    maxTrials,
    maxSeconds,
    evalConfig: { granularity: data.granularity, costBpsPerSide, executionDelayBars, untradedEndPenaltyBps: MIN_UNTRADED_END_PENALTY_BPS },
    runId: strFlag(flags, "run-id"),
    universe: UNIVERSE_V2,
    ledgerProfile: CRYPTO_V2_LEDGER_PROFILE,
    profile,
  });
  assertCryptoAggregateOnly(summary, "summary");
  const out = strFlag(flags, "out");
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(summary, null, 2)}\n`);
  console.log(
    `crypto v2 autoresearch: universe=${summary.universeSize} trials=${summary.trialsThisRun} cumulative=${summary.cumulativeSearchTrials} keep=${summary.decisions.EXPLORATORY_KEEP} revert=${summary.decisions.EXPLORATORY_REVERT} reject=${summary.decisions.EXPLORATORY_REJECT_GATE} stop=${summary.stopReason} profile=${profile} heldOutEvaluated=false`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === "run") runV2(rest);
  else throw new Error("CRYPTO_V2_CLI:usage");
}
