import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Collection, MongoNetworkError, ObjectId, type MongoClient } from "mongodb";
import { localTestUri, makeTestClient } from "./test-db.js";
import { hold } from "./hold.js";
import { MemoryQueue } from "./memory-queue.js";
import { requireInCi, scoringFixture, type Fixture } from "./scoring-fixture.js";
import { validators } from "../src/db/indexes.js";
import { purgeRepositoryStorage } from "../src/db/storage.js";
import { WorkerActivity, pauseScoring, resumeScoring, withPausedScoring } from "../src/scoring/activity.js";
import { openAttempt, readWork } from "../src/scoring/attempts.js";
import { claimSeries, seriesKey, serverClock } from "../src/scoring/context.js";
import type { ScoringJob } from "../src/scoring/jobs.js";
import { loadPending } from "../src/scoring/load.js";
import { ScoringProcessor } from "../src/scoring/processor.js";
import { Reconciler } from "../src/scoring/reconcile.js";
import { resetSeries, retryFailedSeries } from "../src/scoring/recovery.js";
import { scorePendingSeries } from "../src/scoring/service.js";
import { scoringStatus } from "../src/scoring/status.js";
import { storeScores } from "../src/scoring/store.js";

const uri = requireInCi("MONGODB_TEST_URI");
const MINUTE = 60_000, DAY = 86_400_000;
// Many of these start processes or wait for real leases.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

// The defects reproduced by the independent review of HS-209, one describe block per finding.
describe.skipIf(!uri)("HS-209-R2 queue integrity", () => {
  let client: MongoClient, f: Fixture, queue: MemoryQueue, reconciler: Reconciler;
  beforeAll(async () => { client = makeTestClient(uri!); await client.connect(); });
  beforeEach(async () => {
    queue = new MemoryQueue();
    f = await scoringFixture(client, queue);
    reconciler = new Reconciler({ db: f.db, dispatcher: queue, log: () => {} });
  });
  afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); await f?.drop(); });
  afterAll(async () => { await client?.close(); });

  const worker = (options = {}) => new ScoringProcessor({ db: f.db, activity: new WorkerActivity(f.db), dispatcher: queue, log: () => {}, ...options });
  const outcome = (work: Promise<unknown>) => work.then(
    result => (result as { status?: string } | undefined)?.status ?? "done", (error: { code?: string; message: string }) => error.code ?? error.message);
  const work = (job: ScoringJob, by = worker()) => outcome(by.process(job));
  const drain = () => queue.drain(job => worker().process(job), true);
  const id = () => seriesKey(f.series);
  const reset = (recover?: ObjectId) => resetSeries(f.db, f.repo._id, id(), 200, recover);
  const purge = (recover?: ObjectId) => purgeRepositoryStorage(f.db, "123", { execute: true, yes: true, confirmation: "123", drainTimeoutMs: 200, ...(recover && { recover }) });
  /** The interrupted operation, as an operator has to name it. */
  const unfinished = async () => (await f.c.repos.findOne({ _id: f.repo._id }))!.scoringOperation!.id;
  const record = (kind: "score" | "refresh" = "score") => readWork(f.db, { repoId: f.repo._id, seriesId: id(), kind });
  /** The process is suspended or gone: no heartbeat for more than a minute. */
  const silence = () => f.c.workers.updateMany({}, { $set: { heartbeatAt: new Date(Date.now() - 61_000) } });
  const expire = () => f.c.failures.updateMany({ attempt: { $exists: true } }, { $set: { "attempt.leaseUntil": new Date(0) } });
  const due = () => f.c.failures.updateMany({ nextAttemptAt: { $exists: true } }, { $set: { nextAttemptAt: new Date(0) } });
  const isAcknowledgement = (_: unknown, update: object) => "$unset" in update;
  const isSettlement = (_: unknown, __: unknown, options: { upsert?: boolean }) => !options.upsert;
  const rejectScores = (validator: object) => f.db.command({ collMod: "scores", validator });

  describe("R1: acknowledgements and resets", () => {
    it("keeps a rebuild request that a suspended worker tries to acknowledge", async () => {
      const { uploadId } = await f.upload();
      const ack = hold("runs", "updateMany", isAcknowledgement);
      const suspended = work({ kind: "score", uploadId });
      await ack.reached;
      await silence();
      expect(await reset()).toEqual({ requeuedRuns: 1, deletedScores: 1 });
      ack.release();
      expect(await suspended).toBe("INCOMPLETE_ACKNOWLEDGEMENT");
      expect([await f.pending(), await f.c.scores.countDocuments()]).toEqual([1, 0]);
      queue.lose();
      expect(await reconciler.tick()).toMatchObject({ dispatched: 1 });
      await drain();
      expect(await f.pending()).toBe(0);
      expect((await f.c.scores.findOne())!.evidence).toMatchObject({ eligible: 1, passes: 1 });
    });

    it("keeps it even if that worker read the request after the reset had begun", async () => {
      await f.upload();
      await scorePendingSeries(f.db, f.series);
      await f.upload();
      // Resumes between the first request and the deletion, and gets as far as its acknowledgement.
      const ack = hold("runs", "updateMany", isAcknowledgement);
      const removal = hold("series_state", "deleteMany");
      const resetting = reset();
      await removal.reached;
      const suspended = outcome(scorePendingSeries(f.db, f.series));
      await ack.reached;
      removal.release();
      expect(await resetting).toMatchObject({ deletedScores: 1 });
      ack.release();
      expect(await suspended).toBe("INCOMPLETE_ACKNOWLEDGEMENT");
      expect([await f.pending(), await f.c.scores.countDocuments()]).toEqual([2, 0]);
    });

    it("keeps it if that worker starts a series the reset found without state", async () => {
      await f.upload();
      const ack = hold("runs", "updateMany", isAcknowledgement);
      let checks = 0;
      const second = hold("repos", "updateOne", () => ++checks === 2); // ownership, before the second request
      const resetting = reset();
      await second.reached;
      const suspended = outcome(scorePendingSeries(f.db, f.series));
      await ack.reached;
      second.release();
      await resetting;
      ack.release();
      expect(await suspended).toBe("INCOMPLETE_ACKNOWLEDGEMENT");
      expect(await f.pending()).toBe(1);
      expect(await scorePendingSeries(f.db, f.series)).toMatchObject({ runs: 1 });
    });

    it("gives every retained run a new revision, pending or not", async () => {
      await f.upload();
      await scorePendingSeries(f.db, f.series);
      await f.upload();
      await f.upload({ meta: { variant: "windows" } });
      await f.c.runs.updateOne({ runId: "2" }, { $unset: { scoringRevision: "" } }); // stored by an older release
      const revisions = async () => new Map((await f.c.runs.find().toArray()).map(run => [run.runId, run.scoringRevision?.toHexString()]));
      const before = await revisions();
      expect(await reset()).toMatchObject({ requeuedRuns: 2 });
      const after = await revisions();
      expect([after.get("1") !== before.get("1"), after.get("2") !== undefined, after.get("3") === before.get("3")]).toEqual([true, true, true]);
      expect(await f.pending()).toBe(3);
    });

    it("acknowledges pending runs that an older release stored without a revision", async () => {
      await f.upload();
      await f.c.runs.updateMany({}, { $unset: { scoringRevision: "" } });
      const batch = await loadPending(f.db, f.series);
      await f.upload(); // newer than the batch
      await storeScores(f.db, batch);
      expect((await f.c.runs.find({ scoringPendingAt: { $exists: true } }).toArray()).map(run => run.runId)).toEqual(["2"]);
    });

    it("can be repeated after an interruption at any step", async () => {
      for (const [collection, method] of [["series_state", "deleteMany"], ["scores", "deleteMany"], ["scoring_failures", "deleteMany"]] as const) {
        await f.upload();
        await scorePendingSeries(f.db, f.series);
        await (await openAttempt(f.db, { repoId: f.repo._id, seriesId: id(), kind: "refresh" }, "unit"))!.fail({ category: "database", code: "X" });
        const original = Collection.prototype[method] as (...args: unknown[]) => Promise<unknown>;
        vi.spyOn(Collection.prototype, method).mockImplementation(function (this: Collection, ...args: unknown[]) {
          return (this.collectionName === collection ? Promise.reject(new MongoNetworkError("down")) : original.apply(this, args)) as never;
        });
        await expect(reset()).rejects.toThrow("down");
        vi.restoreAllMocks();
        expect(await f.pending()).toBe(await f.c.runs.countDocuments());
        expect(await new WorkerActivity(f.db).begin(f.repo._id)).toBe(false); // still held
        await reset(await unfinished());
        await scorePendingSeries(f.db, f.series);
        expect((await f.c.scores.find().toArray()).map(row => row.evidence.eligible)).toEqual([await f.c.runs.countDocuments()]);
      }
    });
  });

  describe("R3: failure accounting", () => {
    it.each([["reset", () => reset()], ["purge", () => purge()]])("a late failure cannot bring back a record that a %s deleted", async (_, recover) => {
      const { uploadId } = await f.upload();
      await claimSeries(f.db, f.series);
      await f.c.state.updateOne({}, { $set: { asOf: new Date(Date.now() + DAY) } });
      const settlement = hold("scoring_failures", "findOneAndUpdate", isSettlement);
      const late = work({ kind: "score", uploadId });
      await settlement.reached;
      await expect(recover()).rejects.toMatchObject({ code: "WORKER_BUSY" }); // announced until the accounting is done
      await silence();
      await recover();
      if (!await f.c.runs.countDocuments()) await f.upload();
      settlement.release();
      expect(await late).toBe("HORIZON_POISONED");
      expect(await f.c.failures.countDocuments()).toBe(0);
      queue.lose();
      expect(await reconciler.tick()).toMatchObject({ dispatched: 1, dead: 0 });
      expect(await drain()).toMatchObject([{ status: "scored" }]);
    });

    it("an older worker cannot revive a series that a later one declared dead", async () => {
      const { uploadId } = await f.upload();
      const confirmation = hold("series_state", "updateOne");
      const older = work({ kind: "score", uploadId });
      await confirmation.reached;
      expect(await work({ kind: "score", uploadId })).toBe("busy"); // The lease keeps a second worker out.
      await rejectScores({ modelVersion: -1 });
      await expire();
      expect(await work({ kind: "score", uploadId })).toBe("deferred");
      await due();
      expect(await work({ kind: "score", uploadId })).toBe("DOCUMENT_REJECTED");
      const dead = await record();
      expect(dead).toMatchObject({ state: "dead", code: "DOCUMENT_REJECTED", failures: 1, crashes: 1 });
      confirmation.release();
      expect(await older).toBe("CLAIM_SUPERSEDED");
      expect(await record()).toEqual(dead);
      await due();
      expect(await work({ kind: "score", uploadId })).toBe("dead");
      await rejectScores(validators.scores);
      expect(await retryFailedSeries(f.db, f.repo._id)).toBe(1);
      expect(await work({ kind: "score", uploadId })).toBe("scored");
    });

    it("stopping before the first batch keeps an earlier failure and is not one itself", async () => {
      const { uploadId } = await f.upload();
      vi.spyOn(Collection.prototype, "bulkWrite").mockRejectedValueOnce(new MongoNetworkError("down"));
      expect(await work({ kind: "score", uploadId })).toBe("DATABASE_UNAVAILABLE");
      await due();
      const before = await record();
      const stopped = worker();
      stopped.stop();
      expect(await stopped.process({ kind: "score", uploadId })).toMatchObject({ status: "continued", batches: 0 });
      expect({ ...await record(), expiresAt: null }).toEqual({ ...before, expiresAt: null });
      await f.c.failures.deleteMany({});
      expect(await stopped.process({ kind: "score", uploadId })).toMatchObject({ status: "continued", batches: 0 });
      expect(await record()).toBeNull();
      expect(await f.pending()).toBe(1);
    });

    it("scoring does not settle a failed refresh, and refreshing does not settle a failed score", async () => {
      const refresh = { kind: "refresh", repoId: f.repo._id.toHexString(), seriesId: id().toString("hex") } as const;
      await f.upload({ names: ["a"], failed: true, meta: { executedAt: new Date(Date.now() - 89 * DAY).toISOString() } });
      await f.upload({ names: ["a"] });
      await scorePendingSeries(f.db, f.series);
      vi.spyOn(serverClock, "read").mockResolvedValue(new Date(Date.now() + 2 * DAY));
      await rejectScores({ modelVersion: -1 });
      expect(await work(refresh)).toBe("DOCUMENT_REJECTED");
      const { uploadId } = await f.upload({ names: ["b"] });
      expect(await work({ kind: "score", uploadId })).toBe("DOCUMENT_REJECTED");
      await rejectScores(validators.scores);
      await retryFailedSeries(f.db, f.repo._id);
      expect(await record()).toBeNull();

      const fail = async (kind: "score" | "refresh") =>
        (await openAttempt(f.db, { repoId: f.repo._id, seriesId: id(), kind }, "earlier"))!.fail({ category: "database", code: "X" });
      await fail("score");
      await fail("refresh");
      await due();
      expect(await work({ kind: "score", uploadId })).toBe("scored");
      expect([await record("score"), (await record("refresh"))?.failures]).toEqual([null, 1]);
      await fail("score");
      expect(await work(refresh)).toBe("refreshed");
      expect([(await record("score"))?.failures, await record("refresh")]).toEqual([1, null]);
    });

    it("a delayed retry and an ordinary reconciliation job cannot both account for the same work", async () => {
      const { uploadId } = await f.upload();
      const job = { kind: "score", uploadId } as const;
      vi.spyOn(Collection.prototype, "bulkWrite").mockRejectedValueOnce(new MongoNetworkError("down"));
      expect(await work(job)).toBe("DATABASE_UNAVAILABLE");
      await due();
      const confirmation = hold("series_state", "updateOne");
      const retry = work(job);
      await confirmation.reached;
      expect(await reconciler.tick()).toMatchObject({ dispatched: 0, running: 1 });
      expect(await work(job)).toBe("busy");
      // The retry is suspended for so long that the ordinary job takes over and finishes.
      await expire();
      expect(await work(job)).toBe("deferred");
      await due();
      expect(await work(job)).toBe("scored");
      expect(await record()).toBeNull();
      confirmation.release();
      expect(await retry).toBe("CLAIM_SUPERSEDED");
      expect(await record()).toBeNull();
      expect(await f.pending()).toBe(0);
    });

    it("forgets a retry once nothing is outstanding, but not a dead series", async () => {
      const { uploadId } = await f.upload();
      const settle = async (category: "database" | "corrupt") =>
        (await openAttempt(f.db, { repoId: f.repo._id, seriesId: id(), kind: "score" }, "unit"))!.fail({ category, code: "X" });
      await settle("database");
      await due();
      await scorePendingSeries(f.db, f.series);
      expect(await work({ kind: "score", uploadId })).toBe("idle");
      expect(await record()).toBeNull();
      await settle("corrupt");
      expect(await work({ kind: "score", uploadId })).toBe("dead");
      expect(await record()).toMatchObject({ state: "dead" });
    });
  });

  describe("R4: crash loops", () => {
    const child = fileURLToPath(new URL("./crashing-worker.ts", import.meta.url));
    function runWorker(jobs: ScoringJob[]) {
      const process_ = spawn(process.execPath, ["--import", "tsx", child, localTestUri(uri!), f.db.databaseName, f.repo._id.toHexString(), JSON.stringify(jobs)],
        { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }, stdio: "ignore" });
      return new Promise<number | null>(resolve => process_.once("exit", resolve));
    }

    it.each([["lost with Redis", true], ["kept by Redis", false]])("five dead processes end in one dead series, not in an outage, with jobs %s", async (_, lost) => {
      const healthy = await f.register("456");
      const { uploadId } = await f.upload();
      await f.upload({ repo: healthy }); // Queued behind the problem.
      let crashes = 0;
      for (; crashes < 8; crashes++) {
        if (lost) queue.lose();
        await reconciler.tick();
        const jobs = [...queue.jobs.values()].map(entry => entry.job);
        if (!jobs.some(job => job.kind === "score" && job.uploadId === uploadId)) break;
        expect(await runWorker(jobs)).toBe(73);
        expect(await record()).toMatchObject({ state: "running", crashes });
        // Delivered again before the lease ends: nothing is claimed and nothing is counted.
        expect(await work({ kind: "score", uploadId })).toBe("busy");
        // A restarted worker serves everyone else at once, because the series is on lease.
        queue.lose();
        const dispatched = queue.history.length;
        await reconciler.tick();
        expect(queue.history.slice(dispatched)).not.toContain("score-" + uploadId);
        await drain();
        expect(await f.pending(healthy._id)).toBe(0);
        await f.upload({ repo: healthy });

        await expire();
        // Count it once, whoever looks first.
        const looks = await Promise.all([work({ kind: "score", uploadId }), work({ kind: "score", uploadId })]);
        expect(looks).toContain(crashes < 4 ? "deferred" : "dead");
        const after = (await record())!;
        expect(after).toMatchObject({ state: crashes < 4 ? "deferred" : "dead", code: "ATTEMPT_ABANDONED", crashes: crashes + 1, failures: 0 });
        if (crashes < 4) expect((+after.nextAttemptAt! - +after.lastFailedAt!) / (30_000 * 2 ** crashes)).toBeCloseTo(1, 0);
        await due();
      }
      expect(crashes).toBe(5);
      expect((await f.c.state.findOne({ _id: id() }))!.generation).toBe(5);
      queue.lose();
      expect(await reconciler.tick()).toMatchObject({ dispatched: 1, dead: 1 }); // the healthy one
      await drain();
      expect([await f.pending(), await f.pending(healthy._id)]).toEqual([1, 0]);

      expect(await retryFailedSeries(f.db, f.repo._id)).toBe(1);
      await reconciler.tick();
      expect(await drain()).toMatchObject([{ status: "scored" }]);
      expect(await f.pending()).toBe(0);
    }, 180_000);

    it("does not charge an attempt whose upload was acknowledged before the process died", async () => {
      const { uploadId } = await f.upload();
      const settled = hold("scoring_failures", "deleteOne");
      void work({ kind: "score", uploadId });
      await settled.reached; // Dies here: scored and acknowledged, never closed.
      expect(await f.pending()).toBe(0);
      await expire();
      const next = await f.upload();
      vi.restoreAllMocks();
      expect(await work({ kind: "score", uploadId: next.uploadId })).toBe("scored");
      expect(await record()).toBeNull();
    });

    it("does not charge a clean shutdown", async () => {
      const { uploadId } = await f.upload();
      const seed = (await f.c.runs.findOne())!;
      await f.c.runs.insertMany(Array.from({ length: 60 }, (_, i) => ({ ...seed, _id: new ObjectId(), runId: String(100 + i) })));
      const stopping = worker();
      const confirmation = hold("series_state", "updateOne");
      const running = stopping.process({ kind: "score", uploadId });
      await confirmation.reached;
      stopping.stop();
      confirmation.release();
      expect(await running).toMatchObject({ status: "continued", batches: 1, runs: 50 });
      expect(await record()).toBeNull();
      expect(await f.pending()).toBe(11);
    });

    it("lets only the current owner renew, settle or release", async () => {
      const target = { repoId: f.repo._id, seriesId: id(), kind: "score" } as const;
      const first = (await openAttempt(f.db, target, "u"))!;
      expect(await openAttempt(f.db, target, "u")).toBeNull();
      expect(await first.renew()).toBe(true);
      await retryFailedSeries(f.db, f.repo._id, id()); // An operator takes the work away.
      const second = (await openAttempt(f.db, target, "u"))!;
      const owned = await record();
      expect(await first.renew()).toBe(false);
      await first.resolve();
      await first.release();
      expect(await first.fail({ category: "corrupt", code: "X" })).toBeNull();
      expect(await record()).toEqual(owned);
      expect(await second.renew()).toBe(true);
    });

    it("keeps a slow but living attempt, and stops one that lost its lease", async () => {
      const { uploadId } = await f.upload();
      const confirmation = hold("series_state", "updateOne");
      const slow = work({ kind: "score", uploadId }, worker({ leaseMs: 600 }));
      await confirmation.reached;
      await new Promise(resolve => setTimeout(resolve, 1_500));
      expect(await work({ kind: "score", uploadId })).toBe("busy");
      confirmation.release();
      expect(await slow).toBe("scored");

      const seed = (await f.c.runs.findOne())!;
      await f.c.runs.insertMany(Array.from({ length: 60 }, (_, i) => ({ ...seed, _id: new ObjectId(), runId: String(100 + i), scoringPendingAt: new Date() })));
      const last = hold("runs", "updateMany", isAcknowledgement);
      const replaced = work({ kind: "score", uploadId });
      await last.reached;
      await f.c.failures.deleteMany({});
      last.release();
      expect(await replaced).toBe("ATTEMPT_LOST");
      expect(await f.pending()).toBe(10); // The finished batch counts. The next one belongs to someone else.
    });

    it("lets one of many simultaneous attempts win", async () => {
      const target = { repoId: f.repo._id, seriesId: id(), kind: "score" } as const;
      const attempts = await Promise.all(Array.from({ length: 12 }, () => openAttempt(f.db, target, "u")));
      expect(attempts.filter(Boolean)).toHaveLength(1);
    });
  });

  describe("R5: clocks", () => {
    /** Moves this process's clock and nothing else. */
    function skew(days: number) {
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + days * DAY });
    }

    it.each([200, -200])("a worker clock %i days off changes neither a delay nor an expiry", async days => {
      const { uploadId } = await f.upload();
      vi.spyOn(Collection.prototype, "bulkWrite").mockRejectedValueOnce(new MongoNetworkError("down"));
      skew(days);
      expect(await work({ kind: "score", uploadId })).toBe("DATABASE_UNAVAILABLE");
      vi.useRealTimers();
      const { nextAttemptAt, lastFailedAt, expiresAt } = (await record())!;
      expect(+nextAttemptAt! - +lastFailedAt!).toBeGreaterThan(2_000);
      expect(+nextAttemptAt! - +lastFailedAt!).toBeLessThan(7_000);
      expect(+expiresAt - +lastFailedAt!).toBe(97 * DAY);
      expect(Math.abs(+lastFailedAt! - Date.now())).toBeLessThan(MINUTE);
      await f.c.failures.updateMany({}, { $set: { nextAttemptAt: new Date(Date.now() + 5 * MINUTE) } });
      skew(days);
      expect(await work({ kind: "score", uploadId })).toBe("deferred"); // not due, whatever this clock says
      vi.useRealTimers();
      await due();
      skew(days);
      expect(await work({ kind: "score", uploadId })).toBe("scored");
    });

    it("refuses a report from a sender 200 days ahead even if this host agrees with it", async () => {
      skew(200);
      await expect(f.upload()).rejects.toMatchObject({ code: "INVALID_REQUEST" });
      vi.useRealTimers();
      const { uploadId } = await f.upload();
      expect(await work({ kind: "score", uploadId })).toBe("scored");
      expect(await f.pending()).toBe(0);
    });

    it.each([200, -200])("stores receipt, request and expiry by the database clock when the API host is %i days off", async days => {
      const executedAt = new Date(Date.now() - 1_000).toISOString();
      skew(days);
      await f.upload({ meta: { executedAt } });
      vi.useRealTimers();
      const run = (await f.c.runs.findOne())!, test = (await f.c.tests.findOne())!;
      for (const time of [run.receivedAt, run.scoringPendingAt!, test.firstSeenAt]) expect(Math.abs(+time - Date.now())).toBeLessThan(MINUTE);
      expect(+run.expiresAt - +run.receivedAt).toBe(90 * DAY);
      expect(+test.expiresAt - +test.firstSeenAt).toBe(97 * DAY);
    });

    it("isolates implausible reports stored earlier, however many precede valid ones", async () => {
      await f.upload();
      const seed = (await f.c.runs.findOne())!, future = new Date(Date.now() + 200 * DAY);
      await f.c.runs.deleteMany({});
      // One batch holds 50, so these would fill it. Their markers are older than any other.
      await f.c.runs.insertMany(Array.from({ length: 60 }, (_, i) => ({ ...seed, _id: new ObjectId(), runId: String(100 + i), executedAt: future, scoringPendingAt: new Date(0) })));
      const { uploadId } = await f.upload();
      queue.lose();
      expect(await reconciler.tick()).toMatchObject({ dispatched: 1 });
      expect([...queue.jobs.keys()]).toEqual(["score-" + uploadId]);
      expect(await drain()).toMatchObject([{ status: "scored", runs: 1 }]);
      expect(await scoringStatus(f.db)).toMatchObject({ pendingUploads: 60, futureDatedUploads: 60 });
      expect(await reconciler.tick()).toMatchObject({ dispatched: 0 });
    });

    it("still scores a valid report whose marker was written by a skewed host", async () => {
      const { uploadId } = await f.upload();
      await f.c.runs.updateMany({}, { $set: { scoringPendingAt: new Date(Date.now() + 200 * DAY) } });
      queue.lose();
      expect(await reconciler.tick()).toMatchObject({ dispatched: 1 });
      expect(await work({ kind: "score", uploadId })).toBe("scored");
    });

    it("accepts the ordinary drift of ten minutes", async () => {
      const { uploadId } = await f.upload({ meta: { executedAt: new Date(Date.now() + 9 * 60_000).toISOString() } });
      expect(await work({ kind: "score", uploadId })).toBe("scored");
      await expect(f.upload({ meta: { executedAt: new Date(Date.now() + 11 * 60_000).toISOString() } })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    });

    it("does not wait for a stored deadline or lease that no version could have planned", async () => {
      const { uploadId } = await f.upload();
      const attempt = await openAttempt(f.db, { repoId: f.repo._id, seriesId: id(), kind: "score" }, "unit");
      const at = (ms: number) => new Date(Date.now() + ms);
      await f.c.failures.updateMany({}, { $set: { "attempt.leaseUntil": at(200 * DAY) } });
      expect((await record())!.state).toBe("expired");
      await f.c.failures.updateMany({}, { $set: { "attempt.leaseUntil": at(50_000) } });
      expect((await record())!.state).toBe("running");
      await attempt!.fail({ category: "database", code: "X" });
      await f.c.failures.updateMany({}, { $set: { nextAttemptAt: at(59 * 60_000) } });
      expect((await record())!.state).toBe("deferred");
      await f.c.failures.updateMany({}, { $set: { nextAttemptAt: at(200 * DAY) } });
      queue.lose();
      expect(await reconciler.tick()).toMatchObject({ dispatched: 1, deferred: 0 });
      expect(await work({ kind: "score", uploadId })).toBe("scored");
    });
  });

  describe("R7: destructive operations", () => {
    /** Whether a worker may score now. It withdraws at once, or the next operation would wait for it. */
    async function begin() {
      const activity = new WorkerActivity(f.db), allowed = await activity.begin(f.repo._id);
      await activity.close();
      return allowed;
    }

    it("refuses a second operation while the first one runs, and resumes only after the first", async () => {
      let release!: () => void;
      const first = withPausedScoring(f.db, f.repo._id, { kind: "purge" }, () => new Promise<void>(resolve => { release = resolve; }));
      await vi.waitFor(() => expect(release).toBeDefined());
      await expect(reset()).rejects.toMatchObject({ code: "OPERATION_IN_PROGRESS" });
      await expect(purge()).rejects.toMatchObject({ code: "OPERATION_IN_PROGRESS" });
      expect(await begin()).toBe(false);
      release();
      await first;
      expect(await begin()).toBe(true);
    });

    it("lets exactly one of several simultaneous commands through", async () => {
      await f.upload();
      let running = 0, peak = 0;
      const command = () => withPausedScoring(f.db, f.repo._id, { kind: "purge" }, async () => {
        peak = Math.max(peak, ++running);
        await new Promise(resolve => setTimeout(resolve, 100));
        running--;
      });
      const results = await Promise.all(Array.from({ length: 6 }, () => outcome(command())));
      expect(results.sort()).toEqual([...Array<string>(5).fill("OPERATION_IN_PROGRESS"), "done"]);
      expect(peak).toBe(1);
    });

    it("keeps scoring off after a failed purge until a purge completes", async () => {
      await f.upload();
      await scorePendingSeries(f.db, f.series);
      const deleteMany = Collection.prototype.deleteMany;
      vi.spyOn(Collection.prototype, "deleteMany").mockImplementation(function (this: Collection, ...args) {
        return this.collectionName === "scores" ? Promise.reject(new MongoNetworkError("down")) : deleteMany.apply(this, args);
      });
      await expect(purge()).rejects.toMatchObject({ deletedRuns: 1 });
      vi.restoreAllMocks();
      expect(await begin()).toBe(false);
      await expect(reset()).rejects.toMatchObject({ code: "OPERATION_UNFINISHED" });
      await resumeScoring(f.db, f.repo._id); // Removes an operator's pause, which this is not.
      expect(await begin()).toBe(false);
      await expect(purge()).rejects.toMatchObject({ code: "OPERATION_UNFINISHED" });
      expect(await purge(await unfinished())).toMatchObject({ deletedScores: 1, deletedTests: 1 });
      expect(await begin()).toBe(true);
    });

    it("lets the same reset or a purge finish a failed reset, and nothing else", async () => {
      await f.upload();
      const other = seriesKey({ ...f.series, variant: "windows" });
      const fail = () => withPausedScoring(f.db, f.repo._id, { kind: "reset", seriesId: id() }, () => Promise.reject(new Error("interrupted")));
      await expect(fail()).rejects.toThrow("interrupted");
      for (const recover of [undefined, await unfinished()]) {
        await expect(resetSeries(f.db, f.repo._id, other, 200, recover)).rejects.toMatchObject({ code: "OPERATION_UNFINISHED" });
      }
      expect(await begin()).toBe(false);
      expect(await reset(await unfinished())).toMatchObject({ requeuedRuns: 1 });
      expect(await begin()).toBe(true);
      await expect(fail()).rejects.toThrow("interrupted");
      await purge(await unfinished());
      expect((await f.c.repos.findOne())!.scoringOperation).toBeUndefined();
    });

    it("keeps the pause of an unfinished operation when its repetition cannot start", async () => {
      await expect(withPausedScoring(f.db, f.repo._id, { kind: "purge" }, () => Promise.reject(new Error("interrupted")))).rejects.toThrow();
      await f.c.workers.insertOne({ _id: "busy", heartbeatAt: new Date(), activeRepoId: f.repo._id });
      await expect(purge(await unfinished())).rejects.toMatchObject({ code: "WORKER_BUSY" });
      await f.c.workers.deleteMany({});
      expect(await begin()).toBe(false);
      await purge(await unfinished());
      expect(await begin()).toBe(true);
    });

    it("keeps the operator's pause apart from the one an operation needs", async () => {
      await pauseScoring(f.db, f.repo._id);
      await purge();
      expect(await begin()).toBe(false);
      await resumeScoring(f.db, f.repo._id);
      expect(await begin()).toBe(true);
      await withPausedScoring(f.db, f.repo._id, { kind: "purge" }, async () => {
        await pauseScoring(f.db, f.repo._id);
        await resumeScoring(f.db, f.repo._id);
        expect(await begin()).toBe(false);
      });
      expect(await begin()).toBe(true);
    });

    it.each([
      ["before its next step stops there", true, "OPERATION_LOST"],
      ["during its last step does not report success", false, "OPERATION_LOST"],
    ])("a command whose hold was removed by hand %s, and never resumes scoring for its successor", async (_, more, expected) => {
      let resume!: () => void, successor!: () => void;
      const suspended = outcome(withPausedScoring(f.db, f.repo._id, { kind: "purge" }, async checkpoint => {
        await new Promise<void>(resolve => { resume = resolve; });
        if (more) await checkpoint();
      }));
      await vi.waitFor(() => expect(resume).toBeDefined());
      await f.c.repos.updateOne({}, { $unset: { scoringOperation: "" } });
      const second = outcome(withPausedScoring(f.db, f.repo._id, { kind: "purge" }, () => new Promise<void>(resolve => { successor = resolve; })));
      await vi.waitFor(() => expect(successor).toBeDefined());
      resume();
      expect(await suspended).toBe(expected);
      expect(await begin()).toBe(false);
      successor();
      expect(await second).toBe("done");
      expect(await begin()).toBe(true);
    });
  });
});
