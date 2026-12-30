import type { SelectedEvidence } from "./evidence.js";

export interface BaselineResult {
  rerun: "flagged" | "unverified" | "not_flagged" | "no_reruns";   // B1
  anyContradiction: boolean;                                       // B2
  example: { sha: string; failedExecutionId: string; passedExecutionId: string } | null;
}

export function baseline({ cells }: SelectedEvidence): BaselineResult {
  const anyContradiction = cells.some(cell => cell.failures && cell.passes);
  let unverified: BaselineResult["example"] = null;
  for (const { sha, observations, failures, passes } of cells) {
    if (!failures || !passes) continue;
    for (const [i, failed] of observations.entries()) {
      if (failed.outcome !== "failed") continue;
      for (let j = i + 1; j < observations.length; j++) {
        const passed = observations[j]!;
        if (passed.outcome !== "passed") continue;
        const example = { sha, failedExecutionId: failed.executionId, passedExecutionId: passed.executionId };
        if (failed.testFileHash?.trim() && failed.testFileHash === passed.testFileHash) {
          return { rerun: "flagged", anyContradiction, example };
        }
        unverified ??= example;
      }
    }
  }
  if (unverified) return { rerun: "unverified", anyContradiction, example: unverified };
  const repeated = cells.some(cell => cell.observations.length > 1);
  return { rerun: repeated ? "not_flagged" : "no_reruns", anyContradiction, example: null };
}
