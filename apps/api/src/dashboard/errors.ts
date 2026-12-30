import type { ReadErrorCode } from "@heisenscope/shared/dashboard";
import { IngestError } from "../ingest/errors.js";
import { ManageError } from "../manage/errors.js";

const errors: Record<ReadErrorCode, readonly [status: number, message: string]> = {
  INVALID_REQUEST: [400, "Invalid request parameters."],
  INVALID_CURSOR: [400, "This page link does not belong to this query."],
  UNAUTHORIZED: [401, "Unauthorized."],
  NOT_FOUND: [404, "Not found."],
  RATE_LIMITED: [429, "Too many requests."],
  INTERNAL_ERROR: [500, "Internal server error."],
  UNAVAILABLE: [503, "Temporarily unavailable."],
};

export class ReadError extends Error {
  readonly status: number;
  /** `parameters` names what was wrong. Never include a value: it could be a misplaced credential. */
  constructor(readonly code: ReadErrorCode, readonly parameters?: string[], readonly retryAfter?: number) {
    super(errors[code][1]);
    this.status = errors[code][0];
  }

  /** Limits, authentication and database access are shared with ingestion and raise its errors. */
  static from(error: unknown): ReadError {
    if (error instanceof ReadError) return error;
    if (error instanceof IngestError && (error.code === "UNAUTHORIZED" || error.code === "RATE_LIMITED" || error.code === "UNAVAILABLE")) {
      return new ReadError(error.code, undefined, error.retryAfter);
    }
    if (error instanceof ManageError && (error.code === "NOT_FOUND" || error.code === "UNAVAILABLE")) return new ReadError(error.code, undefined, error.retryAfter);
    return new ReadError("INTERNAL_ERROR");
  }

  response() {
    return { error: this.message, code: this.code, ...(this.parameters?.length && { parameters: this.parameters }) };
  }
}
