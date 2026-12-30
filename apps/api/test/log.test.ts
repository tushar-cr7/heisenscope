import { afterEach, describe, expect, it, vi } from "vitest";
import { MongoNetworkError, MongoServerError } from "mongodb";
import { errorCategory, errorCode, log } from "../src/log.js";
import { IngestError } from "../src/ingest/errors.js";
import { QueueUnavailableError } from "../src/queue/dispatcher.js";
import { classifyScoringError, ScoringError } from "../src/scoring/errors.js";
import { jobId } from "../src/scoring/jobs.js";

const SECRET = "mongodb+srv://user:s3cret@db.example.invalid";
const named = (name: string, more: object = {}) => Object.assign(new Error("private " + SECRET), { name, ...more });

describe("errorCode", () => {
  it.each([
    [new MongoNetworkError("connect failed to " + SECRET), "MongoNetworkError"],
    [new MongoServerError({ message: SECRET, code: 121 }), "MongoServerError:121"],
    [Object.assign(new Error(SECRET), { code: "ECONNREFUSED" }), "ECONNREFUSED"],
    [Object.assign(new Error(SECRET), { code: "CERT_HAS_EXPIRED" }), "CERT_HAS_EXPIRED"],
    [new QueueUnavailableError(), "QUEUE_UNAVAILABLE"],
    [new IngestError("STORAGE_LIMIT"), "STORAGE_LIMIT"],
    [new ScoringError("CLAIM_SUPERSEDED"), "CLAIM_SUPERSEDED"],
    [named("ReplyError", { message: "NOAUTH Authentication required for " + SECRET }), "REDIS_NOAUTH"],
    [named("ReplyError", { message: "OOM command not allowed" }), "REDIS_OOM"],
    [named("ReplyError", { message: "S3CRET something" }), "ReplyError"],
    [new TypeError(SECRET), "TypeError"],
  ])("names a known error", (error, code) => { expect(errorCode(error)).toBe(code); });

  it.each([
    [named(SECRET)], [named("hsc_token")], [named("PrivateCustomerError")], [named("X", { code: "HSC_SECRET_TOKEN" })],
    [named("X", { code: SECRET })], [named("MongoServerError\n{\"level\":\"info\"}")],
  ])("does not repeat an unknown name or code", error => {
    expect(errorCode(error)).toBe("UNRECOGNIZED_ERROR");
    expect(errorCategory(error)).toBe("UNRECOGNIZED_ERROR");
  });

  it("ignores a numeric code that is not a plain integer, and values that are not errors", () => {
    expect(errorCode(named("MongoServerError", { code: 1e21 }))).toBe("MongoServerError");
    expect(errorCode(SECRET)).toBe("UNKNOWN");
    expect(errorCode(null)).toBe("UNKNOWN");
  });

  it("accepts every code the application itself can store", () => {
    for (const error of [new ScoringError("HORIZON_POISONED"), new MongoServerError({ message: "", code: 121 }), new Error("x"), new MongoServerError({ message: "", code: 1 })]) {
      const { code } = classifyScoringError(error);
      expect(errorCode(Object.assign(new Error(), { code }))).toBe(code);
    }
  });
});

describe("log", () => {
  afterEach(() => { vi.restoreAllMocks(); });
  function lines(...args: Parameters<typeof log>) {
    const output = vi.spyOn(console, "error").mockImplementation(() => {});
    log(...args);
    return JSON.parse(output.mock.calls[0]![0] as string) as Record<string, unknown>;
  }

  it("keeps identifiers, codes, counts and flags", () => {
    const uploadId = "a".repeat(24), seriesId = "b".repeat(32);
    const fields = {
      kind: "score", uploadId, repoId: uploadId, seriesId, code: "MongoServerError:121", category: "database", cause: "TypeError", durationMs: 12,
      retryInMs: null, ready: false, jobs: { wait: 3, active: 0 }, jobId: jobId({ kind: "score", uploadId }, 2), step: "worker", status: "scored",
      route: "/repositories/:repositoryId/tests", workerId: "00000000-0000-4000-8000-000000000000",
    };
    expect(lines("warn", "test.event", fields)).toMatchObject(fields);
  });

  it.each(["jobId", "code", "cause", "uploadId", "seriesId", "workerId", "status", "route", "unheardOf"])("replaces a %s of any other form", field => {
    for (const value of [SECRET, "score-" + SECRET, "A".repeat(24), "x\ny"]) {
      const line = lines("warn", "test.event", { [field]: value });
      expect(line[field]).toBe("INVALID");
    }
  });

  it("replaces nested values and names that are not counts", () => {
    expect(lines("warn", "test.event", { jobs: { [SECRET]: 1, wait: 2, active: SECRET as never } })).toMatchObject({ jobs: { wait: 2 } });
    expect(JSON.stringify(lines("warn", "test.event", { [SECRET]: 1, jobs: { [SECRET]: 1 } }))).not.toContain("s3cret");
  });
});
