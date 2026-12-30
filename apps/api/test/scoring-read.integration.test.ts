import { setTimeout } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Collection, ObjectId, type Binary, type MongoClient } from "mongodb";
import { makeTestClient } from "./test-db.js";
import { requireInCi, scoringFixture, type Fixture } from "./scoring-fixture.js";
import { purgeRepositoryStorage } from "../src/db/storage.js";
import { withPausedScoring } from "../src/scoring/activity.js";
import { backfillLegacyRuns, claimSeries, seriesKey, serverClock } from "../src/scoring/context.js";
import { loadPending } from "../src/scoring/load.js";
import { readTestScores, type ScoreQuery } from "../src/scoring/read.js";
import { Reconciler } from "../src/scoring/reconcile.js";
import { resetSeries } from "../src/scoring/recovery.js";
import { scorePendingSeries } from "../src/scoring/service.js";
import { storeScores } from "../src/scoring/store.js";
import { MemoryQueue } from "./memory-queue.js";

const uri = requireInCi("MONGODB_TEST_URI");
const DAY = 86_400_000;

describe.skipIf(!uri)("scoring read service", () => {
  let client: MongoClient, f: Fixture;
  beforeAll(async () => { client = makeTestClient(uri!); await client.connect(); });
  beforeEach(async () => { f = await scoringFixture(client); }, 30_000);
  afterEach(async () => { vi.restoreAllMocks(); await f?.drop(); }, 30_000);
  afterAll(async () => { await client?.close(); });

  const at = (ago: number) => new Date(Date.now() - ago).toISOString();
  const score = (variant = "linux", more = {}) => scorePendingSeries(f.db, { ...f.series, variant, ...more });
  /** Two failures and two passes on one commit: flaky by contradiction. */
  async function flaky(names = ["a"], meta: Record<string, unknown> = {}) {
    for (let i = 0; i < 4; i++) await f.upload({ names, failed: i < 2, meta });
  }
  async function key(name: string): Promise<Binary> { return (await f.c.tests.findOne({ file: `src/${name}.js` }))!._id; }
  const read = async (query: Partial<ScoreQuery> = {}) => (await readTestScores(f.db, f.repo._id, { branch: "main", ...query }))!;
  const one = async (name = "a") => (await read({ tests: [await key(name)] })).items[0]!;
  /** Run `action` once, just before the service reads the scores. */
  function beforeScores(action: () => Promise<unknown>) {
    const find = Collection.prototype.find;
    let started = false;
    vi.spyOn(Collection.prototype, "find").mockImplementation(function (this: Collection, ...args: Parameters<Collection["find"]>) {
      const cursor = find.apply(this, args);
      if (started || this.collectionName !== "scores") return cursor;
      started = true;
      const iterate = cursor[Symbol.asyncIterator].bind(cursor);
      cursor[Symbol.asyncIterator] = async function* () { await action(); yield* iterate(); };
      return cursor;
    });
  }

  describe("authority", () => {
    it("answers from current evidence", async () => {
      await flaky();
      await score();
      expect(await one()).toMatchObject({ status: "current", classification: "flaky", reason: "SAME_COMMIT_CONTRADICTION", quarantineEligible: true,
        previous: null, pendingUploads: 0, series: [{ variant: "linux", classification: "flaky", current: true, deciding: true }] });
    });

    it("withholds the label while newer evidence of a variant without scores is waiting", async () => {
      await flaky();
      await score();
      await f.upload({ meta: { variant: "windows", executedAt: at(1000) } });
      expect(await one()).toMatchObject({ status: "pending", classification: "unknown", score: null, quarantineEligible: false, pendingUploads: 1,
        pendingSince: expect.any(Date), previous: { classification: "flaky", score: expect.any(Number), asOf: expect.any(Date) } });
      const report = await read();
      expect(report).toMatchObject({ pendingUploads: 1, quarantineEligible: 0, counts: { current: 0, pending: 1 }, classifications: { flaky: 0 } });
      await score("windows");
      expect(await one()).toMatchObject({ status: "current", classification: "unknown", quarantineEligible: false, historicalFlaky: true });
    });

    it("is not affected by work waiting elsewhere", async () => {
      await flaky();
      await score();
      const other = await f.register("456");
      await f.upload({ repo: other });
      for (const meta of [{ branch: "feature" }, { job: "lint" }, { workflow: "Nightly" }]) await f.upload({ meta });
      expect(await one()).toMatchObject({ status: "current", classification: "flaky", quarantineEligible: true });
      expect((await read()).pendingUploads).toBe(2); // this branch only
      expect(await readTestScores(f.db, new ObjectId(), { branch: "main" })).toBeNull();
      expect((await readTestScores(f.db, other._id, { branch: "main", tests: [await key("a")] }))!.items[0]).toMatchObject({ series: [] });
    });

    it("ignores a future-dated report, which cannot be ordered against the rest", async () => {
      await flaky();
      await score();
      await f.upload();
      await f.c.runs.updateOne({ runId: "5" }, { $set: { executedAt: new Date(Date.now() + 200 * DAY) } });
      expect(await one()).toMatchObject({ status: "current", classification: "flaky", pendingUploads: 0 });
    });

    it("waits for reports stored before series existed", async () => {
      await flaky();
      await score();
      await f.c.runs.updateOne({ runId: "1" }, { $unset: { seriesId: "" } });
      expect(await one()).toMatchObject({ status: "pending", quarantineEligible: false });
    });

    it("accepts scores of different generations in one answer", async () => {
      await flaky(["a", "b"]);
      await score();
      await f.upload({ names: ["b"] });
      await score();
      expect((await f.c.scores.distinct("generation")).sort()).toEqual([1, 2]);
      expect((await read()).counts).toMatchObject({ total: 2, current: 2 });
    });
  });

  describe("validity", () => {
    it("ignores a score of a purged epoch that no later write collided with, and the sweep deletes it", async () => {
      await flaky(["a", "b"]);
      const time = Date.now();
      const old = await loadPending(f.db, f.series);
      const write = f.db.collection("scores");
      const bulkWrite = write.bulkWrite.bind(write);
      vi.spyOn(Collection.prototype, "bulkWrite").mockImplementationOnce(async (...args) => {
        await purgeRepositoryStorage(f.db, "123", { execute: true, yes: true, confirmation: "123" });
        await f.upload({ names: ["a"] });
        await score();
        await bulkWrite(...args).catch(() => {});
        throw new Error("process killed");
      });
      await expect(storeScores(f.db, old)).rejects.toThrow("process killed");
      await f.upload({ names: ["a"] });
      await score();
      await f.upload({ names: ["b"], meta: { variant: "windows", executedAt: new Date(time - 120_000).toISOString() } });
      await score("windows");
      expect(await f.c.scores.countDocuments({ t: await key("b") })).toBe(2);
      expect(await one("b")).toMatchObject({ status: "current", classification: "unknown", quarantineEligible: false, historicalFlaky: false, series: [{ variant: "windows" }] });

      const reconciler = new Reconciler({ db: f.db, dispatcher: new MemoryQueue(), log: () => {} });
      expect(await reconciler.tick()).toMatchObject({ orphans: 1 });
      expect(await f.c.scores.countDocuments({ epoch: old.epoch })).toBe(0);
      expect(await f.c.scores.countDocuments()).toBe(2);
      await reconciler.tick();
      expect(await reconciler.tick()).toMatchObject({ orphans: 0 });
    });

    it("ignores scores without series state", async () => {
      await flaky();
      await score();
      await f.c.state.deleteMany({});
      expect((await read()).counts.total).toBe(0);
      expect(await one()).toMatchObject({ status: "unavailable", classification: "unknown", quarantineEligible: false, series: [], previous: null });
    });

    it("never deletes scores of a live epoch, whatever their age", async () => {
      await flaky(Array.from({ length: 30 }, (_, i) => "t" + i));
      await score();
      const reconciler = new Reconciler({ db: f.db, dispatcher: new MemoryQueue(), log: () => {}, pageSize: 1 });
      for (let i = 0; i < 4; i++) expect(await reconciler.tick()).toMatchObject({ orphans: 0 });
      expect(await f.c.scores.countDocuments()).toBe(30);
    });
  });

  describe("status", () => {
    it("calls aged evidence historical and keeps its last label apart", async () => {
      await flaky();
      await score();
      vi.spyOn(serverClock, "read").mockResolvedValue(new Date(Date.now() + 15 * DAY));
      expect(await one()).toMatchObject({ status: "historical", classification: "unknown", reason: "STALE_EVIDENCE", score: null, quarantineEligible: false,
        historicalFlaky: true, previous: { classification: "flaky" }, series: [{ current: false, classification: "flaky" }] });
    });

    it("calls truncated histories incomplete", async () => {
      await flaky();
      await storeScores(f.db, await loadPending(f.db, f.series, undefined, 1));
      expect(await one()).toMatchObject({ status: "incomplete", classification: "unknown", reason: "HISTORY_TRUNCATED", quarantineEligible: false });
    });

    it("calls contradictory run order incomplete", async () => {
      await flaky(["a"], { variant: "linux", executedAt: at(50_000) });
      await f.upload({ meta: { variant: "windows", runId: "99", executedAt: at(90_000) } });
      await score();
      await score("windows");
      expect(await one()).toMatchObject({ status: "incomplete", classification: "unknown", reason: "RUN_ORDER_CONFLICT" });
    });

    it("tells a test that waits for its first score from one that has none", async () => {
      await f.upload({ names: ["a"] });
      expect(await one()).toMatchObject({ status: "pending", scope: null, series: [], previous: null });
      await score();
      await f.c.scores.deleteMany({});
      expect(await one()).toMatchObject({ status: "unavailable", scope: null });
    });

    it("answers nothing from a repository that is being purged", async () => {
      await flaky();
      await score();
      await expect(withPausedScoring(f.db, f.repo._id, { kind: "purge" }, async () => { throw new Error("interrupted"); })).rejects.toThrow("interrupted");
      expect(await one()).toMatchObject({ status: "unavailable", classification: "unknown", quarantineEligible: false, previous: null });
      expect((await read()).counts).toMatchObject({ unavailable: 1, current: 0 });
    });
  });

  describe("concurrent changes", () => {
    /** A flaky leg and a stable one. Losing sight of the first would call the test stable. */
    async function matrix() {
      for (let i = 0; i < 10; i++) await f.upload({ failed: i < 3, meta: { runId: String(100 + i), executedAt: at(50_000 - i) } });
      for (let i = 0; i < 40; i++) await f.upload({ meta: { runId: String(70 + i), uploadKey: "windows", variant: "windows", executedAt: at(49_000 - i) } });
      await score();
      await score("windows");
      expect(await one()).toMatchObject({ status: "current", classification: "flaky", series: [{}, {}] });
    }

    it("does not answer from the remaining legs when one is reset during the read", async () => {
      await matrix();
      beforeScores(() => resetSeries(f.db, f.repo._id, seriesKey(f.series)));
      expect(await one()).toMatchObject({ status: "pending", classification: "unknown", quarantineEligible: false });
    }, 30_000);

    it("answers from the empty repository when a purge completes during the read", async () => {
      await flaky();
      await score();
      const t = await key("a");
      beforeScores(() => purgeRepositoryStorage(f.db, "123", { execute: true, yes: true, confirmation: "123" }));
      expect((await read({ tests: [t] })).items).toMatchObject([{ status: "unavailable", series: [] }]);
    });

    it("notices a new run of which only one leg was scored during the read", async () => {
      await matrix();
      beforeScores(async () => {
        await f.upload({ meta: { runId: "200", uploadKey: "windows", variant: "windows", executedAt: at(500) } });
        await f.upload({ failed: true, meta: { runId: "200", executedAt: at(400) } });
        await score("windows");
      });
      expect(await one()).toMatchObject({ status: "pending", quarantineEligible: false });
    }, 30_000);

    it("gives up authority instead of retrying forever", async () => {
      await flaky(["a", "b"]);
      await score();
      const find = Collection.prototype.find;
      let reads = 0;
      vi.spyOn(Collection.prototype, "find").mockImplementation(function (this: Collection, ...args: Parameters<Collection["find"]>) {
        const cursor = find.apply(this, args);
        if (this.collectionName !== "scores") return cursor;
        reads++;
        const iterate = cursor[Symbol.asyncIterator].bind(cursor);
        cursor[Symbol.asyncIterator] = async function* () { yield* iterate(); await claimSeries(f.db, f.series); };
        return cursor;
      });
      expect((await read()).counts).toMatchObject({ total: 2, pending: 2, current: 0 });
      expect(reads).toBeLessThanOrEqual(5);
    });
  });

  /** Run `action` once, after the service has noted the series revisions and before it looks for
   * waiting reports. An ordinary worker that finishes there leaves no marker to be seen. */
  function beforePending(action: () => Promise<unknown>) {
    const read = serverClock.read;
    vi.spyOn(serverClock, "read").mockImplementationOnce(async db => { await action(); return read(db); });
  }

  describe("a series scored for the first time during the read", () => {
    /** A flaky Linux leg, and a newer Windows pass that is accepted but not yet scored. */
    async function windowsWaits(names = ["a"]) {
      await flaky(names);
      await score();
      await f.upload({ names, meta: { variant: "windows", executedAt: at(1000) } });
    }
    const nothingEligible = { quarantineEligible: 0, classifications: { flaky: 0 } };
    const settled = { status: "current", classification: "unknown", quarantineEligible: false, series: [{}, {}] };

    it.each([["list", false], ["detail", true]])("does not answer a %s query from the older leg alone", async (_, detail) => {
      await windowsWaits();
      const query = detail ? { tests: [await key("a")] } : {};
      beforePending(() => score("windows"));
      expect(await read(query)).toMatchObject({ ...nothingEligible, pendingUploads: 0, counts: { total: 1, current: 1 }, items: [settled] });
    });

    it("puts nothing in a flaky-only page", async () => {
      await windowsWaits();
      beforePending(() => score("windows"));
      expect(await read({ classification: "flaky", limit: 1 })).toMatchObject({ ...nothingEligible, items: [], next: null });
    });

    it("counts and pages only after the change is seen", async () => {
      await windowsWaits(["a", "b"]);
      beforePending(() => score("windows"));
      const first = await read({ limit: 1 });
      expect(first).toMatchObject({ ...nothingEligible, counts: { total: 2, current: 2 }, items: [settled], next: expect.any(String) });
      expect(await read({ limit: 1, after: first.next! })).toMatchObject({ ...nothingEligible, items: [settled], next: null });
    });

    it("withholds every answer if new series keep appearing", async () => {
      await flaky(["a", "b"]);
      await score();
      const clock = serverClock.read;
      let added = 0, adding = false;
      vi.spyOn(serverClock, "read").mockImplementation(async db => {
        if (!adding) {
          adding = true;
          const variant = "extra" + ++added;
          await f.upload({ meta: { variant } });
          await score(variant);
          adding = false;
        }
        return clock(db);
      });
      const report = await read({ classification: "flaky" });
      expect(report).toMatchObject({ ...nothingEligible, counts: { total: 2, current: 0, pending: 2 }, items: [] });
      expect(added).toBeGreaterThan(1);
      expect(added).toBeLessThanOrEqual(4);
    }, 30_000);

    it("repeats the read, and keeps the answer, when the new series is on another branch", async () => {
      await flaky();
      await score();
      await f.upload({ meta: { branch: "feature" } });
      let reads = 0;
      const clock = serverClock.read;
      vi.spyOn(serverClock, "read").mockImplementation(async db => {
        if (++reads === 1) await score("linux", { branch: "feature" });
        return clock(db);
      });
      expect(await read()).toMatchObject({ quarantineEligible: 1, counts: { total: 1, current: 1 } });
    });
  });

  describe("waiting reports that expire during the read", () => {
    /** Run `remove` once, as soon as the waiting reports have been grouped, as retention might. */
    function afterGrouping(remove: () => Promise<unknown>) {
      const aggregate = Collection.prototype.aggregate;
      let done = false;
      vi.spyOn(Collection.prototype, "aggregate").mockImplementation(function (this: Collection, ...args: Parameters<Collection["aggregate"]>) {
        const cursor = aggregate.apply(this, args);
        if (done || this.collectionName !== "runs") return cursor;
        done = true;
        const toArray = cursor.toArray.bind(cursor);
        cursor.toArray = async () => { const rows = await toArray(); await remove(); return rows; };
        return cursor;
      });
    }
    /** Around a flaky Linux leg, an old and a newer Windows report wait. The old one is run 1. */
    async function twoWait() {
      await f.upload({ meta: { variant: "windows", executedAt: at(120_000) } });
      await flaky();
      await score();
      await f.upload({ meta: { variant: "windows", executedAt: at(1000) } });
      return () => f.c.runs.deleteOne({ runId: "1" });
    }
    const blocked = { status: "pending", classification: "unknown", score: null, quarantineEligible: false };
    const nothingEligible = { quarantineEligible: 0, classifications: { flaky: 0 }, counts: { current: 0, pending: 1 } };

    it.each([["list", false], ["detail", true]])("keeps blocking a %s query while one report remains", async (_, detail) => {
      const expire = await twoWait();
      const query = detail ? { tests: [await key("a")] } : {};
      afterGrouping(expire);
      expect(await read(query)).toMatchObject({ ...nothingEligible, items: [blocked] });
      expect(await f.pending()).toBe(1);
      expect(await read(query)).toMatchObject({ ...nothingEligible, pendingUploads: 1, items: [{ ...blocked, pendingUploads: 1 }] });
    });

    it("puts nothing in a flaky-only page", async () => {
      afterGrouping(await twoWait());
      expect(await read({ classification: "flaky", limit: 1 })).toMatchObject({ ...nothingEligible, items: [], next: null });
    });

    it("scopes waiting reports by workflow file, call site and job", async () => {
      const path = { workflowPath: ".github/workflows/ci.yml", workflowCallId: "tests" };
      await flaky(["a"], path);
      await score("linux", path);
      for (const meta of [{}, { ...path, workflowCallId: "other" }, { workflowPath: path.workflowPath }]) await f.upload({ meta });
      expect(await one()).toMatchObject({ status: "current", quarantineEligible: true });
      await f.upload({ meta: { ...path, variant: "windows", workflow: "Renamed" } });
      expect(await one()).toMatchObject({ ...blocked, pendingUploads: 1 });
    });

    it("finds a report that is upgraded to a series during the read", async () => {
      await flaky();
      await score();
      await f.upload({ meta: { variant: "windows", executedAt: at(1000) } });
      await f.c.runs.updateOne({ runId: "5" }, { $unset: { seriesId: "", scoringPendingAt: "", scoringRevision: "" } });
      // The worker assigns the series while the service is looking for reports without one.
      const findOne = Collection.prototype.findOne;
      let done = false;
      vi.spyOn(Collection.prototype, "findOne").mockImplementation(async function (this: Collection, ...args: unknown[]) {
        const filter = args[0] as { seriesId?: { $exists?: boolean } } | undefined;
        if (!done && this.collectionName === "runs" && filter?.seriesId?.$exists === false) {
          done = true;
          await setTimeout(500);
          await backfillLegacyRuns(f.db, f.repo._id);
        }
        return findOne.apply(this, args as Parameters<typeof findOne>);
      });
      expect(await one()).toMatchObject(blocked);
    });
  });

  describe("the statistical window and the workflow cohort", () => {
    /** Linux was flaky in runs 98 to 101 and was replaced in run 102. */
    async function replaced(linux: Record<string, unknown> = {}, next: Record<string, unknown> = {}) {
      for (let run = 98; run <= 101; run++) await f.upload({ failed: run < 100, meta: { runId: String(run), ...linux } });
      await score();
      await f.upload({ meta: { runId: "102", variant: "new", ...next } });
    }
    async function drain() {
      while (await f.pending()) await score("new");
    }
    const laterPass = (i: number, meta: Record<string, unknown> = {}) =>
      f.upload({ meta: { runId: "100", runAttempt: 2, uploadKey: "again" + i, variant: "new", ...meta } });
    const retired = { status: "current", classification: "stable", quarantineEligible: false, historicalFlaky: true,
      series: expect.arrayContaining([
        expect.objectContaining({ variant: "linux", classification: "flaky", current: false, deciding: false }),
        expect.objectContaining({ variant: "new", current: true, deciding: true, latest: expect.objectContaining({ runId: "102" }) }),
      ]) };

    it.each([99, 100, 101])("keeps a replaced leg retired after %i later executions of an older run", async later => {
      await replaced();
      for (let i = 0; i < later; i++) await laterPass(i);
      await drain();
      expect(await f.pending()).toBe(0);
      expect(await one()).toMatchObject(retired);
      expect(await read()).toMatchObject({ quarantineEligible: 0, classifications: { flaky: 0, stable: 1 }, items: [retired] });
      expect(await read({ classification: "flaky", limit: 1 })).toMatchObject({ quarantineEligible: 0, items: [] });
      const row = await f.c.scores.findOne({ variant: "new" });
      expect(row!.evidence.eligible).toBe(100); // the model is unchanged
    }, 60_000);

    it("makes the snapshot stale when the run that decides the cohort ages out", async () => {
      const executedAt = new Date(Date.now() - 80 * DAY);
      await replaced({ executedAt: at(81 * DAY) }, { executedAt: executedAt.toISOString() });
      for (let i = 0; i < 100; i++) await laterPass(i);
      await drain();
      expect((await f.c.scores.findOne({ variant: "new" }))!.staleAfter).toEqual(new Date(+executedAt + 90 * DAY));
      expect(await one()).toMatchObject(retired);
    }, 60_000);

    it("keeps a snapshot without eligible evidence until it expires", async () => {
      await f.upload({ meta: { testOutcome: "cancelled" } });
      await score();
      const row = (await f.c.scores.findOne())!;
      expect(row.windowTo).toBeNull();
      expect(row.staleAfter).toEqual(row.expiresAt);
    });

    it("claims no cohort from a truncated history", async () => {
      await replaced();
      await storeScores(f.db, await loadPending(f.db, { ...f.series, variant: "new" }, undefined, 1));
      expect(await one()).toMatchObject({ status: "incomplete", classification: "unknown", reason: "HISTORY_TRUNCATED", quarantineEligible: false });
    });
  });

  describe("lists", () => {
    /** c: broken, a: flaky, b and d: too little evidence, e: waiting in another job. */
    async function mixed() {
      const base = 40_000;
      for (let i = 0; i < 12; i++) await f.upload({ names: ["c"], failed: true, meta: { runId: "900", uploadKey: "c" + i, sha: String(i % 10).repeat(40), executedAt: at(base - i) } });
      for (let i = 0; i < 4; i++) await f.upload({ names: ["a"], failed: i < 2, meta: { runId: "901", uploadKey: "a" + i } });
      await f.upload({ names: ["b", "d"], meta: { runId: "901", uploadKey: "bd" } });
      await score();
      await f.upload({ names: ["e"], meta: { job: "lint" } });
      await score("linux", { job: "lint" });
      await f.upload({ names: ["e"], failed: true, meta: { job: "lint" } });
    }

    it("counts and ranks only what is valid, before it paginates", async () => {
      await mixed();
      const all = await read();
      expect(all.counts).toMatchObject({ total: 5, current: 4, pending: 1 });
      expect(all.classifications.flaky + all.classifications.broken + all.classifications.stable + all.classifications.unknown).toBe(4);
      expect(all.quarantineEligible).toBe(all.items.filter(item => item.quarantineEligible).length);
      expect(all.items.map(item => item.status)).toEqual(["current", "current", "current", "current", "pending"]);
      const scores = all.items.slice(0, 4).map(item => item.score!);
      expect(scores).toEqual([...scores].sort((a, b) => b - a));
      expect(all.next).toBeNull();

      const paged = [];
      let after: string | undefined;
      do {
        const page = await read({ limit: 2, ...(after && { after }) });
        expect(page.counts).toEqual(all.counts); // The same whichever page is shown.
        paged.push(...page.items);
        after = page.next ?? undefined;
      } while (after);
      expect(paged.map(item => item.t.toString("hex"))).toEqual(all.items.map(item => item.t.toString("hex")));
    });

    it("filters by status and by current label", async () => {
      await mixed();
      expect((await read({ status: "pending" })).items).toHaveLength(1);
      const labelled = await read({ classification: "flaky" });
      expect(labelled.items.length).toBe(labelled.classifications.flaky);
      expect(labelled.items.every(item => item.status === "current" && item.classification === "flaky")).toBe(true);
    });

    it("keeps comparison scopes apart and explains single tests", async () => {
      await flaky();
      await f.upload({ meta: { job: "lint" } });
      await score();
      await score("linux", { job: "lint" });
      const { items } = await read({ tests: [await key("a")] });
      expect(items.map(item => item.scope?.job).sort()).toEqual(["lint", "unit"]);
      expect(items[0]!.series[0]!.explanation).toMatchObject({ failureRate: expect.any(Object), pBroken: expect.any(Number), history: { complete: true } });
      expect((await read()).items[0]!.series[0]!.explanation).toBeUndefined();
    });

    it("rejects invalid pages", async () => {
      for (const query of [{ limit: 0 }, { limit: 201 }, { limit: 1.5 }, { after: "nonsense" }, { after: Buffer.from("[1,2]").toString("base64url") }]) {
        await expect(read(query)).rejects.toThrow(RangeError);
      }
    });

    it("reads through an index", async () => {
      await flaky();
      await score();
      const plan = await f.c.scores.find({ repoId: f.repo._id, branch: "main" }, { hint: "branch_test", sort: { t: 1 } }).explain("executionStats");
      expect(JSON.stringify(plan)).not.toContain('"SORT"');
    });
  });
});
