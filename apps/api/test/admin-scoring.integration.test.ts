import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { Binary, type MongoClient, type ObjectId } from "mongodb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkerActivity, withPausedScoring } from "../src/scoring/activity.js";
import { seriesKey } from "../src/scoring/context.js";
import { ScoringError } from "../src/scoring/errors.js";
import { openAttempt } from "../src/scoring/attempts.js";
import { classifyScoringError } from "../src/scoring/errors.js";
import { scorePendingSeries } from "../src/scoring/service.js";
import { fakeRedis } from "./fake-redis.js";
import { requireInCi, scoringFixture, type Fixture } from "./scoring-fixture.js";
import { localTestUri, makeTestClient } from "./test-db.js";

const testUri = requireInCi("MONGODB_TEST_URI");
const cli = fileURLToPath(new URL("../src/admin/scoring.ts", import.meta.url));
// Every command is a process of its own.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describe.skipIf(!testUri)("scoring administration", () => {
  const uri = testUri ? localTestUri(testUri).replace(/\/$/, "") : "";
  let client: MongoClient, f: Fixture;
  beforeEach(async () => {
    client = await makeTestClient(uri).connect();
    f = await scoringFixture(client);
  });
  afterEach(async () => {
    await f.drop();
    await client.close();
  });
  async function run(args: string[], database = `${uri}/${f.db.databaseName}`, more: Record<string, string> = {}) {
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, MONGODB_URI: database, ...more };
    return promisify(execFile)(process.execPath, ["--import", "tsx", cli, ...args], { env, windowsHide: true })
      .then(result => ({ ...result, code: 0 }), (error: { stdout: string; stderr: string; code: number }) => error);
  }
  const series = () => seriesKey(f.series);
  const fail = async () => {
    const attempt = await openAttempt(f.db, { repoId: f.repo._id, seriesId: series(), kind: "score" }, "unit");
    await attempt!.fail({ category: "corrupt", code: "CORRUPT_HISTORY" });
  };

  it("reports pending work, failed series and missing workers", async () => {
    await f.upload();
    await fail();
    const { stdout } = await run(["status"]);
    expect(JSON.parse(stdout)).toMatchObject({ pendingUploads: 1, deadSeries: 1, retryingSeries: 0, liveWorkers: 0, queue: null });
  });

  it("lists failures with their context and retries only the named repository", async () => {
    await f.upload();
    await fail();
    const other = await f.register("456");
    const listed = await run(["list-failed", "--repository-id", "123"]);
    expect(JSON.parse(listed.stdout)).toMatchObject({ truncated: false, next: null, failures: [{
      seriesId: series().toString("hex"), status: "dead", category: "corrupt", code: "CORRUPT_HISTORY", workflow: "CI", job: "unit", branch: "main", variant: "linux",
    }] });
    expect(JSON.parse((await run(["retry", "--repository-id", other.githubRepoId])).stdout)).toEqual({ retried: 0 });
    expect(await f.c.failures.countDocuments()).toBe(1);
    expect(JSON.parse((await run(["retry", "--repository-id", "123"])).stdout)).toEqual({ retried: 1 });
    expect(await f.c.failures.countDocuments()).toBe(0);
    expect(await f.pending()).toBe(1);
  });

  it("lists more than 200 failures in pages, of the named repository only", async () => {
    const other = await f.register("456");
    const at = new Date(), row = (repoId: ObjectId, i: number, kind: "score" | "refresh") => ({
      _id: { seriesId: new Binary(createHash("md5").update(`${repoId.toHexString()} ${i}`).digest()), kind }, repoId, status: "dead" as const,
      category: "corrupt" as const, code: "INVALID_EVIDENCE", failures: 1, crashes: 0, deferrals: 0, firstFailedAt: at, lastFailedAt: at, expiresAt: new Date(+at + 1e9),
    });
    // Two kinds of one series are two entries, and a page may end between them.
    const mine = Array.from({ length: 201 }, (_, i) => [row(f.repo._id, i, "score"), row(f.repo._id, i, "refresh")]).flat();
    await f.c.failures.insertMany([...mine, ...Array.from({ length: 30 }, (_, i) => row(other._id, i, "score"))]);
    const list = async (...more: string[]) => JSON.parse((await run(["list-failed", "--repository-id", "123", ...more])).stdout) as
      { failures: { seriesId: string; kind: string }[]; truncated: boolean; next: string | null };
    const seen: string[] = [], sizes: number[] = [];
    let next: string | null = null;
    do {
      const page = await list(...(next ? ["--after", next] : []));
      expect(page.truncated).toBe(page.next !== null);
      sizes.push(page.failures.length);
      seen.push(...page.failures.map(entry => `${entry.seriesId}:${entry.kind}`));
      next = page.next;
    } while (next);
    expect(sizes).toEqual([200, 200, 2]);
    expect(seen.sort()).toEqual(mine.map(({ _id }) => `${_id.seriesId.toString("hex")}:${_id.kind}`).sort());
    expect((await list("--limit", "1")).failures).toHaveLength(1);
    // A position from another repository only chooses where to start among this one's entries.
    expect((await run(["list-failed", "--repository-id", "456", "--after", seen[0]!])).stdout).not.toContain(seen[0]!.slice(0, 32));
    for (const wrong of [["--limit", "0"], ["--limit", "201"], ["--after", "zz"], ["--after", "a".repeat(32) + ":drop"]]) {
      expect((await run(["list-failed", "--repository-id", "123", ...wrong])).code).toBe(1);
    }
    expect((await run(["retry", "--repository-id", "123", "--limit", "1"])).code).toBe(1);
  });

  it("resets a series so it can be scored again, and pauses and resumes", async () => {
    await f.upload();
    await scorePendingSeries(f.db, f.series);
    const args = ["--repository-id", "123", "--series-id", series().toString("hex"), "--writers-stopped"];
    const unconfirmed = await run(["reset-series", ...args.slice(0, -1)]);
    expect([unconfirmed.code, unconfirmed.stdout]).toEqual([1, ""]);
    expect(unconfirmed.stderr).toContain("--writers-stopped");
    expect([await f.pending(), await f.c.scores.countDocuments()]).toEqual([0, 1]);
    expect(JSON.parse((await run(["reset-series", ...args])).stdout)).toEqual({ requeuedRuns: 1, deletedScores: 1 });
    expect(await scorePendingSeries(f.db, f.series)).toMatchObject({ runs: 1, tests: 1 });
    await run(["pause", "--repository-id", "123"]);
    expect(await f.c.repos.countDocuments({ scoringPausedAt: { $exists: true } })).toBe(1);
    await run(["resume", "--repository-id", "123"]);
    expect(await f.c.repos.countDocuments({ scoringPausedAt: { $exists: true } })).toBe(0);
  });

  it("does not start a reset during a purge, and a resume does not end an unfinished one", async () => {
    await f.upload();
    await scorePendingSeries(f.db, f.series);
    let interrupt!: (error: Error) => void;
    const purge = withPausedScoring(f.db, f.repo._id, { kind: "purge" }, () => new Promise((_, reject) => { interrupt = reject; })).catch(() => {});
    await vi.waitFor(() => expect(interrupt).toBeDefined());
    const reset = ["reset-series", "--repository-id", "123", "--series-id", series().toString("hex"), "--writers-stopped"];
    const refused = await run(reset);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toMatch(/Another purge of this repository is running or suspended\. Process \d+ on this computer/);
    interrupt(new Error("interrupted"));
    await purge;
    expect((await run(reset)).stderr).toContain("An interrupted purge of this repository must be completed first.");
    expect([await f.pending(), await f.c.scores.countDocuments()]).toEqual([0, 1]);
    expect((await run(["resume", "--repository-id", "123"])).stderr).toContain("still keeps scoring off");
    expect(await new WorkerActivity(f.db).begin(f.repo._id)).toBe(false);
    expect(JSON.parse((await run(["status"])).stdout)).toMatchObject({ unfinishedOperations: 1 });
  });

  it("recovers an interrupted reset only with its ID", async () => {
    await f.upload();
    await scorePendingSeries(f.db, f.series);
    await withPausedScoring(f.db, f.repo._id, { kind: "reset", seriesId: series() }, () => Promise.reject(new Error("interrupted"))).catch(() => {});
    const reset = ["reset-series", "--repository-id", "123", "--series-id", series().toString("hex"), "--writers-stopped"];
    const id = /--recover ([a-f0-9]{24})/.exec((await run(reset)).stderr)?.[1];
    expect(id).toBe((await f.c.repos.findOne())!.scoringOperation!.id.toHexString());
    expect((await run([...reset, "--recover", "zz"])).code).toBe(1);
    expect((await run(["retry", "--repository-id", "123", "--recover", id!])).code).toBe(1);
    expect(JSON.parse((await run([...reset, "--recover", id!])).stdout)).toEqual({ requeuedRuns: 1, deletedScores: 1 });
    expect((await f.c.repos.findOne())!.scoringOperation).toBeUndefined();
  });

  it("reads the queue in status without writing to it", async () => {
    const redis = await fakeRedis(([name = "", key = ""]) => ["LLEN", "ZCARD"].includes(name.toUpperCase()) ? 3 :
      name.toUpperCase() === "HGET" && key === "staging:scoring:meta" ? "7" : ["HELLO", "CLIENT"].includes(name.toUpperCase()) ? "OK" : new Error("NOPERM read only"));
    try {
      const { stdout } = await run(["status"], undefined, { REDIS_URL: redis.url, SCORING_QUEUE_PREFIX: "staging" });
      expect(JSON.parse(stdout)).toMatchObject({ queue: { wait: 3, active: 3, delayed: 3, globalConcurrency: 7 } });
      expect([...new Set(redis.commands.map(args => args[0]!.toUpperCase()))].sort()).toEqual(["CLIENT", "HELLO", "HGET", "LLEN", "ZCARD"]);
    } finally {
      await redis.close();
    }
  });

  it("refuses incomplete commands and unconfirmed remote databases without printing credentials", async () => {
    const [missingSeries, badSeries, unknown, remote] = await Promise.all([
      run(["reset-series", "--repository-id", "123"]), run(["retry", "--repository-id", "123", "--series-id", "zz"]), run(["drop"]),
      run(["status"], "mongodb://user:s3cret@db.example.invalid/app"),
    ]);
    for (const result of [missingSeries, badSeries, unknown, remote]) expect(result.code).toBe(1);
    expect(remote.stderr).toContain("requires --yes");
    expect(remote.stderr).not.toContain("s3cret");
  });

  it("classifies a poisoned horizon as something an operator must fix", () => {
    expect(classifyScoringError(new ScoringError("HORIZON_POISONED"))).toMatchObject({ category: "corrupt" });
  });
});
