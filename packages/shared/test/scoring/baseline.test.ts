import { expect, it } from "vitest";
import { baseline, selectEvidence, type Observation } from "../../src/scoring/index.js";
import { cells, options } from "./fixtures.js";

const detect = (rows: Observation[]) => baseline(selectEvidence(rows, options));
const sequence = (text: string) => cells([0, text.length]).map((row, i): Observation => ({
  ...row, outcome: text[i] === "F" ? "failed" : "passed", testOutcome: "failure",
}));

it.each([
  ["FP", "flagged", true], ["PF", "not_flagged", true], ["PFP", "flagged", true],
  ["FF", "not_flagged", false], ["PP", "not_flagged", false], ["", "no_reruns", false],
] as const)("distinguishes %s", (text, rerun, anyContradiction) => {
  expect(detect(sequence(text))).toMatchObject({ rerun, anyContradiction });
});

it("never promotes missing hashes and prefers verified evidence", () => {
  const rows = cells([1, 1], [1, 1]);
  delete rows[0]!.testFileHash;
  expect(detect(rows.slice(0, 2))).toEqual({ rerun: "unverified", anyContradiction: true,
    example: { sha: "0", failedExecutionId: "1", passedExecutionId: "2" } });
  delete rows[1]!.testFileHash;
  expect(detect(rows)).toEqual({ rerun: "flagged", anyContradiction: true,
    example: { sha: "1", failedExecutionId: "3", passedExecutionId: "4" } });
  const same = sequence("FFPP");
  delete same[2]!.testFileHash;
  expect(detect(same).example).toEqual({ sha: "0", failedExecutionId: "1", passedExecutionId: "4" });
  expect(baseline(selectEvidence(rows.slice(0, 2), { ...options, sourcePolicy: "verified" })).rerun).toBe("no_reruns");
});

it("requires two eligible executions in one cell", () => {
  const rows = sequence("FP");
  const conflict = { ...rows[1]!, testFileHash: "b" };
  const cancelled = { ...rows[1]!, testOutcome: "cancelled" as const };
  for (const data of [cells([1, 0], [0, 1]), [rows[0]!, conflict], [rows[0]!, cancelled], [rows[0]!, rows[0]!]]) {
    expect(detect(data)).toEqual({ rerun: "no_reruns", anyContradiction: false, example: null });
  }
});
