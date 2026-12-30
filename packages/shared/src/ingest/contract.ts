import { z } from "zod";
import { MAX_IDENTITY_CHARS, resolveRepositoryPath } from "./path.js";

export const LIMITS = {
  bodyBytes: 5_000_000,
  testCases: 10_000,
  xmlDepth: 16,
  xmlElements: 100_000,
  xmlAttributeChars: 65_536,
  identityChars: MAX_IDENTITY_CHARS,
  rawFailureBytes: 16_384,
  failureChars: 2_048,
  failureCharsPerRun: 262_144,
  displayChars: 512,
  durationMs: 86_400_000,
  details: 20,
} as const;

const safeText = (max: number, min = 1) => z.string().min(min).max(max)
  .refine((value) => !/[\p{Cc}\p{Cs}]/u.test(value) && (min === 0 || value.trim().length > 0), "Invalid text");
export const githubIdSchema = z.string().regex(/^[1-9][0-9]{0,19}$/);
export const repositorySchema = z.string().max(140).regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/)
  .refine((value) => !/\/\.{1,2}$/.test(value), "Invalid repository");
export const repositoryIdentitySchema = z.strictObject({
  repository: repositorySchema,
  repositoryId: githubIdSchema,
});
export const runAttemptSchema = z.number().int().min(1).max(1000);
export const uploadKeySchema = z.string().regex(/^[A-Za-z0-9._/-]{1,200}$/);
const uploadKeyPart = z.string().max(200).regex(/^[A-Za-z0-9_.-]+$/);
const executionIndex = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const uploadKeyComponentsSchema = z.strictObject({
  job: uploadKeyPart,
  jobIndex: executionIndex,
  step: uploadKeyPart,
  executionIndex: executionIndex.optional(),
});
export const commitShaSchema = z.string().regex(/^[a-f0-9]{40}$/);
export const branchSchema = safeText(256);
export const executionEnvironmentSchema = safeText(256, 0);
export const frameworkSchema = z.enum(["jest", "vitest"]);
export const testStepOutcomeSchema = z.enum(["success", "failure", "cancelled", "infrastructure_error"]);
export const pathPrefixSchema = z.string().max(LIMITS.identityChars)
  .refine((value) => resolveRepositoryPath(value, "", true) !== undefined, "Invalid repository-relative directory");
const filePathSchema = z.string().max(LIMITS.identityChars)
  .refine((value) => resolveRepositoryPath(value) !== undefined, "Invalid repository-relative file");
const xmlSchema = z.string().max(LIMITS.bodyBytes)
  .refine((value) => Buffer.byteLength(value, "utf8") <= LIMITS.bodyBytes, "XML exceeds byte limit");

const fileHashesSchema = z.array(z.strictObject({ path: filePathSchema, blobSha: commitShaSchema })).max(5000)
  .refine((entries) => {
    const hashes = new Map<string, string>();
    for (const entry of entries) {
      const path = resolveRepositoryPath(entry.path);
      if (path === undefined || (hashes.has(path) && hashes.get(path) !== entry.blobSha)) return false;
      hashes.set(path, entry.blobSha);
    }
    return true;
  }, "Conflicting normalized file hashes");

// Reject ambiguous spellings rather than folding distinct Git paths into the same identity.
export const workflowPathSchema = safeText(512).regex(/^\.github\/workflows\/[^/\\:@]+\.ya?ml$/)
  .refine(path => resolveRepositoryPath(path) === path, "Expected a canonical workflow path");

const stableMetadataSchema = z.strictObject({
  ...repositoryIdentitySchema.shape,
  runId: githubIdSchema,
  runAttempt: runAttemptSchema,
  uploadKey: uploadKeySchema,
  sha: commitShaSchema,
  branch: branchSchema,
  event: safeText(256),
  workflow: safeText(256),
  workflowPath: workflowPathSchema.optional(),
  workflowCallId: safeText(256).refine(value => value.trim() === value).optional(),
  job: safeText(256),
  variant: executionEnvironmentSchema,
  executedAt: z.iso.datetime(),
  durationMs: z.number().int().min(0).max(LIMITS.durationMs),
  testOutcome: testStepOutcomeSchema,
  pathPrefix: pathPrefixSchema.optional(),
  fileHashes: fileHashesSchema.optional(),
}).refine(m => m.workflowCallId === undefined || m.workflowPath !== undefined, { path: ["workflowCallId"] });

export function isExecutionTimeAccepted(executedAt: string, now = Date.now()): boolean {
  return Date.parse(executedAt) <= now + 600_000;
}
export const gitHubRunMetadataSchema = stableMetadataSchema.refine(
  (value) => isExecutionTimeAccepted(value.executedAt),
  { path: ["executedAt"], message: "Timestamp is too far in the future" },
);

export const junitReportEnvelopeSchema = z.strictObject({
  format: z.literal("junit"),
  framework: frameworkSchema,
  xml: xmlSchema,
});

const stableIngestRequestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  metadata: stableMetadataSchema,
  report: junitReportEnvelopeSchema,
});
export const ingestRequestSchema = stableIngestRequestSchema.refine(
  (value) => isExecutionTimeAccepted(value.metadata.executedAt),
  { path: ["metadata", "executedAt"], message: "Timestamp is too far in the future" },
);

/** Paths in fileHashes are relative to the repository root, independent of pathPrefix. */
export function normalizeFileHashes(entries: NonNullable<GitHubRunMetadata["fileHashes"]>) {
  const hashes = new Map<string, string>();
  for (const entry of fileHashesSchema.parse(entries)) {
    hashes.set(resolveRepositoryPath(entry.path)!, entry.blobSha);
  }
  return Array.from(hashes, ([path, blobSha]) => ({ path, blobSha }));
}

export const normalizedTestIdentitySchema = z.strictObject({
  testKey: z.instanceof(Uint8Array).refine((value) => value.byteLength === 16, "Invalid test key"),
  file: filePathSchema.refine((value) => resolveRepositoryPath(value) === value, "Path must be normalized"),
  suite: safeText(LIMITS.identityChars, 0).refine((value) => value.normalize("NFC").trim() === value, "Suite must be normalized"),
  name: safeText(LIMITS.identityChars).refine((value) => value.normalize("NFC").trim() === value, "Name must be normalized"),
});
export const normalizedTestOutcomeSchema = z.enum(["passed", "failed", "skipped"]);
export const warningCodeSchema = z.enum([
  "COUNT_MISMATCH", "SUITE_NOT_SEPARATED", "UNEXPLAINED_FAILURE", "CONTRADICTORY_OUTCOME", "MISSING_TEST_OUTCOME",
]);
export const reportErrorCodeSchema = z.enum([
  "MALFORMED_XML", "INVALID_REPORT", "MISSING_TEST_FILE", "INVALID_TEST_PATH", "EMPTY_REPORT", "REPORT_LIMIT_EXCEEDED",
  "DUPLICATE_TEST_IDENTITY",
]);
export const validationErrorCodeSchema = z.enum([
  "INVALID_JSON", "INVALID_REQUEST", ...reportErrorCodeSchema.options, "PAYLOAD_TOO_LARGE",
]);
export const validationDetailSchema = z.strictObject({ path: safeText(256), message: safeText(512) });
export const validationErrorSchema = z.strictObject({
  error: safeText(512),
  code: validationErrorCodeSchema,
  details: z.array(validationDetailSchema).max(LIMITS.details),
});

export type RepositoryIdentity = z.infer<typeof repositoryIdentitySchema>;
export type GitHubRunMetadata = z.infer<typeof gitHubRunMetadataSchema>;
export type RunAttempt = z.infer<typeof runAttemptSchema>;
export type UploadKey = z.infer<typeof uploadKeySchema>;
export type UploadKeyComponents = z.infer<typeof uploadKeyComponentsSchema>;
export type CommitSha = z.infer<typeof commitShaSchema>;
export type Branch = z.infer<typeof branchSchema>;
export type ExecutionEnvironment = z.infer<typeof executionEnvironmentSchema>;
export type JUnitReportEnvelope = z.infer<typeof junitReportEnvelopeSchema>;
export type IngestRequest = z.infer<typeof ingestRequestSchema>;
export type Framework = z.infer<typeof frameworkSchema>;
export type TestStepOutcome = z.infer<typeof testStepOutcomeSchema>;
export type NormalizedTestIdentity = z.infer<typeof normalizedTestIdentitySchema>;
export type NormalizedTestOutcome = z.infer<typeof normalizedTestOutcomeSchema>;
export type WarningCode = z.infer<typeof warningCodeSchema>;
export type ReportErrorCode = z.infer<typeof reportErrorCodeSchema>;
export type ValidationDetail = z.infer<typeof validationDetailSchema>;
export type ValidationError = z.infer<typeof validationErrorSchema>;

/** Build the ADR's report key from execution coordinates, without clocks or random values. */
export function createUploadKey(components: UploadKeyComponents): UploadKey {
  const { job, jobIndex, step, executionIndex } = uploadKeyComponentsSchema.parse(components);
  const parts = [job, jobIndex, step];
  if (executionIndex !== undefined) parts.push(executionIndex);
  return uploadKeySchema.parse(parts.join("/"));
}

export interface ParsedTest extends NormalizedTestIdentity {
  outcome: NormalizedTestOutcome;
  durationMs: number;
  failureMessage?: string;
}

export interface SuiteError {
  scope: "file" | "hook";
  file: string;
  name?: string;
  message: string;
}

export interface ParsedReport {
  identityVersion: 1;
  evidence: "complete" | "partial";
  totals: { tests: number; passed: number; failed: number; skipped: number };
  results: ParsedTest[];
  suiteErrors: SuiteError[];
  warnings: { code: WarningCode; count: number }[];
}

export interface IngestResponse {
  status: "stored" | "duplicate";
  uploadId: string;
  evidence: ParsedReport["evidence"];
  totals: ParsedReport["totals"];
  warnings: ParsedReport["warnings"];
}

// Only use fixed messages for untrusted input. Zod's default messages can
// include submitted object keys or values.
export function validateIngestRequest(input: unknown, checkTimestamp = true):
  | { success: true; data: IngestRequest }
  | { success: false; error: ValidationError } {
  const result = (checkTimestamp ? ingestRequestSchema : stableIngestRequestSchema).safeParse(input);
  if (result.success) return result;
  return {
    success: false,
    error: {
      error: "Invalid ingestion request.",
      code: "INVALID_REQUEST",
      details: result.error.issues.slice(0, LIMITS.details).map((issue) => ({
        path: issue.path.join(".") || "request",
        message: issue.code === "unrecognized_keys" ? "Unexpected fields." : "Field is missing or invalid.",
      })),
    },
  };
}

const reportMessages: Record<ReportErrorCode, string> = {
  MALFORMED_XML: "Malformed or prohibited XML.",
  INVALID_REPORT: "Invalid or ambiguous JUnit report.",
  MISSING_TEST_FILE: "Tests have no reliable file path.",
  INVALID_TEST_PATH: "Invalid or conflicting repository-relative test path.",
  EMPTY_REPORT: "Report contains no tests or suite errors.",
  REPORT_LIMIT_EXCEEDED: "Report exceeds a processing limit.",
  DUPLICATE_TEST_IDENTITY: "Report contains ambiguous duplicate test identities.",
};

export class ReportError extends Error {
  constructor(readonly code: ReportErrorCode, readonly details: ValidationDetail[] = []) {
    super(reportMessages[code]);
    this.name = "ReportError";
  }
}
