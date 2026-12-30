import {
  branchesResponseSchema, historyResponseSchema, testResponseSchema, testsResponseSchema,
  type BranchesResponse, type HistoryResponse, type TestExecution, type EnvironmentDetail, type Standing, type StandingDetail, type TestResponse, type TestsResponse,
} from "@heisenscope/shared/dashboard";

/** Valid answers of the read API, checked against the contract. */
export const ASOF = "2026-12-26T12:00:00.000Z";
export const testId = (n: number) => n.toString(16).padStart(32, "0");
export const scopeId = (n: number) => n.toString(16).padStart(16, "0");

export function environment(more: Partial<EnvironmentDetail> = {}): EnvironmentDetail {
  return {
    id: "e1", variant: "linux", inNewestRun: true, deciding: true, classification: "flaky", reason: "SAME_COMMIT_CONTRADICTION", score: 0.97,
    evidence: { eligible: 10, failures: 3, passes: 7, unresolved: 0, streak: 0, commits: 2, contradictoryCommits: 1, streakSha: null, excluded: {} },
    latest: { executedAt: "2026-12-26T10:00:00.000Z", runId: "100", runAttempt: 1 }, evidenceTo: "2026-12-26T10:00:00.000Z", scoredAt: "2026-12-26T10:01:00.000Z",
    modelVersion: 1, evidenceFrom: "2026-12-20T10:00:00.000Z", failureRate: { mean: 0.333, lower: 0.109, upper: 0.61, basis: "passable_code" },
    scoreSensitivity: { min: 0.97, max: 0.97 }, pBroken: 0.05, baseline: { rerun: "unverified", anyContradiction: true }, sourceEvidence: "commit_only",
    diagnostics: { flips: 2, expectedFlips: 2.1, medianPassMs: 40, passSpread: null }, history: { complete: true, scannedReports: 10 }, ...more,
  };
}

const scope = { workflow: "CI", workflowPath: ".github/workflows/ci.yml", job: "unit" };
export function detail(more: Partial<StandingDetail> = {}): StandingDetail {
  return {
    scopeId: scopeId(1), scope, status: "current", classification: "flaky", reason: "SAME_COMMIT_CONTRADICTION", score: 0.97, quarantineEligible: true,
    previous: null, historicalFlaky: false, pendingUploads: 0, pendingSince: null, environments: [environment()], evidenceRevision: more.quarantineEligible === false ? null : "e".repeat(32), ...more,
  };
}
export const withheld = { classification: "unknown", score: null, quarantineEligible: false, reason: null } as const;
/** The same evidence after a newer report has arrived. */
export function pendingDetail(more: Partial<StandingDetail> = {}): StandingDetail {
  return detail({
    ...withheld, status: "pending", pendingUploads: 1, pendingSince: ASOF, environments: [environment({ deciding: false })],
    previous: { classification: "flaky", reason: "SAME_COMMIT_CONTRADICTION", score: 0.97, asOf: "2026-12-26T10:00:00.000Z" }, ...more,
  });
}
export function standing(n: number, name: string, more: Partial<StandingDetail> = {}): Standing {
  const rest: Partial<StandingDetail> & Omit<StandingDetail, "evidenceRevision"> = detail(more);
  delete rest.evidenceRevision;
  return { testId: testId(n), identity: { file: `src/${name}.test.ts`, suite: "", name }, ...rest };
}

export function tests(repositoryId: string, items: Standing[], more: Partial<TestsResponse> = {}, summary: Partial<TestsResponse["summary"]> = {}): TestsResponse {
  const counts = { total: items.length, current: 0, pending: 0, incomplete: 0, historical: 0, unavailable: 0 };
  const classifications = { broken: 0, flaky: 0, stable: 0, unknown: 0 };
  for (const item of items) {
    counts[item.status]++;
    if (item.status === "current") classifications[item.classification]++;
  }
  return testsResponseSchema.parse({
    repositoryId, branch: "main", items, next: null, ...more,
    summary: { asOf: ASOF, lastUploadAt: "2026-12-26T11:50:00.000Z", modelVersion: 1, pendingUploads: counts.pending ? 1 : 0, counts, classifications, quarantineEligible: items.filter(item => item.quarantineEligible).length, ...summary },
  });
}
/** `standings` in rank order. `scope` is the one the request named, if any. */
export function test(repositoryId: string, n: number, name: string, standings: StandingDetail[], more: Partial<TestResponse> = {}, scope?: string | null): TestResponse {
  return testResponseSchema.parse({
    repositoryId, branch: "main", asOf: ASOF, pendingUploads: standings.some(item => item.status === "pending") ? 1 : 0,
    testId: testId(n), identity: { file: `src/${name}.test.ts`, suite: "", name },
    standing: (scope ? standings.find(item => item.scopeId === scope) : standings[0]) ?? null,
    scopes: standings.map(({ scopeId, scope, status, classification, reason }) => ({ scopeId, scope, status, classification, reason })),
    scopeCount: standings.length, next: null, ...more,
  });
}
export function branches(repositoryId: string, names: string[]): BranchesResponse {
  return branchesResponseSchema.parse({ repositoryId, truncated: false, branches: names.map(name => ({ name, lastUploadAt: "2026-12-26T11:50:00.000Z" })) });
}

/** One execution per letter pair: "p" passed, "f" failed, "s" skipped. `commit` names its SHA. */
export function execution(commit: string, outcome: "p" | "f" | "s", run: number, more: Partial<TestExecution> = {}): TestExecution {
  return {
    executedAt: new Date(Date.parse(ASOF) - (1_000 - run) * 60_000).toISOString(), sha: commit.repeat(40), runId: String(run), runAttempt: 1,
    outcome: ({ p: "passed", f: "failed", s: "skipped" } as const)[outcome], durationMs: 40, excluded: outcome === "s" ? "SKIPPED" : null, ...more,
  };
}
export function history(executions: TestExecution[], more: Partial<HistoryResponse> = {}): HistoryResponse {
  return historyResponseSchema.parse({
    repositoryId: "1", branch: "main", testId: testId(1), scopeId: scopeId(1), environmentId: "e1", variant: "linux", asOf: ASOF,
    executions, truncated: false, pendingUploads: 0, ...more,
  });
}

export const token = (letter: string) => "hsr_" + letter.repeat(43);
