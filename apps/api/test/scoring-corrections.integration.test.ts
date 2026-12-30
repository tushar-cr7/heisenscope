import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Collection, ObjectId, type MongoClient } from "mongodb";
import { makeTestClient } from "./test-db.js";
import { requireInCi, scoringFixture, type Fixture } from "./scoring-fixture.js";
import { purgeRepositoryStorage } from "../src/db/storage.js";
import { serverClock, seriesKey } from "../src/scoring/context.js";
import { SERVER_FILTER_KEYS, claimSeries, historyCursor, loadPending } from "../src/scoring/load.js";
import { storeScores } from "../src/scoring/store.js";
import { scorePendingSeries } from "../src/scoring/service.js";
import { WorkerActivity, pauseScoring } from "../src/scoring/activity.js";
import { resetSeries } from "../src/scoring/recovery.js";

const uri = requireInCi("MONGODB_TEST_URI");
const DAY = 86_400_000;
const purge = (f: Fixture, drainTimeoutMs?: number) => purgeRepositoryStorage(f.db, "123", {
  execute: true, yes: true, confirmation: "123", ...(drainTimeoutMs !== undefined && { drainTimeoutMs }),
});

describe.skipIf(!uri)("HS-208-R2 corrections", () => {
  let client: MongoClient, f: Fixture;
  beforeAll(async () => { client = makeTestClient(uri!); await client.connect(); });
  beforeEach(async () => { f = await scoringFixture(client); }, 30_000);
  afterEach(async () => { vi.restoreAllMocks(); await f?.drop(); }, 30_000);
  afterAll(async () => { await client?.close(); });

  describe("N2: large identity sets", () => {
    it("reads one index key per report and never transfers unrelated reports", async () => {
      const names = Array.from({ length: SERVER_FILTER_KEYS + 1 }, (_, i) => "t" + i);
      for (let i = 0; i < 5; i++) await f.upload({ names });
      for (let i = 0; i < 5; i++) await f.upload({ names: ["other-shard"] });
      await f.upload({ names, meta: { branch: "elsewhere" } });
      const ticket = await claimSeries(f.db, f.series);
      const run = (await f.c.runs.findOne({ runId: "1" }))!;
      const cursor = () => historyCursor(f.db, ticket, run.results.map(r => r.t));
      const plan = await cursor().explain("executionStats");
      const stats = plan.executionStats ?? plan.stages[0].$cursor.executionStats;
      expect(stats.totalKeysExamined).toBeLessThanOrEqual(11);
      expect(stats.nReturned).toBe(5);
      expect(await cursor().toArray()).toHaveLength(5);
    });

    it("returns the same evidence from both query strategies", async () => {
      const names = Array.from({ length: 40 }, (_, i) => "t" + i);
      for (let i = 0; i < 12; i++) await f.upload({ names: names.filter((_, k) => (k + i) % 3), failed: i % 4 === 0 });
      const ticket = await claimSeries(f.db, f.series);
      const keys = (await f.c.tests.find().sort({ _id: 1 }).limit(25).toArray()).map(test => test._id);
      const wanted = new Set(keys.map(key => key.toString("hex")));
      const read = async (serverFilter: boolean) => (await historyCursor(f.db, ticket, keys, serverFilter).toArray())
        .map(row => ({ ...row, results: row.results.filter(r => wanted.has(r.t.toString("hex"))) }))
        .sort((a, b) => Number(a.runId) - Number(b.runId));
      const filtered = await read(true);
      expect(filtered).toHaveLength(12);
      expect(await read(false)).toEqual(filtered);
    });

    it("scores a suite above the threshold exactly like its tests scored in small groups", async () => {
      const names = Array.from({ length: SERVER_FILTER_KEYS + 40 }, (_, i) => "t" + i);
      for (let i = 0; i < 12; i++) await f.upload({ names: names.filter((_, k) => (k * 7 + i) % 5), failed: i % 4 === 0 });
      const now = new Date();
      const summaries = async () => {
        const batch = await loadPending(f.db, f.series, now);
        return new Map(batch.summaries.map(({ t, ...rest }) => [t.toString("hex"), rest]));
      };
      const large = await summaries();
      expect(large.size).toBe(names.length);
      // Leave a single small report pending at a time so the other strategy is used.
      await f.c.runs.updateMany({}, { $unset: { scoringPendingAt: "" } });
      const some = (await f.c.runs.findOne({ runId: "1" }))!.results.slice(0, SERVER_FILTER_KEYS - 1);
      await f.c.runs.insertOne({ ...(await f.c.runs.findOne({ runId: "1" }))!, _id: new ObjectId(), runId: "999", scoringPendingAt: now,
        executedAt: new Date(+now - 80 * DAY), testOutcome: "cancelled", results: some,
        totals: { tests: some.length, passed: some.filter(r => r.o === 0).length, failed: some.filter(r => r.o === 1).length, skipped: 0 } });
      const small = await summaries();
      expect(small.size).toBe(some.length);
      for (const [key, summary] of small) {
        const { evidence, ...result } = summary.result;
        const { evidence: expected, ...rest } = large.get(key)!.result;
        expect(result).toEqual(rest);
        expect(evidence).toEqual({ ...expected, excluded: { ...expected.excluded, CANCELLED: 1 } });
      }
    }, 30_000);
  });

  describe("N3: scoring clock", () => {
    it.each([200 * DAY, 11 * 60_000, -11 * 60_000])("rejects a clock %i ms away before changing anything", async offset => {
      await f.upload();
      await expect(scorePendingSeries(f.db, f.series, new Date(Date.now() + offset))).rejects.toMatchObject({ code: "CLOCK_SKEW" });
      expect(await f.c.state.countDocuments()).toBe(0);
      expect(await f.c.scores.countDocuments()).toBe(0);
      expect(await f.pending()).toBe(1);
      await scorePendingSeries(f.db, f.series);
      expect((await f.c.scores.findOne())!.evidence.passes).toBe(1);
    });

    it("tolerates ordinary drift and otherwise uses the database clock", async () => {
      await f.upload();
      await scorePendingSeries(f.db, f.series, new Date(Date.now() + 9 * 60_000));
      expect(await f.pending()).toBe(0);
      const trusted = new Date(Date.now() + 20 * 60_000);
      vi.spyOn(serverClock, "read").mockResolvedValue(trusted);
      await f.upload();
      await scorePendingSeries(f.db, f.series);
      expect((await f.c.state.findOne())!.asOf).toEqual(trusted);
    });

    it("refuses a poisoned horizon without acknowledging evidence, and reset repairs it", async () => {
      for (let i = 0; i < 4; i++) await f.upload({ failed: i < 2 });
      await scorePendingSeries(f.db, f.series);
      // The state an older release could leave behind: an empty window scored in the future.
      const poison = new Date(Date.now() + 200 * DAY);
      await f.c.state.updateOne({}, { $set: { asOf: poison } });
      await f.c.scores.updateMany({}, { $set: { asOf: poison, classification: "unknown" } });
      await f.upload({ failed: true });
      const before = await f.c.state.findOne();
      await expect(scorePendingSeries(f.db, f.series)).rejects.toMatchObject({ code: "HORIZON_POISONED" });
      expect(await f.c.state.findOne()).toEqual(before);
      expect(await f.pending()).toBe(1);

      expect(await resetSeries(f.db, f.repo._id, seriesKey(f.series))).toEqual({ requeuedRuns: 5, deletedScores: 1 });
      expect(await f.pending()).toBe(5);
      await scorePendingSeries(f.db, f.series);
      expect(await f.pending()).toBe(0);
      expect((await f.c.scores.findOne())!.evidence).toMatchObject({ failures: 3, passes: 2 });
    });
  });

  describe("N4: purge and orphaned scores", () => {
    // A worker that ignores the pause (or a zombie) writes, then dies before its ownership check.
    async function interruptedPurge(between: () => Promise<unknown> = async () => {}) {
      for (let i = 0; i < 4; i++) await f.upload({ names: ["a", "b"], failed: i < 2 });
      const old = await loadPending(f.db, f.series, new Date());
      const scores = f.db.collection("scores");
      const write = scores.bulkWrite.bind(scores);
      vi.spyOn(Collection.prototype, "bulkWrite").mockImplementationOnce(async (...args) => {
        await purge(f);
        await between();
        await write(...args).catch(() => {}); // The process dies whatever the database answered.
        throw new Error("process killed");
      });
      await expect(storeScores(f.db, old)).rejects.toThrow("process killed");
      return old.epoch;
    }

    it("recovers a recreated series from scores of a purged generation", async () => {
      const epoch = await interruptedPurge();
      expect(await f.c.scores.countDocuments({ epoch })).toBe(2);
      await f.upload({ names: ["a"] });
      await scorePendingSeries(f.db, f.series);
      expect(await f.pending()).toBe(0);
      const rows = await f.c.scores.find().toArray();
      expect(rows.map(row => row.evidence)).toMatchObject([{ eligible: 1, failures: 0 }]);
      expect(rows[0]!.epoch.equals(epoch)).toBe(false);
    });

    it("recovers when the orphan appears after the series was scored again", async () => {
      await interruptedPurge(async () => {
        await f.upload({ names: ["a"] });
        await scorePendingSeries(f.db, f.series);
      });
      expect(await f.c.scores.countDocuments()).toBe(2);
      await f.upload({ names: ["a", "b"] });
      await scorePendingSeries(f.db, f.series);
      expect(await f.pending()).toBe(0);
      const state = (await f.c.state.findOne())!;
      const rows = await f.c.scores.find().sort({ "evidence.eligible": 1 }).toArray();
      expect(rows.map(row => row.evidence.eligible)).toEqual([1, 2]);
      expect(rows.every(row => row.epoch.equals(state.epoch))).toBe(true);
    });

    it("never deletes a summary of the current generation", async () => {
      await f.upload();
      const slow = await loadPending(f.db, f.series, new Date());
      const scores = f.db.collection("scores");
      const write = scores.bulkWrite.bind(scores);
      vi.spyOn(Collection.prototype, "bulkWrite").mockImplementationOnce(async (...args) => {
        await f.upload({ failed: true });
        await scorePendingSeries(f.db, f.series);
        return write(...args);
      });
      const current = async () => (await f.c.scores.find().toArray()).map(row => [row.generation, row.evidence.eligible]);
      await expect(storeScores(f.db, slow)).rejects.toMatchObject({ code: "WRITE_CONFLICT" });
      expect(await current()).toEqual([[2, 2]]);
      expect(await f.pending()).toBe(0);
    });

    it("waits for active work in that repository, then purges and resumes", async () => {
      await f.upload();
      const activity = new WorkerActivity(f.db);
      expect(await activity.begin(f.repo._id)).toBe(true);
      let finished = false;
      const purging = purge(f).finally(() => { finished = true; });
      await vi.waitFor(async () => expect((await f.c.repos.findOne())!.scoringOperation).toMatchObject({ kind: "purge" }));
      expect(await activity.begin(f.repo._id)).toBe(false);
      // Simulate the batch that was already running when the pause arrived.
      await f.c.workers.updateOne({}, { $set: { activeRepoId: f.repo._id } });
      await new Promise(resolve => setTimeout(resolve, 400));
      expect(finished).toBe(false);
      expect(await f.c.runs.countDocuments()).toBe(1);
      await activity.end();
      await expect(purging).resolves.toMatchObject({ deletedRuns: 1 });
      expect(await activity.begin(f.repo._id)).toBe(true);
    });

    it("deletes nothing if the worker does not drain, and ignores other repositories and dead workers", async () => {
      const other = await f.register("456");
      await f.upload();
      const busy = new WorkerActivity(f.db), elsewhere = new WorkerActivity(f.db);
      await elsewhere.begin(other._id);
      await busy.begin(f.repo._id);
      await expect(purge(f, 300)).rejects.toMatchObject({ code: "WORKER_BUSY" });
      expect(await f.c.runs.countDocuments()).toBe(1);
      expect((await f.c.repos.findOne({ _id: f.repo._id }))!.scoringOperation).toBeUndefined();
      await f.c.workers.updateOne({ activeRepoId: f.repo._id }, { $set: { heartbeatAt: new Date(Date.now() - 120_000) } });
      await expect(purge(f, 300)).resolves.toMatchObject({ deletedRuns: 1 });
    });

    it("keeps an operator's own pause in place after a purge", async () => {
      await pauseScoring(f.db, f.repo._id);
      await purge(f);
      expect((await f.c.repos.findOne())!.scoringPausedAt).toBeInstanceOf(Date);
    });
  });

  it("confirms ownership with a replicated write before acknowledging", async () => {
    await f.upload();
    const batch = await loadPending(f.db, f.series, new Date());
    const before = await f.c.state.findOne();
    await storeScores(f.db, batch);
    const after = await f.c.state.findOne();
    expect(after!.confirmation).toBeInstanceOf(ObjectId);
    expect({ ...after, confirmation: undefined }).toEqual({ ...before, confirmation: undefined });
  });
});
