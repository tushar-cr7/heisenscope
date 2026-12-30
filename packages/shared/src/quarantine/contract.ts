import { z } from "zod";
import { branchSchema, githubIdSchema } from "../ingest/contract.js";

/** A person's decision that a flaky test should not hold up the build. It belongs to one test in one
 * workflow and job on one branch, and it changes neither the score nor any stored evidence. */

const scope = z.string().regex(/^[a-f0-9]{16}$/);
const time = z.iso.datetime();
const count = z.number().int().nonnegative();
/** Names the evidence behind one current flaky label. Any newer report, changed score or change of environment gives another one. */
export const evidenceRevisionSchema = z.string().regex(/^[a-f0-9]{32}$/);
export const operatorNameSchema = z.string().min(1).max(100).refine(value => value.trim() === value && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value), "Invalid name");
const reasonSchema = z.string().trim().min(10).max(500).refine(value => !/[\p{Cc}\p{Cs}]/u.test(value), "Invalid text");

/** `revision` is the number of decisions the operator has seen. A decision made meanwhile refuses this one. */
export const quarantineRequestSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("quarantine"), branch: branchSchema, scope, reason: reasonSchema, evidenceRevision: evidenceRevisionSchema, revision: count }),
  z.strictObject({ action: z.literal("release"), branch: branchSchema, scope, reason: reasonSchema, revision: count.min(1) }),
]);
export type QuarantineRequest = z.infer<typeof quarantineRequestSchema>;
export const quarantineQuerySchema = z.strictObject({ branch: branchSchema, scope });
export const quarantinesQuerySchema = z.strictObject({ branch: branchSchema });

export const quarantineEventSchema = z.object({
  /** Position in the history, from 1. */
  revision: count.min(1),
  action: z.enum(["quarantine", "release"]),
  at: time,
  operator: z.string(),
  /** Which management token was used. An identifier, not the token. */
  credential: z.string(),
  reason: z.string(),
  /** What the model said at that moment. Only for a quarantine: a release needs no evidence. */
  evidence: z.object({
    revision: evidenceRevisionSchema, asOf: time, score: z.number().min(0).max(1), modelVersion: count,
    environments: z.array(z.object({ variant: z.string(), eligible: count, passes: count, failures: count, contradictoryCommits: count, runId: z.string().nullable() })),
  }).nullable(),
});

/** Whether a build may pass although the test failed. Decided again at every read. Everything but a
 * current flaky label withholds it, so in doubt a failure counts as usual. */
export const effectSchema = z.enum(["suppressing", "pending", "incomplete", "historical", "unavailable", "broken", "stable", "unknown"]);

export const quarantineResponseSchema = z.object({
  repositoryId: githubIdSchema, branch: z.string(), testId: z.string().regex(/^[a-f0-9]{32}$/), scopeId: scope, asOf: time,
  quarantined: z.boolean(),
  effect: effectSchema.nullable(),
  revision: count,
  /** Newest first. */
  history: z.array(quarantineEventSchema),
}).refine(value => value.revision === value.history.length && value.quarantined === (value.effect !== null) &&
  value.quarantined === (value.history[0]?.action === "quarantine"), "The state must follow from the history");

export const quarantinesResponseSchema = z.object({
  repositoryId: githubIdSchema, branch: z.string(), asOf: time,
  items: z.array(z.object({
    testId: z.string().regex(/^[a-f0-9]{32}$/), scopeId: scope,
    identity: z.object({ file: z.string(), suite: z.string(), name: z.string() }).nullable(),
    scope: z.object({ workflow: z.string(), workflowPath: z.string().optional(), workflowCallId: z.string().optional(), job: z.string() }),
    effect: effectSchema, since: time, operator: z.string(), reason: z.string(),
  })),
});

/** Whom a management token belongs to. */
export const operatorResponseSchema = z.object({ repositoryId: githubIdSchema, operator: z.string() });

export const manageErrorCodeSchema = z.enum([
  "INVALID_REQUEST", "UNAUTHORIZED", "NOT_FOUND", "NOT_ELIGIBLE", "EVIDENCE_CHANGED", "QUARANTINE_CHANGED", "QUARANTINE_LIMIT",
  "PAYLOAD_TOO_LARGE", "UNSUPPORTED_MEDIA_TYPE", "RATE_LIMITED", "INTERNAL_ERROR", "UNAVAILABLE",
]);
export const manageErrorSchema = z.object({ error: z.string(), code: manageErrorCodeSchema });

export type ManageErrorCode = z.infer<typeof manageErrorCodeSchema>;
export type QuarantineEffect = z.infer<typeof effectSchema>;
export type QuarantineEvent = z.infer<typeof quarantineEventSchema>;
export type QuarantineResponse = z.infer<typeof quarantineResponseSchema>;
export type QuarantinesResponse = z.infer<typeof quarantinesResponseSchema>;
export type OperatorResponse = z.infer<typeof operatorResponseSchema>;
