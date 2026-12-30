import type { ManageErrorCode } from "@heisenscope/shared/quarantine";
import { IngestError } from "../ingest/errors.js";

const errors: Record<ManageErrorCode, readonly [status: number, message: string]> = {
  INVALID_REQUEST: [400, "Invalid request."],
  UNAUTHORIZED: [401, "Unauthorized."],
  NOT_FOUND: [404, "Not found."],
  NOT_ELIGIBLE: [409, "The current evidence does not support a quarantine."],
  EVIDENCE_CHANGED: [409, "The evidence has changed since it was shown."],
  QUARANTINE_CHANGED: [409, "Somebody else has decided about this test meanwhile."],
  QUARANTINE_LIMIT: [409, "Too many quarantined tests, or too many decisions about this one."],
  PAYLOAD_TOO_LARGE: [413, "Request body too large."],
  UNSUPPORTED_MEDIA_TYPE: [415, "Expected JSON."],
  RATE_LIMITED: [429, "Too many requests."],
  INTERNAL_ERROR: [500, "Internal server error."],
  UNAVAILABLE: [503, "Temporarily unavailable."],
};

/** Never carries a value from the request, a stored one or a provider's answer. */
export class ManageError extends Error {
  readonly status: number;
  constructor(readonly code: ManageErrorCode, readonly retryAfter?: number) {
    super(errors[code][1]);
    this.status = errors[code][0];
  }

  /** Limits, authentication and database access are shared with ingestion and raise its errors. */
  static from(error: unknown): ManageError {
    if (error instanceof ManageError) return error;
    if (error instanceof IngestError && (error.code === "UNAUTHORIZED" || error.code === "RATE_LIMITED" || error.code === "UNAVAILABLE")) {
      return new ManageError(error.code, error.retryAfter);
    }
    return new ManageError("INTERNAL_ERROR");
  }

  response() { return { error: this.message, code: this.code }; }
}
