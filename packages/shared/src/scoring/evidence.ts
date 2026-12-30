import { SCORING_PARAMETERS as p } from "./parameters.js";

/** One test in one stored run. All observations passed together belong to one series. */
export interface Observation {
  // Optional for callers that have already partitioned by the full series key.
  repoId?: string; testKey?: string; workflow?: string; workflowPath?: string; workflowCallId?: string; job?: string;
  executionId: string;              // runs._id as hex; used for citations
  runId: string; runAttempt: number; uploadKey: string;
  sha: string; branch: string;
  variant: string;                  // "" means the environment is unknown
  executedAt: number;               // epoch milliseconds
  outcome: "passed" | "failed" | "skipped";
  durationMs: number;
  testOutcome?: "success" | "failure" | "cancelled" | "infrastructure_error";
  contradictoryOutcome: boolean;    // run has the CONTRADICTORY_OUTCOME warning
  fileHadSuiteError: boolean;       // a suite or hook error in this test's file
  testFileHash?: string;
}

export type ExclusionReason =
  | "SKIPPED" | "MISSING_TEST_OUTCOME" | "CANCELLED" | "INFRASTRUCTURE_ERROR"
  | "CONTRADICTORY_OUTCOME" | "FILE_SUITE_ERROR" | "UNKNOWN_ENVIRONMENT"
  | "SOURCE_CONFLICT" | "SOURCE_UNVERIFIED";

export type SourcePolicy = "commit" | "verified";

export interface Cell { sha: string; observations: Observation[]; failures: number; passes: number }

export interface SelectedEvidence {
  cells: Cell[];                    // by first windowed observation, oldest first
  observations: Observation[];      // eligible and windowed, oldest first
  F: number; S: number; U: number; m: number;    // as defined in ADR-005
  streakSha: string | null;         // newest commit when m > 0
  excluded: Partial<Record<ExclusionReason, number>>;
  /** The newest workflow run among all eligible evidence in the horizon, including what the
   * statistical window cuts off. */
  latestRun: ReturnType<typeof newestRun>;
}

export class ScoringInputError extends Error {}

export interface SelectionOptions { asOf: number; sourcePolicy?: SourcePolicy }

export function stableIdentifier(value: string): string {
  const id = value.trim().normalize("NFC");
  if (!id) throw new ScoringInputError("Missing workflow or job identity");
  return id;
}

function compareText(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

type Execution = Pick<Observation, "executedAt" | "runId" | "runAttempt">;

/** Order of workflow runs. A rerun keeps its run ID, so executing it later does not make the run newer. */
export function compareRuns(a: Pick<Execution, "runId">, b: Pick<Execution, "runId">) {
  return a.runId.length - b.runId.length || compareText(a.runId, b.runId);
}

/** Order in time, used to select evidence. */
export function compareExecution(a: Execution, b: Execution) {
  return a.executedAt - b.executedAt || compareRuns(a, b) || a.runAttempt - b.runAttempt;
}

/** The newest workflow run of a series and its last execution. An older run executed again later
 * does not replace it: that would hide that this environment also took part in the newer run. */
export function newestRun(rows: readonly Execution[]): Execution | null {
  let latest: Execution | undefined;
  for (const row of rows) if (!latest || (compareRuns(row, latest) || compareExecution(row, latest)) > 0) latest = row;
  return latest ? { executedAt: latest.executedAt, runId: latest.runId, runAttempt: latest.runAttempt } : null;
}

function chronological(a: Observation, b: Observation) {
  return compareExecution(a, b) || compareText(a.uploadKey, b.uploadKey);
}

function unique(rows: readonly Observation[]) {
  const seen = new Map<string, Observation>();
  if (!rows.length) return seen.values();
  const first = rows[0]!;
  const legacy = (row: Observation) => row.workflowPath || row.workflow === undefined ? undefined : stableIdentifier(row.workflow);
  const workflow = legacy(first);
  const job = first.job === undefined ? undefined : stableIdentifier(first.job);
  for (const row of rows) {
    if (row.variant !== first.variant || row.repoId !== first.repoId || row.testKey !== first.testKey ||
        row.branch !== first.branch || row.workflowPath !== first.workflowPath || row.workflowCallId !== first.workflowCallId ||
        legacy(row) !== workflow ||
        (row.job === undefined ? undefined : stableIdentifier(row.job)) !== job) {
      throw new ScoringInputError("Mixed scoring series");
    }
    if (!Number.isSafeInteger(row.executedAt) || !Number.isSafeInteger(row.durationMs) || row.durationMs < 0 ||
        !Number.isSafeInteger(row.runAttempt) || row.runAttempt < 1 || !/^[1-9][0-9]{0,19}$/.test(row.runId) ||
        !row.sha.trim() || !row.uploadKey || !row.branch.trim() || !row.executionId ||
        !["passed", "failed", "skipped"].includes(row.outcome)) {
      throw new ScoringInputError("Invalid execution metadata");
    }
    const key = JSON.stringify([row.runId, row.runAttempt, row.uploadKey]);
    const previous = seen.get(key);
    if (previous) {
      const fields = Object.keys({ ...previous, ...row }) as (keyof Observation)[];
      if (fields.some(field => previous[field] !== row[field])) throw new ScoringInputError("Conflicting upload");
    } else seen.set(key, row);
  }
  return seen.values();
}

function exclusion(row: Observation, policy: SourcePolicy): ExclusionReason | undefined {
  if (!row.variant.trim()) return "UNKNOWN_ENVIRONMENT";
  if (row.testOutcome === "cancelled") return "CANCELLED";
  if (row.testOutcome === "infrastructure_error") return "INFRASTRUCTURE_ERROR";
  if (row.testOutcome !== "failure" && row.testOutcome !== "success") return "MISSING_TEST_OUTCOME";
  if (row.contradictoryOutcome) return "CONTRADICTORY_OUTCOME";
  if (row.fileHadSuiteError) return "FILE_SUITE_ERROR";
  if (row.outcome === "skipped") return "SKIPPED";
  if (policy === "verified" && !row.testFileHash?.trim()) return "SOURCE_UNVERIFIED";
}

function summarize(observations: Observation[], excluded: SelectedEvidence["excluded"]): Omit<SelectedEvidence, "latestRun"> {
  const bySha = new Map<string, Cell>();
  for (const row of observations) {
    let cell = bySha.get(row.sha);
    if (!cell) {
      cell = { sha: row.sha, observations: [], failures: 0, passes: 0 };
      bySha.set(row.sha, cell);
    }
    cell.observations.push(row);
    if (row.outcome === "failed") cell.failures++;
    else cell.passes++;
  }

  // Map order reflects first sighting, even if an old commit was rerun last.
  const cells = [...bySha.values()];
  const newest = cells.at(-1);
  let inStreak = true;
  let F = 0, S = 0, m = 0, U = 0;
  for (let i = cells.length - 1; i >= 0; i--) {
    const cell = cells[i]!;
    if (cell.passes) {
      F += cell.failures;
      S += cell.passes;
      inStreak = false;
    } else if (inStreak) m += cell.failures;
    else if (cell.failures === 1) U++;
  }
  return { observations, cells, F, S, U, m, streakSha: m ? newest!.sha : null, excluded };
}

export function selectEvidence(rows: readonly Observation[], { asOf, sourcePolicy = "commit" }: SelectionOptions): SelectedEvidence {
  if (!Number.isSafeInteger(asOf)) throw new ScoringInputError("Invalid scoring time");
  const excluded: SelectedEvidence["excluded"] = {};
  function exclude(reason: ExclusionReason) {
    excluded[reason] = (excluded[reason] ?? 0) + 1;
  }
  const candidates: Observation[] = [];
  const hashes = new Map<string, string>();
  const conflicts = new Set<string>();
  for (const row of unique(rows)) {
    if (row.executedAt < asOf - p.windowDays * 86_400_000 || row.executedAt > asOf + p.futureAllowanceMs) continue;
    const reason = exclusion(row, sourcePolicy);
    if (reason) {
      exclude(reason);
      continue;
    }
    if (row.testFileHash?.trim()) {
      const previous = hashes.get(row.sha);
      if (previous && previous !== row.testFileHash) conflicts.add(row.sha);
      hashes.set(row.sha, row.testFileHash);
    }
    candidates.push(row);
  }
  const consistent = candidates.filter(row => {
    if (!conflicts.has(row.sha)) return true;
    exclude("SOURCE_CONFLICT");
    return false;
  });
  // Which runs the environment took part in is settled before the cut: the cap bounds the
  // statistics, not what the workflow ran.
  const latestRun = newestRun(consistent);
  return { ...summarize(consistent.sort(chronological).slice(-p.windowExecutions), excluded), latestRun };
}
