# autoresearch-crypto-ledger/

Append-only, hash-chained trial log for the **crypto** autoresearch track (docs/AUTORESEARCH_CRYPTO.md): Coinbase
Exchange public candles, spot long-only + USD cash, read-only research. Separate from `research-ledger/` (official),
`autoresearch-ledger/` (daily stocks), and `autoresearch-intraday-ledger/` (intraday stocks); this track never reads or
writes any of them.

- `manifest.json`: static track stamps (venue, universe size, dev window, sealed holdout window, `heldOutEvaluated: false`,
  `delistedCoverage: "MISSING"`, `survivorshipDisclosure: true`, cost floor 35 bps/side, delay floor 1 bar, untraded-end
  penalty floor 50 bps, `EXPLORATORY_*` statuses). Must equal the engine's manifest byte-for-byte in meaning.
- `trials.jsonl`: one aggregate-only trial per line (`EXPLORATORY_KEEP` / `EXPLORATORY_REVERT` / `EXPLORATORY_REJECT_GATE`,
  never PROVEN), `cumulativeSearchTrials = trialSeq + 1`, `heldOutEvaluated: false`, no pair symbols, prices, candles,
  per-pair PnL, or trade lists.
- `trials.jsonl.head`: `{trialSeq, hash}` of the tip (created with the first trial line).
- `promoted.jsonl`: reserved for a future forward tracker; must stay empty.

Verified on every push by `src/autoresearch-crypto-ledger-check.ts origin/main` (tests.yml). Workflow runs write only to a
`$RUNNER_TEMP` copy and upload new lines as an artifact; committing them is a separate reviewed PR.
