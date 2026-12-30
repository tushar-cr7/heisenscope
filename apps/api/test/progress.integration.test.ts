import { randomBytes } from "node:crypto";
import { Binary, ObjectId, type MongoClient } from "mongodb";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WorkerActivity } from "../src/scoring/activity.js";
import { assessWorker, ProgressTracker } from "../src/scoring/health.js";
import { ScoringProcessor } from "../src/scoring/processor.js";
import { RECONCILE_INTERVAL_MS, Reconciler } from "../src/scoring/reconcile.js";
import { MemoryQueue } from "./memory-queue.js";
import { requireInCi, scoringFixture, type Fixture } from "./scoring-fixture.js";
import { makeTestClient } from "./test-db.js";

const uri = requireInCi("MONGODB_TEST_URI");

/** The real reconciler and tracker, put together as the worker does it, on a clock of their own. */
describe.skipIf(!uri)("stall detection over whole sweeps", () => {
  let client: MongoClient, f: Fixture, queue: MemoryQueue, now: number, progress: ProgressTracker;
  beforeEach(async () => {
    client = await makeTestClient(uri!).connect();
    f = await scoringFixture(client);
    queue = new MemoryQueue();
    now = 0;
    progress = new ProgressTracker(() => now);
  });
  afterEach(async () => { await f.drop(); await client.close(); });

  const log = () => {};
  const worker = (pageSize?: number) => new Reconciler({ db: f.db, dispatcher: queue, log, ...(pageSize && { pageSize }) });
  const ready = () => assessWorker({ stopping: false, consuming: true, database: true, queue: true, schema: "ready", lastReconciledMs: 0, reconcileIntervalMs: RECONCILE_INTERVAL_MS, stalled: progress.stalled });
  async function passes(reconciler: Reconciler, count: number) {
    const dispatched: number[] = [];
    for (let i = 0; i < count; i++) {
      now += RECONCILE_INTERVAL_MS;
      const report = await reconciler.tick();
      dispatched.push(report.dispatched);
      progress.passed(report);
    }
    return dispatched;
  }
  /** That many series, each with one waiting upload. */
  async function seed(series: number) {
    await f.upload();
    const run = (await f.c.runs.findOneAndDelete({}))!;
    await f.c.runs.insertMany(Array.from({ length: series }, (_, i) => ({ ...run, _id: new ObjectId(), runId: String(1_000 + i), seriesId: new Binary(randomBytes(16)) })));
  }

  // The independent review's reproduction (HS-211B): exactly one page of work, and it stayed ready.
  it("reports a worker that has 100 waiting series and scores none of them", async () => {
    await seed(100);
    const dispatched = await passes(worker(), 14);
    expect(dispatched.slice(0, 4)).toEqual([100, 0, 100, 0]);
    expect(await f.pending()).toBe(100);
    expect(ready()).toEqual({ ready: false, reasons: ["STALLED"] });
  });

  it.each([1, 4, 5, 6, 10, 15, 16])("reports it with %i waiting series and pages of 5", async series => {
    await seed(series);
    await passes(worker(5), 9);
    expect(progress.stalled).toBe(false); // Four minutes are not enough.
    await passes(worker(5), 5);
    expect(progress.stalled).toBe(true);
  });

  it("recovers with the first scored batch and stays ready once everything is done", async () => {
    for (let i = 0; i < 5; i++) await f.upload({ meta: { job: "job" + i } });
    const reconciler = worker(5), processor = new ScoringProcessor({ db: f.db, activity: new WorkerActivity(f.db), dispatcher: queue, log });
    await passes(reconciler, 14);
    expect(ready().ready).toBe(false);
    await queue.drain(async job => {
      const result = await processor.process(job);
      if (result.batches) progress.scored(); // As the runtime does.
      return result;
    }, true);
    expect([await f.pending(), ready().ready]).toEqual([0, true]);
    await passes(reconciler, 30);
    expect(ready()).toEqual({ ready: true, reasons: [] });
  });

  it("does not blame the worker for work that became paused", async () => {
    await seed(10);
    const reconciler = worker(5);
    await passes(reconciler, 3);
    await f.c.repos.updateOne({}, { $set: { scoringPausedAt: new Date() } });
    await passes(reconciler, 20);
    expect(progress.stalled).toBe(false);
  });
});
