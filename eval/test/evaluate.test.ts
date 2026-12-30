import { describe, expect, it } from "vitest";
import { INJECTION_SEED, SIMULATION } from "../src/config.ts";
import { predictAll, toSeries, type Prediction, type Series, type ZooExecution } from "../src/detect.ts";
import { compareClusters, compareGrid, evaluateZoo, readLabels } from "../src/evaluate.ts";
import { at, readLines } from "../src/files.ts";
import { assignTruth, overlay, simulate } from "../src/inject.ts";
import { averagePrecision, confusion, coverage, flags, rank, rates, type Truth } from "../src/metrics.ts";
import { stream } from "../src/random.ts";
import { clopperPearson, exactBound, interval, quantile, resample } from "../src/stats.ts";

const labels = readLabels(at("data", "truth", "zoo-labels.json"));
const development = readLines<ZooExecution>(at("data", "development", "inputs.ndjson.gz")).rows;

describe("metrics", () => {
  it("computes rates by hand, with undefined precision when nothing is flagged", () => {
    expect(rates({ tp: 6, fp: 2, fn: 4, tn: 18 })).toEqual({ precision: 0.75, recall: 0.6, f1: 12 / 18, falsePositiveRate: 0.1, falseNegativeRate: 0.4 });
    expect(rates({ tp: 0, fp: 0, fn: 4, tn: 18 }).precision).toBeNaN();
  });

  it("computes average precision over tied groups", () => {
    // Thresholds .9: 1/1. .5 (tie of a hit and a miss): 2/3. .1: 3/5.
    const ranking = rank([0.9, 0.5, 0.5, 0.1, 0.1], [true, true, false, true, false]);
    expect(averagePrecision(ranking)).toBeCloseTo((1 + 2 / 3 + 3 / 5) / 3, 12);
    expect(averagePrecision(rank([1, 1, 1, 1], [true, false, false, false]))).toBe(0.25);
  });

  it("weights average precision like repeating the test", () => {
    const scores = [0.9, 0.5, 0.5, 0.1], positive = [true, false, true, true], weights = [1, 2, 0, 3];
    const repeat = <T>(values: T[]) => values.flatMap((value, i) => Array<T>(weights[i]!).fill(value));
    expect(averagePrecision(rank(scores, positive), weights)).toBeCloseTo(averagePrecision(rank(repeat(scores), repeat(positive))), 12);
  });

  it("keeps unknown as its own column and out of the accuracy of decided cases", () => {
    const matrix = confusion([{ truth: "flaky", label: "flaky" }, { truth: "flaky", label: "unknown" }, { truth: "stable", label: "unknown" }, { truth: "broken", label: "flaky" }]);
    expect(matrix.flaky).toEqual({ stable: 0, broken: 0, flaky: 1, unknown: 1 });
    expect(coverage(matrix).all).toEqual({ histories: 4, decided: 2, coverage: 0.5, accuracyWhenDecided: 0.5 });
  });

  it("maps operating points, with unverified B1 pairs counted only under the commit policy", () => {
    const row: Prediction = { h: "h", t: "t", v: "base", k: 3, label: "unknown", reason: "SUSPECTED_FLAKY", score: 0.8, b1: "unverified", b2: true, p: 2, f: 1 };
    expect(flags(row)).toEqual({ flagged: false, suspected: true, b1: true, b2: true });
    expect(flags({ ...row, v: "verified" }).b1).toBe(false);
  });
});

describe("intervals", () => {
  it("matches published exact limits", () => {
    expect(clopperPearson(12, 12)[0]).toBeCloseTo(0.7354, 4); // ADR-005
    expect(clopperPearson(0, 28)[1]).toBeCloseTo(0.1234, 4);
    expect(clopperPearson(3, 10)).toEqual([expect.closeTo(0.0667, 4), expect.closeTo(0.6525, 4)]);
    expect(exactBound(1, 12)[0]).toBeCloseTo(clopperPearson(12, 12)[0], 10);
    expect(exactBound(0, 28)[1]).toBeCloseTo(clopperPearson(0, 28)[1], 10);
  });

  it("never invents an interval for a collapsed bootstrap", () => {
    const same = new Float64Array(100).fill(1);
    expect(interval(1, same, 12)).toMatchObject({ method: "clopper-pearson", upper: 1, units: 12 });
    expect(interval(1, same)).toMatchObject({ method: "degenerate", lower: null, upper: null });
    expect(interval(NaN, same, 12)).toMatchObject({ method: "undefined", estimate: null, lower: null });
  });

  it("counts undefined resamples", () => {
    expect(interval(0.5, Float64Array.from([NaN, 0, 1, 0.5]))).toMatchObject({ undefinedResamples: 1, method: "bootstrap" });
  });

  it("interpolates quantiles", () => expect(quantile([0, 1, 2, 3], 0.5)).toBe(1.5));

  it("resamples inside strata and reproducibly", () => {
    const draws = resample([[0, 1, 2], [3, 4]], 200, "x");
    for (const w of draws) {
      expect(w[0]! + w[1]! + w[2]!).toBe(3);
      expect(w[3]! + w[4]!).toBe(2);
    }
    expect(stream("x")()).toBe(stream("x")());
    expect(stream("x")()).not.toBe(stream("y")());
  });

  it("treats the cohort, not the execution, as a repeated measurement", () => {
    // 4 flaky tests, two always found and two never. More cohorts must not narrow the interval.
    const truth = new Map<string, Truth>([["a", "flaky"], ["b", "flaky"], ["c", "flaky"], ["d", "flaky"], ["s", "stable"], ["x", "broken"]]);
    const width = (cohorts: number) => {
      const rows = Array.from({ length: cohorts }, (_, c) => [...truth.keys()].map((t): Prediction => {
        const hit = t === "a" || t === "b";
        return { h: `h${String(c).padStart(3, "0")}`, t, v: "base", k: 10, label: hit ? "flaky" : "unknown", reason: "", score: hit ? 1 : 0, b1: "not_flagged", b2: hit, p: 5, f: 5 };
      })).flat();
      const { lower, upper } = compareGrid(rows, truth).metrics.flagged.recall;
      return upper! - lower!;
    };
    expect(width(2)).toBe(1);
    expect(width(40)).toBe(1);
  });
});

describe("labels and predictions", () => {
  const series = toSeries(development.slice(0, 40), "1");

  it("join one to one", () => {
    expect(labels.size).toBe(40);
    expect(new Set(series.map(row => row.t))).toEqual(new Set(labels.keys()));
  });

  it("fail loudly when a label or prediction is missing", () => {
    const truth = new Map([...labels].map(([id, label]) => [id, label.classification]));
    const rows = predictAll(series, [{ name: "base", k: 3, perCommit: 0, policy: "commit" }]);
    expect(() => compareGrid(rows.slice(1), truth)).toThrow();
    truth.delete(rows[0]!.t);
    expect(() => compareGrid(rows, truth)).toThrow();
  });

  it("changing every label changes metrics but no prediction", () => {
    const views = ([3, 5, 10, 20] as const).flatMap(k => (["base", "verified"] as const).map(name => ({ name, k, perCommit: 0, policy: name === "base" ? "commit" as const : name })));
    const rows = [...predictAll(series, views), ...["commits-10x2", "commits-20x1"].flatMap((name, i) => predictAll(series, [{ name, k: 20, perCommit: 2 - i, policy: "commit" }])),
      ...predictAll(series.map(row => ({ ...row, o: row.o.repeat(5), ms: [] })), [{ name: "long", k: 100, perCommit: 0, policy: "commit" }])];
    const before = JSON.stringify(rows);
    const swapped = new Map([...labels].map(([id, label]) => [id, { ...label, classification: ({ stable: "flaky", flaky: "stable", broken: "broken" } as const)[label.classification] }]));
    expect(evaluateZoo(rows, labels).budgets[20]!.counts.flagged).not.toEqual(evaluateZoo(rows, swapped).budgets[20]!.counts.flagged);
    expect(JSON.stringify(rows)).toBe(before);
  }, 60_000);
});

describe("injected failures", () => {
  const some = development.slice(0, 20), clean = toSeries(some, "1");

  it("only turns passes into failures, records each one and keeps the evidence unchanged", () => {
    const before = JSON.stringify(some), { series, events } = overlay(some, 0.05, "development", 3);
    expect(JSON.stringify(some)).toBe(before);
    expect(events.length).toBeGreaterThan(0);
    const changed: string[] = [];
    for (const row of series) {
      const original = clean.find(other => other.t === row.t)!;
      for (let i = 0; i < 20; i++) if (row.o[i] !== original.o[i]) {
        expect([original.o[i], row.o[i]]).toEqual(["P", "F"]);
        changed.push(JSON.stringify([row.h, row.t, i + 1]));
      }
    }
    expect(changed.sort()).toEqual(events.map(event => JSON.stringify(event)).sort());
  });

  it("does nothing at rate 0 and nests a lower rate inside a higher one", () => {
    expect(overlay(some, 0, "development", 2).events).toEqual([]);
    const low = overlay(some, 0.01, "development", 5).events.map(String), high = new Set(overlay(some, 0.05, "development", 5).events.map(String));
    expect(low.length).toBeGreaterThan(0);
    for (const event of low) expect(high.has(event)).toBe(true);
  });

  const tests = assignTruth("development", 40);

  it("assigns truth without outcomes, and IDs that do not reveal it", () => {
    expect(tests).toEqual(assignTruth("development", 40));
    expect(tests).toHaveLength(40 * 40);
    const positions = new Set(tests.filter(test => test.cause === "intermittent").map(test => test.t));
    expect(positions.size).toBeGreaterThan(35);
    for (const test of tests) if (test.cause === "regression") expect([6, 11, 16]).toContain(test.brokenFrom);
  });

  it("draws outcomes that match the assigned class", () => {
    const { series, events } = simulate(tests, "none", "development");
    expect(events).toEqual([]);
    const failures = new Map<number, number>();
    for (const [i, test] of tests.entries()) {
      const { o } = series[i]!;
      if (test.cause === "stable") expect(o).toBe("P".repeat(100));
      else if (test.brokenFrom !== null) expect(o).toBe("P".repeat(test.brokenFrom - 1) + "F".repeat(101 - test.brokenFrom));
      else failures.set(test.rate!, (failures.get(test.rate!) ?? 0) + [...o].filter(c => c === "F").length);
    }
    for (const rate of SIMULATION.intermittentRates) {
      const n = 4000, sd = Math.sqrt(rate * (1 - rate) / n);
      expect(Math.abs(failures.get(rate)! / n - rate)).toBeLessThan(4 * sd);
    }
  });

  it("hides or marks the same outage", () => {
    const hidden = simulate(tests, "outage-unmarked", "development"), marked = simulate(tests, "outage-marked", "development");
    expect(marked.events).toEqual(hidden.events);
    expect(marked.series.map(row => row.o)).toEqual(hidden.series.map(row => row.o));
    expect(hidden.series.every(row => !("x" in row))).toBe(true);
    for (const [h, t, i] of marked.events) expect(marked.series.find(row => row.h === h && row.t === t)!.x![i - 1]).toBe("i");
  });

  it("uses different faults for development and evaluation", () => {
    expect(INJECTION_SEED.development).not.toBe(INJECTION_SEED.heldout);
    expect(assignTruth("heldout", 5)).not.toEqual(assignTruth("development", 5));
  });

  it("widens the interval when faults hit whole repositories", () => {
    const row = (h: string, t: string, hit: boolean): Prediction => ({ h, t, v: "base", k: 10, label: hit ? "flaky" : "unknown", reason: "", score: 0, b1: "not_flagged", b2: false, p: 9, f: 1 });
    const truth = new Map<string, Truth>(), clustered: Prediction[] = [], spread: Prediction[] = [];
    for (let r = 0; r < 40; r++) for (let t = 0; t < 10; t++) {
      const h = `r${String(r).padStart(3, "0")}`, id = `t${t}`;
      truth.set(`${h}/${id}`, "stable");
      clustered.push(row(h, id, r < 4));
      spread.push(row(h, id, t === r % 10));
    }
    const width = (rows: Prediction[]) => { const { lower, upper } = compareClusters(rows, truth, true).metrics.flagged.falsePositiveRate; return (upper ?? 0) - (lower ?? 0); };
    expect(width(clustered)).toBeGreaterThan(0.1);
    expect(width(spread)).toBe(0);
  });
});

it("a series never changes when it is scored", () => {
  const row: Series = Object.freeze({ h: "h", t: "t", o: "PFPFP" });
  predictAll([row], [{ name: "base", k: 5, perCommit: 0, policy: "commit" }]);
  expect(row.o).toBe("PFPFP");
});
