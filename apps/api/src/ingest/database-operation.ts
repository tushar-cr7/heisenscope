import {
  MongoError, MongoNetworkError, MongoServerSelectionError, MongoNotConnectedError,
  MongoTopologyClosedError, MongoOperationTimeoutError, MongoServerError, MongoBulkWriteError,
} from "mongodb";
import { ManageError } from "../manage/errors.js";
import { IngestError } from "./errors.js";

// Known retryable server conditions: connectivity, election, shutdown,
// operation/write concern timeout and throttling. Validation and auth failures
// cannot be repaired by retrying the same upload.
const transientCodes = new Set([6, 7, 50, 64, 89, 91, 189, 202, 262, 9001, 10107, 11600, 11602, 13435, 13436, 16500]);
const permanentCodes = new Set([2, 9, 13, 18, 85, 86, 121]);
const permanentConnectionCodes = new Set([
  "ERR_TLS_CERT_ALTNAME_INVALID", "CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "ERR_SSL_WRONG_VERSION_NUMBER",
]);

function hasPermanentCause(error: unknown): boolean {
  const seen = new Set<unknown>();
  while (error instanceof Error && !seen.has(error)) {
    seen.add(error);
    const code = "code" in error ? error.code : undefined;
    if ((typeof code === "number" && permanentCodes.has(code)) ||
      (typeof code === "string" && permanentConnectionCodes.has(code))) return true;
    error = error.cause;
  }
  return false;
}

export function isTransientDatabaseError(error: MongoError): boolean {
  if (hasPermanentCause(error)) return false;
  if (error instanceof MongoBulkWriteError) {
    const writeErrors = error.result.getWriteErrors();
    if (writeErrors.length) return writeErrors.every((entry) => transientCodes.has(entry.code));
  }
  if (error instanceof MongoServerSelectionError) {
    // A server selection failure can wrap a permanent authentication error.
    for (const server of error.reason?.servers.values() ?? []) {
      if (hasPermanentCause(server.error) ||
        (server.error instanceof MongoServerError && !isTransientDatabaseError(server.error))) return false;
    }
    return true;
  }
  return error instanceof MongoNetworkError || error instanceof MongoNotConnectedError ||
    error instanceof MongoTopologyClosedError || error instanceof MongoOperationTimeoutError ||
    error.name === "MongoWaitQueueTimeoutError" || error.name === "MongoPoolClosedError" ||
    error.hasErrorLabel("RetryableWriteError") || error.hasErrorLabel("TransientTransactionError") ||
    (typeof error.code === "number" && transientCodes.has(error.code));
}

export async function databaseOperation<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof IngestError || error instanceof ManageError) throw error;
    if (error instanceof MongoError) {
      if (isTransientDatabaseError(error)) throw new IngestError("UNAVAILABLE", undefined, 5);
      throw new IngestError("DATABASE_ERROR");
    }
    throw new IngestError("INTERNAL_ERROR");
  }
}
