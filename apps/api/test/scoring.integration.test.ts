import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { scoreSeries, type Observation } from "@heisenscope/shared/scoring";
import { BSON, Collection, Double, ObjectId, type Db, type MongoClient } from "mongodb";
import { makeTestClient, uniqueTestDatabase } from "./test-db.js";
import { collections, type AuthenticatedRepo } from "../src/db/collections.js";
import { createIndexInitializer, validators } from "../src/db/indexes.js";
import { Repos } from "../src/db/repos.js";
import { inspectRepositoryStorage, purgeRepositoryStorage } from "../src/db/storage.js";
import { IngestService } from "../src/ingest/service.js";
import { rollUpStored } from "../src/scoring/read.js";
import { refreshStaleSeries, contextOfRun, scorePendingSeries, type SeriesContext } from "../src/scoring/service.js";
import { historyCursor, claimSeries, readPending, loadPending } from "../src/scoring/load.js";
import { storeScores } from "../src/scoring/store.js";
import { serverClock } from "../src/scoring/context.js";

const uri = process.env.MONGODB_TEST_URI;
if (!uri && process.env.CI && process.env.CI !== "false") throw new Error("CI requires MONGODB_TEST_URI");
if (!uri) console.warn("HS-207 local MongoDB tests skipped because MONGODB_TEST_URI is unset.");

const context = { branch: "main", variant: "linux", workflow: "CI", job: "unit" };
const now = new Date();
const file = "src/a.js";
function report(failed: boolean, path = file) {
  return '<testcase file="' + path + '" classname="A" name="works">' + (failed ? "<failure>oops</failure>" : "") + "</testcase>";
}

describe.skipIf(!uri)("HS-207 stored evidence", () => {
  let client: MongoClient, db: Db, service: IngestService, repo: AuthenticatedRepo, series: SeriesContext;
  beforeAll(async () => { client = makeTestClient(uri!); await client.connect(); });
  beforeEach(async () => {
    db = uniqueTestDatabase(client);
    await createIndexInitializer(db)();
    service = new IngestService(db);
    repo = await register("123");
    series = { repoId: repo._id, ...context };
  }, 30000);
  afterEach(async () => { if (db?.databaseName.startsWith("hs203_test_")) await db.dropDatabase(); }, 30000);
  afterAll(async () => { await client?.close(); });

  async function register(id: string): Promise<AuthenticatedRepo> {
    const created = await new Repos(collections(db).repos).create({
      repositoryId: id, owner: "octo", name: "app" + id, visibility: "public",
    });
    return { _id: created.repoId, githubRepoId: id, retentionDays: 90 };
  }

  function upload(i: number, failed = false, metadata = {}, body = report(failed), auth = repo) {
    return service.ingest(auth, {
      schemaVersion: 1,
      metadata: {
        repository: "octo/app" + auth.githubRepoId, repositoryId: auth.githubRepoId,
        runId: String(i), runAttempt: 1, uploadKey: "upload", event: "push",
        ...context, sha: "a".repeat(40), executedAt: new Date(now.getTime() - 60000 + i).toISOString(),
        durationMs: 10, testOutcome: failed ? "failure" : "success",
        fileHashes: [{ path: file, blobSha: "b".repeat(40) }], ...metadata,
      },
      report: { format: "junit", framework: "jest", xml: "<testsuite>" + body + "</testsuite>" },
    });
  }
  const score = (ctx = series, time = now) => scorePendingSeries(db, ctx, time);
  const pending = () => collections(db).runs.countDocuments({ scoringPendingAt: { $exists: true } });
  const stored = () => collections(db).scores.findOne(series);

  it("scores a stored upload end to end", async () => {
    for (let i = 1; i <= 10; i++) await upload(i, i <= 3);
    expect(await score()).toEqual({ runs: 10, tests: 1 });
    expect(await pending()).toBe(0);
    const result = await stored();
    expect(result).toMatchObject({ classification: "flaky", modelVersion: 1, sourceEvidence: "verified",
      baseline: { rerun: "flagged", anyContradiction: true }, evidence: { failures: 3, passes: 7 } });
    expect(result!.score).toBeCloseTo(0.9999764064, 9);
    expect(result!.expiresAt.getTime() - result!.windowTo!.getTime()).toBe(90 * 86400000);
  }, 30000);

  it("duplicate upload leaves the score unchanged and rescoring is idempotent", async () => {
    const first = await upload(1);
    expect(await contextOfRun(db, new ObjectId(first.uploadId))).toEqual(series);
    expect(await contextOfRun(db, new ObjectId())).toBeNull();
    await score();
    const original = await stored();
    expect((await upload(1)).status).toBe("duplicate");
    expect(await score()).toEqual({ runs: 0, tests: 0 });
    expect(await stored()).toEqual(original);
  });

  it.each(["workflow", "job", "variant"] as const)("keeps %s values apart", async field => {
    const other = { [field]: "other" };
    await upload(1);
    await upload(2, true, other);
    await upload(3, true, other);
    await score();
    await score({ ...series, ...other });
    const rows = await collections(db).scores.find().toArray();
    expect(rows).toHaveLength(2);
    expect(rows.every(r => r.evidence.contradictoryCommits === 0 && r.classification !== "flaky")).toBe(true);
  });

  it("normalizes stable workflow and job identifiers without changing the fingerprint", async () => {
    const run = await upload(1, true, { workflow: " Cafe\u0301 ", job: " unit " });
    await upload(2, false, { workflow: "Café" });
    const ctx = await contextOfRun(db, new ObjectId(run.uploadId));
    expect(ctx).toEqual({ ...series, workflow: "Café" });
    expect(await score(ctx!)).toEqual({ runs: 2, tests: 1 });
  });

  it("isolates same-named workflow files, call sites, branches and legacy uploads", async () => {
    const a = { workflowPath: ".github/workflows/a.yml" };
    const b = { workflowPath: ".github/workflows/b.yaml" };
    const scopes = [a, b, { ...a, workflowCallId: "first" }, { ...a, workflowCallId: "second" },
      { ...a, branch: "other" }, {}];
    await upload(1, false, a);
    await upload(2, true, b);
    await upload(3, true, b);
    await upload(4, false, { ...a, workflow: "renamed" });
    for (const [i, meta] of scopes.slice(2).entries()) await upload(10 + i, true, meta);
    for (const meta of scopes) await score({ ...series, ...meta });
    const rows = await collections(db).scores.find().toArray();
    expect(rows).toHaveLength(6);
    expect(rows.every(row => !row.baseline.anyContradiction && row.classification !== "flaky")).toBe(true);
    expect(rows.find(row => row.evidence.passes === 2)?.workflowPath).toBe(a.workflowPath);
    expect(rows.find(row => row.workflowPath === b.workflowPath)?.evidence.streak).toBe(2);
    expect(await pending()).toBe(0);
  });

  it("isolates repositories", async () => {
    const other = await register("456");
    await upload(1);
    await upload(1, true, {}, undefined, other);
    await score();
    expect(await pending()).toBe(1);
    expect(await collections(db).scores.countDocuments({ repoId: other._id })).toBe(0);
    expect((await stored())!.evidence).toMatchObject({ passes: 1, failures: 0 });
  });

  it("out-of-order uploads give the same score", async () => {
    const tied = { executedAt: now.toISOString() };
    for (const i of [9, 10, 11]) await upload(i, i !== 11, tied);
    await score();
    const first = await stored();
    await purgeRepositoryStorage(db, "123", { execute: true, yes: true, confirmation: "123" });
    for (const i of [11, 10, 9]) await upload(i, i !== 11, tied);
    await score();
    expect(await stored()).toEqual({ ...first, epoch: expect.any(ObjectId) });
    expect(first?.baseline.rerun).toBe("flagged");
  });

  it("a clock rollback still incorporates the newly pending failure", async () => {
    await upload(1);
    await score();
    const first = await stored();
    await upload(2, true);
    await score(series, new Date(now.getTime() - 1000));
    expect((await stored())!.generation).toBeGreaterThan(first!.generation);
    expect((await stored())!.evidence).toMatchObject({ failures: 1, passes: 1 });
    expect(await pending()).toBe(0);
  });

  it.each([0, -1000])("rejects an out-of-order completion with clock offset %i", async offset => {
    await upload(1);
    const slow = await loadPending(db, series, now);
    await upload(2, true);
    const fast = await loadPending(db, series, new Date(+now + offset));
    await storeScores(db, fast);
    await expect(storeScores(db, slow)).rejects.toThrow();
    expect((await stored())?.evidence.failures).toBe(1);
    expect(await pending()).toBe(0);
  });

  it("fences a lower generation that reads late, before either job saves", async () => {
    await upload(1);
    const ticket = await claimSeries(db, series, now);
    const higher = await loadPending(db, series, now);
    await upload(2, true);
    const lower = await readPending(db, ticket);
    await expect(storeScores(db, lower)).rejects.toThrow();
    expect(await pending()).toBe(2);
    await storeScores(db, higher);
    expect(await pending()).toBe(1);
    await score();
    expect((await stored())?.evidence.failures).toBe(1);
  });

  it("serializes concurrent first claims and survives lost acknowledgement responses", async () => {
    await upload(1);
    const both = await Promise.all([loadPending(db, series, now), loadPending(db, series, now)]);
    expect(both.map(b => b.generation).sort()).toEqual([1, 2]);
    const settled = await Promise.allSettled(both.map(b => storeScores(db, b)));
    expect(settled.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect((await stored())?.generation).toBe(2);
    expect(await score()).toEqual({ runs: 0, tests: 0 });
    expect((await stored())?.evidence.passes).toBe(1);
  });

  it("does not acknowledge a run after a partial bulk failure, then repairs it", async () => {
    const body = Array.from({ length: 501 }, (_, i) => report(i === 500, "bulk-" + i)).join("");
    await upload(1, true, {}, body);
    await db.command({ collMod: "scores", validator: { "evidence.passes": 1 } });
    await expect(score()).rejects.toThrow();
    expect(await pending()).toBe(1);
    expect(await collections(db).scores.countDocuments()).toBe(500);
    await db.command({ collMod: "scores", validator: validators.scores });
    await score();
    expect(await collections(db).scores.countDocuments({ generation: 2 })).toBe(501);
    expect(await pending()).toBe(0);
  }, 30000);

  it("checks ownership again after the last write and before clearing anything", async () => {
    await upload(1);
    const batch = await loadPending(db, series, now);
    const scores = db.collection("scores");
    const write = scores.bulkWrite.bind(scores);
    const hook = vi.spyOn(Collection.prototype, "bulkWrite").mockImplementationOnce(async (...args) => {
      const result = await write(...args);
      await claimSeries(db, series, now);
      return result;
    });
    try {
      await expect(storeScores(db, batch)).rejects.toThrow("superseded");
      expect(await pending()).toBe(1);
      expect((await stored())?.generation).toBe(1);
    } finally { hook.mockRestore(); }
    await score();
    expect(await pending()).toBe(0);
  });

  it.each([true, false])("recovers a lost database response (acknowledged=%s)", async acknowledged => {
    await upload(1);
    const batch = await loadPending(db, series, now);
    const runs = db.collection("runs");
    const update = runs.updateMany.bind(runs);
    const hook = vi.spyOn(Collection.prototype, "updateMany").mockImplementationOnce(async (...args) => {
      if (acknowledged) await update(...args);
      throw new Error("lost response");
    });
    try {
      await expect(storeScores(db, batch)).rejects.toThrow("lost response");
      expect(await pending()).toBe(acknowledged ? 0 : 1);
    } finally { hook.mockRestore(); }
    await score();
    expect(await pending()).toBe(0);
    expect((await stored())?.evidence.passes).toBe(1);
    expect(await collections(db).scores.countDocuments()).toBe(1);
  });

  it("requires every test key in the acknowledgement and rejects stale retries", async () => {
    await upload(1, false, {}, report(false) + report(false, "other.js"));
    const batch = await loadPending(db, series, now);
    batch.summaries.pop();
    await expect(storeScores(db, batch)).rejects.toThrow("Incomplete scoring acknowledgement");
    await expect(storeScores(db, batch)).rejects.toThrow();
    expect(await pending()).toBe(1);
    await score();
    expect(await collections(db).scores.countDocuments({ generation: 2 })).toBe(2);
    expect(await pending()).toBe(0);
  });

  it("keeps future evidence pending across large clock errors", async () => {
    await upload(1);
    await expect(score(series, new Date(+now - 3600000))).rejects.toThrow("horizon");
    expect(await pending()).toBe(1);
    await score();
    expect((await stored())?.evidence.passes).toBe(1);
  });

  it("requeues pre-upgrade runs without mixing them with path-qualified uploads", async () => {
    await upload(1);
    await collections(db).runs.updateOne(series, { $unset: { seriesId: "", scoringPendingAt: "" } });
    const meta = { workflowPath: ".github/workflows/ci.yml" };
    await upload(2, true, meta);
    await score();
    expect((await stored())?.evidence.passes).toBe(1);
    expect(await pending()).toBe(1);
    await score({ ...series, ...meta });
    expect(await collections(db).scores.countDocuments()).toBe(2);
    expect(await pending()).toBe(0);
  });

  it("validates sensitivity ordering and incomplete labels in MongoDB", async () => {
    await upload(1);
    await score();
    for (const fields of [{ "scoreSensitivity.min": new Double(1) }, { "scoreSensitivity.max": new Double(0) },
      { "history.complete": false, classification: "stable", reason: "HISTORY_TRUNCATED" }]) {
      await expect(db.collection("scores").updateOne(series, { $set: fields })).rejects.toMatchObject({ code: 121 });
    }
  });

  it("a failed write leaves runs pending", async () => {
    await upload(1);
    await db.command({ collMod: "scores", validator: { modelVersion: -1 } });
    await expect(score()).rejects.toThrow();
    expect(await pending()).toBe(1);
    await db.command({ collMod: "scores", validator: validators.scores });
    await score();
    expect(await pending()).toBe(0);
  });

  it("a run arriving during scoring stays pending", async () => {
    await upload(1);
    const loaded = await loadPending(db, series, now);
    await upload(2);
    await storeScores(db, loaded);
    expect(await pending()).toBe(1);
    expect((await stored())?.evidence.passes).toBe(1);
  });

  it("a missing test adds no evidence", async () => {
    await upload(1);
    await upload(2, false, {}, report(false, "other.js"));
    await score();
    expect((await collections(db).scores.find().toArray()).map(s => s.evidence.passes)).toEqual([1, 1]);
  });

  it("suite errors exclude only their file", async () => {
    await upload(1, true, {}, report(false) + report(false, "other.js") +
      '<testcase file="src/a.js" classname="A" name="Test execution failure: could be caused by test hooks like \'afterAll\'."><failure/></testcase>');
    await score();
    const scores = await collections(db).scores.find().toArray();
    expect(scores).toHaveLength(2);
    expect(scores.map(s => s.evidence.passes).sort()).toEqual([0, 1]);
    expect(scores.some(s => s.evidence.excluded.FILE_SUITE_ERROR === 1)).toBe(true);
  });

  it("historical runs are excluded and cleared", async () => {
    await upload(1);
    await collections(db).runs.updateOne(series, { $unset: { testOutcome: "" } });
    await score();
    expect(await stored()).toMatchObject({ windowFrom: null, evidence: { passes: 0, excluded: { MISSING_TEST_OUTCOME: 1 } } });
    expect(await pending()).toBe(0);
  });

  it("handles missing hashes and conflicting hashes even on uniformly passing code", async () => {
    await upload(1, true, { fileHashes: [] });
    await upload(2);
    await score();
    expect(await stored()).toMatchObject({ sourceEvidence: "commit_only", baseline: { rerun: "unverified" } });
    await upload(3, false, { sha: "c".repeat(40) });
    await upload(4, false, { sha: "c".repeat(40), fileHashes: [{ path: file, blobSha: "c".repeat(40) }] });
    await score(series, new Date(now.getTime() + 1));
    expect((await stored())?.evidence.excluded).toEqual({ SOURCE_CONFLICT: 2 });
  });

  it("keeps an older pending result despite 400 newer cancellations and caps pending work", async () => {
    await upload(9);
    const { runs } = collections(db);
    const seed = (await runs.findOne(series))!;
    await runs.insertMany(Array.from({ length: 400 }, (_, i) => ({
      ...seed, _id: new ObjectId(), runId: String(10 + i), testOutcome: "cancelled" as const,
    })));
    expect(await score()).toEqual({ runs: 50, tests: 1 });
    expect(await pending()).toBe(351);
    expect((await stored())?.evidence).toMatchObject({ eligible: 1, excluded: { CANCELLED: 400 } });
  });

  // One target test surrounded by unrelated shard reports. Only its oldest upload is pending.
  async function history(groups: [number, number][], stride = 10, cancelled = 0) {
    const { runs } = collections(db);
    await upload(1);
    await upload(2, false, {}, report(false, "shard.js"));
    const [target, other] = await runs.find().sort({ runId: 1 }).toArray();
    const rows: Observation[] = [];
    const documents = [];
    let i = 0;
    for (const [j, [f, s]] of groups.entries()) {
      for (let n = 0; n < f + s; n++) {
        const failed = n < f;
        const sha = j.toString(16).padStart(40, "0");
        const executedAt = new Date(+now - 100000 + i);
        const testOutcome = i >= groups.reduce((sum, [a,b]) => sum + a + b, 0) - cancelled
          ? "cancelled" : failed ? "failure" : "success";
        const runId = String(10 + i * stride);
        rows.push({ executionId: runId, runId, runAttempt: 1, uploadKey: "upload", sha, branch: "main",
          executedAt: +executedAt, outcome: failed ? "failed" : "passed", testOutcome, durationMs: 0,
          variant: "linux", contradictoryOutcome: false, fileHadSuiteError: false, testFileHash: "b".repeat(40) });
        for (let k = 0; k < stride; k++) {
          const doc = { ...(k ? other! : target!), _id: new ObjectId(), runId: String(Number(runId) + k), executedAt, sha };
          if (k || i) delete doc.scoringPendingAt;
          if (!k) {
            doc.testOutcome = testOutcome;
            doc.results = [{ ...doc.results[0]!, o: failed ? 1 : 0 }];
            doc.totals = { ...doc.totals, failed: Number(failed), passed: Number(!failed) };
          }
          documents.push(doc);
        }
        i++;
      }
    }
    await runs.deleteMany({ repoId: repo._id });
    await runs.insertMany(documents);
    return rows;
  }

  const cases: [string, [number, number][], number, number][] = [
    ["flaky", [[3,17], [0,40]], 10, 0],
    ["unknown", [[0,60], [3,37]], 10, 0],
    ["flaky", [[3,7], [0,40], [2,0]], 10, 0],
    ["flaky", [[3,7], [0,400]], 1, 400],
    ["unknown", [[0,1]], 401, 0],
  ];
  it.each(cases)("matches full history (%s) for %j", async (label, groups, stride, cancelled) => {
    const rows = await history(groups, stride, cancelled);
    const full = scoreSeries(rows, { asOf: +now });
    expect(full.classification).toBe(label);
    await score();
    expect(await stored()).toMatchObject({ classification: label, evidence: full.evidence, score: full.score,
      history: { complete: true, scannedReports: rows.length } });
    expect(await pending()).toBe(0);
  }, 30000);

  it.each([1, 20])("bounds indexed reads for 150 observations at shard stride %i", async stride => {
    await history([[0,150]], stride);
    const ticket = await claimSeries(db, series, now);
    const run = (await collections(db).runs.findOne({ runId: "10" }))!;
    const cursor = () => historyCursor(db, ticket, [run.results[0]!.t]);
    const plan = await cursor().explain("executionStats");
    const stats = plan.executionStats ?? plan.stages[0].$cursor.executionStats;
    expect(stats.totalDocsExamined).toBeLessThanOrEqual(151);
    expect(JSON.stringify(plan)).toContain("test_history");
    const start = performance.now();
    expect(await cursor().toArray()).toHaveLength(150);
    const projected = performance.now();
    const batch = await readPending(db, ticket);
    const loaded = performance.now();
    await storeScores(db, batch);
    process.stdout.write(JSON.stringify({ stride, docs: stats.totalDocsExamined, keys: stats.totalKeysExamined,
      queryMs: projected-start, loadScoreMs: loaded-projected, storeMs: performance.now()-loaded }) + "\n");
    expect((await stored())?.evidence.eligible).toBe(100);
  }, 30000);

  it("detects an older source conflict beyond the execution window and refills", async () => {
    await history([[0,35], [0,101]], 1);
    await collections(db).runs.updateOne({ runId: "45" }, { $set: { "fileHashes.0.h": "c".repeat(40) } });
    await score();
    expect(await stored()).toMatchObject({ evidence: { eligible: 35, excluded: { SOURCE_CONFLICT: 101 } } });
  });

  it("does not charge other histories against a sparse identity on budget overflow", async () => {
    await upload(1);
    await upload(2, false, {}, report(false, "sparse.js"));
    await upload(3);
    const run = (await collections(db).runs.findOne({ runId: "2" }))!;
    await storeScores(db, await loadPending(db, series, now, BSON.calculateObjectSize(run)));
    const scores = await collections(db).scores.find().toArray();
    expect(scores.find(row => row.t.toString("hex") === run.results[0]!.t.toString("hex"))).toMatchObject({
      history: { complete: true, scannedReports: 1 }, evidence: { passes: 1 },
    });
    expect(scores.filter(row => !row.history.complete)).toHaveLength(1);
    expect(await pending()).toBe(0);
  });

  it("reports truncation explicitly and finishes the pending work", async () => {
    await history([[3,7]], 1);
    await storeScores(db, await loadPending(db, series, now, 1));
    const row = (await stored())!;
    expect(row).toMatchObject({ history: { complete: false }, reason: "HISTORY_TRUNCATED", classification: "unknown" });
    expect(rollUpStored([row], now)).toMatchObject({ classification: "unknown", reason: "HISTORY_TRUNCATED", score: null });
    expect(await pending()).toBe(0);
  });

  it("loads a dense 500-test history in bounded projections without failure text", async () => {
    const body = Array.from({ length: 500 }, (_, i) => report(false, "dense-" + i)).join("");
    await upload(1, false, {}, body);
    const { runs, scores } = collections(db);
    const sample = (await runs.findOne(series))!;
    await runs.updateOne(series, { $set: { "results.0.m": "exclude this text" } });
    const history = Array.from({ length: 149 }, (_, i) => {
      const row = { ...sample, _id: new ObjectId(), runId: String(i + 2) };
      delete row.scoringPendingAt;
      return row;
    });
    await runs.insertMany(history);
    const ticket = await claimSeries(db, series, now);
    const keys = sample.results.map(r => r.t);
    const plan = await historyCursor(db, ticket, keys).explain("executionStats");
    const stats = plan.executionStats ?? plan.stages[0].$cursor.executionStats;
    const start = performance.now();
    const cursor = historyCursor(db, ticket, keys);
    const projected = await cursor.next();
    await cursor.close();
    expect(projected!.results).toHaveLength(500);
    expect(projected!.results.every(r => r.m === undefined)).toBe(true);
    const before = performance.now();
    const batch = await readPending(db, ticket);
    const loaded = performance.now();
    await storeScores(db, batch);
    process.stdout.write(JSON.stringify({ tests: 500, reports: 150, docsPerChunk: stats.totalDocsExamined,
      keysPerChunk: stats.totalKeysExamined, firstPageMs: before-start, loadScoreMs: loaded-before,
      storeMs: performance.now()-loaded }) + "\n");
    expect(stats.totalDocsExamined).toBeLessThanOrEqual(151);
    expect(await scores.countDocuments({ "evidence.eligible": 100 })).toBe(500);
  }, 30000);

  it("uses numeric run order on both sides of the 100-observation cut", async () => {
    await history([[1,100]], 1);
    await collections(db).runs.updateOne({ runId: "10" }, { $set: { runId: "9" } });
    await collections(db).runs.updateMany(series, { $set: { executedAt: now } });
    await score();
    expect((await stored())?.evidence).toMatchObject({ failures: 0, passes: 100 });
  });

  it("stores a second bulk batch and keeps tests in the same run separate", async () => {
    const body = Array.from({ length: 501 }, (_, i) => report(i === 500, "test-" + i + ".js")).join("");
    await upload(1, true, {}, body);
    expect(await score()).toEqual({ runs: 1, tests: 501 });
    expect(await collections(db).scores.countDocuments({ "evidence.passes": 1 })).toBe(500);
    expect(await collections(db).scores.countDocuments({ "evidence.streak": 1 })).toBe(1);
    expect(await pending()).toBe(0);
  }, 30000);

  it("uses only each test's own hash and refuses truncated registry paths as proof", async () => {
    const long = "a".repeat(520) + ".js";
    const body = (failed: boolean) => report(failed) + report(failed, long) + report(failed, "other.js");
    const fileHashes = [file, long].map(path => ({ path, blobSha: "b".repeat(40) }));
    await upload(1, true, { fileHashes }, body(true));
    await upload(2, false, { fileHashes }, body(false));
    await score();
    expect(await collections(db).scores.countDocuments({ "baseline.rerun": "flagged" })).toBe(1);
    expect(await collections(db).scores.countDocuments({ "baseline.rerun": "unverified" })).toBe(2);
  });

  it("supersedes the old environment on this branch and keeps simultaneous matrix legs", async () => {
    await history([[10,0]], 1);
    await score();
    const next = { ...series, variant: "linux-new" };
    const changed = { variant: next.variant, sha: "c".repeat(40) };
    const roll = async () => rollUpStored(await collections(db).scores.find().toArray(), now);
    await upload(30, false, changed);
    await score(next);
    expect(await roll()).toMatchObject({ classification: "unknown", quarantineEligible: false });
    for (let i = 31; i < 70; i++) await upload(i, false, changed);
    await score(next);
    expect(await roll()).toMatchObject({ classification: "stable", historicalSeries: 1 });
    // An older run arrives late, and an even older one is executed again. Neither revives the environment.
    await upload(20, true, { executedAt: new Date(+now - 200000).toISOString() });
    await upload(5, true, { runAttempt: 2, executedAt: new Date(+now - 1000).toISOString() });
    await score();
    expect((await roll()).classification).toBe("stable");
    await upload(81, true, { testOutcome: "cancelled" });
    await score();
    expect((await roll()).classification).toBe("stable");
    await upload(69, true, { uploadKey: "matrix" });
    await score();
    expect((await roll()).classification).toBe("broken");
  }, 30000);

  it("keeps historical flakiness without using it as a current label or score", async () => {
    await history([[3,7]], 1);
    await score();
    const rows = () => collections(db).scores.find().toArray();
    expect(rollUpStored(await rows(), new Date(+now + 15 * 86400000))).toMatchObject({
      classification: "unknown", historicalFlaky: true, score: null, quarantineEligible: false });
    await upload(31, false, { variant: "new" });
    await score({ ...series, variant: "new" });
    expect(rollUpStored(await rows(), now)).toMatchObject({
      classification: "unknown", historicalFlaky: true, quarantineEligible: false });
    for (const other of [{ branch: "feature" }, { job: "other" }, { workflow: "other" }]) {
      const old = (await stored())!;
      expect(() => rollUpStored([old, { ...old, ...other }], now)).toThrow();
    }
  });

  it("refreshes an aged window without ingestion and fails closed before refresh", async () => {
    const past = new Date(+now - 89 * 86400000).toISOString();
    await upload(1, true, { executedAt: past });
    await upload(2, true);
    await upload(3);
    await score();
    expect((await stored())?.classification).toBe("flaky");
    const later = new Date(+now + 2 * 86400000);
    expect(rollUpStored([(await stored())!], later).classification).toBe("unknown");
    // Two days pass for the database too. A worker clock that is ahead on its own is rejected.
    await expect(refreshStaleSeries(db, series, later)).rejects.toMatchObject({ code: "CLOCK_SKEW" });
    vi.spyOn(serverClock, "read").mockResolvedValue(later);
    expect(await refreshStaleSeries(db, series, later)).toBe(1);
    expect(await stored()).toMatchObject({ classification: "unknown", reason: "SUSPECTED_FLAKY" });
    expect(await refreshStaleSeries(db, series, later)).toBe(0);
    vi.restoreAllMocks();
  });

  it("rejects a pre-purge claim and supports maximum NFC expansion", async () => {
    const wide = { workflow: "\u0958".repeat(256), job: "\u0958".repeat(256) };
    await upload(1, false, wide);
    const ctx = { ...series, ...wide };
    await score(ctx);
    expect(await pending()).toBe(0);
    await upload(2, true, wide);
    const loaded = await loadPending(db, ctx, now);
    await purgeRepositoryStorage(db, "123", { execute: true, yes: true, confirmation: "123" });
    await expect(storeScores(db, loaded)).rejects.toThrow();
    expect(await collections(db).scores.countDocuments()).toBe(0);
  });

  it("purge removes scores only on execution and keeps them outside admission quota", async () => {
    await upload(1);
    await score();
    const info = await inspectRepositoryStorage(db, "123");
    expect(info.scores.count).toBe(1);
    expect(info.usedBytes).toBe(info.runs.bytes + info.tests.bytes);
    await purgeRepositoryStorage(db, "123", { execute: false });
    expect(await stored()).not.toBeNull();
    expect((await purgeRepositoryStorage(db, "123", { execute: true, yes: true, confirmation: "123" })).deletedScores).toBe(1);
    expect(await stored()).toBeNull();
  });
});
