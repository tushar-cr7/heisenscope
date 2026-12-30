import { describe, expect, it } from "vitest";
import { scoreSeries, scoreSensitivity, rollUpTest as rollUpSnapshots, type SeriesScore, type Observation } from "../../src/scoring/index.js";
import { cells, options, partial } from "./fixtures.js";

const score = (rows: Observation[]) => scoreSeries(rows, options);
const run = (...pairs: [number, number][]) => score(cells(...pairs));

type Example = [string, Observation[], string, string, number, number, number, number, number, number?];
const examples: Example[] = [
  ["empty", [], "unknown", "INSUFFICIENT_EVIDENCE", 0.05, 0, 0.5, 0.025, 0.975],
  ["1", cells([3,7]), "flaky", "SAME_COMMIT_CONTRADICTION", 0.9999764064, 0, 0.333333, 0.109263, 0.609743],
  ["2", cells([0,3]), "unknown", "INSUFFICIENT_EVIDENCE", 0.0137392426, 0, 0.200000, 0.006309, 0.602365],
  ["3", cells([0,100]), "stable", "CONSISTENTLY_PASSING", 0.0006075659, 0, 0.009804, 0.000251, 0.035865],
  ["4", cells([10,0]), "broken", "REPRODUCED_FAILURE", 0.05, 0.9158992026, 0.916667, 0.715086, 0.997701],
  ["5", cells([1,1]), "unknown", "SUSPECTED_FLAKY", 0.8977579393, 0, 0.500000, 0.094299, 0.905701],
  ["6a", cells([1,2]), "unknown", "SUSPECTED_FLAKY", 0.8226524229, 0, 0.400000, 0.067586, 0.805880],
  ["6b", cells([33,66]), "flaky", "SAME_COMMIT_CONTRADICTION", 1.0000000000, 0, 0.336634, 0.248224, 0.431173],
  ["7, Node 24", cells([0,10]), "unknown", "INSUFFICIENT_EVIDENCE", 0.0050753979, 0, 0.083333, 0.002299, 0.284914],
  ["8a", cells([0,10], [1,0]), "unknown", "CURRENTLY_FAILING", 0.0050753979, 0.9737415207, 0.083333, 0.002299, 0.284914],
  ["8b", cells([0,10], [4,0]), "broken", "REPRODUCED_FAILURE", 0.0050753979, 0.9999290752, 0.833333, 0.478176, 0.994949],
  ["10a", cells([0,5], [5,0], [0,5]), "unknown", "INSUFFICIENT_EVIDENCE", 0.0050753979, 0, 0.083333, 0.002299, 0.284914],
  ["10b", cells([0,5], [1,0], [0,5]), "unknown", "UNRESOLVED_FAILURES", 0.0050753979, 0, 0.083333, 0.002299, 0.384796, 0.2982985081],
  ["11", partial(), "unknown", "SUSPECTED_FLAKY", 0.6502613370, 0, 0.285714, 0.043272, 0.641235],
  ["12a", cells([3,7], [0,50]), "flaky", "SAME_COMMIT_CONTRADICTION", 0.9657256718, 0, 0.064516, 0.018154, 0.137069],
  ["12b", cells([3,7], [0,57]), "unknown", "SUSPECTED_FLAKY", 0.9478683432, 0, 0.057971, 0.016258, 0.123563],
  ["12c", cells([3,7], [0,100]), "stable", "CONSISTENTLY_PASSING", 0.0006075659, 0, 0.009804, 0.000251, 0.035865],
];

it.each(examples)("ADR-005 case %s", (_, rows, classification, reason, expected, pb, mean, lo, hi, up) => {
  const result = score(rows);
  expect(result).toMatchObject({ classification, reason, modelVersion: 1 });
  expect(Math.abs(result.score - expected)).toBeLessThan(1e-9);
  expect(Math.abs(result.scoreSensitivity.max - (up ?? expected))).toBeLessThan(1e-9);
  expect(Math.abs(result.pBroken - pb)).toBeLessThan(1e-9);
  expect(Math.abs(result.failureRate.mean - mean)).toBeLessThan(1e-6);
  expect(Math.abs(result.failureRate.lower - lo)).toBeLessThan(1e-6);
  expect(Math.abs(result.failureRate.upper - hi)).toBeLessThan(1e-6);
  expect(result.failureRate.basis).toBe(!rows.length ? "none" : classification === "broken" ? "failing_code" : "passable_code");
});

it("crosses the v1 evidence thresholds", () => {
  expect(run().window).toBeNull();
  expect(run([0, 34]).classification).toBe("unknown");
  expect(run([0, 35]).classification).toBe("stable");
  expect(run([1, 51]).reason).toBe("SUSPECTED_FLAKY");
  expect(run([1, 52]).classification).toBe("stable");
  expect(run([2, 16]).classification).toBe("flaky");
  expect(run([2, 17]).reason).toBe("SUSPECTED_FLAKY");
  expect(run([3, 7], [0, 56]).classification).toBe("flaky");
  expect(run([8, 0])).toMatchObject({ reason: "CURRENTLY_FAILING", failureRate: { basis: "failing_code" } });
  expect(run([9, 0]).classification).toBe("broken");
  expect(run([3, 7], [6, 0]).classification).toBe("flaky");
  expect(run([3, 7], [7, 0]).classification).toBe("broken");
});

it("uses the unresolved scenario for stability and breakage", () => {
  const one = run([0, 50], [1, 0], [0, 49]);
  expect(one.classification).toBe("stable");
  expect(one.scoreSensitivity.max).toBeCloseTo(0.0060366108, 9);
  expect(one.failureRate.upper).toBeCloseTo(0.053932, 6);
  const two = run([0, 50], [1, 0], [1, 0], [0, 48]);
  expect(two.reason).toBe("UNRESOLVED_FAILURES");
  expect(two.scoreSensitivity.max).toBeCloseTo(0.1091867063, 9);
  const block: [number, number][] = [[0, 1], [0, 1], [1, 0], [0, 1]];
  const many = run(...Array.from({ length: 20 }, () => block).flat(), [1, 0], [1, 0]);
  expect(many.reason).toBe("CURRENTLY_FAILING");
  expect(many.pBroken).toBeCloseTo(0.4362378020, 9);
  const counterexample = run([1, 0], [5, 1]);
  expect(counterexample.scoreSensitivity.min).toBeLessThan(counterexample.score);
});

it("narrows the conditional rate interval at a fixed proportion", () => {
  const a = run([1, 2]).failureRate, b = run([33, 66]).failureRate;
  expect(b.upper - b.lower).toBeLessThan(0.3 * (a.upper - a.lower));
  expect(Math.abs(b.mean - a.mean)).toBeLessThan(0.07);
});

it("is invariant to duplicate uploads and recomputation with a large history", () => {
  const rows = cells([3, 7]);
  expect(score(rows.concat(rows))).toEqual(score(rows));
  expect(score(rows)).toMatchObject({ sourceEvidence: "verified", evidence: { contradictoryCommits: 1 } });
  delete rows[0]!.testFileHash;
  expect(score(rows).sourceEvidence).toBe("commit_only");
  const large = cells([50000, 50000]);
  const first = score(large);
  expect(first).toEqual(score(large.slice(-100)));
  expect(first).toEqual(score(large.reverse()));
  expect(first.sourceEvidence).toBeNull();
});

it("keeps flips and robust duration spread diagnostic only", () => {
  const rows = cells([5, 5]);
  const grouped = score(rows);
  rows.forEach((row, i) => { row.executedAt = options.asOf - 10 + 2 * (i % 5) + Number(i >= 5); });
  const alternating = score(rows);
  expect(grouped.diagnostics).toMatchObject({ flips: 1, expectedFlips: 5, passSpread: null });
  expect(alternating.diagnostics).toMatchObject({ flips: 9, expectedFlips: 5 });
  expect(grouped.score).toBe(alternating.score);
  expect(grouped.classification).toBe(alternating.classification);
  const timed = cells([0, 10], [2, 0]);
  timed.forEach((r, i) => { r.durationMs = 10 + i; });
  const first = score(timed);
  expect(first.diagnostics).toEqual({ flips: 0, expectedFlips: 0, medianPassMs: 14.5, passSpread: 1.4826 * 2.5 / 14.5 });
  timed.forEach(r => { r.durationMs *= 100; });
  expect({ ...score(timed), diagnostics: first.diagnostics }).toEqual(first);
  timed.forEach(r => { r.durationMs = 9; });
  expect(score(timed).diagnostics.passSpread).toBeNull();
  expect(run([1, 0]).diagnostics.medianPassMs).toBeNull();
});

it("rolls up labels separately from the highest series score", () => {
  const rollUpTest = (rows: SeriesScore[]) => rollUpSnapshots(rows.map(row => ({
    ...row, scope: "same", latest: { executedAt: options.asOf, runId: "1", runAttempt: 1 },
    staleAfter: options.asOf + 1, windowTo: row.window?.to ?? null,
  })), options.asOf);
  const stable = run([0, 100]), short = run([0, 10]), flaky = run([3, 7]), broken = run([10, 0]);
  const suspect = run([1, 1]);
  expect(rollUpTest([stable, run()]).score).toBe(stable.score);
  expect(rollUpTest([run()]).score).toBeNull();
  expect(() => rollUpTest([])).toThrow(RangeError);
  expect(rollUpTest([short, broken])).toMatchObject({ classification: "broken", quarantineEligible: false });
  expect(rollUpTest([stable, short]).classification).toBe("stable");
  expect(rollUpTest([stable, suspect])).toMatchObject({ classification: "unknown", reason: "SUSPECTED_FLAKY" });
  expect(rollUpTest([flaky, stable])).toMatchObject({ classification: "flaky", quarantineEligible: true });
  expect(rollUpTest([flaky, broken])).toMatchObject({ classification: "broken", quarantineEligible: false,
    decidingSeries: 1, series: 2, score: flaky.score });
  expect(rollUpTest([run([2, 16]), flaky, flaky]).decidingSeries).toBe(1);
});

// HS-208-R2 N1. GitHub's "Re-run failed jobs" repeats only some matrix legs.
describe("partial workflow reruns", () => {
  const at = options.asOf;
  type Cell = [sha: string, runId: string, attempt: number, ago: number, outcome: "passed" | "failed"];
  function snapshot(variant: string, rows: Cell[]) {
    const observations: Observation[] = rows.map(([sha, runId, runAttempt, ago, outcome], i) => ({
      executionId: variant + i, runId, runAttempt, uploadKey: variant + i, sha: sha.repeat(40), branch: "main", variant,
      executedAt: at - ago, outcome, durationMs: 1, testOutcome: "success", contradictoryOutcome: false, fileHadSuiteError: false,
    }));
    const result = scoreSeries(observations, { asOf: at });
    const last = observations.at(-1)!;
    return { ...result, scope: "same", staleAfter: at + 80 * 86_400_000, windowTo: result.window!.to,
      latest: { executedAt: last.executedAt, runId: last.runId, runAttempt: last.runAttempt } };
  }
  const history = (n: number, failures: number, sha: string): Cell[] => Array.from({ length: n }, (_, i) =>
    [sha, String(i + 1), 1, 100_000 - i, i < failures ? "failed" : "passed"]);
  const flakyLinux = snapshot("linux", [...history(10, 3, "a"), ["b", "100", 1, 5000, "passed"]]);
  const windows = (...tail: Cell[]) => snapshot("windows", [...history(40, 0, "b"), ["b", "100", 1, 4000, "passed"], ...tail]);

  it("keeps the flaky leg when only another leg was re-run", () => {
    expect(flakyLinux.classification).toBe("flaky");
    expect(rollUpSnapshots([flakyLinux, windows()], at)).toMatchObject({ classification: "flaky" });
    expect(rollUpSnapshots([flakyLinux, windows(["b", "100", 2, 1000, "passed"])], at))
      .toMatchObject({ classification: "flaky", quarantineEligible: true, historicalSeries: 0 });
  });

  it("keeps a broken leg from the earlier attempt", () => {
    const broken = snapshot("linux", [...history(12, 0, "a"), ["b", "99", 1, 6000, "failed"], ["b", "100", 1, 5000, "failed"]]);
    expect(broken.classification).toBe("broken");
    expect(rollUpSnapshots([broken, windows(["b", "100", 2, 1000, "passed"])], at).classification).toBe("broken");
  });

  it("does not let a partial rerun of an older run hide a leg of a newer run", () => {
    const newer = snapshot("linux", [...history(10, 3, "a"), ["b", "101", 1, 3000, "passed"]]);
    expect(rollUpSnapshots([newer, windows(["b", "100", 2, 1000, "passed"])], at).classification).toBe("flaky");
  });

  it("still supersedes an environment that a newer run no longer uses", () => {
    const current = windows(["c", "101", 1, 1000, "passed"]);
    expect(rollUpSnapshots([flakyLinux, current], at))
      .toMatchObject({ classification: "stable", historicalSeries: 1, historicalFlaky: true });
  });

  // HS-209-R2 R6. Runs are ordered by their ID. Executing an old run again does not make it newer.
  describe("newest logical run", () => {
    const retired = snapshot("linux", Array.from({ length: 10 }, (_, i): Cell => ["a", "101", 1, 9000 - i, i < 3 ? "failed" : "passed"]));
    const replacement = snapshot("linux-new", Array.from({ length: 40 }, (_, i): Cell => ["b", "102", 1, 8000 - i, "passed"]));
    const passes = (runId: string, attempt: number, ago: number) =>
      snapshot("windows", Array.from({ length: 40 }, (_, i): Cell => ["c", runId, attempt, ago - i, "passed"]));

    it("keeps a retired leg retired when an even older run is executed again", () => {
      expect(rollUpSnapshots([retired, replacement], at)).toMatchObject({ classification: "stable", historicalSeries: 1, historicalFlaky: true });
      expect(rollUpSnapshots([retired, replacement, passes("100", 2, 1000)], at))
        .toMatchObject({ classification: "stable", quarantineEligible: false, historicalSeries: 2, historicalFlaky: true, currentSeries: [1] });
    });

    it("does not let the retired leg's own run come back through a later attempt", () => {
      const again = snapshot("linux", [...Array.from({ length: 10 }, (_, i): Cell => ["a", "101", 1, 9000 - i, i < 3 ? "failed" : "passed"]),
        ["a", "101", 2, 500, "failed"]]);
      expect(rollUpSnapshots([again, replacement], at)).toMatchObject({ classification: "stable", historicalFlaky: true });
    });

    it("compares run IDs as numbers of any length", () => {
      const older = snapshot("linux", [...history(10, 3, "a"), ["b", "9999999999", 2, 100, "passed"]]);
      expect(rollUpSnapshots([older, passes("10000000000", 1, 5000)], at)).toMatchObject({ classification: "stable", currentSeries: [1] });
    });

    it("answers unknown when a first attempt contradicts the order of the IDs", () => {
      // Either the older run was very slow or an ID is wrong. Neither leg can be called retired.
      expect(rollUpSnapshots([replacement, passes("100", 1, 1000)], at))
        .toMatchObject({ classification: "unknown", reason: "RUN_ORDER_CONFLICT", score: null, quarantineEligible: false });
      expect(rollUpSnapshots([replacement, passes("100", 1, 1000), passes("103", 1, 500)], at).classification).toBe("stable");
    });
  });

  it("never calls the test stable when the earlier leg of the same run is too old", () => {
    const aged = { ...flakyLinux, windowTo: at - 15 * 86_400_000 };
    expect(rollUpSnapshots([aged, windows(["b", "100", 2, 1000, "passed"])], at))
      .toMatchObject({ classification: "unknown", reason: "STALE_EVIDENCE", quarantineEligible: false });
  });
});

it.each([
  [5, 1, 1, 0.947270, 0.959886],
  [2, 1, 10, 0.847581, 0.987955],
  [0, 1, 50, 0.027052, 0.987955],
  [0, 1, 99, 0.027052, 0.987955],
  [0, 2, 98, 0.018218, 0.999939],
] as const)("bounds all scenarios for F=%i S=%i U=%i", (f, s, u, min, max) => {
  const result = run(...Array.from({ length: u }, (): [number, number] => [1, 0]), [f, s]);
  expect(result.scoreSensitivity.min).toBeCloseTo(min, 6);
  expect(result.scoreSensitivity.max).toBeCloseTo(max, 6);
  if (f === 5) expect(result.classification).toBe("flaky");
});

it("bounds sensitivity work by the v1 window", () => {
  for (const u of [-1, Infinity, NaN, 0.5, 99]) expect(() => scoreSensitivity(1, 1, u)).toThrow(RangeError);
});
