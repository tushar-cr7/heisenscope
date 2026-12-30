import { betaQuantile } from "@heisenscope/shared/scoring";
import { stream } from "./random.ts";

export interface Interval {
  estimate: number | null;
  lower: number | null; upper: number | null;
  method: "bootstrap" | "clopper-pearson" | "undefined" | "degenerate";
  /** Independent units behind an exact interval. */
  units?: number;
  /** Resamples in which the statistic did not exist, for example precision without any flag. */
  undefinedResamples?: number;
}

/** How often each unit is drawn in each resample. Units are resampled within their stratum. */
const drawn = new Map<string, Uint16Array[]>();
export function resample(strata: readonly (readonly number[])[], resamples: number, label: string): Uint16Array[] {
  const key = JSON.stringify([strata, resamples, label]), known = drawn.get(key);
  if (known) return known;
  const size = strata.reduce((sum, units) => sum + units.length, 0);
  const random = stream(label);
  const result = Array.from({ length: resamples }, () => {
    const weights = new Uint16Array(size);
    for (const units of strata) for (let i = 0; i < units.length; i++) weights[units[Math.floor(random() * units.length)]!]!++;
    return weights;
  });
  drawn.set(key, result);
  return result;
}

/** Linear interpolation between order statistics (the usual default, "type 7"). */
export function quantile(sorted: ArrayLike<number>, q: number): number {
  const position = (sorted.length - 1) * q, low = Math.floor(position);
  const a = sorted[low]!, b = sorted[Math.min(low + 1, sorted.length - 1)]!;
  return a + (b - a) * (position - low);
}

export function clopperPearson(successes: number, n: number): [number, number] {
  return [successes === 0 ? 0 : betaQuantile(0.025, successes, n - successes + 1),
    successes === n ? 1 : betaQuantile(0.975, successes + 1, n - successes)];
}

/** For 0 of n or n of n units the bounds have a closed form, valid for any n. */
export function exactBound(estimate: 0 | 1, n: number): [number, number] {
  const tail = 0.025 ** (1 / n);
  return estimate === 0 ? [0, 1 - tail] : [tail, 1];
}

/** Percentile interval. A perfect result makes the bootstrap collapse, so it falls back to an exact
 * interval over independent units, or says that none exists. */
export function interval(estimate: number, draws: Float64Array, units?: number): Interval {
  if (Number.isNaN(estimate)) return { estimate: null, lower: null, upper: null, method: "undefined" };
  const defined = draws.filter(value => !Number.isNaN(value)).sort();
  const undefinedResamples = draws.length - defined.length;
  const extra = undefinedResamples ? { undefinedResamples } : {};
  const constant = !defined.length || defined[0] === defined.at(-1);
  if (constant && units && (estimate === 0 || estimate === 1)) {
    const [lower, upper] = exactBound(estimate, units);
    return { estimate, lower, upper, method: "clopper-pearson", units, ...extra };
  }
  if (constant) return { estimate, lower: null, upper: null, method: "degenerate", ...extra };
  return { estimate, lower: quantile(defined, 0.025), upper: quantile(defined, 0.975), method: "bootstrap", ...extra };
}
