import type { ValidationDetail } from "@heisenscope/shared/ingest";

const errors = {
  INVALID_JSON: [400, "Invalid JSON."],
  INVALID_REQUEST: [400, "Invalid ingestion request."],
  MALFORMED_XML: [400, "Malformed or prohibited XML."],
  INVALID_REPORT: [400, "Invalid or ambiguous JUnit report."],
  MISSING_TEST_FILE: [400, "Tests have no reliable file path."],
  INVALID_TEST_PATH: [400, "Invalid or conflicting repository-relative test path."],
  EMPTY_REPORT: [400, "Report contains no tests or suite errors."],
  DUPLICATE_TEST_IDENTITY: [400, "Report contains ambiguous duplicate test identities."],
  UNAUTHORIZED: [401, "Unauthorized."],
  REPOSITORY_MISMATCH: [403, "Repository mismatch."],
  UPLOAD_CONFLICT: [409, "Upload key already used for different content."],
  PAYLOAD_TOO_LARGE: [413, "Request body too large."],
  REPORT_LIMIT_EXCEEDED: [413, "Report exceeds a processing limit."],
  UNSUPPORTED_MEDIA_TYPE: [415, "Unsupported request media type or encoding."],
  RATE_LIMITED: [429, "Too many uploads."],
  BODY_TIMEOUT: [408, "Request body timed out."],
  INTERNAL_ERROR: [500, "Internal server error."],
  DATABASE_ERROR: [500, "Database rejected ingestion."],
  UNAVAILABLE: [503, "Ingestion temporarily unavailable."],
  STORAGE_LIMIT: [507, "Storage limit reached."],
  REPOSITORY_STORAGE_LIMIT: [507, "Repository storage quota reached."],
} as const;

export type IngestErrorCode = keyof typeof errors;
export const ingestErrorCodes = Object.keys(errors) as IngestErrorCode[];

export class IngestError extends Error {
  readonly status: number;
  constructor(readonly code: IngestErrorCode, readonly details?: ValidationDetail[], readonly retryAfter?: number) {
    super(errors[code][1]);
    this.status = errors[code][0];
  }

  response() {
    return { error: this.message, code: this.code, ...(this.details ? { details: this.details } : {}) };
  }
}
