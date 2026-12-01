# autoresearch-intraday-ledger/

Append-only, hash-chained trial log for the **intraday** autoresearch track (docs/AUTORESEARCH_INTRADAY_DESIGN.md).
Separate from `research-ledger/` (official) and `autoresearch-ledger/` (daily track); this track never reads or writes either.

- `trials.jsonl`: one aggregate-only trial per line (`EXPLORATORY_KEEP` / `EXPLORATORY_REVERT` / `EXPLORATORY_REJECT_GATE`,
  never PROVEN), `cumulativeSearchTrials = trialSeq + 1`, `heldOutEvaluated: false`, `delistedCoverage: "MISSING"`,
  `survivorshipDisclosure: true`, engine floors (execution delay >= 3 bars, cost >= 10 bps/side, untraded-close penalty >= 50 bps).
- `trials.jsonl.head`: `{trialSeq, hash}` of the tip (created with the first trial line).
- `promoted.jsonl`: reserved for a future intraday Zone 2 forward tracker (empty).

Verified on every push by `src/autoresearch-intraday-ledger-check.ts origin/main` (tests.yml). Workflow runs write only to a
`$RUNNER_TEMP` copy and upload new lines as an artifact; committing them is a separate reviewed PR.
