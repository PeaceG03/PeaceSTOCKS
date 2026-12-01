/**
 * Costs and turnover for the research harness: an equal-weight portfolio that holds a pick list
 * from the open after it froze to the next session's open, rebalanced every session.
 *
 * Per session t: by default w_t = 1/n on the list's picks that have an outcome (Round 1). When
 * `weights` are provided (Round 2), those decided weights are used instead: missing outcomes do
 * not renormalize survivors, and gross_t = sum_i w_{i,t} * r_{i,t} (missing r contributes 0; cash
 * earns 0%). turnover_t = sum_i |w_t - w_{t-1}| (one-way traded fraction, both buys and sells,
 * including invvol rebalances and vol-target cash-scale changes; the first session of a range
 * buys everything, w_{-1} = 0, and the last also sells everything); cost_t = turnover_t *
 * slippageBpsPerSide / 10^4; net_t = gross_t - cost_t. Weight drift inside a session is ignored.
 * Benchmarks (SPY and the equal-weight universe) are charged no cost, which only makes them
 * harder to beat.
 */
import type { SessionRange } from "./research-folds";

export interface HarnessSession {
  /** Session D: picks frozen before the D+1 open. */
  sessionDate: string;
  /** Names ranked on D with an open(D+1) -> open(D+2) outcome. */
  universeSize: number;
  /** Equal-weight mean outcome of those names. */
  universeMean: number;
  spy?: number;
  /** Exit date of the open(D+1) -> open(D+2) hold; required for Round 2 vol-target lag. */
  exitDate?: string;
  /** Each list's picks in rank order and their outcomes (null: no outcome, not held). */
  lists: Record<string, ListPicks>;
}

export interface ListPicks {
  ids: string[];
  returns: Array<number | null>;
  /** Point-in-time `VOLATILITY_20D` (annualized) for Round 2 inverse-vol sizing. */
  vols?: Array<number | null>;
  /**
   * Decided weights at session D (`w_i >= 0`, `sum w_i <= 1`). When present, costs and
   * gross use these weights and do not renormalize around missing outcomes.
   */
  weights?: number[];
}

export interface CostConfig {
  slippageBpsPerSide: number;
}

export interface DailyResult {
  sessionDate: string;
  holdings: number;
  gross: number;
  turnover: number;
  cost: number;
  net: number;
  universe: number;
  spy?: number;
}

export const COST_CONFIG_INVALID = "COST_CONFIG_INVALID";

export function simulateList(
  sessions: readonly HarnessSession[],
  range: SessionRange,
  list: string,
  costs: CostConfig,
  topN?: number,
): DailyResult[] {
  if (!(Number.isFinite(costs.slippageBpsPerSide) && costs.slippageBpsPerSide >= 0)) throw new Error(`${COST_CONFIG_INVALID}:slippage`);
  const rate = costs.slippageBpsPerSide / 10_000;
  const out: DailyResult[] = [];
  let previous = new Map<string, number>();
  for (let i = range.start; i <= range.end; i += 1) {
    const session = sessions[i];
    if (!session) throw new Error(`HARNESS_SESSION_MISSING:${i}`);
    const picks = session.lists[list];
    const limit = picks ? (topN === undefined ? picks.ids.length : Math.min(topN, picks.ids.length)) : 0;
    const now = new Map<string, number>();
    let gross = 0;
    let holdings = 0;
    if (picks && picks.weights) {
      if (picks.weights.length !== picks.ids.length) throw new Error("LIST_WEIGHTS_LENGTH");
      for (let k = 0; k < limit; k += 1) {
        const w = picks.weights[k]!;
        if (!(Number.isFinite(w) && w >= 0)) throw new Error("LIST_WEIGHTS_INVALID");
        const id = picks.ids[k]!;
        if (w > 0) {
          now.set(id, (now.get(id) ?? 0) + w);
          holdings += 1;
        }
        const r = picks.returns[k];
        if (r !== null && r !== undefined && Number.isFinite(r)) gross += w * r;
      }
    } else if (picks) {
      const held: Array<[string, number]> = [];
      for (let k = 0; k < limit; k += 1) {
        const r = picks.returns[k];
        if (r !== null && r !== undefined && Number.isFinite(r)) held.push([picks.ids[k]!, r]);
      }
      const weight = held.length ? 1 / held.length : 0;
      for (const [id] of held) now.set(id, weight);
      holdings = held.length;
      gross = held.reduce((s, [, r]) => s + r * weight, 0);
    }
    let turnover = 0;
    for (const [id, w] of now) turnover += Math.abs(w - (previous.get(id) ?? 0));
    for (const [id, w] of previous) if (!now.has(id)) turnover += w;
    if (i === range.end) for (const w of now.values()) turnover += w; // close out at the end
    const cost = turnover * rate;
    out.push({
      sessionDate: session.sessionDate,
      holdings,
      gross,
      turnover,
      cost,
      net: gross - cost,
      universe: session.universeMean,
      ...(session.spy === undefined ? {} : { spy: session.spy }),
    });
    previous = now;
  }
  return out;
}
