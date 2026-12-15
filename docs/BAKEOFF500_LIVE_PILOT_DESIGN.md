# Live pilot design (NOT BUILT, NOT APPROVED)

## 1. Status banner

> **DESIGN ONLY.** Nothing here is built. No broker code, no exchange order code, no live-trading
> code path exists or is added by this document or by the BUI-38 paper work.
> All current PeaceSTOCKS work stays **PAPER ONLY**: `proven:false`, `liveReady:false`.
>
> Real money is **Peace's (the owner's) explicit decision**, and only **after** the paper criteria
> below are met. This document does not request, schedule or imply that decision.
>
> **No calendar date is attached to a live pilot.** In particular, it is **NOT tied to Dec 25**
> or to any other date. Timing depends only on the preconditions in section 2.

Scope: a possible future tiny live pilot (USD 50-100) of ONE nominated PeaceSTOCKS paper strategy
from the $500 paper bake-off (Track A slow, or Track B short-term), run with real funds to measure
whether live fills, fees and slippage match the paper model. It is an execution check, not a
profit program.

## 2. Preconditions checklist (ALL must be true before any live pilot code is even written)

- [ ] **Paper criteria met** for the nominated strategy. "Win" = better Sharpe **AND** smaller max
      drawdown than buy-and-hold on the same lane, **plus** beating the matched random-timing
      control (above its 90th percentile), all net of **2x costs**.
  - [ ] Promotion requirement, **short-term Track B**: at least **30 trades** and at least
        **8 weeks** of forward/replayed paper evidence.
  - [ ] Promotion requirement, **slow Track A**: at least **6 months** of evidence. The
        **30-trade minimum for Track A is pending Peace's ruling**; until ruled, always report the
        trade count and a **block-bootstrap significance** result alongside.
  - [ ] Exactly **one nominated primary strategy per lane** (no cherry-picking after results).
- [ ] **Actual Coinbase fee tier confirmed by Peace** on the account fee page. The current
      assumption is the US Intro tier, **0.50% maker / 0.90% taker, NOT CONFIRMED**. Paper costs
      and the live cost model must be recomputed with the confirmed tier.
- [ ] **Independent Auditor review** of the future pilot build PR at its exact head SHA.
- [ ] **Peace's explicit written go** for the pilot, naming the strategy, capital amount and
      portfolio.

If any box is unchecked, the pilot does not proceed. Meeting the paper criteria alone is not
approval.

## 3. Limits (hard-coded in code, NOT configurable at runtime)

Proposed constants. Peace sets the final values in writing at approval time; after that they can
only be changed by a new, separately reviewed change, never by a flag, env var or config file.

| Limit | Proposed hard-coded value |
|---|---|
| Capital | USD 50-100, held in a **SEPARATE Coinbase portfolio** used only for the pilot |
| Max loss | **-$25 total from start**; once hit, **permanent stop**, positions closed only via the pre-approved cancel/exit rule, no restart without Peace's written go |
| Max trades per week | 3 entries (proposed) |
| Max order size | USD 25 notional, and never more than the pilot's remaining cash |
| Positions | **One position at a time** |
| Order type | **Limit orders only, post-only**; unfilled after a **timeout (e.g. 15 min) -> cancel**; **never a market order**, never convert post-only to taker |

- **API key**: trade-only, with **NO withdrawal and NO transfer permission**, **IP-restricted** if
  Coinbase supports it for the account. Stored **only in the secret store**; never in git, logs,
  chat, reports or error messages.
- **Kill switch**: a kill file/flag checked **before every order**; if present or unreadable,
  no order is placed.
- **No scaling up after a good week**, and no size increase of any kind during the pilot.
- **No leverage, no shorting, no margin**, no futures/perps, no borrowing.
- Only the nominated strategy's frozen rules (same specHash as the passing paper run). Any rule
  change ends the pilot and returns to paper.

## 4. Logging and reconciliation

- **Every order and fill** is logged with: timestamp (UTC and MT), side, symbol, strategy
  signal id, order type, limit price, **intended price vs actual fill price**, filled quantity,
  **fee paid**, **modeled cost** for the same trade, status (filled / partially filled / cancelled
  on timeout), and the resulting position.
- **Matched random-timing comparison** for the same live period: the same number of trades,
  holding periods and costs, placed at random times, run in many draws; record the pilot's
  percentile.
- The paper-modeled result for the same days (the frozen strategy run in paper mode) is logged
  next to the live result.
- **Daily reconciliation**: exchange balance and positions of the pilot portfolio vs the pilot's
  own book (from fills and fees). Any **discrepancy = automatic stop** (kill switch set) until a
  human explains it.
- Logs contain no secrets and no account identifiers beyond what is needed to reconcile.

## 5. Review and pre-written continue/stop rule

**Review timing**: at **4-8 weeks** after the pilot starts (the exact review week is fixed in
writing before the pilot starts). Checks run daily regardless; the max-loss and kill-switch stops
apply at any time.

**Tolerance (proposed, fixed before start)**: live net P&L after fees may trail the
paper-modeled net P&L for the same days by at most **USD 2.50 (10% of the -USD 25 max loss)** or
**0.25% of traded notional per side in extra cost**, whichever is smaller.

**STOP (any one is enough):**
1. Max loss (-USD 25 from start) hit.
2. Any unexplained reconciliation mismatch between exchange balance and book.
3. Live net P&L after fees is below the paper-modeled P&L by more than the tolerance.
4. Live fills or fees outside tolerance of the model (e.g. average slippage/fee per side above
   the modeled cost by more than the stated margin), or any market/taker fill occurring.
5. Kill switch set, API key permissions found broader than trade-only, or any limit in section 3
   breached or found configurable.
6. Strategy spec differs from the passing paper specHash.

**CONTINUE (all required):** live fills and fees within tolerance of the model, **AND** live net
result beats the matched random-timing comparison (above its 90th percentile), **AND** no stop
condition occurred. "Continue" means keep running at the **same** size only; **size is never
increased automatically**, and any increase needs a new written decision by Peace after a
separate review.

**Otherwise: stop** and return to paper.

**Evidence reported to Peace at review (and on any stop):**
- Strategy name, specHash, start date, review date, capital at start and now.
- Live net P&L after fees vs paper-modeled P&L vs matched random-timing percentile.
- Trade count, fill rate, timeout cancels, intended vs actual prices, average fee per side vs
  modeled, confirmed fee tier.
- Daily reconciliation results and any mismatches.
- Every limit check and kill-switch event, with timestamps.
- Statement of the rule outcome (continue at same size / stop) exactly as pre-written.

## 6. Out of scope / non-goals

- No broker or order code, no live order placement, no key creation in this task or the paper
  work.
- No real money, no funding, no new Coinbase portfolio or API key created now.
- No automation or scheduling of live trading; no scaling, leverage, shorting or margin.
- No changes to PeaceAgent/PeaceAI; nothing personal of Peace's made public.
- This document is not approval and does not start any clock.

**Separate approvals needed, in order, before any live code is written or run:**
1. **Design review** of this document by Auditor, and Peace's written acceptance of the design
   (including final limit values and Track A trade-count ruling).
2. **Paper criteria met** (section 2), with fee tier confirmed by Peace.
3. A separate **build PR** for the pilot, paper-only by default, reviewed by tests/CI.
4. **Auditor exact-head review** of that build PR (head SHA stated in the review request).
5. **Peace's explicit written go** for a specific strategy, amount and portfolio, after which the
   pilot may be enabled manually. No go, no live trading.
