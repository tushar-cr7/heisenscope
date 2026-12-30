import { describe, expect, it } from "vitest";
import { MongoBulkWriteError, MongoNetworkError, MongoServerError } from "mongodb";
import { ScoringInputError } from "@heisenscope/shared/scoring";
import { ScoringError, classifyScoringError } from "../src/scoring/errors.js";
import { MAX_RETRY_DELAY_MS, planRetry } from "../src/scoring/failures.js";

const none = { failures: 0, crashes: 0, deferrals: 0 };
const middle = () => 0.5; // no jitter
const repeat = (n: number, failure: Parameters<typeof planRetry>[1]) => {
  let state = { ...none, status: "" };
  const delays: number[] = [];
  for (let i = 0; i < n; i++) {
    const { fields, delayMs } = planRetry(state, failure, middle);
    state = fields;
    delays.push(delayMs);
  }
  return { state, delays };
};

describe("scoring error classification", () => {
  const server = (code: number) => new MongoServerError({ message: "mongodb://user:secret@host", code });
  it.each([
    [new ScoringError("CLAIM_SUPERSEDED"), "contention", "CLAIM_SUPERSEDED"],
    [new ScoringError("INCOMPLETE_ACKNOWLEDGEMENT"), "contention", "INCOMPLETE_ACKNOWLEDGEMENT"],
    [server(11000), "contention", "WRITE_CONFLICT"],
    [new ScoringError("ATTEMPT_LOST"), "contention", "ATTEMPT_LOST"],
    [new ScoringError("CLOCK_SKEW"), "not_ready", "CLOCK_SKEW"],
    [new MongoNetworkError("connection to host closed"), "database", "DATABASE_UNAVAILABLE"],
    [server(10107), "database", "DATABASE_UNAVAILABLE"],
    [server(121), "validation", "DOCUMENT_REJECTED"],
    [new ScoringError("HORIZON_POISONED"), "corrupt", "HORIZON_POISONED"],
    [new ScoringInputError("Conflicting upload"), "corrupt", "INVALID_EVIDENCE"],
    [new TypeError("bug"), "unexpected", "INTERNAL_ERROR"],
    ["not an error", "unexpected", "INTERNAL_ERROR"],
  ])("classifies %s", (error, category, code) => {
    const failure = classifyScoringError(error);
    expect(failure).toMatchObject({ category, code });
    expect(JSON.stringify(failure)).not.toContain("secret");
  });

  it("treats one rejected document in a batch as permanent even next to conflicts", () => {
    const bulk = (codes: number[]) => new MongoBulkWriteError({ message: "x", code: codes[0]!, writeErrors: [] }, {
      getWriteErrors: () => codes.map(code => ({ code })), getWriteConcernError: () => undefined,
    } as never);
    expect(classifyScoringError(bulk([11000, 121])).category).toBe("validation");
    expect(classifyScoringError(bulk([11000, 11000])).category).toBe("contention");
  });
});

describe("retry plan", () => {
  it("never dead-letters contention or evidence that is not ready", () => {
    for (const category of ["contention", "not_ready"] as const) {
      const { state, delays } = repeat(500, { category, code: "X" });
      expect(state).toMatchObject({ status: "retrying", failures: 0, deferrals: 500 });
      expect(Math.max(...delays)).toBeLessThanOrEqual(category === "contention" ? 60_000 : 3_600_000);
    }
  });

  it("backs off exponentially to a cap and dead-letters only after the allowance", () => {
    const { delays } = repeat(9, { category: "database", code: "X" });
    expect(delays).toEqual([5, 10, 20, 40, 80, 160, 320, 640, 900].map(s => s * 1000));
    expect(repeat(9, { category: "database", code: "X" }).state.status).toBe("retrying");
    expect(repeat(10, { category: "database", code: "X" }).state.status).toBe("dead");
    expect(repeat(4, { category: "unexpected", code: "X" }).state.status).toBe("retrying");
    expect(repeat(5, { category: "unexpected", code: "X" }).state.status).toBe("dead");
  });

  it("does not let contention use up the allowance of real failures", () => {
    const contended = repeat(100, { category: "contention", code: "X" }).state;
    expect(planRetry(contended, { category: "unexpected", code: "Y" }, middle).fields).toMatchObject({ status: "retrying", failures: 1, deferrals: 100 });
  });

  it("dead-letters permanent failures immediately", () => {
    for (const category of ["validation", "corrupt"] as const) expect(repeat(1, { category, code: "X" }).state.status).toBe("dead");
  });

  it("gives crashes their own allowance and a longer backoff", () => {
    const crash = { category: "crash", code: "X" } as const;
    expect(repeat(4, crash)).toMatchObject({ state: { status: "retrying", crashes: 4, failures: 0 }, delays: [30, 60, 120, 240].map(s => s * 1000) });
    expect(repeat(5, crash).state.status).toBe("dead");
    const outage = repeat(9, { category: "database", code: "X" }).state;
    expect(planRetry(outage, crash, middle).fields).toMatchObject({ status: "retrying", failures: 9, crashes: 1 });
  });

  it("never plans beyond the longest delay that readers accept", () => {
    for (const category of ["contention", "not_ready", "database", "unexpected", "crash"] as const) {
      const { delayMs } = planRetry({ failures: 1000, crashes: 1000, deferrals: 1000 }, { category, code: "X" }, () => 1);
      expect(delayMs).toBeLessThanOrEqual(MAX_RETRY_DELAY_MS);
    }
  });

  it("spreads retries by at most a fifth", () => {
    const delay = (random: number) => planRetry(none, { category: "database", code: "X" }, () => random).delayMs;
    expect([delay(0), delay(1)]).toEqual([4000, 6000]);
  });
});
