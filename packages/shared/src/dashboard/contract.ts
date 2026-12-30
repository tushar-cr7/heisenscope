import { z } from "zod";
import type { Classification, ExclusionReason, ScoreReason } from "../scoring/index.js";
import { branchSchema, githubIdSchema } from "../ingest/contract.js";
import { evidenceRevisionSchema } from "../quarantine/contract.js";

/** What the read API returns and the dashboard accepts. Times are ISO strings in UTC. */

export const statusSchema = z.enum(["current", "pending", "incomplete", "historical", "unavailable"]);
export const classificationSchema = z.enum(["broken", "flaky", "stable", "unknown"]) satisfies z.ZodType<Classification>;
const reasonSchema = z.enum([
  "STALE_EVIDENCE", "HISTORY_TRUNCATED", "RUN_ORDER_CONFLICT", "REPRODUCED_FAILURE", "SAME_COMMIT_CONTRADICTION",
  "CONSISTENTLY_PASSING", "CURRENTLY_FAILING", "SUSPECTED_FLAKY", "UNRESOLVED_FAILURES", "INSUFFICIENT_EVIDENCE",
]) satisfies z.ZodType<ScoreReason>;
const exclusionSchema = z.enum([
  "SKIPPED", "MISSING_TEST_OUTCOME", "CANCELLED", "INFRASTRUCTURE_ERROR", "CONTRADICTORY_OUTCOME",
  "FILE_SUITE_ERROR", "UNKNOWN_ENVIRONMENT", "SOURCE_CONFLICT", "SOURCE_UNVERIFIED",
]) satisfies z.ZodType<ExclusionReason>;

const time = z.iso.datetime();
const count = z.number().int().nonnegative();
const probability = z.number().min(0).max(1);
export const testIdSchema = z.string().regex(/^[a-f0-9]{32}$/);
export const scopeIdSchema = z.string().regex(/^[a-f0-9]{16}$/);

export const MAX_PAGE_SIZE = 100;
/** Workflows and jobs of one test returned at a time. */
export const SCOPE_PAGE_SIZE = 50;
/** Far above any cursor the API issues. */
const cursorSchema = z.string().min(1).max(2048);
export const testsQuerySchema = z.strictObject({
  branch: branchSchema,
  status: statusSchema.optional(),
  classification: classificationSchema.optional(),
  limit: z.string().regex(/^[1-9][0-9]{0,2}$/).transform(Number).pipe(z.number().max(MAX_PAGE_SIZE)).default(50),
  after: cursorSchema.optional(),
});
export const testQuerySchema = z.strictObject({ branch: branchSchema, scope: scopeIdSchema.optional(), after: cursorSchema.optional() });
/** `environment` is the ID of one environment of the test's standing in this workflow and job. */
export const historyQuerySchema = z.strictObject({ branch: branchSchema, scope: scopeIdSchema, environment: z.string().regex(/^[a-f0-9]{32}$/) });
/** The other routes take no parameters. */
export const emptyQuerySchema = z.strictObject({});

const repositorySchema = z.object({ repositoryId: githubIdSchema, owner: z.string(), name: z.string() });
/** The repositories this credential can read. Today that is always exactly one. */
export const repositoriesResponseSchema = z.object({ repositories: z.array(repositorySchema) });

export const branchesResponseSchema = z.object({
  repositoryId: githubIdSchema,
  /** Most recent upload first. */
  branches: z.array(z.object({ name: z.string(), lastUploadAt: time })),
  /** Older branches were left out. */
  truncated: z.boolean(),
});

const identitySchema = z.object({ file: z.string(), suite: z.string(), name: z.string() });
const scopeSchema = z.object({
  workflow: z.string(), workflowPath: z.string().optional(), workflowCallId: z.string().optional(), job: z.string(),
});

/** One environment of a test. Its label describes this series alone and decides nothing. */
const environmentSchema = z.object({
  id: z.string(),
  variant: z.string(),
  /** Took part in the newest workflow run, and its evidence is fresh. */
  inNewestRun: z.boolean(),
  /** Its label is the test's label. Never true unless the standing is current. */
  deciding: z.boolean(),
  classification: classificationSchema, reason: reasonSchema, score: probability,
  evidence: z.object({
    eligible: count, failures: count, passes: count, unresolved: count, streak: count, commits: count, contradictoryCommits: count,
    streakSha: z.string().nullable(), excluded: z.partialRecord(exclusionSchema, count),
  }),
  latest: z.object({ executedAt: time, runId: z.string(), runAttempt: z.number().int() }).nullable(),
  /** The newest execution used. */
  evidenceTo: time.nullable(),
  scoredAt: time,
});

const environmentDetailSchema = environmentSchema.extend({
  modelVersion: z.number().int(),
  evidenceFrom: time.nullable(),
  /** Conditional on the test being intermittent. With basis "none" these numbers are only the prior. */
  failureRate: z.object({ mean: probability, lower: probability, upper: probability, basis: z.enum(["none", "passable_code", "failing_code"]) }),
  scoreSensitivity: z.object({ min: probability, max: probability }),
  pBroken: probability,
  baseline: z.object({ rerun: z.enum(["flagged", "unverified", "not_flagged", "no_reruns"]), anyContradiction: z.boolean() }),
  sourceEvidence: z.enum(["verified", "commit_only"]).nullable(),
  diagnostics: z.object({ flips: count, expectedFlips: z.number(), medianPassMs: z.number().nullable(), passSpread: z.number().nullable() }),
  history: z.object({ complete: z.boolean(), scannedReports: count }),
});

interface Decision { status: string; classification: string; score: number | null; quarantineEligible: boolean; environments: { deciding: boolean }[] }
/** Only a current standing carries a decision. A response that says otherwise is rejected as a
 * whole, so that a mistake on either side cannot put an obsolete label on the screen. */
function withholdsAuthority(standing: Decision) {
  if (standing.status === "current") return !standing.quarantineEligible || standing.classification === "flaky";
  return standing.classification === "unknown" && standing.score === null && !standing.quarantineEligible &&
    standing.environments.every(environment => !environment.deciding);
}

/** One test in one comparison scope: a workflow and job on this branch. The same test can have several. */
const standingFields = {
  /** Null if the test has no valid score on this branch. */
  scopeId: scopeIdSchema.nullable(),
  scope: scopeSchema.nullable(),
  status: statusSchema,
  classification: classificationSchema,
  reason: reasonSchema.nullable(),
  /** The highest score among the current environments. Null unless the status is current. */
  score: probability.nullable(),
  quarantineEligible: z.boolean(),
  /** What the evidence said when it was new. History, never a decision. */
  previous: z.object({ classification: classificationSchema, reason: reasonSchema, score: probability.nullable(), asOf: time }).nullable(),
  historicalFlaky: z.boolean(),
  pendingUploads: count,
  pendingSince: time.nullable(),
};
const authority = "Only a current standing may carry a decision";
const standingSchema = z.object({
  testId: testIdSchema, identity: identitySchema.nullable(), ...standingFields, environments: z.array(environmentSchema),
}).refine(withholdsAuthority, authority);
const standingDetailSchema = z.object({
  ...standingFields, environments: z.array(environmentDetailSchema),
  /** Names the evidence shown here, for an operator who decides on it. Null unless it can support a quarantine. */
  evidenceRevision: evidenceRevisionSchema.nullable(),
}).refine(withholdsAuthority, authority).refine(standing => standing.quarantineEligible === (standing.evidenceRevision !== null), "Only eligible evidence has a revision");

export const summarySchema = z.object({
  /** When the database was read. Every decision in the response holds for this moment only. */
  asOf: time,
  /** Newest stored report of this branch, read right after the standings. Null if there is none. */
  lastUploadAt: time.nullable(),
  modelVersion: z.number().int(),
  /** Accepted uploads on this branch that still wait to be scored. */
  pendingUploads: count,
  /** Standings of the whole branch, whatever the filter and the page. Not unique tests. */
  counts: z.object({ total: count, current: count, pending: count, incomplete: count, historical: count, unavailable: count }),
  /** Labels of the current standings. */
  classifications: z.object({ broken: count, flaky: count, stable: count, unknown: count }),
  quarantineEligible: count,
});

export const testsResponseSchema = z.object({
  repositoryId: githubIdSchema, branch: z.string(), summary: summarySchema, items: z.array(standingSchema), next: z.string().nullable(),
});

/** One workflow and job in the list of those that run a test. */
const scopeEntrySchema = z.object({
  scopeId: scopeIdSchema.nullable(), scope: scopeSchema.nullable(), status: statusSchema, classification: classificationSchema, reason: reasonSchema.nullable(),
}).refine(entry => entry.status === "current" || entry.classification === "unknown", authority);

export const testResponseSchema = z.object({
  repositoryId: githubIdSchema, branch: z.string(), asOf: time, pendingUploads: count,
  testId: testIdSchema, identity: identitySchema.nullable(),
  /** The requested workflow and job, or the first in rank order if none was requested.
   * Null if the requested one has no stored result: nothing is put in its place. */
  standing: standingDetailSchema.nullable(),
  /** One page of every workflow and job, in rank order. */
  scopes: z.array(scopeEntrySchema).max(SCOPE_PAGE_SIZE),
  scopeCount: count,
  next: z.string().nullable(),
});

/** Stored executions shown at a time: as many as a score can rest on. */
export const HISTORY_LIMIT = 100;

/** One stored execution of the test. No failure text: a timeline needs outcomes only. */
const executionSchema = z.object({
  executedAt: time, sha: z.string(), runId: z.string(), runAttempt: z.number().int(), outcome: z.enum(["passed", "failed", "skipped"]), durationMs: count,
  /** Why the score leaves it out. Null for one the score counts. */
  excluded: exclusionSchema.nullable(),
});

export const historyResponseSchema = z.object({
  repositoryId: githubIdSchema, branch: z.string(), testId: testIdSchema, scopeId: scopeIdSchema, environmentId: z.string(), variant: z.string(), asOf: time,
  /** Oldest first. */
  executions: z.array(executionSchema).max(HISTORY_LIMIT),
  /** Older stored executions were left out. */
  truncated: z.boolean(),
  /** Accepted reports of this workflow and job that are not scored yet. Their executions are included here. */
  pendingUploads: count,
});

export const readErrorCodeSchema = z.enum([
  "INVALID_REQUEST", "INVALID_CURSOR", "UNAUTHORIZED", "NOT_FOUND", "RATE_LIMITED", "INTERNAL_ERROR", "UNAVAILABLE",
]);
export const readErrorSchema = z.object({ error: z.string(), code: readErrorCodeSchema });

export type ScoreStatus = z.infer<typeof statusSchema>;
export type Repository = z.infer<typeof repositorySchema>;
export type RepositoriesResponse = z.infer<typeof repositoriesResponseSchema>;
export type BranchesResponse = z.infer<typeof branchesResponseSchema>;
export type Identity = z.infer<typeof identitySchema>;
export type Environment = z.infer<typeof environmentSchema>;
export type EnvironmentDetail = z.infer<typeof environmentDetailSchema>;
export type Standing = z.infer<typeof standingSchema>;
export type StandingDetail = z.infer<typeof standingDetailSchema>;
export type ScopeEntry = z.infer<typeof scopeEntrySchema>;
export type Summary = z.infer<typeof summarySchema>;
export type TestsResponse = z.infer<typeof testsResponseSchema>;
export type TestResponse = z.infer<typeof testResponseSchema>;
export type HistoryResponse = z.infer<typeof historyResponseSchema>;
export type TestExecution = z.infer<typeof executionSchema>;
export type ReadErrorCode = z.infer<typeof readErrorCodeSchema>;
