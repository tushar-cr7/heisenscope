// Detector side. Nothing in this file may know about labels, seeds, modes or injected events.
import { baseline, scoreSelected, selectEvidence, type Observation, type SourcePolicy } from "@heisenscope/shared/scoring";
import { parseReport } from "@heisenscope/shared/junit";

/** One execution of the zoo as the detector may see it: sanitized JUnit and allowlisted metadata. */
export interface ZooExecution {
  history: string; index: number; sha: string;
  stepOutcome: "success" | "failure";
  fileHashes: Record<string, string>;
  xml: string;
}

/** Outcomes of one opaque test over consecutive executions. P passed, F failed. */
export interface Series {
  h: string; t: string; o: string;
  /** Per execution: "i" when the step was reported as an infrastructure error. Omitted when never. */
  x?: string;
  hash?: string;
  ms?: number[];
}

export interface View {
  name: string; k: number;
  /** Consecutive executions per commit. 0 keeps every execution on one commit. */
  perCommit: number;
  policy: SourcePolicy;
}

export interface Prediction {
  h: string; t: string; v: string; k: number;
  label: string; reason: string; score: number;
  b1: string; b2: boolean;
  /** Raw passes and failures in the first k executions, before eligibility. */
  p: number; f: number;
}

const START = 1_790_000_000_000, STEP = 3_600_000; // logical clock: one execution per hour

export function toSeries(executions: readonly ZooExecution[], repositoryId: string): Series[] {
  const series = new Map<string, Series & { ms: number[] }>();
  const next = new Map<string, number>();
  for (const run of executions) {
    const position = next.get(run.history) ?? 0;
    if (run.index !== position + 1) throw new Error(`Execution out of order in ${run.history}`);
    next.set(run.history, run.index);
    const report = parseReport({ githubRepoId: repositoryId, framework: "jest", xml: run.xml, testOutcome: run.stepOutcome });
    if (report.evidence !== "complete") throw new Error(`Incomplete report in ${run.history}`);
    for (const test of report.results) {
      const t = Buffer.from(test.testKey).toString("hex");
      const key = `${run.history}/${t}`;
      let row = series.get(key);
      if (!row) series.set(key, row = { h: run.history, t, o: "", hash: run.fileHashes[test.file]!, ms: [] });
      if (row.o.length !== position || test.outcome === "skipped" || !row.hash) throw new Error(`Unexpected evidence in ${run.history}`);
      row.o += test.outcome === "passed" ? "P" : "F";
      row.ms.push(test.durationMs);
    }
  }
  return [...series.values()];
}

export function observations(series: Series, k: number, perCommit: number): Observation[] {
  if (series.o.length < k) throw new Error("History shorter than the budget");
  return Array.from({ length: k }, (_, i) => {
    const failed = series.o[i] === "F";
    return {
      executionId: String(i + 1), runId: String(i + 1), runAttempt: 1, uploadKey: "test/0/unit",
      sha: `commit-${perCommit ? Math.floor(i / perCommit) : 0}`, branch: "main", variant: "fixed",
      executedAt: START + i * STEP, durationMs: series.ms?.[i] ?? 0,
      outcome: failed ? "failed" : "passed",
      testOutcome: series.x?.[i] === "i" ? "infrastructure_error" : failed ? "failure" : "success",
      contradictoryOutcome: false, fileHadSuiteError: false, testFileHash: series.hash ?? "same",
    };
  });
}

export function predict(series: Series, view: View): Prediction {
  // The model and both baselines read the same selected evidence object.
  const selected = selectEvidence(observations(series, view.k, view.perCommit),
    { asOf: START + (view.k - 1) * STEP, sourcePolicy: view.policy });
  const scored = scoreSelected(selected), base = baseline(selected);
  let f = 0;
  for (let i = 0; i < view.k; i++) if (series.o[i] === "F") f++;
  return {
    h: series.h, t: series.t, v: view.name, k: view.k,
    label: scored.classification, reason: scored.reason, score: scored.score,
    b1: base.rerun, b2: base.anyContradiction, p: view.k - f, f,
  };
}

/** Identical evidence gives an identical prediction, so repeated outcome strings are computed once. */
export function predictAll(series: readonly Series[], views: readonly View[]): Prediction[] {
  const seen = new Map<string, Prediction>();
  return views.flatMap(view => series.map(row => {
    const key = `${view.name}/${view.k}/${row.o.slice(0, view.k)}/${row.x?.slice(0, view.k) ?? ""}`;
    let result = seen.get(key);
    if (!result) seen.set(key, result = predict(row, view));
    return { ...result, h: row.h, t: row.t };
  }));
}

/** Concatenate consecutive cohorts into histories of k executions. Same commit, disjoint seeds. */
export function joinHistories(series: readonly Series[], k: number): Series[] {
  const histories = [...new Set(series.map(row => row.h))].sort();
  const length = series[0]!.o.length, group = k / length;
  if (!Number.isInteger(group)) throw new Error("The long budget must be a whole number of cohorts");
  const index = new Map(series.map(row => [`${row.h}/${row.t}`, row]));
  const tests = [...new Set(series.map(row => row.t))];
  const joined: Series[] = [];
  for (let g = 0; g + group <= histories.length; g += group) {
    const members = histories.slice(g, g + group);
    for (const t of tests) {
      const rows = members.map(h => index.get(`${h}/${t}`)!);
      joined.push({ h: `long-${g / group}`, t, o: rows.map(row => row.o).join(""), hash: rows[0]!.hash!,
        ms: rows.flatMap(row => row.ms ?? []) });
    }
  }
  return joined;
}
