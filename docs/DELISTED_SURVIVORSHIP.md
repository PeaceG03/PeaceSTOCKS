# Delisted-stock survivorship coverage (`src/delisted-survivorship/`, `delisted-survivorship-pull.yml`)

Every intraday report so far is stamped `delistedCoverage: "MISSING"`: the universe and the bars come from names that are listed
today, so securities that were delisted during the window are absent (survivorship bias). This module set closes that gap honestly:
it ingests the delisted names into a separate R2 prefix, merges them into a point-in-time universe without lookahead, books a
delisting exit instead of letting a name vanish at 0%, and reports coverage with a status that can only reach `VERIFIED_WINDOW`
when 100% of the required units are sealed with zero gaps. Coverage never implies `PROVEN`: every report stamps `proven: false`.

Nothing here touches `src/pit-universe.ts`, any of the 25 dev cache-key files, any ledger, or any existing workflow (the warm dev
cache key is unchanged). The engine (`md-simulator`) is NOT wired to the merger in this change; that is a separate, approved step.

## Massive and Dust rules

- Endpoints (allowlist in `massive-delisted.ts`, checked before every request, including a provider `next_url`):
  `/v3/reference/tickers` (first page `market=stocks&locale=us&active=false`, then the cursor only), `/v2/aggs/ticker/{T}/range/1/day/...`
  (daily bars, `adjusted=false`), `/v2/aggs/ticker/{T}/range/10/minute/...` (10-minute bars, `adjusted=false`), `/stocks/v1/splits` and
  `/stocks/v1/dividends` (`ticker=`). Everything else is refused (`DELISTED_MASSIVE_ENDPOINT_REFUSED`).
- Every reply is stored byte-for-byte (extended hours, `vw`, `n`, exact volumes, `request_id`, `delisted_utc`, every ticker-list
  field): Reply Dust v1 (zstd 19 + the pinned dictionary, raw zstd-19 fallback only when the dictionary transform does not round-trip),
  verified by decode before and after the PUT, written only with pinned zstd 1.5.7. Requests are recorded without the apiKey.
- Massive's ticker list gives no delisting reason; listings carry `delistingReason: "NOT_PROVIDED_BY_TICKER_LIST"` (the raw record is
  in the stored page). Identity follows the security master: `securityId("massive-stocks", share_class_figi ?? composite_figi ??
  ticker, STOCK|ETF)`; a listing (`lst_...`) is one (securityId, ticker, delisted_utc), so a reused ticker stays separate.

## R2 layout and write guard

```
delisted-survivorship/catalog/v1/pages/page-00001.rdust     inactive ticker list pages
delisted-survivorship/catalog/v1/manifest.json              sealed catalog (listings), written last
delisted-survivorship/daily/<listingId>/page-001.rdust      daily aggregate pages
delisted-survivorship/daily/<listingId>/manifest.json       sealed (span, sessions, pages), written last
delisted-survivorship/actions/<listingId>/{splits,dividends}/page-001.rdust
delisted-survivorship/actions/<listingId>/manifest.json
delisted-survivorship/tenmin/ranges/<from>_<to>/...         10-minute range pages + sealed manifest (the existing range writer)
```

`delistedWriteGuard` (on the physical client) refuses any PUT outside `delisted-survivorship/` (also `..`, `//`, `\`, a leading `/`,
any character outside `[A-Za-z0-9._/-]`), any overwrite, and every PUT in a dry run. Its errors start with `R2_` so every writer,
including the shared 10-minute range writer, aborts the run instead of recording a per-security gap. The 10-minute writer speaks
canonical `permanent/tenmin-reply-dust/<from>_<to>/` keys; `delistedTenMinStore` re-roots exactly the window's ranges and refuses
anything else, so nothing is ever written to `permanent/`, `intraday-holdout-top500/` or a full-market prefix.

## Pull (`pull.ts`)

Development window only: 2024-11-25..2025-12-31 (daily lookback from 2024-10-11). Every request date is checked `< 2026-08-27`; the
sealed holdout window is never requested. Phases, each resumable / idempotent (sealed manifests skipped, stored pages verified and
reused, only the missing tail of a page chain fetched, manifests written last):

1. catalog (all inactive pages) -> required listings = CS / ETF delisted on or after 2024-11-25 and listed on or before 2025-12-31;
2. daily bars per listing over `[max(2024-10-11, listDate), min(delistedAt, 2025-12-31)]`, start clamped to the Massive plan floor (below);
3. splits + dividends per listing;
4. the window's two-month 10-minute ranges, one span per listing per range = [first, last] stored daily session inside it, only once
   every required listing's daily bars are sealed (a gap or pending listing blocks the phase rather than freezing an incomplete plan).

One 12.5 s pacer for every request; before each request the time budget (default 5 h 15 min) and an active-run check: the pull
pauses while any `scanner.yml` (non-idle), `intraday-holdout-top500-pull.yml` or `bars-only-catchup.yml` run is queued / running
(shared Massive key); a failed check stops the run (fail closed). Errors: credentials / 401 / 403 / 429-after-retries / R2 / Reply
Dust / endpoint refusals abort; five consecutive network / 5xx stop (`MASSIVE_OUTAGE`); anything else (e.g. a 404) is a counted gap
that is retried by the next dispatch. A real pull runs only on GitHub Actions. Logs: counts, PASS/FAIL, error classes only.

Hardening (R1-R5):

- R1: a catalog with 0 listings or 0 required listings is never sealed (the raw pages are kept, no manifest is written): the pull
  aborts with `CATALOG_EMPTY` (fatal on a real run). A sealed empty catalog already in R2 is refused the same way.
- R3: any request URL or provider `next_url` with a duplicated query key (e.g. `adjusted=false&adjusted=true`, or a doubled `apiKey`)
  is refused (`duplicate-query-key`) before any request.
- R4: every Massive `fetch` and the GitHub active-run `fetch` pass `redirect: "error"`; a redirect is never followed.
- R5: the active-run reply must contain a `workflow_runs` array; `{}`, `null`, a bare array or any other shape fails closed with
  `ACTIVE_RUN_CHECK_FAILED:bad-response` (the pull stops before any request).

### Massive plan window, 403s and fast resume (after Run 1)

Run 1 (`46933002871`, 2026-12-02, `dry_run=false`) sealed the catalog (24 pages, 8,175 listings), sealed 11 of 1,747 daily
listings, then aborted on an unclassified `MASSIVE_HTTP_403` (the body was discarded) and spent 12.4 min after the abort on ~7,000
sequential manifest GETs (mostly 404s). Fixes:

- **Plan floor.** Massive Basic serves about 2 years of history counted back from the request day (Starter: 5; see
  [UPGRADE_READINESS.md](UPGRADE_READINESS.md)), so the floor moves forward one day every day. The pull computes
  `planFloor = today - plan_lookback_years + 2 days` (the `effectiveHistoryWindowStart` rule in `src/tenmin-history.ts`;
  `plan_lookback_years` is `2` by default, or `5`). On 2026-12-02 under Basic that is 2024-12-04, which is AFTER the dev window start
  (2024-11-25) and its daily lookback (2024-10-11): Basic cannot supply the whole dev window.
  - A required listing whose daily span ends before the floor is never requested and never sealed: `outsidePlanWindow`, coverage
    `daily-outside-plan-window`.
  - A span that starts before the floor is requested from the floor; its manifest records `clampedFromPlanFloor: true`,
    `requestedFrom` and `idealFrom`; coverage `daily-plan-window-clamped` whenever the clamp cuts the evaluated span or its 45-day
    daily lookback.
  - A 10-minute range that starts before the floor is not sealed (`beforePlanFloor`; it would freeze an incomplete immutable range
    manifest), so it stays `tenmin-range-missing` and can be filled after an upgrade.
  - So under Basic the dev window is honestly `PARTIAL`, never `VERIFIED_WINDOW`. The run also evaluates the in-plan tail
    `[verifiableFrom, 2025-12-31]`, where `verifiableFrom` is the first 10-minute range start on or after `planFloor + 45 days`, and
    logs `verifiedFrom=<date>` only when that tail fully verifies (`verifiedFrom=none` otherwise). It never replaces the window's
    status. On Starter (`plan_lookback_years=5`) nothing in the dev window is before the floor; a listing clamped by an earlier Basic
    run keeps its clamped (immutable) manifest and stays `daily-plan-window-clamped`.
- **403 classification** (`massive-delisted.ts`). The body is read and classified, never kept or logged:
  `MASSIVE_HTTP_403:CREDENTIAL_REJECTED` (invalid / unknown / disabled API key, credential rejection) aborts at once like 401;
  `MASSIVE_HTTP_403:PLAN_WINDOW` (`timeframe|plan|upgrade|entitle|historical|2 years`) and `MASSIVE_HTTP_403:NOT_AUTHORIZED` (any
  other 403, e.g. a per-ticker entitlement) are per-listing gaps (`planWindowGaps` / `notAuthorizedGaps`): nothing is sealed (not
  even as empty), nothing is covered, the next dispatch retries. Each 403 logs one line
  `massive 403: class=<CLASS> phase=<catalog|daily|actions|tenmin> requestId=<id>` (the `x-request-id` / `request-id` header or the
  body's `request_id`, kept only if it matches `[A-Za-z0-9._-]{1,64}`, else `none`): no ticker, URL, body or secret. A 403 is never
  retried. Ten consecutive `PLAN_WINDOW` 403s in one phase stop the run (`PLAN_WINDOW_CONSECUTIVE`, exit 1, sealed progress kept).
  In the 10-minute phase (only ranges on/after the floor) a `PLAN_WINDOW` 403 aborts the range unsealed and stops the run
  (`PLAN_WINDOW`, exit 1); a `NOT_AUTHORIZED` 403 is a recorded gap of that range (`tenmin-gaps`, like a 404), and a range whose
  every member was refused stays unsealed. A 403 in the catalog phase is fatal (there is no per-listing unit).
- **Stored pages are reused only for the same request.** `pagedResumable` compares each stored page's recorded request with the
  request this pull would make now (page 1: the first request, which carries the span, e.g. the clamped start; later pages: the link
  taken from the previous page). On any difference it aborts with `STORED_PAGE_REQUEST_MISMATCH` (fatal; the message and log carry no
  URL, ticker or key). This closes the interrupted-run hole: a Basic run that clamps a listing and writes `page-00001` but fails
  the manifest PUT (`R2_PUT_500`) can never have that page reused by a later Starter run to seal a manifest claiming the unclamped
  `fetchFrom`.
- **NOT_AUTHORIZED breaker.** 25 consecutive `NOT_AUTHORIZED` 403s in one phase stop the run (`NOT_AUTHORIZED_CONSECUTIVE`, exit 1,
  sealed progress kept); any other outcome (a sealed listing, `PLAN_WINDOW`, a 404 gap) resets the streak. The 10-consecutive
  `PLAN_WINDOW` breaker is separate.
- **Runbook: moving clamped listings to Starter.** A manifest is immutable, so a listing sealed under Basic with
  `clampedFromPlanFloor: true` stays `daily-plan-window-clamped` after an upgrade. To re-fetch it unclamped, delete BOTH its manifest
  AND its stored pages under `delisted-survivorship/daily/<listingId>/` (`manifest.json` and every `page-*.rdust`), then dispatch with
  `plan_lookback_years=5`. Deleting only the manifest is not enough and not safe: the stored clamped page-1 no longer matches the
  Starter request, so the run aborts with `STORED_PAGE_REQUEST_MISMATCH` instead of reusing it. The same abort protects a listing
  that has stored pages but no manifest (an interrupted run): delete that listing's `daily/<listingId>/` pages and re-dispatch.
  The delisted write guard refuses overwrites, so this is a manual R2 deletion by Peace of exactly those keys.
- **Fast startup and finish.** The existing daily / actions manifests are indexed with one paginated LIST of
  `delisted-survivorship/daily/` and one of `delisted-survivorship/actions/`; only manifests that exist are read (and checksum
  verified). Once a phase is halted the loop breaks at once and counts the rest from the index (no R2 call, no request). The
  verification pass before `VERIFIED_WINDOW` (every referenced page present with its recorded sha256) is unchanged.

### Scoped slice of the dev window (`window_from` / `window_to`)

Proof-of-concept first, bulk later: a run can be scoped to a slice of the dev window, e.g. the 4-month slice
`2025-09-01..2025-12-31`, before any bulk pull.

- Inputs: workflow `window_from` / `window_to` (strings, default `2024-11-25` / `2025-12-31` = the whole dev window, passed via
  `env:` as `WINDOW_FROM` / `WINDOW_TO`), CLI `--window-from` / `--window-to` (win over the env), `runDelistedPull({ window })`.
  Validated before any request, R2 write or zstd check: strict real `YYYY-MM-DD` dates (no whitespace, no `2025-02-29` /
  `2025-04-31`), `2024-11-25 <= window_from <= window_to <= 2025-12-31`. Anything outside the dev window (so also every holdout date
  `>= 2026-08-27`) is refused.
- Required listings: delisted on/after `window_from` and listed on/before `window_to` (the same `listingsInWindow` rule as the full
  window). Daily warmup from `window_from - 45 days` (`2025-07-18` for the 4-month slice: well after the Basic floor, so nothing is
  clamped or outside the plan window). Corporate actions for those listings only.
- 10-minute ranges: only the dev window's two-month ranges that overlap the slice (`2025-09-01_2025-10-31` and
  `2025-11-01_2025-12-31` for the 4-month slice, instead of 7). A range is sealed only when its whole span lies inside the slice
  (`partialOverlap` otherwise), because a range manifest is immutable and must contain every listing that traded in it. Choose
  slices on range boundaries (`YYYY-01-01`, `-03-01`, `-05-01`, `-07-01`, `-09-01`, `-11-01`, `2024-11-25` / `2025-12-31`).
- Reuse of earlier manifests (Runs 1 and 2): an already-sealed daily manifest is reused when its stored span
  (`requestedFrom ?? fetchFrom` .. `fetchTo`) covers the slice's span. A manifest that a Basic run clamped (`idealFrom 2024-10-11`,
  `requestedFrom 2024-12-04`) fully covers the 4-month slice (`2024-12-04 <= 2025-07-18`), and the evaluator does not flag it for the
  slice; for the full window it is still `daily-plan-window-clamped`. A stored manifest that does NOT cover the slice is never
  extended (immutable): `storedSpanShort`, the 10-minute phase stays blocked and coverage stays `PARTIAL`. Orphan stored pages keep
  the `STORED_PAGE_REQUEST_MISMATCH` protection unchanged.
- Coverage is evaluated for exactly the slice and logged with it (`coverage 2025-09-01..2025-12-31: delistedCoverage=...`, plus
  `window: <from>..<to> ... (scoped slice of the dev window, never the full window)` and the `coverage_window` output). A scoped
  `VERIFIED_WINDOW` means that slice only; it never claims the full dev window.

### Unsealed orphan cleanup (`clean_unsealed_orphans` / `clean_orphans_only`)

A cancelled run can leave daily / actions pages in a directory that has no sealed manifest. If the next run asks for another span
(a different window or plan floor), `STORED_PAGE_REQUEST_MISMATCH` stops it (fail closed; this stays the default). Instead of a manual
R2 deletion, an explicit opt-in removes exactly those orphans:

- Inputs (both boolean, default `false`; env `DELISTED_CLEAN_UNSEALED_ORPHANS` / `DELISTED_CLEAN_ORPHANS_ONLY`, parsed strictly:
  `true` / `false` / blank, anything else is refused before any R2 or Massive access). `clean_orphans_only` without
  `clean_unsealed_orphans` fails closed with `CLEAN_ORPHANS_ONLY_REQUIRES_CLEAN_UNSEALED_ORPHANS` (0 deletes, 0 requests).
- `delistedDeleteGuard` is the only code path that can DELETE. It deletes only `daily/<listingId>/page-NNN.rdust` and
  `actions/<listingId>/<splits|dividends>/page-NNN.rdust` (the real page layout; there is no `pages/` folder), refuses any other key
  (a manifest, `catalog/`, `tenmin/`, a key outside `delisted-survivorship/`, `..`, `//`, `\`, a leading `/`, any `%` encoding) and
  refuses everything in a dry run or unless `clean_unsealed_orphans` is exactly `true`. Immediately before each DELETE it HEADs the
  directory's `manifest.json`; if it exists (sealed, even if sealed after the scan) the directory is left untouched. 10-minute range
  pages are never deleted (an unsealed range resumes from its stored pages and has no per-request check).
- `dry_run=true` never deletes: it only logs `orphans: dirs=N objects=M`. A real run logs `orphans: cleanedDirs=N deletedObjects=M`
  (counts only, no listing ids / tickers) and, with the default off, scans and deletes nothing.
- With `clean_unsealed_orphans=true` the cleanup runs first, then the normal pull. With `clean_orphans_only=true` it is the whole
  run: no catalog / daily / actions / 10-minute phase, 0 Massive requests (no API key use), 0 PUTs,
  `RESULT clean_orphans_only requests=0 puts=0 deletedObjects=M`.
- Sequence for a blocked slice: dispatch `dry_run=true` + both flags to see the counts, then `dry_run=false` + both flags to delete,
  then the normal pull.

## PIT merger (`pit-merger.ts`)

As of session D a security is listed when a listing has `listedFrom <= D` and `delistedAt >= D` (active names: no delisting date).
Among listed securities the top-n by dollar volume over the 20 daily sessions strictly before D is chosen with the production
`selectPitTopLiquid` (which refuses any trailing session >= D). Rows on/after D and the exact later delisting date cannot change
the pick (perturbation-tested). `terminalIds` are picked delisted names whose terminal session (last session on/before the delisting
date) is D: accounting for the simulator, never a ranking input. `settleTerminalPositions` books the exit at the last traded price
minus a haircut (default 3000 bps = 30%, the conventional performance-delisting return; 0 needs an explicit ack; a missing price is
a total loss), so a delisted name never silently vanishes at 0% loss.

R6 hardening: the merger refuses any session date `>= 2026-08-27` (`holdout-session`; there is no unlock flag, a later change must
add one explicitly). With the optional `held` input it also returns `heldTerminalIds` (held names terminal on D, flagged even when
they dropped out of the top-n that day), `heldOverdueIds` (held names whose terminal session is before D and were never settled and
are not listed on D) and `heldVanishedIds` (the overdue ones with no bar on or after the terminal session). The simulator settles
`heldTerminalIds` + `heldOverdueIds` with `settleTerminalPositions`, passing `heldVanishedIds` as `vanishedIds`: a vanished name is
booked at `lastTradedPrice * vanishedRecoveryBps / 10000`, default `DEFAULT_VANISHED_RECOVERY_BPS = 0` = an explicit total loss
(configurable, 0..10000), counted in `vanished`; a name that did trade through its terminal session gets the normal haircut. The
merger is still not wired into `md-simulator`.

## Coverage (`coverage.ts`)

`evaluateDelistedCoverage([from, to], state, ranges)` (state from `loadDelistedCoverageState`, GET / LIST only, checksums verified):

| status | when |
| --- | --- |
| `MISSING` | no sealed catalog, or 0% of the window's required units covered |
| `PARTIAL` | a sealed catalog with 0 listings or 0 required listings (`catalog-empty`), a listing before the Massive plan floor (`daily-outside-plan-window`) or clamped to it (`daily-plan-window-clamped`), any listing without sealed daily bars covering its in-window span or sealed corporate actions, any required range absent / unsealed / `gaps > 0`, or a listing that traded in a range but is absent from its manifest |
| `VERIFIED_WINDOW` | 100%: all of the above sealed with `gaps === 0` (a range in which no required listing traded is vacuously covered) |

R2 hardening: a daily manifest with 0 bars (`daily-empty`) or no session dates (`daily-no-sessions`) never verifies a window. (A listing
that genuinely has no bars in its span is therefore a permanent honest PARTIAL, never a silent pass.) Each daily / actions / catalog
manifest's `listingId` / `securityId` must match its R2 key (`*-listing-id-mismatch`, `*-security-id-mismatch`,
`catalog-listing-id-mismatch`, `catalog-listing-duplicate`) and fails closed to PARTIAL. Before granting `VERIFIED_WINDOW`,
`evaluateDelistedCoverageVerified` runs a read-only (GET / HEAD) pass over every referenced catalog / daily / actions page and every
10-minute range file: it must exist and match its recorded sha256 (`catalog|daily|actions-page-missing`, `-page-sha-mismatch`,
`-page-key-mismatch`, `daily-barcount-mismatch`, `daily-sessions-mismatch`, `actions-count-mismatch`, `tenmin-page-missing`,
`tenmin-page-sha-mismatch`); any defect gives `PARTIAL` with those exact reason codes.

Every report: `proven: false`, `survivorshipDisclosure: true`, aggregate-only counts and reason codes. The existing
`delistedCoverage: "MISSING"` stamps in caches, reports and ledgers are unchanged by this change.

## Workflow

`delisted-survivorship-pull.yml`: `workflow_dispatch` only, `dry_run` boolean defaulting to `true` (zero Massive requests, zero PUTs;
a real pull needs `dry_run=false` exactly), `plan_lookback_years` choice `"2"` (default, Massive Basic) / `"5"` (Starter) passed as
`DELISTED_PLAN_LOOKBACK_YEARS` (anything else fails closed), main only, `scanner-data` environment, top-level `contents: read` + job `actions: read`
(active-run pause), concurrency `delisted-survivorship-pull`, `timeout-minutes: 330`, pinned zstd 1.5.7, inputs only through `env:`
(zero `${{ }}` in `run:` bodies). `window_from` / `window_to`, `clean_unsealed_orphans` and `clean_orphans_only` are inputs too. No
schedule, chain, dispatch, alerts, artifact or ledger. It was NOT dispatched by the PR that added it.
