import { SCORING_PARAMETERS as p } from "./parameters.js";
import { betaQuantile, brokenProbability, flakinessScore, scoreSensitivity } from "./model.js";
import { compareRuns, selectEvidence, type Observation, type SelectedEvidence, type SelectionOptions } from "./evidence.js";

export type Classification = "stable" | "broken" | "flaky" | "unknown";
export type ScoreReason =
  | "STALE_EVIDENCE" | "HISTORY_TRUNCATED" | "RUN_ORDER_CONFLICT" | "REPRODUCED_FAILURE" | "SAME_COMMIT_CONTRADICTION" | "CONSISTENTLY_PASSING"
  | "CURRENTLY_FAILING" | "SUSPECTED_FLAKY" | "UNRESOLVED_FAILURES" | "INSUFFICIENT_EVIDENCE";

export interface SeriesScore {
  modelVersion: 1;
  classification: Classification;
  reason: ScoreReason;
  score: number;                    // posterior mass of intermittency on passable cells
  /** Exhaustive scenario range, with priors and reproduced cells held fixed. */
  scoreSensitivity: { min: number; max: number };
  pBroken: number;
  /** Conditional Beta estimate under intermittency. With unresolved failures the band spans two scenarios. */
  failureRate: { mean: number; lower: number; upper: number; basis: "passable_code" | "failing_code" | "none" };
  evidence: {
    eligible: number;
    failures: number; passes: number; unresolved: number; streak: number;   // F, S, U, m
    commits: number; contradictoryCommits: number;
    streakSha: string | null;
    excluded: SelectedEvidence["excluded"];
  };
  sourceEvidence: "verified" | "commit_only" | null;
  window: { from: number; to: number } | null;       // executedAt of the oldest and newest used
  diagnostics: {
    flips: number; expectedFlips: number;
    medianPassMs: number | null; passSpread: number | null;
  };
}

export interface SeriesSnapshot extends Pick<SeriesScore, "classification" | "reason" | "score" | "evidence"> {
  scope: string; // repository, test, branch, workflow identity and job
  /** The newest workflow run with eligible evidence in this series, and its last execution. */
  latest: { executedAt: number; runId: string; runAttempt: number } | null;
  windowTo: number | null;
  staleAfter: number;
}

export interface TestScore {
  classification: Classification; reason: ScoreReason; score: number | null;
  quarantineEligible: boolean;
  series: number; decidingSeries: number | null;
  /** Indexes of the legs that belong to the newest run and are still fresh. */
  currentSeries: number[];
  historicalSeries: number; historicalFlaky: boolean;
}

function median(values: number[]) {
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return values.length % 2 ? values[mid]! : (values[mid - 1]! + values[mid]!) / 2;
}

function diagnostics({ cells, observations }: SelectedEvidence): SeriesScore["diagnostics"] {
  let flips = 0, expectedFlips = 0;
  for (const cell of cells) {
    expectedFlips += 2 * cell.failures * cell.passes / cell.observations.length;
    for (let i = 1; i < cell.observations.length; i++) {
      if (cell.observations[i]!.outcome !== cell.observations[i - 1]!.outcome) flips++;
    }
  }
  const times = observations.filter(row => row.outcome === "passed").map(row => row.durationMs);
  const medianPassMs = times.length ? median(times) : null;
  const passSpread = times.length >= 10 && medianPassMs !== null && medianPassMs >= 10
    ? 1.4826 * median(times.map(t => Math.abs(t - medianPassMs))) / medianPassMs : null;
  return { flips, expectedFlips, medianPassMs, passSpread };
}

function classify({ F, S, U, m }: SelectedEvidence, score: number, maximumScore: number, pb: number,
  upper: number): [Classification, ScoreReason] {
  if (m >= p.minBrokenStreak && pb >= p.brokenThreshold) return ["broken", "REPRODUCED_FAILURE"];
  if (F >= p.minContradictions && S > 0 && score >= p.flakyThreshold) return ["flaky", "SAME_COMMIT_CONTRADICTION"];
  if (m) return ["unknown", "CURRENTLY_FAILING"];
  if (maximumScore <= p.stableThreshold && upper <= p.maxStableFailureRate) return ["stable", "CONSISTENTLY_PASSING"];
  if (F) return ["unknown", "SUSPECTED_FLAKY"];
  if (U) return ["unknown", "UNRESOLVED_FAILURES"];
  return ["unknown", "INSUFFICIENT_EVIDENCE"];
}

export function scoreSelected(selected: SelectedEvidence): SeriesScore {
  const { F, S, U, m, observations, cells, streakSha, excluded } = selected;
  const score = flakinessScore(F, S);
  const sensitivity = scoreSensitivity(F, S, U);
  const pBroken = brokenProbability(F + U, S, m);
  const tail = p.tailProbability;
  const passableUpper = betaQuantile(1 - tail, F + U + 1, S + 1);
  const [classification, reason] = classify(selected, score, sensitivity.max, pBroken, passableUpper);
  const failing = classification === "broken" || !S;
  const a = 1 + (failing ? m : F), b = 1 + (failing ? 0 : S);
  const mixed = cells.filter(cell => cell.failures && cell.passes);
  const verified = mixed.every(cell => cell.observations.every(row => row.testFileHash?.trim()));
  return {
    modelVersion: p.modelVersion, classification, reason, score, scoreSensitivity: sensitivity, pBroken,
    failureRate: {
      basis: !observations.length ? "none" : failing ? "failing_code" : "passable_code",
      mean: a / (a + b), lower: betaQuantile(tail, a, b),
      upper: failing ? betaQuantile(1 - tail, a, b) : passableUpper,
    },
    evidence: { eligible: observations.length, failures: F, passes: S, unresolved: U, streak: m, commits: cells.length,
      contradictoryCommits: mixed.length, streakSha, excluded },
    sourceEvidence: mixed.length ? verified ? "verified" : "commit_only" : null,
    window: observations.length ? { from: observations[0]!.executedAt, to: observations.at(-1)!.executedAt } : null,
    diagnostics: diagnostics(selected),
  };
}

export function scoreSeries(rows: readonly Observation[], options: SelectionOptions): SeriesScore {
  return scoreSelected(selectEvidence(rows, options));
}

function priority(row: SeriesSnapshot) {
  switch (row.classification) {
    case "broken": return 4;
    case "flaky": return 3;
    case "unknown": return row.reason === "INSUFFICIENT_EVIDENCE" ? 0 : 2;
    case "stable": return 1;
  }
}

type Execution = NonNullable<SeriesSnapshot["latest"]>;

const freshnessMs = 14 * 86_400_000;

/** Roll up one comparison scope: the matrix legs that ran in its newest workflow run.
 *
 * The newest run is the one with the highest ID, however late an older one was executed again.
 * GitHub's "Re-run failed jobs" repeats only some legs under the same run ID, so a leg whose last
 * evidence is an earlier attempt of the newest run still counts. Legs last seen in an older run are
 * retired and reported as history. Select the run before testing freshness, or an old environment
 * could reappear when the current one goes quiet. */
export function rollUpTest(series: readonly SeriesSnapshot[], asOf: number): TestScore {
  if (!series.length || !Number.isSafeInteger(asOf)) throw new RangeError("Expected snapshots and a valid time");
  let newest: Execution | null = null;
  for (const row of series) {
    if (!row.scope || row.scope !== series[0]!.scope) throw new RangeError("Mixed comparison scopes");
    if (row.latest && (!newest || (compareRuns(row.latest, newest) || row.latest.executedAt - newest.executedAt) > 0)) newest = row.latest;
  }
  const currentSeries: number[] = [];
  let historicalFlaky = false;
  let decidingSeries: number | null = null, score: number | null = null;
  const problems = new Set<ScoreReason>();
  for (const [i, row] of series.entries()) {
    const peer = newest !== null && row.latest?.runId === newest.runId;
    const fresh = row.windowTo !== null && asOf - row.windowTo <= freshnessMs &&
      row.windowTo <= asOf + p.futureAllowanceMs && asOf <= row.staleAfter;
    if (!peer || !fresh) {
      historicalFlaky ||= row.classification === "flaky";
      // With a partial history we cannot establish which run was current.
      if (row.reason === "HISTORY_TRUNCATED") problems.add("HISTORY_TRUNCATED");
      // Only a rerun should execute after a newer run. A first attempt that does so means a slow
      // run or a wrong ID, and either way this leg may still be in use.
      else if (!peer && newest && row.latest?.runAttempt === 1 && row.latest.executedAt > newest.executedAt) problems.add("RUN_ORDER_CONFLICT");
      else if (peer && row.evidence.eligible) problems.add("STALE_EVIDENCE");
      continue;
    }
    currentSeries.push(i);
    const best = decidingSeries === null ? null : series[decidingSeries]!;
    if (!best || priority(row) > priority(best) || (priority(row) === priority(best) && row.score > best.score)) {
      decidingSeries = i;
    }
    score = Math.max(score ?? 0, row.score);
  }
  const counts = { series: series.length, currentSeries, historicalSeries: series.length - currentSeries.length, historicalFlaky };
  const problem = (["HISTORY_TRUNCATED", "RUN_ORDER_CONFLICT", "STALE_EVIDENCE"] as const).find(reason => problems.has(reason));
  if (decidingSeries === null || problem) {
    return { ...counts, classification: "unknown", reason: problem ?? "INSUFFICIENT_EVIDENCE",
      score: null, decidingSeries: null, quarantineEligible: false };
  }
  const { classification, reason } = series[decidingSeries]!;
  return { ...counts, classification, reason, score, decidingSeries, quarantineEligible: classification === "flaky" };
}
