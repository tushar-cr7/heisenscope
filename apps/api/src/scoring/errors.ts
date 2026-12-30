import { BSON, MongoBulkWriteError, MongoError, MongoServerError } from "mongodb";
import { ScoringInputError } from "@heisenscope/shared/scoring";
import { isTransientDatabaseError } from "../ingest/database-operation.js";

/** How the worker must react. Only counted categories can exhaust a series' allowance. */
export type FailureCategory =
  | "contention"   // another claim won; retry from fresh reads, never counted
  | "not_ready"    // the clocks disagree; retry later, never counted
  | "database"     // retryable database condition; counted against a generous allowance
  | "unexpected"   // unclassified; counted against a small allowance
  | "validation"   // the database will reject the same document again; dead-letter
  | "corrupt"      // stored state or evidence cannot be used without repair; dead-letter
  | "crash";       // the attempt ended without a result; counted against its own allowance

const errors = {
  CLAIM_SUPERSEDED: ["contention", "Scoring claim superseded"],
  CLAIM_LOST: ["contention", "Series claim lost"],
  ATTEMPT_LOST: ["contention", "Another attempt took over this series"],
  WRITE_CONFLICT: ["contention", "Score written by another claim"],
  INCOMPLETE_ACKNOWLEDGEMENT: ["contention", "Incomplete scoring acknowledgement"],
  CLOCK_SKEW: ["not_ready", "Scoring time outside the trusted horizon"],
  HORIZON_POISONED: ["corrupt", "Stored scoring horizon is ahead of the database clock"],
} as const satisfies Record<string, readonly [FailureCategory, string]>;

export type ScoringErrorCode = keyof typeof errors;

export class ScoringError extends Error {
  readonly category: FailureCategory;
  constructor(readonly code: ScoringErrorCode) {
    super(errors[code][1]);
    this.name = "ScoringError";
    this.category = errors[code][0];
  }
}

/** Safe to persist and log: never contains driver messages or stored values. */
export interface ClassifiedFailure {
  category: FailureCategory;
  code: string;
}

const DUPLICATE_KEY = 11000;
const permanentWrites = new Map([[121, "DOCUMENT_REJECTED"], [10334, "DOCUMENT_TOO_LARGE"], [17280, "KEY_REJECTED"], [2, "BAD_VALUE"], [9, "BAD_COMMAND"], [14, "TYPE_MISMATCH"]]);

/** Every code that can be stored with a failure. */
export const scoringFailureCodes: readonly string[] = [
  ...Object.keys(errors), ...permanentWrites.values(), "INVALID_EVIDENCE", "INVALID_BSON", "DATABASE_UNAVAILABLE", "DATABASE_ERROR", "INTERNAL_ERROR", "ATTEMPT_ABANDONED",
];

export function isDuplicateOnly(error: unknown): error is MongoBulkWriteError {
  if (!(error instanceof MongoBulkWriteError)) return false;
  const writes = error.result.getWriteErrors();
  return writes.length > 0 && writes.every(write => write.code === DUPLICATE_KEY) && !error.result.getWriteConcernError();
}

export function classifyScoringError(error: unknown): ClassifiedFailure {
  if (error instanceof ScoringError) return { category: error.category, code: error.code };
  if (error instanceof ScoringInputError) return { category: "corrupt", code: "INVALID_EVIDENCE" };
  if (error instanceof BSON.BSONError) return { category: "corrupt", code: "INVALID_BSON" };
  if (error instanceof MongoError) {
    const codes = error instanceof MongoBulkWriteError ? error.result.getWriteErrors().map(write => write.code) : [];
    if (!codes.length && error instanceof MongoServerError && typeof error.code === "number") codes.push(error.code);
    // One rejected document fails the whole batch every time, whatever happened to the others.
    const permanent = codes.find(code => permanentWrites.has(code));
    if (permanent !== undefined) return { category: "validation", code: permanentWrites.get(permanent)! };
    if (codes.length && codes.every(code => code === DUPLICATE_KEY)) return { category: "contention", code: "WRITE_CONFLICT" };
    if (isTransientDatabaseError(error)) return { category: "database", code: "DATABASE_UNAVAILABLE" };
    return { category: "unexpected", code: "DATABASE_ERROR" };
  }
  return { category: "unexpected", code: "INTERNAL_ERROR" };
}
