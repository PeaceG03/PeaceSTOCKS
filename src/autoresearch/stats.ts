/**
 * Anti-overfitting diagnostics recorded on every autoresearch trial.
 *
 * Deflated Sharpe Ratio (Bailey & Lopez de Prado, 2014), closed form pinned here:
 *   SR    = per-session Sharpe of the daily net-minus-SPY series (mean / sample sd, not annualized)
 *   T     = number of sessions in that series
 *   N     = cumulativeSearchTrials (every evaluated spec, across all runs, never reset)
 *   g     = Euler-Mascheroni constant 0.5772156649015329
 *   SR0   = sqrt(1 / (T - 1)) * ((1 - g) * PhiInv(1 - 1/N) + g * PhiInv(1 - 1/(N * e)))   for N >= 2
 *   SR0   = 0                                                                             for N = 1
 *   DSR   = Phi( (SR - SR0) * sqrt(T - 1) / sqrt(1 - skew * SR + ((kurt - 1) / 4) * SR^2) )
 * `kurt` is the (non-excess) kurtosis (normal = 3). The null variance of the SR estimator is taken
 * as 1 / (T - 1) (SR = 0 under the null), so SR0 is the expected maximum Sharpe of N unskilled
 * trials. DSR is non-increasing in N. T < 3 or a non-positive radicand gives DSR = 0 (fail closed).
 *
 * Holm diagnostic: with one new hypothesis per trial and every earlier one counted, the Holm bound
 * for the newest trial's own p is the Bonferroni bound min(1, rawP * cumulativeSearchTrials).
 */
export const EULER_GAMMA = 0.5772156649015329;

/** Standard normal CDF via erfc (W. J. Cody-style rational approximation, |err| < 1.2e-7). */
export function normalCdf(x: number): number {
  if (x === Number.POSITIVE_INFINITY) return 1;
  if (x === Number.NEGATIVE_INFINITY) return 0;
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.5 * z);
  const r =
    t *
    Math.exp(
      -z * z -
        1.26551223 +
        t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))),
    );
  return x >= 0 ? 1 - r / 2 : r / 2;
}

/** Inverse standard normal CDF (Acklam's algorithm, relative error < 1.15e-9). */
export function normalInv(p: number): number {
  if (!(p > 0 && p < 1)) {
    if (p === 0) return Number.NEGATIVE_INFINITY;
    if (p === 1) return Number.POSITIVE_INFINITY;
    throw new Error("NORMAL_INV_DOMAIN");
  }
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const pl = 0.02425;
  if (p < pl) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) / ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1);
  }
  if (p > 1 - pl) {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    return -(((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) / ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1);
  }
  const q = p - 0.5;
  const r = q * q;
  return ((((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q) / (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1);
}

/** Expected maximum per-session Sharpe of N unskilled trials over T sessions (SR0 above). */
export function expectedMaxSharpe(trials: number, sessions: number): number {
  if (!(Number.isInteger(trials) && trials >= 1)) throw new Error("DSR_TRIALS");
  if (trials === 1 || sessions < 3) return 0;
  const sd = Math.sqrt(1 / (sessions - 1));
  return sd * ((1 - EULER_GAMMA) * normalInv(1 - 1 / trials) + EULER_GAMMA * normalInv(1 - 1 / (trials * Math.E)));
}

export function deflatedSharpeRatio(input: { sharpePerSession: number; sessions: number; skew: number; kurtosis: number; trials: number }): number {
  const { sharpePerSession: sr, sessions: T, skew, kurtosis, trials } = input;
  if (!(T >= 3) || !Number.isFinite(sr)) return 0;
  const sr0 = expectedMaxSharpe(trials, T);
  const radicand = 1 - skew * sr + ((kurtosis - 1) / 4) * sr * sr;
  if (!(radicand > 0) || !Number.isFinite(radicand)) return 0;
  return normalCdf(((sr - sr0) * Math.sqrt(T - 1)) / Math.sqrt(radicand));
}

export function holmAdjustedForTrial(rawP: number, cumulativeSearchTrials: number): number {
  if (!(Number.isInteger(cumulativeSearchTrials) && cumulativeSearchTrials >= 1)) throw new Error("HOLM_TRIALS");
  if (!Number.isFinite(rawP)) return 1;
  return Math.min(1, Math.max(0, rawP) * cumulativeSearchTrials);
}
