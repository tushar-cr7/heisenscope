import { afterEach, describe, expect, it } from "vitest";
import request from "supertest";
import { MongoServerError } from "mongodb";
import { createApp } from "../src/app.js";
import { startHealthServer } from "../src/health-server.js";
import { assessWorker, attention, ProgressTracker, STALL_MS, type WorkerFacts } from "../src/scoring/health.js";

const facts: WorkerFacts = {
  stopping: false, consuming: true, database: true, queue: true, schema: "ready", lastReconciledMs: 5_000, reconcileIntervalMs: 30_000, stalled: false,
};
const work = {
  pendingUploads: 0, futureDatedUploads: 0, oldestPendingMs: null, retryingSeries: 0, deadSeries: 0, pausedRepositories: 0, unfinishedOperations: 0,
  liveWorkers: 1, activeWorkers: 0, stalledWorkers: 0, lastReconciledMs: 1_000, lastProgressMs: null,
};

describe("worker readiness", () => {
  it("needs every dependency, a finished initialization and a recent reconciliation", () => {
    expect(assessWorker(facts)).toEqual({ ready: true, reasons: [] });
    const cases: [Partial<WorkerFacts>, string][] = [
      [{ database: false }, "DATABASE_DOWN"], [{ queue: false }, "QUEUE_DOWN"], [{ schema: "pending" }, "NOT_INITIALIZED"],
      [{ schema: "conflict" }, "SCHEMA_CONFLICT"], [{ consuming: false }, "NOT_CONSUMING"], [{ stopping: true }, "STOPPING"],
      [{ lastReconciledMs: null }, "NEVER_RECONCILED"], [{ lastReconciledMs: 10 * 60_000 }, "RECONCILIATION_LATE"], [{ stalled: true }, "STALLED"],
    ];
    for (const [change, reason] of cases) expect(assessWorker({ ...facts, ...change })).toEqual({ ready: false, reasons: [reason] });
  });

  it("allows several slow passes before it calls a reconciliation late", () => {
    expect(assessWorker({ ...facts, lastReconciledMs: 100_000 }).ready).toBe(true);
    expect(assessWorker({ ...facts, reconcileIntervalMs: 60_000, lastReconciledMs: 170_000 }).ready).toBe(true);
  });
});

/** What one reconciliation reports: series sent, and whether it reached the end of a sweep. */
const pass = (dispatched: number, pendingSwept = true, more = {}) => ({ dispatched, refreshed: 0, pendingSwept, scoresSwept: true, ...more });

describe("progress", () => {
  it("is stalled when due work is offered again and again and nothing gets scored", () => {
    let now = 0;
    const progress = new ProgressTracker(() => now);
    expect(progress.stalled).toBe(false); // An idle worker has nothing to show for itself.
    progress.passed(pass(3));
    now += STALL_MS - 1;
    progress.passed(pass(3));
    expect(progress.stalled).toBe(false);
    now += 2;
    expect(progress.stalled).toBe(true);
    progress.scored();
    expect([progress.stalled, progress.lastProgressMs]).toEqual([false, 0]);
    now += 2 * STALL_MS;
    expect([progress.stalled, progress.lastProgressMs]).toEqual([false, 2 * STALL_MS]);
  });

  it("does not hold dead, paused or backed-off work against the worker", () => {
    let now = 0;
    const progress = new ProgressTracker(() => now);
    progress.passed(pass(1));
    progress.passed(pass(0)); // Nothing is due any more.
    now += 2 * STALL_MS;
    expect(progress.stalled).toBe(false);
  });

  it("does not take the empty end of a sweep for an empty queue", () => {
    let now = 0;
    const progress = new ProgressTracker(() => now);
    for (; now <= STALL_MS; now += 60_000) {
      progress.passed(pass(100, false));
      progress.passed(pass(0)); // The sweep ends here, and it did find work.
    }
    expect(progress.stalled).toBe(true);
    progress.passed(pass(0)); // One complete sweep without work.
    expect(progress.stalled).toBe(false);
  });

  it("needs a complete sweep of uploads and one of expired scores to believe that nothing is due", () => {
    let now = 0;
    const progress = new ProgressTracker(() => now);
    progress.passed(pass(0, true, { refreshed: 2, scoresSwept: false }));
    now += STALL_MS + 1;
    progress.passed(pass(0, true, { scoresSwept: false }));
    expect(progress.stalled).toBe(true);
    progress.passed(pass(0)); // The end of the sweep that found the two.
    expect(progress.stalled).toBe(true);
    progress.passed(pass(0));
    expect(progress.stalled).toBe(false);
  });

  it("starts anew after a success, although the rest of the sweep is empty", () => {
    let now = 0;
    const progress = new ProgressTracker(() => now);
    progress.passed(pass(100, false));
    progress.scored();
    progress.passed(pass(0));
    now += 2 * STALL_MS;
    expect(progress.stalled).toBe(false);
    progress.passed(pass(1));
    now += STALL_MS + 1;
    expect(progress.stalled).toBe(true);
  });
});

describe("what needs an operator", () => {
  it("is empty only when work is moving", () => { expect(attention(work)).toEqual({}); });

  it.each([
    ["dead series", { deadSeries: 2 }, { DEAD_SERIES: 2 }],
    ["failing series", { retryingSeries: 3 }, { RETRYING_SERIES: 3 }],
    ["an interrupted purge or reset", { unfinishedOperations: 1 }, { UNFINISHED_OPERATIONS: 1 }],
    ["reports from the future", { futureDatedUploads: 4 }, { FUTURE_DATED_UPLOADS: 4 }],
    ["an old backlog", { pendingUploads: 7, oldestPendingMs: 20 * 60_000 }, { OLD_BACKLOG: 7 }],
    ["a live heartbeat without progress", { pendingUploads: 7, oldestPendingMs: 1, stalledWorkers: 1 }, { STALLED_WORKERS: 1 }],
    ["no worker", { liveWorkers: 0 }, { NO_LIVE_WORKER: 1 }],
    ["workers that never finished a pass", { lastReconciledMs: null }, { NEVER_RECONCILED: 1 }],
  ])("names %s", (_, change, expected) => { expect(attention({ ...work, ...change })).toEqual(expected); });
});

describe("worker health server", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => { await close?.(); close = undefined; });

  it("separates being alive from being ready, and shows no more than states", async () => {
    let ready = false;
    const server = await startHealthServer({ host: "127.0.0.1", port: 0, read: () => ({ ready, reasons: ready ? [] : ["QUEUE_DOWN"] }) });
    close = server.close;
    const url = `http://127.0.0.1:${server.port}`;
    expect(await (await fetch(url + "/health")).json()).toEqual({ status: "ok", service: "heisenscope-worker" });
    const refused = await fetch(url + "/ready");
    expect([refused.status, refused.headers.get("cache-control"), await refused.json()]).toEqual([503, "no-store", { status: "not_ready", reasons: ["QUEUE_DOWN"] }]);
    ready = true;
    const answer = await fetch(url + "/ready");
    expect([answer.status, await answer.json()]).toEqual([200, { status: "ready", reasons: [] }]);
    expect((await fetch(url + "/other")).status).toBe(404);
    expect((await fetch(url + "/health", { method: "POST" })).status).toBe(404);
  });
});

describe("API readiness", () => {
  const up = () => Promise.resolve();
  it("is not ready while the schema cannot be initialized, although the database answers", async () => {
    const conflict = () => Promise.reject(new MongoServerError({ message: "private", code: 86 }));
    const response = await request(createApp({ corsOrigins: [], checkMongo: up, checkSchema: conflict })).get("/ready").expect(503);
    expect(response.body).toEqual({ status: "not_ready", dependencies: { mongodb: "up", schema: "conflict" } });
    const down = await request(createApp({ corsOrigins: [], checkMongo: up, checkSchema: () => Promise.reject(new Error("private")) })).get("/ready").expect(503);
    expect(down.body).toEqual({ status: "not_ready", dependencies: { mongodb: "up", schema: "not_ready" } });
  });

  it("stays ready without the queue, and says so", async () => {
    const response = await request(createApp({ corsOrigins: [], checkMongo: up, checkSchema: up, queueState: () => "down" })).get("/ready").expect(200);
    expect(response.body).toEqual({ status: "ready", dependencies: { mongodb: "up", schema: "ready", queue: "down" } });
  });
});
