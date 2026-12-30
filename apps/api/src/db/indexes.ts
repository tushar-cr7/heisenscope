import { MongoServerError } from "mongodb";
import type { Db, Document, IndexDescription } from "mongodb";
import { LIMITS, warningCodeSchema, testStepOutcomeSchema } from "@heisenscope/shared/ingest";
import { causeSchema, MAX_FAILURES, signalSchema, stepSchema } from "@heisenscope/shared/diagnosis";
import { RETENTION_DAYS, STORAGE_LIMIT_BYTES } from "./collections.js";
import { SCORING_PARAMETERS as model } from "@heisenscope/shared/scoring";

const string = (maxLength: number, minLength = 1) => ({ bsonType: "string", minLength, maxLength });
const integer = (maximum: number, minimum = 0) => ({ bsonType: "int", minimum, maximum });
const date = { bsonType: "date" };
const binary = { bsonType: "binData" };
const objectId = { bsonType: "objectId" };
const id = { bsonType: "string", pattern: "^[1-9][0-9]{0,19}$" };
const sha = { bsonType: "string", pattern: "^[a-f0-9]{40}$" };
const object = (properties: Document, optional: string[] = []) => ({
  bsonType: "object",
  required: Object.keys(properties).filter((name) => !optional.includes(name)),
  additionalProperties: false,
  properties,
});
const array = (items: Document, maxItems: number) => ({ bsonType: "array", items, maxItems });

const probability = { bsonType: "double", minimum: 0, maximum: 1 };
const count = integer(model.windowExecutions);
const nullable = (schema: Document) => ({ anyOf: [schema, { bsonType: "null" }] });
const exclusions = [
  "SKIPPED", "MISSING_TEST_OUTCOME", "CANCELLED", "INFRASTRUCTURE_ERROR", "CONTRADICTORY_OUTCOME",
  "FILE_SUITE_ERROR", "UNKNOWN_ENVIRONMENT", "SOURCE_CONFLICT", "SOURCE_UNVERIFIED",
];
const token = { id: string(36), hash: binary, createdAt: date, revokedAt: date };
const tokens = array(object(token, ["revokedAt"]), 1000);
const operator = string(100);
const digest = (length: number) => ({ bsonType: "string", pattern: `^[a-f0-9]{${length}}$` });
/** Decisions about one test. Releasing is always possible, so only a quarantine is refused at the limit. */
export const MAX_DECISIONS = 200;
const workflowFields = {
  workflowPath: { ...string(512), pattern: "^\\.github/workflows/[^/\\\\:@]+\\.ya?ml$" },
  workflowCallId: string(256),
};
const generation = integer(2_147_483_647, 1);
const writer = { machine: string(512), pid: integer(2_147_483_647) };
export const validators = {
  series_state: {
    $jsonSchema: object({ _id: binary, repoId: objectId, epoch: objectId, generation, asOf: date, confirmation: objectId },
      ["confirmation"]),
  },
  scoring_failures: {
    $jsonSchema: object({
      _id: object({ seriesId: binary, kind: { enum: ["score", "refresh"] } }), repoId: objectId,
      status: { enum: ["running", "retrying", "dead"] },
      attempt: object({ token: objectId, unit: string(128), startedAt: date, leaseUntil: date }),
      failures: integer(2_147_483_647), crashes: integer(2_147_483_647), deferrals: integer(2_147_483_647),
      category: string(32), code: string(64), nextAttemptAt: date, firstFailedAt: date, lastFailedAt: date, expiresAt: date,
      incarnation: objectId,
    }, ["attempt", "category", "code", "nextAttemptAt", "firstFailedAt", "lastFailedAt", "incarnation"]),
  },
  scoring_workers: {
    $jsonSchema: object({ _id: string(64), heartbeatAt: date, activeRepoId: nullable(objectId),
      reconciledAt: date, progressAt: date, stalled: { bsonType: "bool" } }, ["reconciledAt", "progressAt", "stalled"]),
  },
  scores: {
    $expr: { $and: [
      { $lte: ["$scoreSensitivity.min", "$score"] }, { $lte: ["$score", "$scoreSensitivity.max"] },
      { $eq: ["$history.complete", { $ne: ["$reason", "HISTORY_TRUNCATED"] }] },
      { $or: ["$history.complete", { $eq: ["$classification", "unknown"] }] },
    ] },
    $or: [{ workflowCallId: { $exists: false } }, { workflowPath: { $exists: true } }],
    $jsonSchema: object({
      _id: binary, repoId: objectId, t: binary, seriesId: binary, epoch: objectId, generation,
      ...workflowFields, branch: string(256), workflow: string(768), job: string(768), variant: string(256, 0),
      modelVersion: { enum: [model.modelVersion] },
      classification: { enum: ["stable", "broken", "flaky", "unknown"] },
      history: object({ complete: { bsonType: "bool" }, scannedReports: integer(2_147_483_647) }),
      reason: { enum: ["HISTORY_TRUNCATED", "REPRODUCED_FAILURE", "SAME_COMMIT_CONTRADICTION", "CURRENTLY_FAILING",
        "CONSISTENTLY_PASSING", "SUSPECTED_FLAKY", "UNRESOLVED_FAILURES", "INSUFFICIENT_EVIDENCE"] },
      score: probability, scoreSensitivity: object({ min: probability, max: probability }), pBroken: probability,
      failureRate: object({ mean: probability, lower: probability, upper: probability,
        basis: { enum: ["none", "passable_code", "failing_code"] } }),
      evidence: object({
        eligible: count, failures: count, passes: count, unresolved: count, streak: count,
        commits: count, contradictoryCommits: count, streakSha: nullable(sha),
        excluded: { bsonType: "object", additionalProperties: false,
          properties: Object.fromEntries(exclusions.map(key => [key, integer(2_147_483_647, 1)])) },
      }),
      sourceEvidence: { enum: ["verified", "commit_only", null] },
      baseline: object({ rerun: { enum: ["flagged", "not_flagged", "unverified", "no_reruns"] },
        anyContradiction: { bsonType: "bool" } }),
      diagnostics: object({ flips: count, expectedFlips: { bsonType: "double", minimum: 0 },
        medianPassMs: nullable({ bsonType: "double", minimum: 0, maximum: LIMITS.durationMs }),
        passSpread: nullable({ bsonType: "double", minimum: 0 }) }),
      latest: nullable(object({ executedAt: { bsonType: ["int", "double"] }, runId: id, runAttempt: integer(1000, 1) })),
      staleAfter: date, windowFrom: nullable(date), windowTo: nullable(date), asOf: date, expiresAt: date,
    }, ["workflowPath", "workflowCallId"]),
  },
  repos: {
    $jsonSchema: object({
      _id: objectId, githubRepoId: id, owner: string(140), name: string(140),
      ownerLower: string(140), nameLower: string(140), visibility: { enum: ["public"] },
      uploadTokens: tokens, readTokens: tokens, manageTokens: array(object({ ...token, operator }, ["revokedAt"]), 1000),
      disclosure: object({ providers: { ...array(string(32), 8), minItems: 1 }, operator, grantedAt: date }),
      retentionDays: { enum: [RETENTION_DAYS] }, createdAt: date,
      storageQuotaBytes: integer(STORAGE_LIMIT_BYTES, 1), scoringPausedAt: date,
      scoringOperation: object({
        id: objectId, kind: { enum: ["purge", "reset"] }, seriesId: binary, startedAt: date, ...writer, endedAt: date, leaseUntil: date, confirmation: objectId,
      }, ["seriesId", ...Object.keys(writer), "endedAt", "leaseUntil", "confirmation"]),
      activeUploads: array(object({ id: objectId, ...writer, startedAt: date }), 1000),
    }, ["readTokens", "manageTokens", "disclosure", "storageQuotaBytes", "scoringPausedAt", "scoringOperation", "activeUploads"]),
  },
  runs: {
    $or: [{ workflowCallId: { $exists: false } }, { workflowPath: { $exists: true } }],
    $jsonSchema: object({
      _id: objectId, repoId: objectId, runId: id, runAttempt: integer(1000, 1),
      uploadKey: { bsonType: "string", pattern: "^[A-Za-z0-9._/-]{1,200}$" }, payloadHash: binary, seriesId: binary,
      schemaVersion: { enum: [1] }, identityVersion: { enum: [1] },
      ...workflowFields, sha, branch: string(256), event: string(256), workflow: string(256), job: string(256),
      variant: string(256, 0), framework: { enum: ["jest", "vitest"] },
      testOutcome: { enum: [...testStepOutcomeSchema.options] },
      executedAt: date, receivedAt: date, durationMs: integer(LIMITS.durationMs),
      evidence: { enum: ["complete", "partial"] },
      totals: object({
        tests: integer(LIMITS.testCases), passed: integer(LIMITS.testCases),
        failed: integer(LIMITS.testCases), skipped: integer(LIMITS.testCases),
      }),
      suiteErrors: array(object({
        scope: { enum: ["file", "hook"] }, file: string(LIMITS.identityChars),
        name: string(LIMITS.identityChars), message: string(LIMITS.failureChars, 0),
      }, ["name"]), LIMITS.testCases),
      warnings: array(object({
        code: { enum: [...warningCodeSchema.options] }, count: integer(LIMITS.xmlElements, 1),
      }), warningCodeSchema.options.length),
      fileHashes: array(object({ p: string(LIMITS.identityChars), h: sha }), 5000),
      results: array(object({
        t: binary, o: { enum: [0, 1, 2] }, d: integer(LIMITS.durationMs), m: string(LIMITS.failureChars),
      }, ["m"]), LIMITS.testCases),
      scoringPendingAt: date, scoringRevision: objectId, expiresAt: date,
    }, ["workflowPath", "workflowCallId", "seriesId", "fileHashes", "scoringPendingAt", "scoringRevision", "testOutcome"]),
    $expr: { $cond: [
      { $isArray: "$results" },
      { $and: [
        { $eq: ["$totals.tests", { $size: "$results" }] },
        { $eq: [{ $size: "$results" }, { $size: { $setUnion: ["$results.t", []] } }] },
        ...(["passed", "failed", "skipped"] as const).map((name, outcome) => ({
          $eq: ["$totals." + name, { $size: { $filter: { input: "$results", cond: { $eq: ["$$this.o", outcome] } } } }],
        })),
      ] },
      false,
    ] },
  },
  tests: {
    $jsonSchema: object({
      _id: binary, repoId: objectId, file: string(LIMITS.displayChars),
      suite: string(LIMITS.displayChars, 0), name: string(LIMITS.displayChars),
      firstSeenAt: date, lastSeenAt: date, expiresAt: date, incarnation: objectId,
    }, ["incarnation"]),
  },
  quarantines: {
    $expr: { $and: [
      { $eq: ["$revision", { $size: "$events" }] },
      { $eq: [{ $eq: ["$state", "quarantined"] }, { $eq: [{ $last: "$events.action" }, "quarantine"] }] },
    ] },
    $jsonSchema: object({
      _id: digest(32), repoId: objectId, t: binary, branch: string(256), scopeId: digest(16),
      scope: object({ ...workflowFields, workflow: string(768), job: string(768) }, ["workflowPath", "workflowCallId"]),
      identity: nullable(object({ file: string(LIMITS.displayChars), suite: string(LIMITS.displayChars, 0), name: string(LIMITS.displayChars) })),
      state: { enum: ["quarantined", "released"] }, revision: integer(MAX_DECISIONS),
      events: array(object({
        action: { enum: ["quarantine", "release"] }, at: date, operator, tokenId: string(36), reason: string(500, 10),
        evidence: object({
          revision: digest(32), asOf: date, score: { bsonType: ["int", "double"], minimum: 0, maximum: 1 }, modelVersion: integer(1000),
          environments: array(object({ variant: string(256, 0), eligible: count, passes: count, failures: count, contradictoryCommits: count, runId: nullable(id) }), 1000),
        }),
      }, ["evidence"]), MAX_DECISIONS),
    }),
  },
  diagnoses: {
    $jsonSchema: object({
      _id: digest(32), repoId: objectId, inputRevision: digest(32), provider: string(32), model: string(200), promptVersion: integer(1000, 1),
      valid: { bsonType: "bool" },
      hypothesis: object({
        cause: { enum: [...causeSchema.options] }, confidence: { enum: ["low", "medium", "high"] },
        evidence: array(string(2), MAX_FAILURES + signalSchema.options.length), explanation: string(600), steps: array({ enum: [...stepSchema.options] }, 4),
      }),
      latencyMs: integer(600_000), operator, tokenId: string(36), analysedAt: date, expiresAt: date, incarnation: objectId,
    }),
  },
  diagnosis_usage: { $jsonSchema: object({ _id: string(64), calls: integer(1_000_000), expiresAt: date }) },
} satisfies Record<string, Document>;

export const indexes: Record<keyof typeof validators, IndexDescription[]> = {
  series_state: [{ key: { repoId: 1 }, name: "repo_state" }],
  scoring_failures: [
    { key: { repoId: 1 }, name: "repo_failures" },
    { key: { expiresAt: 1 }, expireAfterSeconds: 0, name: "ttl_failures" },
  ],
  scoring_workers: [{ key: { heartbeatAt: 1 }, expireAfterSeconds: 86_400, name: "ttl_workers" }],
  scores: [
    { key: { repoId: 1, score: -1 }, name: "repo_score" },
    { key: { repoId: 1, branch: 1, t: 1 }, name: "branch_test" },
    { key: { expiresAt: 1 }, expireAfterSeconds: 0, name: "ttl_scores" },
    { key: { staleAfter: 1 }, name: "stale_scores" },
    { key: { repoId: 1, seriesId: 1, epoch: 1, staleAfter: 1 }, name: "series_epoch" },
  ],
  repos: [
    { key: { githubRepoId: 1 }, unique: true, name: "uniq_github_repo" },
    { key: { ownerLower: 1, nameLower: 1 }, unique: true, name: "uniq_owner_name" },
    { key: { "uploadTokens.hash": 1 }, unique: true, name: "uniq_token_hash",
      partialFilterExpression: { "uploadTokens.hash": { $exists: true } } },
    { key: { "readTokens.hash": 1 }, unique: true, name: "uniq_read_token_hash",
      partialFilterExpression: { "readTokens.hash": { $exists: true } } },
    { key: { "manageTokens.hash": 1 }, unique: true, name: "uniq_manage_token_hash",
      partialFilterExpression: { "manageTokens.hash": { $exists: true } } },
  ],
  runs: [
    { key: { repoId: 1, runId: 1, runAttempt: 1, uploadKey: 1 }, unique: true, name: "uniq_upload" },
    { key: { repoId: 1, executedAt: -1 }, name: "repo_recent" },
    // Lists the branches and their newest upload without reading any report.
    { key: { repoId: 1, branch: 1, receivedAt: -1 }, name: "branch_uploads" },
    { key: { repoId: 1, seriesId: 1, "results.t": 1, executedAt: -1, _id: -1 }, name: "test_history" },
    { key: { repoId: 1, seriesId: 1, executedAt: -1 }, name: "series_recent" },
    // The execution time lets the index alone pass over future-dated reports.
    { key: { repoId: 1, seriesId: 1, scoringPendingAt: 1, _id: 1, executedAt: 1 }, name: "series_requests",
      partialFilterExpression: { scoringPendingAt: { $exists: true } } },
    { key: { scoringPendingAt: 1 }, name: "scoring_pending", partialFilterExpression: { scoringPendingAt: { $exists: true } } },
    { key: { expiresAt: 1 }, expireAfterSeconds: 0, name: "ttl_runs" },
  ],
  tests: [
    { key: { repoId: 1, lastSeenAt: -1 }, name: "repo_tests" },
    { key: { expiresAt: 1 }, expireAfterSeconds: 0, name: "ttl_tests" },
  ],
  quarantines: [{ key: { repoId: 1, state: 1, branch: 1 }, name: "repo_quarantines" }],
  diagnoses: [
    { key: { repoId: 1 }, name: "repo_diagnoses" },
    { key: { expiresAt: 1 }, expireAfterSeconds: 0, name: "ttl_diagnoses" },
  ],
  diagnosis_usage: [{ key: { expiresAt: 1 }, expireAfterSeconds: 0, name: "ttl_usage" }],
};

/** An index exists under a name this release needs, but with another definition. Only a migration
 * can repair that, so repeating the initialization is pointless. */
export function isSchemaConflict(error: unknown): boolean {
  return error instanceof MongoServerError && (error.code === 85 || error.code === 86);
}

/** Create what is missing and update validators. Changes no document and drops no index. */
export async function ensureSchema(db: Db, maxTimeMS = 10_000): Promise<void> {
  for (const name of ["repos", "runs", "tests", "scores", "series_state", "scoring_failures", "scoring_workers", "quarantines", "diagnoses", "diagnosis_usage"] as const) {
    const options = { validator: validators[name], validationAction: "error" as const, validationLevel: "strict" as const };
    try {
      await db.createCollection(name, { ...options, maxTimeMS: 10_000, writeConcern: { w: "majority", wtimeoutMS: 10_000 } });
    } catch (error) {
      if (!(error instanceof MongoServerError && error.code === 48)) throw error;
      // Existing collections must use the same validators. This updates metadata only.
      await db.command({ collMod: name, ...options, maxTimeMS: 10_000, writeConcern: { w: "majority", wtimeout: 10_000 } });
    }
    await db.collection(name).createIndexes(indexes[name], { maxTimeMS });
  }
}

export function createIndexInitializer(db: Db): () => Promise<void> {
  let pending: Promise<void> | undefined;
  return () => {
    pending ??= ensureSchema(db).catch((error: unknown) => {
      pending = undefined;
      throw error;
    });
    return pending;
  };
}
