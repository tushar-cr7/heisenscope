import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { MongoClient } from "mongodb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closedPort } from "./ports.js";
import { requireInCi, scoringFixture, type Fixture } from "./scoring-fixture.js";
import { localTestUri, makeTestClient } from "./test-db.js";

const testUri = requireInCi("MONGODB_TEST_URI");
const entry = (name: string) => fileURLToPath(new URL(`../src/${name}.ts`, import.meta.url));

/** The API and the worker as a host runs them: started with node, asked for their health, stopped
 * with SIGTERM. */
describe.skipIf(!testUri)("the service processes", () => {
  let client: MongoClient, f: Fixture, child: ChildProcess | undefined, output = "";
  beforeEach(async () => { client = await makeTestClient(testUri!).connect(); f = await scoringFixture(client); });
  afterEach(async () => {
    child?.kill("SIGKILL");
    await f.drop();
    await client.close();
  });

  function start(name: string, env: Record<string, string>) {
    output = "";
    const next = spawn(process.execPath, ["--import", "tsx", "--import", new URL("deliver-signal.mjs", import.meta.url).href, entry(name)], {
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOST: "127.0.0.1", ...env }, stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    next.stdout!.on("data", chunk => { output += chunk; });
    next.stderr!.on("data", chunk => { output += chunk; });
    child = next;
    const exited = new Promise<number | null>(resolve => next.once("exit", resolve));
    return { exited, terminate: () => { if (process.platform === "win32") next.send("SIGTERM"); else next.kill("SIGTERM"); } };
  }
  const get = async (url: string) => { const answer = await fetch(url); return { status: answer.status, body: await answer.json() as Record<string, unknown> }; };
  const uri = () => `${localTestUri(testUri!).replace(/\/$/, "")}/${f.db.databaseName}`;

  it("runs the API, tells health from readiness, and ends cleanly on SIGTERM", async () => {
    const port = await closedPort(), { exited, terminate } = start("server", { PORT: String(port), MONGODB_URI: uri() });
    await vi.waitFor(async () => expect((await get(`http://127.0.0.1:${port}/health`)).status).toBe(200), { timeout: 15_000, interval: 100 });
    expect(await get(`http://127.0.0.1:${port}/ready`)).toEqual({ status: 200, body: { status: "ready", dependencies: { mongodb: "up", schema: "ready", queue: "unconfigured" } } });
    terminate();
    expect(await exited).toBe(0);
  }, 30_000);

  it("keeps the worker alive without Redis, reports it unready, and ends cleanly on SIGTERM", async () => {
    const port = await closedPort(), redis = await closedPort();
    const { exited, terminate } = start("worker", { WORKER_HEALTH_PORT: String(port), MONGODB_URI: uri(), REDIS_URL: `redis://127.0.0.1:${redis}` });
    await vi.waitFor(async () => expect((await get(`http://127.0.0.1:${port}/ready`)).body).toEqual({ status: "not_ready", reasons: ["QUEUE_DOWN", "NEVER_RECONCILED"] }), { timeout: 15_000, interval: 100 });
    // A host that restarted it for this would only add crashes to the outage.
    expect(await get(`http://127.0.0.1:${port}/health`)).toEqual({ status: 200, body: { status: "ok", service: "heisenscope-worker" } });
    terminate();
    expect(await exited).toBe(0);
    expect(output).toContain("worker.stopped");
    expect(await f.c.workers.countDocuments()).toBe(0);
  }, 30_000);

  it("does not start scoring when the worker's health port is taken, and exits at once", async () => {
    await f.upload();
    const occupied = createServer();
    await new Promise<void>(resolve => occupied.listen(0, "127.0.0.1", resolve));
    let seen = 0;
    const watch = setInterval(() => { void f.c.workers.countDocuments().then(count => { seen = Math.max(seen, count); }, () => {}); }, 25);
    try {
      const { port } = occupied.address() as AddressInfo, started = performance.now();
      const { exited } = start("worker", { WORKER_HEALTH_PORT: String(port), MONGODB_URI: uri(), REDIS_URL: `redis://127.0.0.1:${await closedPort()}` });
      expect(await Promise.race([exited, sleep(15_000, "still running")])).toBe(1);
      expect(performance.now() - started).toBeLessThan(15_000);
    } finally {
      clearInterval(watch);
      await new Promise(resolve => occupied.close(resolve));
    }
    expect(output).toContain("WORKER_HEALTH_PORT");
    expect(output).not.toContain("worker.started");
    expect([seen, await f.c.workers.countDocuments(), await f.pending()]).toEqual([0, 0, 1]);
  }, 30_000);

  it.each(["server", "worker"])("names the wrong setting when the %s refuses to start, and nothing else", async name => {
    const { exited } = start(name, { NODE_ENV: "production", MONGODB_URI: "mongodb://user:s3cret@db.example.invalid/app", REDIS_URL: "redis://127.0.0.1:1" });
    expect(await exited).toBe(1);
    expect(output).toContain("Invalid environment configuration: MONGODB_URI");
    expect(output).not.toContain("s3cret");
    expect(output).not.toContain("example.invalid");
  }, 30_000);
});
