import { Binary, Collection, ObjectId, type MongoClient } from "mongodb";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { purgeRepositoryStorage } from "../src/db/storage.js";
import { openAttempt } from "../src/scoring/attempts.js";
import { seriesKey } from "../src/scoring/context.js";
import { readTestScores } from "../src/scoring/read.js";
import { resetSeries, retryFailedSeries } from "../src/scoring/recovery.js";
import { scorePendingSeries } from "../src/scoring/service.js";
import { hold } from "./hold.js";
import { requireInCi, scoringFixture, type Fixture } from "./scoring-fixture.js";
import { makeTestClient } from "./test-db.js";

const uri = requireInCi("MONGODB_TEST_URI");
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

// HS-209-R3, finding D: a purge or reset that was suspended, replaced and then resumed must not
// touch anything that was written after its successor finished. Since HS-211B-R1 it cannot be
// replaced any more (maintenance.integration.test.ts). This is the second line of defence.
describe.skipIf(!uri)("HS-211A destructive write fencing", () => {
  let client: MongoClient, f: Fixture;
  beforeAll(async () => { client = await makeTestClient(uri!).connect(); });
  afterAll(async () => { await client?.close(); });
  beforeEach(async () => { f = await scoringFixture(client); });
  afterEach(async () => { vi.restoreAllMocks(); await f?.drop(); });

  const purge = () => purgeRepositoryStorage(f.db, "123", { execute: true, yes: true, confirmation: "123", drainTimeoutMs: 200 });
  const reset = () => resetSeries(f.db, f.repo._id, seriesKey(f.series), 200);
  const commands = { purge, reset };
  const outcome = (work: Promise<unknown>) => work.then(() => "done", (error: { code?: string }) => error.code ?? String(error));

  /** Two failures and two passes on one commit, scored: a current, flaky, eligible test. */
  async function evidence(repo = f.repo) {
    for (const failed of [true, true, false, false]) await f.upload({ failed, repo });
    await scorePendingSeries(f.db, { ...f.series, repoId: repo._id });
    const attempt = await openAttempt(f.db, { repoId: repo._id, seriesId: seriesKey({ ...f.series, repoId: repo._id }), kind: "refresh" }, "unit");
    await attempt!.fail({ category: "corrupt", code: "INVALID_EVIDENCE" });
  }
  /** Everything stored except the repositories themselves. */
  const contents = async () => Object.fromEntries(await Promise.all((["runs", "tests", "state", "scores", "failures"] as const)
    .map(async name => [name, await (f.c[name] as unknown as Collection).find().sort({ _id: 1 }).toArray()] as const)));
  /** Remove the hold by hand. No command does this while the other one may resume. The deletes must
   * be harmless even then. */
  const seize = () => f.c.repos.updateOne({ _id: f.repo._id }, { $unset: { scoringOperation: "" } });

  it.each([
    ["purge", "runs", "deleteMany", 1], ["purge", "series_state", "deleteMany", 1], ["purge", "scores", "deleteMany", 1],
    ["purge", "scoring_failures", "deleteMany", 1], ["purge", "tests", "deleteMany", 1],
    ["reset", "runs", "updateMany", 1], ["reset", "series_state", "deleteMany", 1], ["reset", "scores", "deleteMany", 1],
    ["reset", "scoring_failures", "deleteMany", 1], ["reset", "runs", "updateMany", 2],
  ] as const)("a replaced %s that resumes at %s.%s (%i) changes nothing its successor left", async (kind, collection, method, nth) => {
    const other = await f.register("456");
    await evidence();
    await evidence(other);
    let calls = 0;
    const held = hold(collection, method, () => ++calls === nth);
    const suspended = outcome(commands[kind]());
    await held.reached;
    await seize();
    await commands[kind]();
    await evidence();

    const before = await contents();
    held.release();
    expect(await suspended).toBe("OPERATION_LOST");
    expect(await contents()).toEqual(before);
    const report = await readTestScores(f.db, f.repo._id, { branch: "main" });
    expect(report!.items).toMatchObject([{ status: "current", classification: "flaky", quarantineEligible: true }]);
    expect(await f.c.repos.countDocuments({ scoringOperation: { $exists: true } })).toBe(0);
  });

  it.each(["purge", "reset"] as const)("a replaced %s that resumes while its successor still runs leaves it in charge", async kind => {
    await evidence();
    const first = hold(kind === "purge" ? "runs" : "scores", "deleteMany");
    const suspended = outcome(commands[kind]());
    await first.reached;
    await seize();
    vi.restoreAllMocks();
    const second = hold("scoring_failures", "deleteMany");
    const successor = outcome(commands[kind]());
    await second.reached;
    first.release();
    expect(await suspended).toBe("OPERATION_LOST");
    expect(await f.c.repos.countDocuments({ "scoringOperation.kind": kind })).toBe(1);
    second.release();
    expect(await successor).toBe("done");
    expect(await f.c.failures.countDocuments()).toBe(0);
  });

  it("purges rows stored before rows carried an incarnation, and a late delete of those spares new ones", async () => {
    await evidence();
    await f.c.tests.updateMany({}, { $unset: { incarnation: "" } });
    await f.c.failures.updateMany({}, { $unset: { incarnation: "" } });
    const held = hold("tests", "deleteMany");
    const suspended = outcome(purge());
    await held.reached;
    await seize();
    expect(await purge()).toMatchObject({ deletedTests: 1 });
    await evidence();
    const before = await contents();
    held.release();
    expect(await suspended).toBe("OPERATION_LOST");
    expect(await contents()).toEqual(before);
  });

  it("deletes more rows than one page holds", async () => {
    await f.upload({ names: Array.from({ length: 2_500 }, (_, i) => "t" + i) });
    await scorePendingSeries(f.db, f.series);
    expect(await purge()).toMatchObject({ deletedRuns: 1, deletedScores: 2_500, deletedTests: 2_500 });
  });

  it("an operator's late retry does not remove a failure recorded after it", async () => {
    await evidence();
    const held = hold("scoring_failures", "deleteMany");
    const late = retryFailedSeries(f.db, f.repo._id);
    await held.reached;
    expect(await retryFailedSeries(f.db, f.repo._id)).toBe(1);
    const attempt = await openAttempt(f.db, { repoId: f.repo._id, seriesId: seriesKey(f.series), kind: "refresh" }, "unit");
    await attempt!.fail({ category: "corrupt", code: "INVALID_EVIDENCE" });
    held.release();
    expect(await late).toBe(0);
    expect(await f.c.failures.countDocuments({ status: "dead" })).toBe(1);
  });

  describe("a writer that ignores the hold", () => {
    it("cannot leave a run behind without the names the purge deleted", async () => {
      await evidence();
      const held = hold("tests", "deleteMany"); // The runs are already gone.
      const purging = outcome(purge());
      await held.reached;
      const run = { ...(await insertedRun()) };
      await f.c.runs.insertOne(run);
      held.release();
      expect(await purging).toBe("done");
      expect([await f.c.runs.countDocuments(), await f.c.tests.countDocuments()]).toEqual([0, 0]);
    });

    /** A stored run of another repository, moved to this one. */
    async function insertedRun() {
      const other = await f.register("789");
      await f.upload({ repo: other });
      const run = (await f.c.runs.findOneAndDelete({ repoId: other._id }))!;
      await f.c.tests.deleteMany({ repoId: other._id });
      return { ...run, _id: new ObjectId(), repoId: f.repo._id, seriesId: new Binary(seriesKey(f.series).value()) };
    }
  });
});
