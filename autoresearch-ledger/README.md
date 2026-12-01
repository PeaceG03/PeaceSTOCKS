# autoresearch-ledger/

Append-only log of the automated research loop (`src/autoresearch-cli.ts`). It is strictly separate
from the official `research-ledger/`; the loop never reads or writes `research-ledger/` and refuses
any `--ledger-dir` inside it. Full design: [`docs/AUTORESEARCH_DESIGN.md`](../docs/AUTORESEARCH_DESIGN.md).

## 4-zone firewall

| Zone | What | Dates | Who touches it |
| --- | --- | --- | --- |
| Zone 1 | In-loop dev search (mutate -> evaluate -> judge -> log) | sessions, entries and exits `<= 2026-08-26` | the loop, any number of trials, every trial counted |
| Zone 2 | Prospective forward paper-tracking of a frozen Champion | new sessions after `2026-11-20`, scored only after `promotedAt` | PR #153 tracker; bars-only collection, no live alerts |
| Zone 3 | The single sealed holdout | `2026-08-27 .. 2026-11-20` | nobody in this loop (`heldOutEvaluated: false` always) |
| Zone 4 | Real money | - | only with Auditor sign-off AND Peace's direct yes |

## Files

- `trials.jsonl`: one hash-chained line per evaluated spec (`trialSeq`, `prevHash`, `hash`, `timestamp`,
  `runId`, `parentStrategyHash`, `mutationOp`, `strategyHash`, `spec`, aggregate-only `devMetrics`,
  `decision`, `gateFailures`, `cumulativeSearchTrials`, `rawP`, `deflatedSharpe`, `holmAdjustedP`,
  `heldOutEvaluated: false`). Decisions are only `EXPLORATORY_KEEP`, `EXPLORATORY_REVERT`, or
  `EXPLORATORY_REJECT_GATE`. Nothing here is ever proven.
- `trials.jsonl.head`: `{trialSeq, hash}` of the tip (written with the first trial).
- `promoted.jsonl`: Zone 2 Champions (empty until PR #153). Each line must reference an
  `EXPLORATORY_KEEP` trial and satisfy `promotedAt < firstScoredSessionDate` (anti-retroactive) with
  `firstScoredSessionDate` after the holdout end.

CI (`tests.yml`) runs `tsx src/autoresearch-ledger-check.ts origin/main`: chain, monotonic counters,
statuses, aggregate-only content, the promotion rule, and that `origin/main`'s files are byte-for-byte
prefixes of the branch's files.
