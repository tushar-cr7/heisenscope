import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Binary, Collection, ObjectId, type Db, type Document, type MongoClient } from "mongodb";
import { collections } from "../src/db/collections.js";
import { createIndexInitializer, indexes, isSchemaConflict, validators } from "../src/db/indexes.js";
import { inspectSchema, migrate, MigrationError } from "../src/db/migrate.js";
import { Repos } from "../src/db/repos.js";
import { WorkerActivity, withPausedScoring } from "../src/scoring/activity.js";
import { seriesKey } from "../src/scoring/context.js";
import { ScoringProcessor } from "../src/scoring/processor.js";
import { Reconciler } from "../src/scoring/reconcile.js";
import { retryFailedSeries } from "../src/scoring/recovery.js";
import { MemoryQueue } from "./memory-queue.js";
import { restoreRelease, restoreUnreleased } from "./old-schema.js";
import { requireInCi } from "./scoring-fixture.js";
import { makeTestClient, uniqueTestDatabase } from "./test-db.js";

const uri = requireInCi("MONGODB_TEST_URI");

describe.skipIf(!uri)("schema migration", () => {
  let client: MongoClient, db: Db, clean: Db;
  beforeEach(async () => {
    client = await makeTestClient(uri!).connect();
    db = uniqueTestDatabase(client);
    clean = uniqueTestDatabase(client);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await Promise.all([db.dropDatabase(), clean.dropDatabase()]);
    await client.close();
  }, 30_000);

  const kinds = async (target = db) => (await inspectSchema(target)).steps.map(step => step.kind);
  const rows = (name: string, target = db) => target.collection(name).find().sort({ _id: 1 }).toArray();
  /** What an upload holds, without the fields that this release adds or that ask for scoring. */
  const evidence = async () => (await rows("runs")).map(row => Object.fromEntries(
    Object.entries(row).filter(([key]) => !["seriesId", "scoringPendingAt", "scoringRevision"].includes(key))));
  const source = async () => ({ runs: await evidence(), repos: await rows("repos"), tests: await rows("tests") });
  const everything = async () => Object.fromEntries(await Promise.all(["repos", "runs", "tests", "scores", "series_state", "scoring_failures"].map(async name =>
    [name, { rows: await rows(name), indexes: await db.collection(name).indexes().catch(() => []) }] as const)));

  /** Collections, validators and indexes, in a form that can be compared. */
  async function shape(target: Db) {
    const infos = (await target.listCollections().toArray() as { name: string; options?: Document }[]).sort((a, b) => a.name.localeCompare(b.name));
    return Promise.all(infos.map(async info => ({ name: info.name, options: info.options,
      indexes: (await target.collection(info.name).indexes()).sort((a, b) => a.name!.localeCompare(b.name!)) })));
  }

  /** Let the current worker code finish everything that is pending. */
  async function score(target = db) {
    const queue = new MemoryQueue(), log = () => {};
    const processor = new ScoringProcessor({ db: target, activity: new WorkerActivity(target), dispatcher: queue, log });
    const reconciler = new Reconciler({ db: target, dispatcher: queue, log });
    for (let i = 0; i < 10; i++) {
      await reconciler.tick();
      await queue.drain(job => processor.process(job), true);
    }
    return collections(target).runs.countDocuments({ scoringPendingAt: { $exists: true } });
  }
  const verdicts = async () => Object.fromEntries((await collections(db).scores.find({ job: "unit" }).toArray())
    .map(row => [row.t.toString("hex"), [row.classification, row.reason, row.evidence.eligible, row.evidence.failures]]));

  it("creates the same schema on an empty database as an ordinary start, and is then finished", async () => {
    expect(await kinds()).toEqual(["schema"]);
    await migrate(db);
    await createIndexInitializer(clean)();
    expect(await shape(db)).toEqual(await shape(clean));
    expect(Object.keys(indexes)).toHaveLength((await shape(db)).length);
    expect(await inspectSchema(db)).toMatchObject({ steps: [], blockers: [] });
    await createIndexInitializer(db)(); // The services start on it without changing anything.
    expect(await shape(db)).toEqual(await shape(clean));
  });

  it.each(["382900f", "5198d15", "9917c3a"] as const)("upgrades the database of %s and keeps every stored row", async release => {
    await restoreRelease(db, release);
    const before = await source();
    const plan = await inspectSchema(db);
    expect(plan.blockers).toEqual([]);
    expect(plan.steps.map(step => step.kind)).toEqual(release === "382900f" ? ["schema", "identities"] : ["schema"]);
    expect(await source()).toEqual(before);

    await migrate(db);
    await createIndexInitializer(clean)();
    expect(await shape(db)).toEqual(await shape(clean));
    expect(await source()).toEqual(before);
    for (const run of await collections(db).runs.find().toArray()) expect(run.seriesId?.toString("hex")).toBe(seriesKey(run).toString("hex"));

    // Dead and waiting work of the old release goes on once an operator retries it.
    for (const { _id } of before.repos) await retryFailedSeries(db, _id as ObjectId);
    await collections(db).failures.updateMany({ status: "retrying" }, { $set: { nextAttemptAt: new Date(0) } });
    expect(await score()).toBe(0);
    expect(Object.values(await verdicts()).map(([classification]) => classification).sort()).toEqual(["broken", "flaky", "unknown", "unknown"]);
  }, 60_000);

  it("keeps read credentials and dead work of the last release exactly", async () => {
    await restoreRelease(db, "9917c3a");
    const before = await everything();
    expect((before.repos!.rows as Document[]).every(repo => repo.readTokens.length === 1)).toBe(true);
    await migrate(db);
    const after = await everything();
    for (const name of Object.keys(before)) expect(after[name]!.rows).toEqual(before[name]!.rows);
  });

  describe("a database with conflicting indexes and outdated derived rows", () => {
    beforeEach(async () => { await restoreUnreleased(db); });

    it("stops an ordinary start, with an error that says why", async () => {
      const error = await createIndexInitializer(db)().catch((reason: unknown) => reason);
      expect(isSchemaConflict(error)).toBe(true);
    });

    it("is only described by the plan", async () => {
      const before = await everything();
      const { steps, blockers } = await inspectSchema(db);
      expect(blockers).toEqual([]);
      expect(steps.map(step => step.kind)).toEqual(["retire-indexes", "schema", "revisions", "rebuild"]);
      expect(steps[0]).toMatchObject({ indexes: ["runs.series_pending", "runs.series_recent", "scores.repo_test", "scores.series_stale"] });
      expect(steps.at(-1)).toMatchObject({ rows: { scores: 4, scoring_failures: 2 }, needsApproval: true });
      expect(await everything()).toEqual(before);
    });

    it("changes nothing until the rebuild is approved", async () => {
      const before = await everything();
      await expect(migrate(db)).rejects.toMatchObject({ code: "APPROVAL_REQUIRED" });
      expect(await everything()).toEqual(before);
    });

    it("cannot be rebuilt outside a local database, approved or not", async () => {
      const before = await everything();
      vi.stubEnv("NODE_ENV", "production");
      await expect(migrate(db, { approveRebuild: true })).rejects.toMatchObject({ code: "DESTRUCTIVE_DISABLED" });
      expect(await everything()).toEqual(before);
    });

    it("rebuilds scores from the uploads and loses none of them", async () => {
      const before = await source();
      await migrate(db, { approveRebuild: true });
      expect(await source()).toEqual(before);
      await createIndexInitializer(clean)();
      expect(await shape(db)).toEqual(await shape(clean));
      expect(await score()).toBe(0);
      expect(Object.values(await verdicts()).map(([classification]) => classification).sort()).toEqual(["broken", "flaky", "unknown", "unknown"]);
      expect(await collections(db).scores.countDocuments()).toBe(6); // The dead and the late series are scored too.
      expect(await kinds()).toEqual([]);
    }, 60_000);

    it.each(["retire-indexes", "schema", "revisions", "rebuild-request", "rebuild"])("continues after an interruption behind %s", async point => {
      const before = await source();
      await expect(migrate(db, { approveRebuild: true, onStep: step => { if (step === point) throw new Error("power cut"); } })).rejects.toThrow("power cut");
      expect(await source()).toEqual(before);
      await migrate(db, { approveRebuild: true });
      expect(await source()).toEqual(before);
      expect(await inspectSchema(db)).toMatchObject({ steps: [], blockers: [] });
      expect(await score()).toBe(0);
      expect(await collections(db).scores.countDocuments()).toBe(6);
    }, 60_000);

    it("does not delete a row that became valid after it was seen", async () => {
      const { scores } = collections(db);
      const victim = (await scores.findOne())!;
      await migrate(db, { approveRebuild: true, onStep: async step => {
        // A worker of this release replaces the outdated score just before the deletion.
        if (step === "rebuild-request") await db.collection("scores").updateOne({ _id: victim._id }, { $set: { epoch: new ObjectId(), generation: 1 } } as never, { bypassDocumentValidation: true });
      } });
      expect(await scores.countDocuments()).toBe(1);
    });
  });

  describe("refuses, without changing anything,", () => {
    const refuses = async (code: string, options = {}) => {
      const before = await everything();
      const error = await migrate(db, options).catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(MigrationError);
      expect(error).toMatchObject({ code });
      expect(await everything()).toEqual(before);
    };

    it("an index under a known name with an unknown definition", async () => {
      await restoreRelease(db, "382900f");
      await db.collection("runs").createIndex({ sha: 1 }, { name: "series_recent" });
      expect((await inspectSchema(db)).blockers).toEqual([{ kind: "UNKNOWN_INDEX", collection: "runs", index: "series_recent" }]);
      await refuses("BLOCKED");
    });

    it("a needed key under another name or with other options", async () => {
      await restoreRelease(db, "382900f");
      await db.collection("runs").dropIndex("ttl_runs");
      await db.collection("runs").createIndex({ expiresAt: 1 }, { name: "by_hand" });
      expect((await inspectSchema(db)).blockers).toEqual([{ kind: "UNKNOWN_INDEX", collection: "runs", index: "by_hand" }]);
      await refuses("BLOCKED");
    });

    it.each(["repos", "runs", "tests"])("source rows in %s that this release cannot read", async name => {
      await restoreRelease(db, "382900f");
      await db.command({ collMod: name, validator: {}, validationLevel: "off" });
      const row = (await db.collection(name).findOne())!;
      await db.collection(name).updateOne({ _id: row._id }, { $set: { surprise: 1 } });
      expect((await inspectSchema(db)).blockers).toEqual([{ kind: "INVALID_SOURCE_ROWS", collection: name, rows: 1 }]);
      await refuses("BLOCKED", { approveRebuild: true });
    });

    it("a running worker", async () => {
      await restoreRelease(db, "9917c3a");
      await new WorkerActivity(db).heartbeat();
      expect((await inspectSchema(db)).blockers).toEqual([{ kind: "LIVE_WORKERS", rows: 1 }]);
      await refuses("BLOCKED");
    });

    it("an upload that is being stored, and an unfinished purge or reset", async () => {
      await migrate(db);
      const { repos } = collections(db), { repoId } = await new Repos(repos).create({ repositoryId: "1", owner: "octo", name: "app", visibility: "public" });
      const upload = { id: new ObjectId(), machine: "elsewhere", pid: 1, startedAt: new Date() };
      await repos.updateOne({ _id: repoId }, { $set: { activeUploads: [upload] } });
      expect((await inspectSchema(db)).blockers).toEqual([{ kind: "LIVE_UPLOADS", rows: 1 }]);
      await refuses("BLOCKED");
      // Left by an API that crashed. A migration deletes nothing that such an upload could need.
      await repos.updateOne({ _id: repoId }, { $set: { activeUploads: [{ ...upload, startedAt: new Date(Date.now() - 120_000) }] } });
      expect((await inspectSchema(db)).blockers).toEqual([]);
      await repos.updateOne({ _id: repoId }, { $unset: { activeUploads: "" } });
      await withPausedScoring(db, repoId, { kind: "purge" }, () => Promise.reject(new Error("interrupted"))).catch(() => {});
      expect((await inspectSchema(db)).blockers).toEqual([{ kind: "UNFINISHED_OPERATION", rows: 1 }]);
      await refuses("BLOCKED");
    });

    // The independent review's reproduction (HS-211B): both indexes were dropped.
    it("a hidden index under a retired name, and keeps a custom index on a retired key", async () => {
      await restoreRelease(db, "382900f");
      await db.collection("runs").createIndex({ repoId: 1, variant: 1, workflow: 1, job: 1, executedAt: -1 }, { name: "series_recent", hidden: true });
      await db.collection("scores").createIndex({ repoId: 1, t: 1 }, { name: "my_custom_index" });
      const plan = await inspectSchema(db);
      expect(plan.blockers).toEqual([{ kind: "UNKNOWN_INDEX", collection: "runs", index: "series_recent" }]);
      expect(plan.unmanaged).toEqual(["scores.my_custom_index"]);
      expect(plan.steps.map(step => step.kind)).not.toContain("retire-indexes");
      await refuses("BLOCKED");
    });

    it.each([
      ["runs", "series_recent", { sparse: true }], ["runs", "series_pending", { hidden: true }],
      ["runs", "series_pending", { partialFilterExpression: { scoringPendingAt: { $type: "date" } } }], ["runs", "series_pending", { partialFilterExpression: undefined }],
      ["scores", "repo_test", { unique: true }], ["scores", "repo_test", { collation: { locale: "en" } }], ["scores", "series_stale", { hidden: true }],
      ["scores", "series_stale", { storageEngine: { wiredTiger: { configString: "prefix_compression=false" } } }],
    ])("%s.%s with an unexpected option: %o", async (collection, name, change) => {
      await restoreUnreleased(db);
      const old = (await db.collection(collection).indexes()).find(index => index.name === name)! as Document;
      await db.collection(collection).dropIndex(name);
      const { key, v: version, ...options } = Object.fromEntries(Object.entries({ ...old, ...change }).filter(([, value]) => value !== undefined)) as Document;
      expect(version).toBe(2);
      if (options.unique) await db.collection(collection).deleteMany({});
      await db.collection(collection).createIndex(key, options);
      expect((await inspectSchema(db)).blockers).toEqual([{ kind: "UNKNOWN_INDEX", collection, index: name }]);
      await refuses("BLOCKED", { approveRebuild: true });
    });

    it("to retire an index that was replaced after the plan was made", async () => {
      await restoreUnreleased(db);
      const count = Collection.prototype.countDocuments, before = await everything();
      let replaced = false;
      // The last thing the plan reads.
      vi.spyOn(Collection.prototype, "countDocuments").mockImplementation(async function (this: Collection, ...args) {
        if (this.collectionName === "scoring_failures" && !replaced) {
          replaced = true;
          await db.collection("scores").dropIndex("series_stale");
          await db.collection("scores").createIndex({ repoId: 1, seriesId: 1, staleAfter: 1 }, { name: "series_stale", hidden: true });
        }
        return count.apply(this, args);
      });
      await expect(migrate(db, { approveRebuild: true })).rejects.toMatchObject({ code: "BLOCKED" });
      const names = (indexes: Document[]) => indexes.map(index => index.name as string).sort();
      const after = await everything();
      for (const name of ["runs", "scores"]) expect(names(after[name]!.indexes)).toEqual(names(before[name]!.indexes));
      expect(after.scores!.indexes.find(index => index.name === "series_stale")).toMatchObject({ hidden: true });
    });
  });

  it("retires an old index and keeps another one on the same key", async () => {
    await restoreUnreleased(db);
    await db.collection("scores").createIndex({ repoId: 1, t: 1 }, { name: "mine", partialFilterExpression: { score: { $gt: 0.5 } } });
    expect((await inspectSchema(db)).unmanaged).toEqual(["scores.mine"]);
    await migrate(db, { approveRebuild: true });
    expect([await db.collection("scores").indexExists("mine"), await db.collection("scores").indexExists("repo_test")]).toEqual([true, false]);
  });

  it("stops at the next step when a worker starts meanwhile, and can be continued", async () => {
    await restoreUnreleased(db);
    const worker = new WorkerActivity(db), steps: string[] = [];
    await expect(migrate(db, { approveRebuild: true, onStep: async step => { steps.push(step); if (step === "schema") await worker.heartbeat(); } })).rejects.toMatchObject({ code: "INCOMPLETE" });
    expect(steps).toEqual(["retire-indexes", "schema"]);
    await worker.close();
    await migrate(db, { approveRebuild: true });
    expect(await inspectSchema(db)).toMatchObject({ steps: [], blockers: [] });
  });

  it("leaves indexes and collections alone that it does not manage", async () => {
    await restoreRelease(db, "382900f");
    await db.collection("runs").createIndex({ sha: 1 }, { name: "mine" });
    await db.collection("notes").insertOne({ text: "keep" });
    expect((await inspectSchema(db)).unmanaged).toEqual(["runs.mine"]);
    await migrate(db);
    expect(await db.collection("runs").indexExists("mine")).toBe(true);
    expect(await db.collection("notes").countDocuments()).toBe(1);
  });

  it("backfills many uploads of many repositories, also when it runs twice at once", async () => {
    await restoreRelease(db, "382900f");
    const { runs } = collections(db), template = (await runs.findOne())!;
    const before = await runs.countDocuments();
    await runs.insertMany(Array.from({ length: 1_200 }, (_, i) => ({ ...template, _id: new ObjectId(), runId: String(1_000 + i),
      repoId: i % 2 ? template.repoId : new ObjectId(Buffer.alloc(12, i % 7 + 1)), payloadHash: new Binary(Buffer.alloc(32)) })));
    await Promise.all([migrate(db), migrate(db)]);
    expect(await runs.countDocuments({ seriesId: { $exists: true }, scoringRevision: { $exists: true } })).toBe(before + 1_200);
    expect(await inspectSchema(db)).toMatchObject({ steps: [] });
  }, 60_000);

  describe("command", () => {
    const run = async (args: string[], env: Record<string, string> = {}) => {
      const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("../src/admin/migrate.ts", import.meta.url)), ...args], {
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, MONGODB_URI: `${uri!.replace(/\/$/, "")}/${db.databaseName}`, ...env }, stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "", err = "";
      child.stdout.on("data", chunk => { out += chunk; });
      child.stderr.on("data", chunk => { err += chunk; });
      return { code: await new Promise(resolve => child.once("close", resolve)), out, err };
    };

    it("plans, asks for approval, applies, and has nothing left to do", async () => {
      await restoreUnreleased(db);
      const plan = await run(["plan"]);
      expect([plan.code, JSON.parse(plan.out).steps.length]).toEqual([0, 4]);
      const refused = await run(["apply", "--writers-stopped"]);
      expect([refused.code, refused.out]).toEqual([1, ""]);
      expect(refused.err).toContain("--approve-rebuild");
      const unconfirmed = await run(["apply", "--approve-rebuild"]);
      expect([unconfirmed.code, unconfirmed.out]).toEqual([1, ""]);
      expect(unconfirmed.err).toContain("--writers-stopped");
      expect(JSON.parse((await run(["plan"])).out)).toEqual(JSON.parse(plan.out));
      const applied = await run(["apply", "--approve-rebuild", "--writers-stopped"]);
      expect([applied.code, JSON.parse(applied.out).migrated]).toEqual([0, true]);
      expect(JSON.parse((await run(["plan"])).out).steps).toEqual([]);
    }, 60_000);

    it.each([
      ["without --yes", ["plan"], "requires --yes"],
      ["without the database name", ["apply", "--yes"], "requires --database"],
      ["with another database name", ["apply", "--yes", "--database", "other"], "requires --database"],
    ])("does not reach a remote database %s, and hides its password", async (_, args, message) => {
      const { code, out, err } = await run(args, { MONGODB_URI: "mongodb://user:s3cret@db.example.invalid/app" });
      expect([code, out]).toEqual([1, ""]);
      expect(err).toContain(message);
      expect(err).not.toContain("s3cret");
    }, 30_000);

    it("rejects unknown options", async () => {
      for (const args of [[], ["drop"], ["plan", "--approve-rebuild"], ["plan", "--writers-stopped"], ["apply", "--force"]]) expect((await run(args)).code).toBe(1);
    }, 30_000);
  });

  it("knows every collection of this release", () => { expect(Object.keys(indexes).sort()).toEqual(Object.keys(validators).sort()); });
});
