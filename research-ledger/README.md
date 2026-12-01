# Research ledger (append-only, committed)

The one variant log and held-out seal for this repository. `pnpm research` always reads and appends
here; `--out` only receives results. Commit both `.jsonl` files and their `.head` files after every
research run: the committed head is the anchor `gitCommittedHead` checks on every read, so dropping or
re-chaining lines (even with the head file rewritten) is refused as `LOG_TAMPERED` while the rewrite is
uncommitted. A rewrite committed as a new commit passes that local check; CI's ledger check
(`src/research-ledger-check.ts`) fails on it, because main's committed heads must stay in the chain and
main's held-out markers must stay unchanged. That check is advisory, not a required check (no branch
protection on main, and a PR runs its own copy of the workflow and checker), so a reviewer must look for
it. Outside git the anchor fails open (only the head file guards).

- `variants.jsonl`: every evaluated strategy (hashes, per-fold and pooled metrics; no symbols). Its
  distinct candidate hashes are the Holm family size, so it must never be reset.
- `heldout.jsonl`: REGISTER / EVALUATE / RESULT / UNSEAL records of the held-out seal; evaluation
  markers go in `heldout-markers/` and are committed too.

- `preregistration.jsonl`: immutable peek contamination disclosure (`2026-08-27..2026-11-19`) and SHA-256 anchored `PREREGISTER` records for Round 1 (`config/research-preregistration-v1.json` / `docs/RESEARCH_PREREGISTRATION.md`, 13 ideas, m=28), Round 2 (`config/research-preregistration-round2.json` / `docs/RESEARCH_PREREGISTRATION_ROUND2.md`, 4 hyst25 sizing/vol-target variants, cumulative Holm m=32), and Round 3 (`config/research-preregistration-round3.json` / `docs/RESEARCH_PREREGISTRATION_ROUND3.md`, 4 fully-invested low-volatility selection variants, cumulative Holm m=36).

Seeded from the harness-v1 baseline (2026-11-24, scanner "main@f1605fe7 scanner-config-v0.1"):
5 variants, 5 registrations, held-out not evaluated.
Then the post-floor (v2) baseline (2026-11-24, derived scanner label
"7586e96ac8e4 scanner-v0.1 config-d003c0562045"): 5 more variants and 5 more registrations (same
held-out window), so 10 variants tried and a Holm family of 10; held-out still not evaluated.
Then the post-backfill baseline (2026-12-01, GitHub Actions run 46611085101 on main 4bd94e92,
derived scanner label "4bd94e9204d5 scanner-v0.1 config-d003c0562045"): 5 more variants and 5 more
registrations (same held-out window, not evaluated), so 15 variants tried. A post-backfill
PREREGISTER record then sets baselineVariantsCount to 15 (13 pre-registered ideas unchanged; Holm
family m = 28). Colliding symbol-date pairs are excluded on both sides before features, returns, or
the universe. Held-out still not evaluated.
Then the 13 pre-registered idea evaluations (2026-12-01, GitHub Actions run 46620216311 on main
a1d3da46, derived scanner label "a1d3da46a192 scanner-v0.1 config-d003c0562045", DevCacheMeta v3):
13 variant records and 13 registrations (same sealed held-out window, not evaluated). All 13
verdicts are NOT_PROVEN (`passedDevCount: 0`). An IDEAS_PROVENANCE entry records the run; the
latest PREREGISTER remains the m=28 post-backfill record. variants tried = 28. Held-out still not
evaluated.
Then a Round 2 PREREGISTER (2026-12-01) adds four long-only sizing / vol-target variants on
`hysteresis_hold_top25` (`hyst25_invvol`, `hyst25_voltarget_10`, `hyst25_invvol_voltarget_10`,
`hyst25_invvol_voltarget_12`). baselineVariantsCount is 28 (the already-registered pool) and
holmFamilySize is 32.
Then the 4 Round 2 idea evaluations (2026-12-01, GitHub Actions run 46647040446 on main
e444ebad, derived scanner label "e444ebad8fb0 scanner-v0.1 config-d003c0562045", DevCacheMeta v3):
4 variant records and 4 registrations (same sealed held-out window, not evaluated). All 4
verdicts are NOT_PROVEN (`passedDevCount: 0`). An IDEAS_PROVENANCE entry records the run; the
latest PREREGISTER remains the Round 2 m=32 record. variants tried = 32. Held-out still not
evaluated.
Then a Round 3 PREREGISTER (2026-12-01) adds four strictly long-only, 100%-invested low-volatility
selection variants (`lowvol_q50_comp_hyst25_ew`, `lowvol_q50_comp_hyst25_invvol`,
`risk_adj_comp_hyst25_ew`, `risk_adj_comp_hyst25_invvol`). baselineVariantsCount is 32 (the
already-registered pool) and holmFamilySize is 36.
Then the 4 Round 3 idea evaluations (2026-12-01, GitHub Actions run 46720126362 on main
a4f11593, derived scanner label "a4f115930f40 scanner-v0.1 config-d003c0562045", DevCacheMeta v3):
4 variant records and 4 registrations (same sealed held-out window, not evaluated). All 4
verdicts are NOT_PROVEN (`passedDevCount: 0`). An IDEAS_PROVENANCE entry records the run; the
latest PREREGISTER remains the Round 3 m=36 record. variants tried = 36. Held-out still not
evaluated.
