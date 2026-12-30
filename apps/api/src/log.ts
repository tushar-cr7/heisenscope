import { constants } from "node:os";
import { ingestErrorCodes } from "./ingest/errors.js";
import { scoringFailureCodes } from "./scoring/errors.js";

type Value = string | number | boolean | null | undefined | Record<string, number>;

const UNRECOGNIZED = "UNRECOGNIZED_ERROR";

/** Class names that may be logged. A name is an ordinary property that any library or server answer
 * can set, so one that is not listed here is replaced. */
const errorNames = new Set([
  "Error", "TypeError", "RangeError", "ReferenceError", "SyntaxError", "AggregateError", "AbortError", "TimeoutError", "SystemError",
  "MongoError", "MongoDriverError", "MongoAPIError", "MongoRuntimeError", "MongoServerError", "MongoSystemError", "MongoNetworkError",
  "MongoNetworkTimeoutError", "MongoServerSelectionError", "MongoServerClosedError", "MongoNotConnectedError", "MongoTopologyClosedError",
  "MongoClientClosedError", "MongoPoolClosedError", "MongoPoolClearedError", "MongoWaitQueueTimeoutError", "MongoOperationTimeoutError",
  "MongoWriteConcernError", "MongoBulkWriteError", "MongoExpiredSessionError", "MongoStalePrimaryError", "MongoUnexpectedServerResponseError",
  "MongoCursorExhaustedError", "MongoCursorInUseError", "MongoInvalidArgumentError", "MongoParseError", "MongoMissingCredentialsError",
  "BSONError", "BSONVersionError", "BSONRuntimeError", "BSONOffsetError",
  "RedisError", "ReplyError", "ParserError", "MaxRetriesPerRequestError", "ConnectionClosedError", "ClusterAllFailedError",
  "UnrecoverableError", "DelayedError", "RateLimitError", "WaitingError", "WaitingChildrenError",
  "ScoringError", "ScoringInputError", "ScoringJobError", "OperationError", "DestructiveOperationError",
]);

const errorCodes = new Set<string>([
  ...ingestErrorCodes, ...scoringFailureCodes,
  "UNKNOWN", UNRECOGNIZED, "QUEUE_UNAVAILABLE", "INVALID_JOB", "DESTRUCTIVE_DISABLED", "SCHEMA_CONFLICT",
  "WORKER_BUSY", "UPLOADS_ACTIVE", "WRITES_IN_PROGRESS", "OPERATION_IN_PROGRESS", "OPERATION_UNFINISHED", "OPERATION_NOT_FOUND", "OPERATION_LOST",
  ...Object.keys(constants.errno), "ENOTFOUND", "EAI_AGAIN", "EAI_FAIL", "EAI_NODATA", "EAI_NONAME", "ENODATA", "ESERVFAIL", "EREFUSED", "ETIMEOUT",
  "ERR_TLS_CERT_ALTNAME_INVALID", "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "ERR_SSL_WRONG_VERSION_NUMBER", "ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR",
]);

/** First word of a Redis error answer. The rest can name users, keys and commands. */
const redisReplies = new Set(["ERR", "NOAUTH", "WRONGPASS", "NOPERM", "OOM", "READONLY", "LOADING", "MISCONF", "BUSY", "MASTERDOWN",
  "CLUSTERDOWN", "NOREPLICAS", "NOSCRIPT", "WRONGTYPE", "EXECABORT", "UNBLOCKED"]);

/** The class of an error, if it is a known one. */
export function errorCategory(error: unknown): string {
  if (!(error instanceof Error)) return "UNKNOWN";
  return errorNames.has(error.name) ? error.name : UNRECOGNIZED;
}

/** A code that is safe to log and to keep in Redis: one of the lists above, never text from the error. */
export function errorCode(error: unknown): string {
  const category = errorCategory(error);
  if (!(error instanceof Error)) return category;
  const code = "code" in error ? error.code : undefined;
  if (typeof code === "string" && errorCodes.has(code)) return code;
  if (category === "MongoServerError" && (code === 85 || code === 86)) return "SCHEMA_CONFLICT"; // `isSchemaConflict`
  if (category === "ReplyError") {
    const reply = /^[A-Z]+/.exec(error.message)?.[0];
    if (reply && redisReplies.has(reply)) return "REDIS_" + reply;
  }
  return category !== UNRECOGNIZED && Number.isSafeInteger(code) ? `${category}:${String(code)}` : category;
}

function isCode(value: string): boolean {
  const [, name = "", number] = /^([A-Za-z0-9_]+)(:-?[0-9]{1,16})?$/.exec(value) ?? [];
  return errorNames.has(name) || (!number && (errorCodes.has(name) || redisReplies.has(name.replace(/^REDIS_/, ""))));
}

const matches = (pattern: RegExp) => (value: string) => pattern.test(value);
const objectId = matches(/^[a-f0-9]{24}$/), word = matches(/^[a-z_]{1,32}$/);
/** The only fields that may hold text, and what it must look like. */
const texts: Record<string, (value: string) => boolean> = {
  code: isCode, cause: isCode, uploadId: objectId, repoId: objectId, seriesId: matches(/^[a-f0-9]{32}$/),
  // Comes from Redis, where any client of the queue can write it.
  jobId: matches(/^(?:score-[a-f0-9]{24}|refresh-[a-f0-9]{32})(?:-r[0-9]{1,9})?$/),
  workerId: matches(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/),
  kind: word, status: word, category: word, step: word, state: word, progress: word, schema: word,
  route: matches(/^(?:\/:?[A-Za-z]{1,32}){1,6}$/),
};
const fieldName = /^[A-Za-z]{1,32}$/;

function safe(name: string, value: Value): Value {
  if (typeof value === "string") return Object.hasOwn(texts, name) && texts[name]!(value) ? value : "INVALID";
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).filter(([key, count]) => /^[A-Za-z_-]{1,32}$/.test(key) && typeof count === "number"));
}

/** One JSON object per line. Callers pass identifiers, counts, durations and codes, and never an
 * error or its message: driver messages can contain hosts, credentials and stored values. Text that
 * does not have the form of its field is replaced here, wherever it came from. */
export function log(level: "info" | "warn" | "error", event: string, fields: Record<string, Value> = {}) {
  const line = JSON.stringify({
    time: new Date().toISOString(), level, event,
    ...Object.fromEntries(Object.entries(fields).filter(([name]) => fieldName.test(name)).map(([name, value]) => [name, safe(name, value)])),
  });
  if (level === "info") console.log(line);
  else console.error(line);
}
