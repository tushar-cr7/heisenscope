import type { Prediction } from "./detect.ts";

export const DETECTORS = ["flagged", "suspected", "b1", "b2"] as const;
export type Detector = (typeof DETECTORS)[number];
export type Truth = "stable" | "broken" | "flaky";
export const TRUTHS = ["stable", "broken", "flaky"] as const;
export const LABELS = ["stable", "broken", "flaky", "unknown"] as const;

/** Operating points, fixed in ADR-005. Under the verified policy an unconfirmed hash is not a B1 flag. */
export function flags(p: Prediction): Record<Detector, boolean> {
  return {
    flagged: p.label === "flaky",
    suspected: p.label === "flaky" || p.reason === "SUSPECTED_FLAKY",
    b1: p.b1 === "flagged" || (p.v !== "verified" && p.b1 === "unverified"),
    b2: p.b2,
  };
}

export interface Counts { tp: number; fp: number; fn: number; tn: number }
export const RATES = ["precision", "recall", "f1", "falsePositiveRate", "falseNegativeRate"] as const;
export type Rates = Record<(typeof RATES)[number], number>;

const ratio = (a: number, b: number) => b === 0 ? NaN : a / b;

/** Precision without a single flag is undefined (NaN), never 0 or 1. F1 stays defined through its counts. */
export function rates({ tp, fp, fn, tn }: Counts): Rates {
  return { precision: ratio(tp, tp + fp), recall: ratio(tp, tp + fn), f1: ratio(2 * tp, 2 * tp + fp + fn),
    falsePositiveRate: ratio(fp, fp + tn), falseNegativeRate: ratio(fn, tp + fn) };
}

/** Rows in descending score order with a marker where a group of tied scores ends. */
export interface Ranking { order: Uint16Array; positive: Uint8Array; groupEnd: Uint8Array }
export function rank(scores: readonly number[], positive: readonly boolean[]): Ranking {
  const order = Uint16Array.from(scores.keys()).sort((a, b) => scores[b]! - scores[a]! || a - b);
  return { order, positive: Uint8Array.from(order, i => Number(positive[i])),
    groupEnd: Uint8Array.from(order, (i, at) => Number(at === order.length - 1 || scores[order[at + 1]!] !== scores[i])) };
}

/** Average precision over distinct thresholds. Weights are bootstrap multiplicities of the tests. */
export function averagePrecision({ order, positive, groupEnd }: Ranking, weights?: ArrayLike<number>): number {
  let tp = 0, all = 0, previous = 0, sum = 0;
  for (let i = 0; i < order.length; i++) {
    const w = weights ? weights[order[i]!]! : 1;
    all += w;
    if (positive[i]) tp += w;
    if (groupEnd[i] && tp > previous) {
      sum += (tp - previous) * tp / all;
      previous = tp;
    }
  }
  return tp ? sum / tp : NaN;
}

export function confusion(rows: Iterable<{ truth: Truth; label: string }>, replicates = 1) {
  const matrix = Object.fromEntries(TRUTHS.map(t => [t, Object.fromEntries(LABELS.map(l => [l, 0]))])) as
    Record<Truth, Record<(typeof LABELS)[number], number>>;
  for (const { truth, label } of rows) matrix[truth][label as (typeof LABELS)[number]]++;
  for (const t of TRUTHS) for (const l of LABELS) matrix[t][l] /= replicates;
  return matrix;
}

/** Share of test histories that get any answer, and how often those answers are right. */
export function coverage(matrix: ReturnType<typeof confusion>) {
  const by = (truths: readonly Truth[]) => {
    let all = 0, decided = 0, correct = 0;
    for (const t of truths) for (const l of LABELS) {
      all += matrix[t][l];
      if (l !== "unknown") decided += matrix[t][l];
      if (l === t) correct += matrix[t][l];
    }
    return { histories: all, decided, coverage: decided / all, accuracyWhenDecided: decided ? correct / decided : null };
  };
  return { all: by(TRUTHS), stable: by(["stable"]), broken: by(["broken"]), flaky: by(["flaky"]) };
}
