import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Redis } from "ioredis";
import type { MongoClient } from "mongodb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueueDispatcher } from "../src/queue/dispatcher.js";
import { scoringStatus } from "../src/scoring/status.js";
import { assertDisposable, localRedisUrl, uniquePrefix } from "./redis.js";
import { requireInCi, scoringFixture, type Fixture } from "./scoring-fixture.js";
import { localTestUri, makeTestClient } from "./test-db.js";

// Stops and starts the Redis server itself. Runs only in the release-candidate workflow, which names
// the container that it created for this.
const container = process.env.REDIS_TEST_CONTAINER;
const mongoUri = container ? requireInCi("MONGODB_TEST_URI") : undefined, redisTestUrl = container ? requireInCi("REDIS_TEST_URL") : undefined;
const workerEntry = fileURLToPath(new URL("../src/worker.ts", import.meta.url));

describe.skipIf(!container || !mongoUri || !redisTestUrl)("a Redis server that goes away", () => {
  const redisUrl = redisTestUrl ? localRedisUrl(redisTestUrl) : "";
  function docker(action: "stop" | "start") {
    // Redis would otherwise save on the way down. The setting does not survive a restart.
    if (action === "stop") execFileSync("docker", ["exec", container!, "redis-cli", "CONFIG", "SET", "save", ""], { stdio: "ignore" });
    execFileSync("docker", [action, container!], { stdio: "ignore" });
  }
  let client: MongoClient, f: Fixture, dispatcher: QueueDispatcher, prefix: string, worker: ChildProcess | undefined;

  beforeEach(async () => {
    const redis = new Redis(redisUrl, { maxRetriesPerRequest: null });
    try { await assertDisposable(redis); } finally { redis.disconnect(); }
    prefix = uniquePrefix();
    dispatcher = new QueueDispatcher(redisUrl, { prefix, log: () => {} });
    await dispatcher.prepare();
    client = await makeTestClient(localTestUri(mongoUri!)).connect();
    f = await scoringFixture(client, dispatcher);
  });
  afterEach(async () => {
    worker?.kill("SIGKILL");
    await dispatcher.close();
    docker("stop"); // Leaves an empty server behind for the next test.
    docker("start");
    await f.drop();
    await client.close();
  }, 60_000);

  function start() {
    worker = spawn(process.execPath, ["--import", "tsx", workerEntry], { stdio: "ignore", env: {
      PATH: process.env.PATH, REDIS_URL: redisUrl, SCORING_QUEUE_PREFIX: prefix, MONGODB_URI: `${mongoUri!.replace(/\/$/, "")}/${f.db.databaseName}`,
    } });
    return worker;
  }
  const drained = (timeout: number) => vi.waitFor(async () => expect(await f.pending()).toBe(0), { timeout, interval: 100 });

  it("accepts uploads during the outage and scores them after a restart that lost every job", async () => {
    start();
    await f.upload();
    await drained(30_000);
    docker("stop");
    for (let i = 0; i < 20; i++) expect((await f.upload()).status).toBe("stored");
    expect(await f.pending()).toBe(20);
    expect(worker?.exitCode).toBeNull();
    docker("start");
    await drained(60_000);
    expect((await f.c.scores.findOne())?.evidence.eligible).toBe(21); // Each upload counted once.
  }, 180_000);

  it("works off a backlog although its worker is killed again and again", async () => {
    const jobs = 40;
    for (let i = 0; i < 200; i++) await f.upload({ meta: { job: "job" + i % jobs } });
    // Each dead worker keeps the only global slot until BullMQ declares its job stalled, up to 90 s.
    for (let crash = 0; crash < 3; crash++) {
      const before = await f.pending(), running = start();
      await vi.waitFor(async () => expect(await f.pending()).toBeLessThan(before), { timeout: 150_000, interval: 5 });
      const exited = new Promise(resolve => running.once("exit", resolve));
      running.kill("SIGKILL");
      await exited;
    }
    start();
    await drained(240_000); // A killed attempt keeps its series for a minute, then backs off.
    expect(await f.c.scores.countDocuments({ "evidence.eligible": 5 })).toBe(jobs);
    expect(await scoringStatus(f.db)).toMatchObject({ pendingUploads: 0, deadSeries: 0 });
  }, 900_000);
});
