import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Collection, MongoNetworkError, ObjectId, type MongoClient } from "mongodb";
import { makeTestClient } from "./test-db.js";
import { requireInCi, scoringFixture, type Fixture } from "./scoring-fixture.js";
import { MemoryQueue } from "./memory-queue.js";
import { validators } from "../src/db/indexes.js";
import { serverClock, seriesKey, claimSeries } from "../src/scoring/context.js";
import { WorkerActivity, pauseScoring, resumeScoring } from "../src/scoring/activity.js";
import { ScoringProcessor } from "../src/scoring/processor.js";
import { Reconciler, nextInterval } from "../src/scoring/reconcile.js";
import { retryFailedSeries, resetSeries } from "../src/scoring/recovery.js";
import type { ScoringJob } from "../src/scoring/jobs.js";
import { purgeRepositoryStorage } from "../src/db/storage.js";

const uri = requireInCi("MONGODB_TEST_URI");
const DAY = 86_400_000;

describe.skipIf(!uri)("HS-209 scoring worker", () => {
  let client: MongoClient, f: Fixture, queue: MemoryQueue, processor: ScoringProcessor, reconciler: Reconciler;
  let logged: [string, string, Record<string, unknown>][];
  beforeAll(async () => { client = makeTestClient(uri!); await client.connect(); });
  beforeEach(async () => {
    queue = new MemoryQueue();
    f = await scoringFixture(client, queue);
    logged = [];
    processor = newProcessor();
    reconciler = newReconciler();
    vi.spyOn(console, "error").mockImplementation(() => {});
  }, 30_000);
  afterEach(async () => { vi.restoreAllMocks(); await f?.drop(); }, 30_000);
  afterAll(async () => { await client?.close(); });

  const record = (level: string, event: string, fields = {}) => { logged.push([level, event, fields]); };
  const newProcessor = (options = {}) => new ScoringProcessor({ db: f.db, activity: new WorkerActivity(f.db), dispatcher: queue, log: record, ...options });
  const newReconciler = (options = {}) => new Reconciler({ db: f.db, dispatcher: queue, log: record, ...options });
  const run = (job: ScoringJob) => processor.process(job);
  const drain = (delayed = false) => queue.drain(run, delayed);
  const failure = () => f.c.failures.findOne();
  const due = () => f.c.failures.updateMany({ nextAttemptAt: { $exists: true } }, { $set: { nextAttemptAt: new Date(0) } });
  /** What a minute of silence does to a crashed attempt. */
  const expire = () => f.c.failures.updateMany({ attempt: { $exists: true } }, { $set: { "attempt.leaseUntil": new Date(0) } });
  const hexSeries = (series = f.series) => seriesKey(series).toString("hex");
  const rejectScores = (validator: object) => f.db.command({ collMod: "scores", validator });

  describe("jobs", () => {
    it("scores an upload from its identifier alone and acknowledges every test in it", async () => {
      const { uploadId } = await f.upload({ names: Array.from({ length: 501 }, (_, i) => "t" + i) });
      expect([...queue.jobs.values()]).toEqual([{ job: { kind: "score", uploadId }, delayMs: 0 }]);
      expect(await drain()).toEqual([{ status: "scored", batches: 1, runs: 1, tests: 501 }]);
      expect(await f.c.scores.countDocuments({ "evidence.eligible": 1 })).toBe(501);
      expect(await f.pending()).toBe(0);
      expect(logged).toContainEqual(["info", "scoring.job_completed", expect.objectContaining({
        kind: "score", status: "scored", seriesId: hexSeries(), runs: 1, tests: 501,
        durationMs: expect.any(Number), pendingMs: expect.any(Number) })]);
    }, 30_000);

    it("does not claim or rewrite anything for duplicate deliveries", async () => {
      const { uploadId } = await f.upload();
      const job = { kind: "score", uploadId } as const;
      await run(job);
      const stored = await f.c.scores.findOne(), state = await f.c.state.findOne();
      expect(await run(job)).toMatchObject({ status: "idle" });
      expect(await f.c.scores.findOne()).toEqual(stored);
      expect(await f.c.state.findOne()).toEqual(state);
    });

    it("coalesces a burst and stays correct when two deliveries overlap", async () => {
      const uploads = [];
      for (let i = 0; i < 6; i++) uploads.push(await f.upload({ failed: i % 3 === 0 }));
      const other = newProcessor();
      await Promise.allSettled(uploads.map(({ uploadId }, i) => (i % 2 ? processor : other).process({ kind: "score", uploadId })));
      for (let i = 0; i < 20 && await f.pending(); i++) { await due(); await reconciler.tick(); await drain(true); }
      expect(await f.pending()).toBe(0);
      expect((await f.c.scores.find().toArray()).map(row => row.evidence)).toMatchObject([{ failures: 2, passes: 4 }]);
    });

    it("completes jobs for uploads that expired or were deleted", async () => {
      const { uploadId } = await f.upload();
      await f.c.runs.deleteMany({});
      expect(await run({ kind: "score", uploadId })).toMatchObject({ status: "missing" });
      expect(await run({ kind: "refresh", repoId: f.repo._id.toHexString(), seriesId: "0".repeat(32) })).toMatchObject({ status: "missing" });
      expect(await f.c.state.countDocuments()).toBe(0);
    });

    it("rejects malformed job data without touching the database", async () => {
      for (const job of [{}, { kind: "score", uploadId: { $ne: null } }, { kind: "score", uploadId: "a".repeat(24), extra: 1 }]) {
        await expect(run(job as never)).rejects.toMatchObject({ code: "INVALID_JOB" });
      }
    });

    it("bounds one job and continues the rest of a long backlog in another", async () => {
      processor = newProcessor({ maxBatches: 1 });
      await f.upload();
      const seed = (await f.c.runs.findOne())!;
      await f.c.runs.insertMany(Array.from({ length: 119 }, (_, i) => ({ ...seed, _id: new ObjectId(), runId: String(100 + i),
        scoringPendingAt: new Date(+seed.scoringPendingAt! + i + 1) })));
      const results = await drain();
      expect(results).toMatchObject([{ status: "continued", runs: 50 }, { status: "continued", runs: 50 }, { status: "scored", runs: 20 }]);
      expect(await f.pending()).toBe(0);
    });

    it("keeps repositories apart", async () => {
      const other = await f.register("456");
      const mine = await f.upload();
      await f.upload({ repo: other, failed: true });
      await run({ kind: "score", uploadId: mine.uploadId });
      expect(await f.pending()).toBe(0);
      expect(await f.pending(other._id)).toBe(1);
      expect(await f.c.scores.countDocuments({ repoId: other._id })).toBe(0);
      // A refresh cannot reach a series through another repository.
      expect(await run({ kind: "refresh", repoId: other._id.toHexString(), seriesId: hexSeries() })).toMatchObject({ status: "missing" });
    });
  });

  describe("failures", () => {
    it("defers contention without consuming the allowance or dead-lettering", async () => {
      const { uploadId } = await f.upload();
      const scores = f.db.collection("scores");
      const write = scores.bulkWrite.bind(scores);
      vi.spyOn(Collection.prototype, "bulkWrite").mockImplementation(async (...args) => {
        const result = await write(...args);
        await claimSeries(f.db, f.series); // another delivery always wins
        return result;
      });
      for (let i = 0; i < 12; i++) {
        await due();
        await expect(run({ kind: "score", uploadId })).rejects.toMatchObject({ code: "CLAIM_SUPERSEDED" });
      }
      expect(await failure()).toMatchObject({ status: "retrying", category: "contention", failures: 0, deferrals: 12 });
      expect(await f.pending()).toBe(1);
      vi.restoreAllMocks();
      await due();
      expect(await run({ kind: "score", uploadId })).toMatchObject({ status: "scored" });
      expect(await failure()).toBeNull();
    }, 30_000);

    it("retries a transient database failure with a fresh generation after its backoff", async () => {
      const { uploadId } = await f.upload();
      queue.lose();
      vi.spyOn(Collection.prototype, "bulkWrite").mockRejectedValueOnce(new MongoNetworkError("socket closed"));
      await expect(run({ kind: "score", uploadId })).rejects.toMatchObject({ code: "DATABASE_UNAVAILABLE" });
      expect(await failure()).toMatchObject({ status: "retrying", category: "database", failures: 1 });
      expect([...queue.jobs.values()]).toMatchObject([{ job: { kind: "score", uploadId }, delayMs: expect.any(Number) }]);
      expect([...queue.jobs.values()][0]!.delayMs).toBeGreaterThan(3000);
      // A new upload or an early delivery cannot bypass the backoff.
      expect(await run({ kind: "score", uploadId })).toMatchObject({ status: "deferred" });
      expect(await f.pending()).toBe(1);
      await due();
      expect(await drain(true)).toMatchObject([{ status: "scored" }]);
      expect((await f.c.state.findOne())!.generation).toBe(2);
      expect(await failure()).toBeNull();
    });

    it("dead-letters a rejected document, keeps its markers, and recovers on request", async () => {
      const { uploadId } = await f.upload();
      queue.lose();
      await rejectScores({ modelVersion: -1 });
      await expect(run({ kind: "score", uploadId })).rejects.toMatchObject({ code: "DOCUMENT_REJECTED" });
      expect(await failure()).toMatchObject({ status: "dead", category: "validation", code: "DOCUMENT_REJECTED" });
      expect(logged).toContainEqual(["error", "scoring.series_dead", expect.objectContaining({ seriesId: hexSeries(), code: "DOCUMENT_REJECTED" })]);
      expect(queue.jobs.size).toBe(0);

      // New evidence is stored, but nothing loops on the dead series.
      await f.upload();
      expect(await drain()).toMatchObject([{ status: "dead" }]);
      expect(await reconciler.tick()).toMatchObject({ dispatched: 0, dead: 1 });
      expect(await f.pending()).toBe(2);

      await rejectScores(validators.scores);
      expect(await retryFailedSeries(f.db, f.repo._id)).toBe(1);
      expect(await reconciler.tick()).toMatchObject({ dispatched: 1, dead: 0 });
      expect(await drain()).toMatchObject([{ status: "scored", runs: 2 }]);
      expect(await f.pending()).toBe(0);
    });

    it("stores and logs no driver message", async () => {
      const { uploadId } = await f.upload();
      vi.spyOn(Collection.prototype, "bulkWrite").mockRejectedValueOnce(new Error("mongodb://admin:hunter2@db.example"));
      const error = await run({ kind: "score", uploadId }).catch((e: unknown) => e);
      expect(JSON.stringify([error, (error as Error).message, (error as Error).stack, (error as Error).cause, await failure(), logged])).not.toContain("hunter2");
    });

    it("sets a future-dated report aside until its time comes and scores the rest", async () => {
      await f.upload();
      const { uploadId } = await f.upload();
      await f.c.runs.updateOne({ runId: "1" }, { $set: { executedAt: new Date(Date.now() + 30 * 60_000) } });
      expect(await run({ kind: "score", uploadId })).toMatchObject({ status: "scored", runs: 1 });
      expect(await f.pending()).toBe(1);
      expect(await failure()).toBeNull();
      queue.lose();
      expect(await reconciler.tick()).toMatchObject({ dispatched: 0 });
      vi.spyOn(serverClock, "read").mockResolvedValue(new Date(Date.now() + 21 * 60_000));
      expect(await reconciler.tick()).toMatchObject({ dispatched: 1 });
      expect(await drain()).toMatchObject([{ status: "scored", runs: 1 }]);
      expect((await f.c.scores.findOne())!.evidence.passes).toBe(2);
    });

    it("dead-letters a poisoned horizon and resets it", async () => {
      const { uploadId } = await f.upload();
      await claimSeries(f.db, f.series);
      await f.c.state.updateOne({}, { $set: { asOf: new Date(Date.now() + 200 * DAY) } });
      await expect(run({ kind: "score", uploadId })).rejects.toMatchObject({ code: "HORIZON_POISONED" });
      expect((await failure())!.status).toBe("dead");
      await resetSeries(f.db, f.repo._id, seriesKey(f.series));
      expect(await run({ kind: "score", uploadId })).toMatchObject({ status: "scored" });
    });

    it("leaves the marker when even the failure cannot be recorded", async () => {
      const { uploadId } = await f.upload();
      const down = new MongoNetworkError("down");
      vi.spyOn(Collection.prototype, "bulkWrite").mockImplementation(async () => {
        vi.spyOn(Collection.prototype, "findOneAndUpdate").mockRejectedValue(down);
        throw down;
      });
      await expect(run({ kind: "score", uploadId })).rejects.toMatchObject({ code: "DATABASE_UNAVAILABLE" });
      vi.restoreAllMocks();
      expect(logged.map(([, event]) => event)).toContain("scoring.failure_unrecorded");
      expect(await f.pending()).toBe(1);
      queue.lose();
      expect(await reconciler.tick()).toMatchObject({ dispatched: 0, running: 1 });
      await expire();
      expect(await reconciler.tick()).toMatchObject({ dispatched: 1 });
      expect(await drain()).toMatchObject([{ status: "deferred" }]);
      expect(await failure()).toMatchObject({ status: "retrying", code: "ATTEMPT_ABANDONED", crashes: 1 });
      await due();
      await drain(true);
      expect(await f.pending()).toBe(0);
    });
  });

  describe("reconciliation", () => {
    it("stores uploads while the queue is down and scores them once it returns", async () => {
      queue.down = true;
      const results = [await f.upload(), await f.upload({ failed: true })];
      expect(results.map(result => result.status)).toEqual(["stored", "stored"]);
      expect(await f.pending()).toBe(2);
      await expect(reconciler.tick()).rejects.toMatchObject({ code: "QUEUE_UNAVAILABLE" });
      queue.down = false;
      expect(await reconciler.tick()).toMatchObject({ dispatched: 1 });
      await drain();
      expect(await f.pending()).toBe(0);
    });

    it("rebuilds lost queue state after a restart without duplicating queued work", async () => {
      await f.upload();
      await f.upload({ meta: { job: "lint" } });
      queue.lose();
      await newReconciler().tick();
      await newReconciler().tick();
      expect(queue.jobs.size).toBe(2);
      await drain();
      expect(await f.pending()).toBe(0);
      expect(await reconciler.tick()).toMatchObject({ dispatched: 0 });
    });

    it("resumes after a worker died mid-batch", async () => {
      const { uploadId } = await f.upload({ names: Array.from({ length: 501 }, (_, i) => "t" + i) });
      const scores = f.db.collection("scores");
      const write = scores.bulkWrite.bind(scores);
      let calls = 0;
      vi.spyOn(Collection.prototype, "bulkWrite").mockImplementation((...args) => ++calls === 2 ? new Promise(() => {}) : write(...args));
      void run({ kind: "score", uploadId }).catch(() => {}); // never finishes, never reports
      await vi.waitFor(() => expect(calls).toBe(2), { timeout: 10_000 });
      vi.restoreAllMocks();
      queue.lose();
      expect(await f.pending()).toBe(1);
      processor = newProcessor();
      // Its lease protects it for a minute. Then it is counted once and the work starts again.
      expect(await reconciler.tick()).toMatchObject({ dispatched: 0, running: 1 });
      await expire();
      await reconciler.tick();
      expect(await drain()).toMatchObject([{ status: "deferred" }]);
      await due();
      queue.lose();
      await reconciler.tick();
      expect(await drain()).toMatchObject([{ status: "scored", tests: 501 }]);
      expect(await f.c.scores.countDocuments({ generation: 2 })).toBe(501);
    }, 30_000);

    it("pages past failing series so they cannot starve newer work", async () => {
      const seriesCount = 12;
      for (let i = 0; i < seriesCount; i++) {
        for (let k = 0; k < 3; k++) await f.upload({ meta: { job: "job-" + i } });
      }
      queue.lose();
      const now = new Date();
      const all = Array.from({ length: seriesCount }, (_, i) => seriesKey({ ...f.series, job: "job-" + i }))
        .sort((a, b) => a.toString("hex") < b.toString("hex") ? -1 : 1);
      // Everything except the last series in index order is backing off or dead.
      const later = new Date(+now + 30 * 60_000);
      await f.c.failures.insertMany(all.slice(0, -1).map((seriesId, i) => ({ _id: { seriesId, kind: "score" as const }, repoId: f.repo._id,
        status: i % 2 ? "dead" as const : "retrying" as const, category: "database" as const, code: "X", failures: 1, crashes: 0, deferrals: 0,
        nextAttemptAt: later, firstFailedAt: now, lastFailedAt: now, expiresAt: later })));
      reconciler = newReconciler({ pageSize: 5 });
      const reports = [await reconciler.tick(), await reconciler.tick(), await reconciler.tick()];
      expect(reports.map(report => report.scanned)).toEqual([5, 5, 2]);
      expect(reports.map(report => report.dispatched)).toEqual([0, 0, 1]);
      const [entry] = queue.jobs.values();
      expect((await f.c.runs.findOne({ _id: new ObjectId((entry!.job as { uploadId: string }).uploadId) }))!.seriesId!.toString("hex"))
        .toBe(all.at(-1)!.toString("hex"));
      // The next pass starts over, so a series whose backoff ends is not forgotten.
      await due();
      expect(await reconciler.tick()).toMatchObject({ scanned: 5, dispatched: 3, dead: 2 });
    });

    it("reads one index entry per series, however many runs are pending", async () => {
      await f.upload();
      const seed = (await f.c.runs.findOne())!;
      await f.c.runs.insertMany(Array.from({ length: 300 }, (_, i) => ({ ...seed, _id: new ObjectId(), runId: String(100 + i) })));
      await f.upload({ meta: { job: "zzz" } });
      await f.c.runs.insertMany(Array.from({ length: 50 }, (_, i) => ({ ...seed, _id: new ObjectId(), runId: String(500 + i), executedAt: new Date(Date.now() + 200 * DAY) })));
      await f.db.command({ profile: 2 });
      await reconciler.tick();
      await f.db.command({ profile: 0 });
      const seeks = await f.db.collection("system.profile").find({ ns: f.db.databaseName + ".runs", "command.hint": "series_requests" }).toArray();
      expect(seeks).toHaveLength(4); // One per series, then the end of the repository and of the index.
      expect(seeks.map(entry => entry.keysExamined)).toEqual([1, 1, 0, 0]);
      expect(Math.max(...seeks.map(entry => entry.docsExamined))).toBe(0); // Reports can be large.
    });

    it("backfills legacy runs in bounded steps, pending or not", async () => {
      await f.upload();
      const seed = (await f.c.runs.findOne())!;
      delete seed.seriesId;
      delete seed.scoringPendingAt;
      await f.c.runs.deleteMany({});
      await f.c.runs.insertMany(Array.from({ length: 600 }, (_, i) => ({ ...seed, _id: new ObjectId(), runId: String(100 + i) })));
      const other = await f.register("456");
      await f.c.runs.insertOne({ ...seed, _id: new ObjectId(), repoId: other._id });
      queue.lose();
      reconciler = newReconciler({ backfillPages: 1 });
      await reconciler.tick();
      expect(await f.c.runs.countDocuments({ seriesId: { $exists: false } })).toBe(351);
      for (let i = 0; i < 8; i++) await reconciler.tick();
      expect(await f.c.runs.countDocuments({ seriesId: { $exists: false } })).toBe(0);
      await drain();
      expect(await f.pending()).toBe(0);
      expect(await f.pending(other._id)).toBe(0);
    }, 30_000);

    it("skips paused repositories until they resume", async () => {
      const { uploadId } = await f.upload();
      await pauseScoring(f.db, f.repo._id);
      expect(await run({ kind: "score", uploadId })).toMatchObject({ status: "paused" });
      queue.lose();
      expect(await reconciler.tick()).toMatchObject({ dispatched: 0, paused: 1 });
      await resumeScoring(f.db, f.repo._id);
      await reconciler.tick();
      expect(await drain()).toMatchObject([{ status: "scored" }]);
    });

    it("scores a repository that was purged and used again", async () => {
      await f.upload({ failed: true });
      await drain();
      await f.c.failures.insertOne({ _id: { seriesId: seriesKey(f.series), kind: "score" }, repoId: f.repo._id, status: "dead", category: "corrupt", code: "X",
        failures: 1, crashes: 0, deferrals: 0, nextAttemptAt: new Date(), firstFailedAt: new Date(), lastFailedAt: new Date(), expiresAt: new Date(Date.now() + DAY) });
      await purgeRepositoryStorage(f.db, "123", { execute: true, yes: true, confirmation: "123" });
      await f.upload();
      expect(await drain()).toMatchObject([{ status: "scored" }]);
      expect((await f.c.scores.find().toArray()).map(row => row.evidence)).toMatchObject([{ failures: 0, passes: 1 }]);
    });
  });

  describe("freshness", () => {
    async function agedSeries(job: string) {
      const past = new Date(Date.now() - 89 * DAY).toISOString();
      await f.upload({ failed: true, meta: { job, executedAt: past } });
      await f.upload({ failed: true, meta: { job } });
      await f.upload({ meta: { job } });
    }
    const advance = () => {
      const later = new Date(Date.now() + 2 * DAY);
      vi.spyOn(serverClock, "read").mockResolvedValue(later);
    };

    it("refreshes expired windows once, and never acknowledges uploads", async () => {
      await agedSeries("a");
      await agedSeries("b");
      await drain();
      expect(await f.c.scores.countDocuments({ classification: "flaky" })).toBe(2);
      expect(await reconciler.tick()).toMatchObject({ refreshed: 0 });
      advance();
      const extra = await f.upload({ failed: true, meta: { job: "a" } });
      queue.lose();
      expect(await reconciler.tick()).toMatchObject({ refreshed: 2 });
      expect(await reconciler.tick()).toMatchObject({ refreshed: 2 }); // still queued, so no new jobs
      const refreshes = [...queue.jobs].filter(([, { job }]) => job.kind === "refresh");
      expect(refreshes).toHaveLength(2);
      for (const [, { job }] of refreshes) expect(await run(job)).toMatchObject({ status: "refreshed", tests: 1 });
      expect((await f.c.runs.findOne({ _id: new ObjectId(extra.uploadId) }))!.scoringPendingAt).toBeInstanceOf(Date);
      expect(await f.c.scores.countDocuments({ classification: "flaky" })).toBe(1); // "a" now has the extra failure
      queue.lose();
      expect(await reconciler.tick()).toMatchObject({ refreshed: 0 });
    });

    it("does not let a failing refresh hide or repeat work", async () => {
      await agedSeries("a");
      await drain();
      advance();
      await rejectScores({ modelVersion: -1 });
      await reconciler.tick();
      const [entry] = queue.jobs.values();
      await expect(run(entry!.job)).rejects.toMatchObject({ code: "DOCUMENT_REJECTED" });
      queue.lose();
      expect(await reconciler.tick()).toMatchObject({ refreshed: 0 });
      expect(await failure()).toMatchObject({ _id: { kind: "refresh" }, status: "dead" });
    });
  });

  describe("scheduling", () => {
    it("doubles the interval while a dependency is down, up to five minutes", () => {
      expect([0, 1, 2, 3, 9].map(failures => nextInterval(30_000, failures))).toEqual([30_000, 60_000, 120_000, 240_000, 300_000]);
    });

    it("runs at start, survives an outage, and finishes its pass before stopping", async () => {
      queue.down = true;
      const { uploadId } = await f.upload();
      reconciler = newReconciler({ intervalMs: 5 });
      reconciler.start();
      await vi.waitFor(() => expect(logged.filter(([, event]) => event === "scoring.reconcile_failed").length).toBeGreaterThan(1));
      queue.down = false;
      await vi.waitFor(() => expect([...queue.jobs.values()]).toMatchObject([{ job: { uploadId } }]));
      let release!: () => void;
      const blocked = new Promise<void>(resolve => { release = resolve; });
      const entered = vi.fn();
      vi.spyOn(queue, "prepare").mockImplementation(() => { entered(); return blocked; });
      await vi.waitFor(() => expect(entered).toHaveBeenCalled());
      let stopped = false;
      const stopping = reconciler.stop().then(() => { stopped = true; });
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(stopped).toBe(false);
      release();
      await stopping;
      const calls = entered.mock.calls.length;
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(entered).toHaveBeenCalledTimes(calls);
    });
  });
});
