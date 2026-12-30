import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Collection, MongoNetworkError, ObjectId, type MongoClient } from "mongodb";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { purgeRepositoryStorage } from "../src/db/storage.js";
import { IngestService } from "../src/ingest/service.js";
import { seriesKey } from "../src/scoring/context.js";
import { withPausedScoring } from "../src/scoring/activity.js";
import { resetSeries } from "../src/scoring/recovery.js";
import { scorePendingSeries } from "../src/scoring/service.js";
import { hold } from "./hold.js";
import { requireInCi, scoringFixture, uploadBody, type Fixture } from "./scoring-fixture.js";
import { localTestUri, makeTestClient } from "./test-db.js";

const uri = requireInCi("MONGODB_TEST_URI");
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

// HS-211B-R1: a purge or reset is maintenance. It starts once every admitted upload has ended, keeps
// new ones out, and is never replaced while the process that runs it could still go on.
describe.skipIf(!uri)("destructive maintenance", () => {
  let client: MongoClient, f: Fixture, child: ChildProcess | undefined;
  beforeAll(async () => { client = await makeTestClient(uri!).connect(); });
  afterAll(async () => { await client?.close(); });
  beforeEach(async () => { f = await scoringFixture(client); });
  afterEach(async () => { vi.restoreAllMocks(); child?.kill("SIGKILL"); child = undefined; await f?.drop(); });

  const purge = (recover?: ObjectId, drainTimeoutMs = 300) =>
    purgeRepositoryStorage(f.db, "123", { execute: true, yes: true, confirmation: "123", drainTimeoutMs, ...(recover && { recover }) });
  const reset = (recover?: ObjectId) => resetSeries(f.db, f.repo._id, seriesKey(f.series), 300, recover);
  const outcome = (work: Promise<unknown>) => work.then(result => (result as { status?: string } | undefined)?.status ?? "done", (error: { code?: string }) => error.code ?? String(error));
  const counts = async () => [await f.c.runs.countDocuments(), await f.c.tests.countDocuments()];
  const operation = async () => (await f.c.repos.findOne({ _id: f.repo._id }))!.scoringOperation;
  const admitted = async () => (await f.c.repos.findOne({ _id: f.repo._id }))!.activeUploads;
  /** What ended ownership before: the lease of the running command lies in the past. */
  const expire = () => f.c.repos.updateOne({ _id: f.repo._id, scoringOperation: { $exists: true } }, { $set: { "scoringOperation.leaseUntil": new Date(0) } });

  /** Start a purge or an upload in another process and wait until it hangs in front of its write. */
  async function elsewhere(kind: "purge" | "upload") {
    const next = child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("held-writer.ts", import.meta.url)), localTestUri(uri!), f.db.databaseName, f.repo._id.toHexString(), kind],
      { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }, stdio: ["ignore", "inherit", "inherit", "ipc"] });
    const message = () => new Promise(resolve => next.once("message", resolve));
    expect(await message()).toBe("held");
    return {
      resume: () => { const result = message(); next.send("go"); return result; },
      kill: () => { const gone = new Promise(resolve => next.once("exit", resolve)); next.kill("SIGKILL"); return gone; },
    };
  }

  describe("the schedules of the independent review", () => {
    it("1: a suspended purge cannot be replaced, so no upload can follow that it would damage", async () => {
      // The upload is admitted first. Its test is new, so only it could have created the name.
      const run = hold("runs", "insertOne"), uploading = outcome(f.upload());
      await run.reached;
      const removal = hold("tests", "deleteMany"), first = outcome(purge(undefined, 20_000));
      await vi.waitFor(async () => expect(await operation()).toBeDefined());
      await expire();
      expect(await outcome(purge())).toBe("OPERATION_IN_PROGRESS");
      run.release();
      expect(await uploading).toBe("stored");
      await removal.reached; // Only now, when the upload is complete, does the first purge begin.
      await expire();
      expect(await outcome(purge())).toBe("OPERATION_IN_PROGRESS");
      expect(await outcome(purge((await operation())!.id))).toBe("OPERATION_IN_PROGRESS");
      expect(await outcome(f.upload())).toBe("UNAVAILABLE");
      removal.release();
      expect(await first).toBe("done");
      expect(await counts()).toEqual([0, 0]);
      expect(await outcome(f.upload())).toBe("stored");
      expect(await counts()).toEqual([1, 1]);
    });

    it("2: a purge cannot run between a stored run and the confirmation of its names", async () => {
      const insert = Collection.prototype.insertOne, during: unknown[] = [];
      vi.spyOn(Collection.prototype, "insertOne").mockImplementation(async function (this: Collection, ...args) {
        const stored = await insert.apply(this, args);
        if (this.collectionName === "runs") during.push(await outcome(purge()), await counts(), await operation());
        return stored;
      });
      expect(await outcome(f.upload())).toBe("stored");
      expect(during).toEqual(["UPLOADS_ACTIVE", [1, 1], undefined]);
      expect(await outcome(purge())).toBe("done");
      expect(await counts()).toEqual([0, 0]);
    });

    it("3: an upload whose names cannot be confirmed is not reported as stored, and its retry repairs them", async () => {
      const body = uploadBody({ runId: "7" }, { names: ["a", "b"] });
      const run = hold("runs", "insertOne"), uploading = outcome(f.service.ingest(f.repo, body));
      await run.reached;
      expect(await outcome(purge())).toBe("UPLOADS_ACTIVE");
      await f.c.tests.deleteMany({}); // No command can do this now. The state is what matters.
      vi.spyOn(Collection.prototype, "insertMany").mockImplementationOnce(() => Promise.reject(new MongoNetworkError("down")));
      run.release();
      expect(await uploading).toBe("UNAVAILABLE");
      expect(await counts()).toEqual([1, 0]);
      expect(await outcome(f.service.ingest(f.repo, body))).toBe("duplicate");
      expect(await counts()).toEqual([1, 2]);
      expect(await outcome(new IngestService(f.db).ingest(f.repo, body))).toBe("duplicate");
      expect([await counts(), await admitted()]).toEqual([[1, 2], undefined]);
    });
  });

  describe("names of tests", () => {
    it("get a new stamp each time they are created, never that of the upload", async () => {
      const stamps = async () => (await f.c.tests.find().toArray()).map(row => row.incarnation!.toHexString());
      const { uploadId } = await f.upload({ names: ["a", "b"] }), first = await stamps();
      await purge();
      const body = uploadBody({ runId: "7" }, { names: ["a", "b"] });
      await f.service.ingest(f.repo, body);
      const second = await stamps();
      await f.c.tests.deleteMany({});
      await f.service.ingest(f.repo, body); // The same upload creates them again.
      expect(new Set([uploadId, ...first, ...second, ...await stamps()]).size).toBe(7);
    });

    it("are not repaired while a purge holds the repository", async () => {
      const body = uploadBody({ runId: "7" });
      await f.service.ingest(f.repo, body);
      await f.c.tests.deleteMany({});
      const removal = hold("runs", "deleteMany"), purging = outcome(purge());
      await removal.reached;
      expect(await outcome(f.service.ingest(f.repo, body))).toBe("UNAVAILABLE");
      removal.release();
      expect(await purging).toBe("done");
      expect(await counts()).toEqual([0, 0]);
    });

    it("are not recreated for a run that a purge removed while the retry waited", async () => {
      const body = uploadBody({ runId: "7" });
      await f.service.ingest(f.repo, body);
      await f.c.tests.deleteMany({});
      // The retry has seen the run without its name, and has not been admitted yet.
      const admission = hold("repos", "updateOne"), retry = outcome(f.service.ingest(f.repo, body));
      await admission.reached;
      await purge();
      admission.release();
      expect(await retry).toBe("stored"); // Not a duplicate of something that is gone.
      expect(await counts()).toEqual([1, 1]);
    });
  });

  describe("uploads", () => {
    it.each(["purge", "reset"] as const)("are refused while a %s runs, and accepted by other repositories", async kind => {
      await f.upload();
      await scorePendingSeries(f.db, f.series);
      const other = await f.register("456");
      const removal = hold("scores", "deleteMany"), running = outcome({ purge, reset }[kind]());
      await removal.reached;
      await expect(f.upload()).rejects.toMatchObject({ code: "UNAVAILABLE", retryAfter: 30 });
      expect(await outcome(f.upload({ repo: other }))).toBe("stored");
      removal.release();
      expect(await running).toBe("done");
      expect(await outcome(f.upload())).toBe("stored");
    });

    it("leave no trace of their admission, whether they succeed or fail", async () => {
      await f.upload();
      expect(await admitted()).toBeUndefined();
      vi.spyOn(Collection.prototype, "insertOne").mockImplementationOnce(() => Promise.reject(new MongoNetworkError("down")));
      expect(await outcome(f.upload())).toBe("UNAVAILABLE");
      expect(await admitted()).toBeUndefined();
    });

    it("clear an admission that this process could not withdraw", async () => {
      const update = Collection.prototype.updateOne;
      let calls = 0;
      vi.spyOn(Collection.prototype, "updateOne").mockImplementation(function (this: Collection, ...args) {
        return this.collectionName === "repos" && ++calls === 2 ? Promise.reject(new MongoNetworkError("down")) : update.apply(this, args);
      });
      expect(await outcome(f.upload())).toBe("stored"); // It is stored. Only the withdrawal failed.
      expect(await admitted()).toHaveLength(1);
      expect(await outcome(f.upload())).toBe("stored");
      expect(await admitted()).toBeUndefined();
    });

    it("do not count as stored if their admission disappeared meanwhile", async () => {
      const run = hold("runs", "insertOne"), uploading = outcome(f.upload());
      await run.reached;
      await f.c.repos.updateOne({}, { $unset: { activeUploads: "" } });
      run.release();
      expect(await uploading).toBe("UNAVAILABLE");
    });

    it("of a live process block a purge until they end. Those of a dead process do not", async () => {
      const upload = await elsewhere("upload");
      expect(await outcome(purge())).toBe("UPLOADS_ACTIVE");
      expect([await operation(), (await admitted())!.length, await f.c.tests.countDocuments()]).toEqual([undefined, 1, 1]); // Nothing changed.
      await upload.kill();
      expect(await outcome(purge())).toBe("done");
      expect([await counts(), await admitted()]).toEqual([[0, 0], undefined]);
    });

    it("of a process on another machine block a purge, because nothing here can tell whether it ended", async () => {
      await f.upload();
      await f.c.repos.updateOne({}, { $set: { activeUploads: [{ id: new ObjectId(), machine: "elsewhere", pid: 1, startedAt: new Date(0) }] } });
      expect(await outcome(purge())).toBe("UPLOADS_ACTIVE");
      expect(await counts()).toEqual([1, 1]);
    });
  });

  it("waits for a write that the server still executes although its sender is gone", async () => {
    await f.upload();
    // One slow update in this database, which nobody has announced.
    const slow = f.c.runs.updateOne({ $where: "const until = Date.now() + 1500; while (Date.now() < until); return false" }, { $set: { sha: "b".repeat(40) } });
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(await outcome(purge())).toBe("WRITES_IN_PROGRESS");
    expect(await counts()).toEqual([1, 1]);
    const started = performance.now();
    expect(await outcome(purge(undefined, 10_000))).toBe("done");
    expect(performance.now() - started).toBeGreaterThan(400);
    await slow;
  });

  describe("an interrupted operation", () => {
    const interrupt = (target: { kind: "purge" } = { kind: "purge" }) =>
      withPausedScoring(f.db, f.repo._id, target, () => Promise.reject(new Error("interrupted"))).catch(() => {});

    it("is not taken over by time, only by naming it, and only once its process is gone", async () => {
      await f.upload();
      const writer = await elsewhere("purge"), { id } = (await operation())!;
      await expire();
      for (const attempt of [() => purge(), () => purge(id), () => reset(), () => reset(id)]) expect(await outcome(attempt())).toBe("OPERATION_IN_PROGRESS");
      expect((await operation())!.id).toEqual(id);
      expect(await writer.resume()).toBe("done"); // It was slow, not dead, and finishes its own work.
      expect(await counts()).toEqual([0, 0]);

      await f.upload();
      const dead = await elsewhere("purge");
      await dead.kill();
      const left = (await operation())!.id;
      expect(await outcome(purge())).toBe("OPERATION_UNFINISHED");
      expect(await outcome(purge(new ObjectId()))).toBe("OPERATION_NOT_FOUND");
      expect(await outcome(f.upload())).toBe("UNAVAILABLE"); // Still closed.
      expect(await outcome(purge(left))).toBe("done");
      expect([await counts(), await operation()]).toEqual([[0, 0], undefined]);
      expect(await outcome(f.upload())).toBe("stored");
    }, 60_000);

    it("that reported its own end can be recovered while its process lives", async () => {
      await interrupt();
      const { id, endedAt } = (await operation())!;
      expect(endedAt).toBeInstanceOf(Date);
      expect(await outcome(purge())).toBe("OPERATION_UNFINISHED");
      expect(await outcome(purge(id))).toBe("done");
    });

    it.each([
      ["from another machine", { machine: "elsewhere" }], ["from a release that did not say who runs it", { machine: undefined }],
    ])("%s cannot be recovered here", async (_, { machine }) => {
      await interrupt();
      await f.c.repos.updateOne({}, { $unset: { "scoringOperation.endedAt": "", ...(!machine && { "scoringOperation.machine": "", "scoringOperation.pid": "" }) } });
      if (machine) await f.c.repos.updateOne({}, { $set: { "scoringOperation.machine": machine } });
      expect(await outcome(purge((await operation())!.id))).toBe("OPERATION_IN_PROGRESS");
    });

    it("is recovered by one command only", async () => {
      await interrupt();
      const { id } = (await operation())!;
      const results = await Promise.all([1, 2, 3].map(() => outcome(purge(id))));
      expect(results.filter(result => result === "done")).toHaveLength(1);
    });

    it("cannot be recovered with the ID of an operation that has finished", async () => {
      await f.upload();
      const removal = hold("tests", "deleteMany"), running = outcome(purge());
      await removal.reached;
      const { id } = (await operation())!;
      removal.release();
      await running;
      await f.upload();
      expect(await outcome(purge(id))).toBe("OPERATION_NOT_FOUND");
      expect(await counts()).toEqual([1, 1]);
    });
  });
});
