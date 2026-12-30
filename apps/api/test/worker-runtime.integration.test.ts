import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { MongoClient } from "mongodb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { collections } from "../src/db/collections.js";
import { QueueDispatcher } from "../src/queue/dispatcher.js";
import { serverClock } from "../src/scoring/context.js";
import { WorkerActivity } from "../src/scoring/activity.js";
import { scoringStatus } from "../src/scoring/status.js";
import { startWorker, type WorkerRuntime } from "../src/worker-runtime.js";
import { closedPort } from "./ports.js";
import { requireInCi, scoringFixture, type Fixture } from "./scoring-fixture.js";
import { localTestUri, makeTestClient } from "./test-db.js";

const testUri = requireInCi("MONGODB_TEST_URI");
const workerEntry = fileURLToPath(new URL("../src/worker.ts", import.meta.url));

function spawnWorker(env: Record<string, string>) {
  const child = spawn(process.execPath, ["--import", "tsx", workerEntry], {
    // Only what Node needs. The developer's own configuration must not reach the test.
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env }, stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { output += chunk; });
  const exited = new Promise<number | null>(resolve => child.once("exit", resolve));
  return { child, exited, output: () => output };
}

describe("worker configuration", () => {
  it.each([
    ["REDIS_URL", { MONGODB_URI: "mongodb://user:s3cret@127.0.0.1:1/app" }],
    ["MONGODB_URI", { REDIS_URL: "redis://:s3cret@127.0.0.1:1" }],
  ])("refuses to start without %s and does not print the other value", async (missing, env) => {
    const { exited, output } = spawnWorker(env);
    expect(await exited).toBe(1);
    expect(output()).toContain(missing);
    expect(output()).not.toContain("s3cret");
  }, 30_000);
});

describe.skipIf(!testUri)("what a heartbeat says", () => {
  let client: MongoClient, f: Fixture;
  beforeEach(async () => { client = await makeTestClient(testUri!).connect(); f = await scoringFixture(client); });
  afterEach(async () => { await f.drop(); await client.close(); });

  it("keeps the last reconciliation and the last score apart from being alive", async () => {
    const worker = new WorkerActivity(f.db);
    await worker.heartbeat();
    expect(await scoringStatus(f.db)).toMatchObject({ liveWorkers: 1, lastReconciledMs: null, lastProgressMs: null, stalledWorkers: 0, attention: { NEVER_RECONCILED: 1 } });
    await worker.begin(f.repo._id);
    await worker.heartbeat({ lastReconciledMs: 5_000, lastProgressMs: null, stalled: false });
    let status = await scoringStatus(f.db);
    expect(status).toMatchObject({ activeWorkers: 1, lastProgressMs: null, attention: {} }); // Still working on its repository.
    expect(status.lastReconciledMs).toBeGreaterThanOrEqual(5_000);
    await worker.heartbeat({ lastReconciledMs: 1_000, lastProgressMs: 400_000, stalled: true });
    status = await scoringStatus(f.db);
    expect(status).toMatchObject({ liveWorkers: 1, stalledWorkers: 1, attention: { STALLED_WORKERS: 1 } });
    expect(status.lastProgressMs).toBeGreaterThanOrEqual(400_000);
  });
});

describe.skipIf(!testUri)("worker without Redis", () => {
  const uri = testUri ? localTestUri(testUri) : "";
  let client: MongoClient, workerClient: MongoClient, f: Fixture, redisUrl: string;
  let runtime: WorkerRuntime | undefined, child: ChildProcess | undefined;
  const log = vi.fn();

  beforeEach(async () => {
    client = await makeTestClient(uri).connect();
    workerClient = makeTestClient(uri);
    f = await scoringFixture(client);
    redisUrl = `redis://127.0.0.1:${await closedPort()}`;
    log.mockClear();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    child?.kill("SIGKILL");
    await runtime?.shutdown();
    runtime = child = undefined;
    await f.drop();
    await workerClient.close();
    await client.close();
  });
  const start = () => { runtime = startWorker({ client: workerClient, db: workerClient.db(f.db.databaseName), redisUrl, log }); return runtime; };

  it("stores uploads at normal speed while Redis is down", async () => {
    const dispatcher = new QueueDispatcher(redisUrl, { log });
    const g = await scoringFixture(client, dispatcher);
    try {
      const started = performance.now();
      expect((await g.upload()).status).toBe("stored");
      expect(performance.now() - started).toBeLessThan(1_500);
      expect(await g.pending()).toBe(1);
    } finally {
      await g.drop();
      await dispatcher.close();
    }
  });

  it("stays up, reports itself unready and keeps the work pending", async () => {
    await f.upload();
    const { snapshot } = start();
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith("warn", "scoring.reconcile_failed", expect.objectContaining({ code: "QUEUE_UNAVAILABLE" })), 10_000);
    await vi.waitFor(async () => expect(await f.c.workers.countDocuments()).toBe(1));
    expect(snapshot()).toMatchObject({
      ready: false, queue: false, database: true, schema: "ready", reasons: ["QUEUE_DOWN", "NEVER_RECONCILED"], scored: 0, lastReconciledMs: null, lastProgressMs: null,
    });
    expect(await f.pending()).toBe(1);
    // Its heartbeat is fresh all the while, and the operator is told not to trust it.
    expect(await scoringStatus(f.db)).toMatchObject({ liveWorkers: 1, pendingUploads: 1, lastReconciledMs: null, attention: { NEVER_RECONCILED: 1 } });
  });

  it("names an index conflict as the reason that nothing is scored", async () => {
    await f.c.runs.dropIndex("series_recent");
    await f.c.runs.createIndex({ repoId: 1, variant: 1, workflow: 1, job: 1, executedAt: -1 }, { name: "series_recent" });
    const { snapshot } = start();
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith("warn", "scoring.reconcile_failed", expect.objectContaining({ code: "SCHEMA_CONFLICT" })), 10_000);
    await vi.waitFor(() => expect(snapshot()).toMatchObject({ ready: false, database: true, schema: "conflict", reasons: expect.arrayContaining(["SCHEMA_CONFLICT"]) }));
  });

  it("shuts down within its deadline and removes its heartbeat", async () => {
    const worker = start();
    await vi.waitFor(async () => expect(await f.c.workers.countDocuments()).toBe(1));
    const started = performance.now();
    expect(await worker.shutdown()).toBe(true);
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(await f.c.workers.countDocuments()).toBe(0);
    await expect(collections(workerClient.db(f.db.databaseName)).repos.findOne()).rejects.toThrow(); // Closed last.
  });

  it("gives up at the deadline when a dependency never answers", async () => {
    const worker = start();
    await vi.waitFor(async () => expect(await f.c.workers.countDocuments()).toBe(1));
    vi.spyOn(serverClock, "read").mockReturnValue(new Promise(() => {}));
    vi.spyOn(workerClient, "close").mockReturnValue(new Promise(() => {}));
    expect(await worker.shutdown(200)).toBe(false);
    runtime = undefined;
    vi.restoreAllMocks();
  });

  it("survives a hard kill with every marker in place", async () => {
    await f.upload();
    const worker = spawnWorker({ MONGODB_URI: `${uri.replace(/\/$/, "")}/${f.db.databaseName}`, REDIS_URL: redisUrl });
    child = worker.child;
    await vi.waitFor(async () => expect(await f.c.workers.countDocuments()).toBe(1), { timeout: 20_000, interval: 100 });
    worker.child.kill("SIGKILL");
    await worker.exited;
    expect(await f.pending()).toBe(1);
    expect(worker.output()).toContain("worker.started");
  }, 30_000);
});
