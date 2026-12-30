import { expect, it } from "vitest";
import { ScoringInputError, selectEvidence, type Observation } from "../../src/scoring/index.js";
import { cells, options, partial } from "./fixtures.js";

const select = (rows: Observation[]) => selectEvidence(rows, options);

it("counts passable cells, unresolved singles and current streak separately", () => {
  expect(select(cells([3, 7]))).toMatchObject({ F: 3, S: 7, U: 0, m: 0 });
  expect(select(cells([0, 5], [5, 0], [0, 5]))).toMatchObject({ F: 0, S: 10, U: 0, m: 0 });
  expect(select(cells([0, 5], [1, 0], [0, 5]))).toMatchObject({ F: 0, S: 10, U: 1, m: 0 });
  expect(select(cells([0, 10], [2, 0], [2, 0]))).toMatchObject({ m: 4, streakSha: "2", U: 0 });
  expect(select(cells([0, 10], [1, 0]))).toMatchObject({ U: 0, m: 1 });
});

it("another branch must be partitioned before computing a streak", () => {
  const rows = cells([0, 10], [1, 0], [0, 1], [1, 0]);
  rows[11]!.branch = "feature";
  expect(() => select(rows)).toThrow(ScoringInputError);
  expect(select(rows.filter(row => row.branch === "main"))).toMatchObject({ S: 10, m: 2, U: 0 });
});

it("rerun of an old commit is not the newest code", () => {
  const rows = cells([1, 0], [0, 3], [1, 0]);
  rows[4]!.sha = "0";
  expect(select(rows)).toMatchObject({ m: 0, U: 0, streakSha: null });
});

it("run IDs sort numerically, then attempts and code-unit upload keys", () => {
  const rows = ["10", "9", "9", "9", "99999999999999999999", "99999999999999999998"].map((runId, i) => ({
    ...cells([0, 1])[0]!, runId, runAttempt: i === 1 ? 2 : 1, uploadKey: i === 3 ? "Z" : "a",
    executionId: String(i),
  }));
  expect(select(rows).observations.map(r => r.executionId)).toEqual(["3", "2", "1", "0", "5", "4"]);
});

it("arrival order and duplicate uploads do not matter", () => {
  const rows = cells([3, 7], [1, 0], [0, 95], [1, 0]);
  const first = select(rows);
  let seed = 17;
  for (let k = 0; k < 50; k++) {
    const copy = [...rows, ...rows];
    for (let i = copy.length - 1; i > 0; i--) {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      const j = seed % (i + 1);
      [copy[i], copy[j]] = [copy[j]!, copy[i]!];
    }
    expect(select(copy)).toEqual(first);
  }
});

it("rejects conflicting uploads and mixed contexts", () => {
  const row = cells([0, 1])[0]!;
  expect(() => select([row, { ...row, outcome: "failed" }])).toThrow(ScoringInputError);
  for (const field of ["variant", "workflow", "workflowPath", "workflowCallId", "job", "repoId", "testKey"]) {
    expect(() => select([row, { ...row, runId: "2", [field]: "other" }])).toThrow(ScoringInputError);
  }
  expect(select([row, { ...row, executionId: "2", uploadKey: "repeat" }]).S).toBe(2);
});

it("counts only the first applicable exclusion and excludes cancelled passes", () => {
  const rows = cells([0, 8]);
  delete rows[0]!.testOutcome;
  rows[1]!.testOutcome = "cancelled";
  rows[1]!.outcome = "skipped";
  rows[2]!.testOutcome = "infrastructure_error";
  rows[3]!.contradictoryOutcome = true;
  rows[4]!.fileHadSuiteError = true;
  rows[5]!.outcome = "skipped";
  delete rows[6]!.testFileHash;
  expect(selectEvidence(rows, { ...options, sourcePolicy: "verified" })).toMatchObject({
    S: 1, excluded: { MISSING_TEST_OUTCOME: 1, CANCELLED: 1, INFRASTRUCTURE_ERROR: 1,
      CONTRADICTORY_OUTCOME: 1, FILE_SUITE_ERROR: 1, SKIPPED: 1, SOURCE_UNVERIFIED: 1 },
  });
  expect(select([{ ...rows[0]!, variant: "" }]).excluded).toEqual({ UNKNOWN_ENVIRONMENT: 1 });
  expect(select(partial())).toMatchObject({ F: 1, S: 4, excluded: { CANCELLED: 3, SKIPPED: 3 } });
});

it("excludes whole conflicting cells before cutting the window", () => {
  const rows = cells([0, 100], [1, 1]);
  rows[101]!.testFileHash = "b";
  expect(select(rows)).toMatchObject({ S: 100, F: 0, excluded: { SOURCE_CONFLICT: 2 } });
  expect(select(rows.slice(-2)).cells).toEqual([]);
});

it("cuts through cells, skipping ineligible observations", () => {
  const rows = cells([3, 50], [0, 50], [0, 50]);
  for (const row of rows.slice(53, 103)) row.outcome = "skipped";
  expect(select(rows)).toMatchObject({ F: 0, S: 100, excluded: { SKIPPED: 50 } });
  expect(select(cells([3, 7], [0, 100]))).toMatchObject({ F: 0, S: 100 });
});

it("includes both time boundaries and rejects invalid numerical inputs", () => {
  const age = 90 * 86_400_000;
  const rows = cells([0, 4]);
  [-age - 1, -age, 600000, 600001].forEach((d, i) => { rows[i]!.executedAt = options.asOf + d; });
  expect(select(rows).observations).toEqual(rows.slice(1, 3));
  expect(() => selectEvidence([], { asOf: NaN })).toThrow(ScoringInputError);
  for (const invalid of [{ durationMs: -1 }, { durationMs: Infinity }, { executedAt: NaN }, { runAttempt: 0 }]) {
    expect(() => select([{ ...rows[1]!, ...invalid }])).toThrow(ScoringInputError);
  }
});

it("finds the newest workflow run among all eligible evidence, not only the statistical window", () => {
  const rows = cells([0, 101]);
  rows[0]!.runId = "900"; // the newest workflow run, and the oldest execution: the cut drops it
  rows[0]!.runAttempt = 2;
  const selected = select(rows);
  expect(selected.observations).toHaveLength(100);
  expect(selected.observations.some(row => row.runId === "900")).toBe(false);
  expect(selected.latestRun).toEqual({ runId: "900", runAttempt: 2, executedAt: rows[0]!.executedAt });
  // A partial re-run: the run is represented by its last execution.
  const again = { ...rows[1]!, runId: "900", runAttempt: 3, executionId: "again", executedAt: rows[0]!.executedAt + 1 };
  expect(select([...rows, again]).latestRun).toMatchObject({ runId: "900", runAttempt: 3, executedAt: again.executedAt });
});

it("lets no excluded execution name the newest workflow run", () => {
  const rows = cells([0, 9], [0, 2]);
  const excluded: Partial<Observation>[] = [
    { testOutcome: "cancelled" }, { testOutcome: "infrastructure_error" },
    { contradictoryOutcome: true }, { fileHadSuiteError: true }, { outcome: "skipped" },
    { executedAt: options.asOf - 91 * 86_400_000 }, { executedAt: options.asOf + 600_001 },
  ];
  excluded.forEach((change, i) => Object.assign(rows[i]!, { runId: String(500 + i), ...change }));
  rows[7]!.runId = "507";
  delete rows[7]!.testOutcome;
  rows[9]!.runId = "700"; // one of two executions of a commit whose file hashes disagree
  rows[10]!.testFileHash = "b";
  expect(select(rows).latestRun).toMatchObject({ runId: "9" });
  expect(select(rows.slice(0, 8)).latestRun).toBeNull();
});
