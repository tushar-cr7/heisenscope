import type { Observation } from "../../src/scoring/index.js";

export const options = { asOf: 1_800_000_000_000 };
export function cells(...pairs: [number, number][]): Observation[] {
  const rows: Observation[] = [];
  for (const [index, [failures, passes]] of pairs.entries()) {
    for (let i = 0; i < failures + passes; i++) {
      const id = String(rows.length + 1);
      rows.push({
        executionId: id, runId: id, runAttempt: 1, uploadKey: "test",
        sha: String(index), branch: "main", variant: "linux", durationMs: 20,
        executedAt: options.asOf - 3_600_000 + rows.length,
        outcome: i < failures ? "failed" : "passed", testOutcome: i < failures ? "failure" : "success",
        contradictoryOutcome: false, fileHadSuiteError: false, testFileHash: "a",
      });
    }
  }
  return rows;
}

export function partial() {
  const rows = cells([1, 4], [0, 3], [1, 2]);
  for (const row of rows.slice(5, 8)) row.outcome = "skipped";
  for (const row of rows.slice(8)) row.testOutcome = "cancelled";
  return rows;
}
