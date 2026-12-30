import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Queue, Worker } from "bullmq";
import { Redis } from "ioredis";
import type { MongoClient } from "mongodb";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { QueueDispatcher } from "../src/queue/dispatcher.js";
import { inspectQueue } from "../src/queue/inspect.js";
import { QUEUE_NAME } from "../src/queue/names.js";
import { seriesKey, serverClock } from "../src/scoring/context.js";
import { ScoringError } from "../src/scoring/errors.js";
import type { ScoringJob } from "../src/scoring/jobs.js";
import { retryFailedSeries } from "../src/scoring/recovery.js";
import * as service from "../src/scoring/service.js";
import { startWorker, type WorkerRuntime } from "../src/worker-runtime.js";
import { assertDisposable, cutConnections, localRedisUrl, loseKeys, ownKeys, plantSentinels, uniquePrefix } from "./redis.js";
import { requireInCi, scoringFixture, type Fixture } from "./scoring-fixture.js";
import { localTestUri, makeTestClient } from "./test-db.js";

vi.mock("../src/scoring/service.js", { spy: true });

const mongoUri = requireInCi("MONGODB_TEST_URI");
const redisTestUrl = requireInCi("REDIS_TEST_URL");
const workerEntry = fileURLToPath(new URL("../src/worker.ts", import.meta.url));
const DAY = 86_400_000;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

describe.skipIf(!mongoUri || !redisTestUrl)("BullMQ on a real Redis", () => {
  const uri = mongoUri ? localTestUri(mongoUri) : "";
  const redisUrl = redisTestUrl ? localRedisUrl(redisTestUrl) : "";
  let client: MongoClient, f: Fixture, redis: Redis, queue: Queue, dispatcher: QueueDispatcher, prefix: string;
  let runtimes: WorkerRuntime[], child: ChildProcess | undefined, sentinels: Awaited<ReturnType<typeof plantSentinels>>;
  const log = vi.fn();
  const events = (name: string) => log.mock.calls.filter(([, event]) => event === name);

  beforeAll(async () => {
    redis = new Redis(redisUrl, { maxRetriesPerRequest: null });
    await assertDisposable(redis);
    sentinels = await plantSentinels(redisUrl);
  });
  afterAll(async () => {
    try {
      await sentinels?.remove();
      if (sentinels) await assertDisposable(redis); // Nothing else was left behind either.
    } finally {
      redis.disconnect();
    }
  });
  beforeEach(async () => {
    prefix = uniquePrefix();
    queue = new Queue(QUEUE_NAME, { connection: redis, prefix });
    dispatcher = new QueueDispatcher(redisUrl, { prefix, log });
    await dispatcher.prepare();
    client = await makeTestClient(uri).connect();
    f = await scoringFixture(client, dispatcher);
    runtimes = [];
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    child?.kill("SIGKILL");
    child = undefined;
    await Promise.all(runtimes.map(runtime => runtime.shutdown(5_000)));
    await dispatcher.close();
    await queue.close();
    await loseKeys(redis, prefix);
    await f.drop();
    await client.close();
    vi.resetAllMocks();
    expect(await sentinels.damage()).toEqual([]);
  });

  function start(options: { reconcileIntervalMs?: number; lockDurationMs?: number } = {}) {
    const own = makeTestClient(uri);
    const runtime = startWorker({ client: own, db: own.db(f.db.databaseName), redisUrl, prefix, log, reconcileIntervalMs: 60_000, ...options });
    runtimes.push(runtime);
    return runtime;
  }
  const ready = (runtime: WorkerRuntime) => vi.waitFor(() => expect(runtime.snapshot()).toMatchObject({ ready: true, lastReconciledMs: expect.any(Number) }), 10_000);
  const drained = (timeout = 10_000) => vi.waitFor(async () => expect(await f.pending()).toBe(0), { timeout, interval: 20 });
  const total = async () => Object.values(await queue.getJobCounts()).reduce((sum, count) => sum + count, 0);

  it("announces an upload, scores all of its tests and leaves nothing in Redis", async () => {
    const runtime = start();
    await ready(runtime);
    await f.upload({ names: ["a", "b", "c"], failed: true });
    await drained();
    expect(await f.c.scores.countDocuments()).toBe(3);
    await vi.waitFor(async () => expect(await total()).toBe(0));
    expect(runtime.snapshot()).toMatchObject({ completed: 1, failed: 0 });
  });

  it("queues identifiers only", async () => {
    const { uploadId } = await f.upload({ failed: true });
    await vi.waitFor(async () => expect(await queue.getWaiting()).toHaveLength(1));
    const [job] = await queue.getWaiting();
    expect(job).toMatchObject({ id: "score-" + uploadId, data: { kind: "score", uploadId }, opts: { attempts: 1 } });
    expect(Object.keys(job!.data as object)).toEqual(["kind", "uploadId"]);
  });

  it("collapses repeated dispatches while queued and accepts the same ID after completion", async () => {
    const { uploadId } = await f.upload();
    const job: ScoringJob = { kind: "score", uploadId };
    await Promise.all([dispatcher.dispatch(job), dispatcher.dispatch(job), dispatcher.dispatch(job)]);
    expect(await total()).toBe(1);
    const runtime = start();
    await drained();
    await vi.waitFor(async () => expect(await total()).toBe(0));
    const before = await f.c.state.findOne({});
    await dispatcher.dispatch(job); // Redelivery after success.
    await vi.waitFor(() => expect(runtime.snapshot().completed).toBeGreaterThanOrEqual(2));
    expect(await f.c.state.findOne({})).toEqual(before);
  });

  it("also forgets failed jobs, so their IDs stay usable", async () => {
    const job: ScoringJob = { kind: "score", uploadId: "b".repeat(24) };
    const failing = new Worker(QUEUE_NAME, () => Promise.reject(new Error("no")), { connection: { url: redisUrl }, prefix });
    const failed = new Promise(resolve => failing.once("failed", resolve));
    await dispatcher.dispatch(job);
    await failed;
    await failing.close();
    expect(await total()).toBe(0);
    await dispatcher.dispatch(job);
    expect(await total()).toBe(1);
  });

  it("retries a temporary failure after its delay, without help from the reconciler", async () => {
    await ready(start());
    vi.mocked(service.scorePendingSeries).mockRejectedValueOnce(new ScoringError("CLAIM_SUPERSEDED"));
    await f.upload();
    await vi.waitFor(async () => expect(await f.c.failures.findOne({})).toMatchObject({ status: "retrying", category: "contention", failures: 0, deferrals: 1 }));
    await drained();
    await vi.waitFor(async () => expect(await f.c.failures.countDocuments()).toBe(0));
  });

  it("dead-letters a permanent failure, keeps the marker, and recovers after an operator retry", async () => {
    await ready(start({ reconcileIntervalMs: 100 }));
    vi.mocked(service.scorePendingSeries).mockRejectedValueOnce(new ScoringError("HORIZON_POISONED"));
    await f.upload();
    await vi.waitFor(async () => expect(await f.c.failures.findOne({})).toMatchObject({ status: "dead" }));
    await new Promise(resolve => setTimeout(resolve, 500)); // Several reconciliation passes.
    expect(await f.pending()).toBe(1);
    expect(service.scorePendingSeries).toHaveBeenCalledTimes(1);
    expect(await retryFailedSeries(f.db, f.repo._id)).toBe(1);
    await drained();
  });

  it("recovers uploads whose jobs were lost with Redis", async () => {
    await f.upload();
    await f.upload();
    await vi.waitFor(async () => expect(await total()).toBe(2));
    await loseKeys(redis, prefix);
    expect(await total()).toBe(0);
    await ready(start());
    await drained();
  });

  it("reconnects after its connections are cut and reconciles at once", async () => {
    const runtime = start(); // Its next scheduled pass is a minute away.
    await ready(runtime);
    await dispatcher.close();
    await f.upload(); // Not announced.
    expect(await f.pending()).toBe(1);
    // The dispatcher and both connections of the BullMQ worker.
    expect(await cutConnections(redis, prefix)).toBeGreaterThanOrEqual(3);
    await drained(15_000);
    await vi.waitFor(() => expect(runtime.snapshot().ready).toBe(true), 10_000);
  });

  it("restores the global limit after a flush and never scores two jobs at once", async () => {
    await loseKeys(redis, prefix);
    let running = 0, peak = 0;
    const original = await vi.importActual<typeof service>("../src/scoring/service.js");
    vi.mocked(service.scorePendingSeries).mockImplementation(async (...args) => {
      peak = Math.max(peak, ++running);
      await new Promise(resolve => setTimeout(resolve, 50));
      try { return await original.scorePendingSeries(...args); } finally { running--; }
    });
    await Promise.all([ready(start()), ready(start())]);
    expect(await queue.getGlobalConcurrency()).toBe(1);
    for (let i = 0; i < 6; i++) await f.upload({ meta: { variant: "v" + i } });
    await drained(20_000);
    expect(peak).toBe(1);
  }, 30_000);

  it("delivers a job again after its worker disappears", async () => {
    const taken = deferred();
    const crashed = new Worker(QUEUE_NAME, () => { taken.resolve(); return new Promise(() => {}); }, {
      connection: { url: redisUrl }, prefix, lockDuration: 1_000, skipLockRenewal: true, skipStalledCheck: true,
    });
    crashed.on("error", () => {});
    await f.upload();
    await taken.promise;
    await crashed.close(true);
    expect(await f.pending()).toBe(1);
    start({ lockDurationMs: 1_000 });
    await drained(15_000);
    expect(events("worker.job_stalled").length).toBeGreaterThan(0);
  }, 25_000);

  it("refreshes a score through the same queue once its oldest evidence expires", async () => {
    await f.upload({ meta: { executedAt: new Date(Date.now() - 89 * DAY).toISOString() } });
    await f.upload();
    await service.scorePendingSeries(f.db, f.series);
    await loseKeys(redis, prefix);
    const later = new Date(Date.now() + 2 * DAY);
    vi.spyOn(serverClock, "read").mockResolvedValue(later);
    const before = await f.c.scores.findOne({});
    await ready(start());
    await vi.waitFor(() => expect(service.refreshStaleSeries).toHaveBeenCalled(), 10_000);
    await vi.waitFor(async () => expect((await f.c.scores.findOne({}))?.generation).toBeGreaterThan(before!.generation), 10_000);
    expect(service.scorePendingSeries).toHaveBeenCalledTimes(1);
  });

  it("finishes the current job before a graceful shutdown and takes no other", async () => {
    const entered = deferred();
    const original = await vi.importActual<typeof service>("../src/scoring/service.js");
    vi.mocked(service.scorePendingSeries).mockImplementation(async (...args) => {
      entered.resolve();
      await new Promise(resolve => setTimeout(resolve, 300));
      return original.scorePendingSeries(...args);
    });
    await f.upload({ meta: { variant: "one" } });
    await f.upload({ meta: { variant: "two" } });
    const runtime = start();
    await entered.promise;
    expect(await runtime.shutdown()).toBe(true);
    expect(await f.pending()).toBe(1);
    expect((await queue.getJobCounts("active")).active).toBe(0);
  });

  it("shows the queue without changing it, even to an account that may only read", async () => {
    await queue.setGlobalConcurrency(3);
    await f.upload();
    await vi.waitFor(async () => expect(await total()).toBe(1));
    const contents = async () => Object.fromEntries(await Promise.all((await ownKeys(redis, prefix)).sort()
      .map(async key => [key, (await redis.dumpBuffer(key))?.toString("hex")] as const)));
    const before = await contents();
    const expected = { wait: 1, active: 0, delayed: 0, globalConcurrency: 3 };
    expect(await inspectQueue(redisUrl, prefix)).toEqual(expected);
    await redis.call("ACL", "SETUSER", prefix, "on", ">reader", "~*", "+@read");
    try {
      expect(await inspectQueue(redisUrl.replace("redis://", `redis://${prefix}:reader@`), prefix)).toEqual(expected);
      expect(await inspectQueue(redisUrl.replace("redis://", `redis://${prefix}:wrong@`), prefix)).toBe("denied");
    } finally {
      await redis.call("ACL", "DELUSER", prefix);
    }
    expect(await contents()).toEqual(before);
  });

  it("resumes in a new process after the first one is killed", async () => {
    const spawnWorker = () => {
      const next = spawn(process.execPath, ["--import", "tsx", workerEntry], {
        env: {
          PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, REDIS_URL: redisUrl, SCORING_QUEUE_PREFIX: prefix,
          MONGODB_URI: `${uri.replace(/\/$/, "")}/${f.db.databaseName}`,
        },
        stdio: "ignore",
      });
      child = next;
      return next;
    };
    const first = spawnWorker();
    await f.upload();
    await drained(20_000);
    const exited = new Promise(resolve => first.once("exit", resolve));
    expect(first.kill("SIGKILL")).toBe(true);
    await exited;
    // MongoDB can commit just before BullMQ acknowledges the job. SIGKILL then
    // leaves the single global slot occupied until lock expiry and a stalled check.
    const [orphan] = await queue.getActive();
    await f.upload();
    expect(await f.pending()).toBe(1);
    const replacement = spawnWorker();
    if (orphan) {
      // Allow one 60 s lock and a 30 s check, then enforce the same drain deadline.
      await vi.waitFor(async () => expect(await orphan.isActive()).toBe(false), { timeout: 100_000, interval: 100 });
    }
    await drained(20_000);
    expect(replacement.exitCode).toBeNull();
    expect((await f.c.state.findOne({ _id: seriesKey(f.series) }))?.generation).toBeGreaterThan(1);
  }, 160_000);
});
