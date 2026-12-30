import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { Binary, BSON, MongoClient, ObjectId, MongoNetworkError, MongoServerError } from "mongodb";
import type { Db } from "mongodb";
import request from "supertest";
import { createApp } from "../src/app.js";
import { collections, DAY_MS, MAX_IDENTITIES } from "../src/db/collections.js";
import type { AuthenticatedRepo, TestDocument } from "../src/db/collections.js";
import { createIndexInitializer, indexes } from "../src/db/indexes.js";
import { Repos } from "../src/db/repos.js";
import { IngestStore } from "../src/db/ingest-store.js";
import { IngestService } from "../src/ingest/service.js";
import { serverClock } from "../src/scoring/context.js";
import { hashAuthorization, issueToken } from "../src/ingest/auth.js";
import { makeTestClient, uniqueTestDatabase } from "./test-db.js";
import { LIMITS, validateIngestRequest } from "@heisenscope/shared/ingest";
import type { TestStepOutcome } from "@heisenscope/shared/ingest";
import { rawPost } from "./raw-http.js";
import { STORAGE_LIMIT_BYTES } from "../src/ingest/limits.js";
import { DEFAULT_REPO_STORAGE_QUOTA_BYTES } from "../src/db/collections.js";
import { inspectRepositoryStorage, purgeRepositoryStorage } from "../src/db/storage.js";
import { createServer, connect } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { checkMongoReadiness } from "../src/mongo-readiness.js";

const uri = process.env.MONGODB_TEST_URI;
if (!uri) {
  if (process.env.CI && process.env.CI !== "false") throw new Error("CI requires MONGODB_TEST_URI for real integration tests.");
  console.warn("HS-203 real MongoDB integration tests skipped: MONGODB_TEST_URI is unset.");
}

const testCase = '<testcase file="tests/a.test.js" classname="A" name="works" time="0.001"/>';
const xml = "<testsuite>" + testCase + "</testsuite>";
function envelope(repositoryId = "123", uploadKey = "test/0/upload", report = xml, testOutcome: TestStepOutcome = "success") {
  return {
    schemaVersion: 1,
    metadata: {
      repository: "octo/shop", repositoryId, runId: "456", runAttempt: 1, uploadKey,
      sha: "a".repeat(40), branch: "main", event: "push", workflow: "CI", job: "test",
      variant: "Linux;node=24", executedAt: "2026-12-19T13:51:51.000Z", durationMs: 973, testOutcome,
    },
    report: { format: "junit", framework: "jest", xml: report },
  };
}

describe.skipIf(!uri)("HS-203 real MongoDB 8.0 integration", () => {
  let client: MongoClient;
  let db: Db;
  let repos: Repos;
  let service: IngestService;
  let auth: AuthenticatedRepo;
  let authorization: string;

  beforeAll(async () => {
    client = makeTestClient(uri!);
    const info = await client.db("admin").command({ buildInfo: 1 });
    expect(info.version).toMatch(/^8\.0\./);
    console.log("Real MongoDB integration version:", info.version);
  });
  beforeEach(async () => {
    db = uniqueTestDatabase(client);
    await createIndexInitializer(db)();
    repos = new Repos(collections(db).repos);
    service = new IngestService(db);
    const issued = await repos.create({ repositoryId: "123", owner: "octo", name: "shop", visibility: "public" });
    authorization = "Bearer " + issued.token;
    const authenticated = await service.authenticate(hashAuthorization(authorization)!);
    if (!authenticated) throw new Error("Synthetic repository did not authenticate.");
    auth = authenticated;
  }, 30_000);
  afterEach(async () => {
    vi.restoreAllMocks();
    if (db?.databaseName.startsWith("hs203_test_")) await db.dropDatabase();
  }, 30_000);
  afterAll(async () => { await client?.close(); });

  function app() { return createApp({ corsOrigins: [], ingest: service }); }
  function post(body: unknown, token = authorization) {
    return request(app()).post("/ingest").set("Authorization", token).send(body as object);
  }

  it("authenticates, rotates two active tokens, revokes, and stores only hashes", async () => {
    const repo = { repositoryId: "123", owner: "octo", name: "shop", visibility: "public" as const };
    const initial = await collections(db).repos.findOne({ _id: auth._id });
    expect(initial?.uploadTokens).toHaveLength(1);
    expect(initial?.uploadTokens[0]?.hash.value()).toHaveLength(32);
    expect(JSON.stringify(initial).includes(authorization.slice(7))).toBe(false);
    const rotated = await repos.addToken(repo);
    expect(rotated).not.toBeNull();
    expect(await repos.addToken(repo)).toBeNull();
    const second = "Bearer " + rotated!.token;
    expect((await service.authenticate(hashAuthorization(second)!))?._id).toEqual(auth._id);
    expect((await service.authenticate(hashAuthorization(authorization)!))?._id).toEqual(auth._id);
    expect(await repos.revoke("123", initial!.uploadTokens[0]!.id)).toBe(true);
    const revoked = await post(envelope(), authorization);
    expect(revoked.status).toBe(401);
    const unknown = await post(envelope(), "Bearer " + issueToken().plaintext).expect(401);
    expect(unknown.body).toEqual(revoked.body);
    await post(envelope(), second).expect(201);
    expect(await repos.revoke("123", initial!.uploadTokens[0]!.id)).toBe(false);
    expect(await repos.addToken(repo)).not.toBeNull();
  });

  it("atomically enforces the two-token rotation limit under concurrent requests", async () => {
    const publicRepo = { repositoryId: "123", owner: "octo", name: "shop", visibility: "public" as const };
    const results = await Promise.all(Array.from({ length: 8 }, () => repos.addToken(publicRepo)));
    expect(results.filter(Boolean)).toHaveLength(1);
    const record = await collections(db).repos.findOne({ _id: auth._id });
    expect(record?.uploadTokens.filter((token) => !token.revokedAt)).toHaveLength(2);
  });

  it("stores one complete run with compact executions, pending marker and registry; identical retry is 200", async () => {
    const body = envelope();
    const first = await post(body).expect(201);
    const repeat = await post(body).expect(200);
    expect(repeat.body).toEqual({ ...first.body, status: "duplicate" });
    const runs = collections(db).runs;
    const run = await runs.findOne({ repoId: auth._id });
    expect(await runs.countDocuments({})).toBe(1);
    expect(run?.totals).toEqual({ tests: 1, passed: 1, failed: 0, skipped: 0 });
    expect(run?.results[0]).toMatchObject({ o: 0, d: 1 });
    expect(run?.results[0]?.t.value()).toHaveLength(16);
    expect(run?.payloadHash.value()).toHaveLength(32);
    expect(run?.scoringPendingAt).toEqual(run?.receivedAt);
    expect(run?.expiresAt.getTime()).toBe(run!.receivedAt.getTime() + 90 * DAY_MS);
    expect(run?.sha).toBe(body.metadata.sha);
    expect(run?.variant).toBe("Linux;node=24");
    expect(run?.testOutcome).toBe("success");
    expect(JSON.stringify(run)).not.toContain(body.report.xml);
    const test = await collections(db).tests.findOne({ repoId: auth._id, _id: run!.results[0]!.t });
    expect(test).toMatchObject({ file: "tests/a.test.js", suite: "A", name: "works" });
    expect(test!.expiresAt.getTime()).toBeGreaterThan(run!.expiresAt.getTime());
  });

  it("deduplicates reordered JSON and gzipped bodies and refuses changed payloads", async () => {
    const body = envelope();
    const first = await post(body).expect(201);
    const reordered = { report: body.report, metadata: Object.fromEntries(Object.entries(body.metadata).reverse()), schemaVersion: 1 };
    await post(reordered).expect(200);
    const zipped = gzipSync(JSON.stringify(reordered, null, 2));
    expect((await rawPost(app(), zipped, { Authorization: authorization, "Content-Encoding": "gzip" })).status).toBe(200);
    const before = await collections(db).runs.findOne({ repoId: auth._id });
    const changed = await post({ ...body, metadata: { ...body.metadata, branch: "other" } }).expect(409);
    expect(changed.body.code).toBe("UPLOAD_CONFLICT");
    expect(await collections(db).runs.findOne({ repoId: auth._id })).toEqual(before);
    expect(first.body.uploadId).toBe(before!._id.toHexString());
    expect(await collections(db).tests.countDocuments({})).toBe(1);
  });

  it("uses database uniqueness during 25 simultaneous identical service uploads", async () => {
    const other = new IngestService(db);
    const responses = await Promise.all(Array.from({ length: 25 }, (_, index) => (index % 2 ? other : service).ingest(auth, envelope())));
    expect(responses.filter((result) => result.status === "stored")).toHaveLength(1);
    expect(responses.filter((result) => result.status === "duplicate")).toHaveLength(24);
    expect(new Set(responses.map((result) => result.uploadId)).size).toBe(1);
    expect(await collections(db).runs.countDocuments({})).toBe(1);
    expect(await collections(db).tests.countDocuments({})).toBe(1);
  }, 30_000);

  it("has one winner for simultaneous conflicting uploads and preserves its evidence", async () => {
    const other = new IngestService(db);
    const requests = Array.from({ length: 12 }, (_, i) => {
      const input = envelope();
      input.metadata.branch = "branch-" + i;
      return (i % 2 ? other : service).ingest(auth, input);
    });
    const results = await Promise.allSettled(requests);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    for (const result of results) if (result.status === "rejected") expect(result.reason).toMatchObject({ code: "UPLOAD_CONFLICT" });
    expect(await collections(db).runs.countDocuments({})).toBe(1);
    expect(await collections(db).tests.countDocuments({})).toBe(1);
  }, 30_000);

  it("isolates repositories and preserves separate attempts and execution coordinates", async () => {
    const second = await repos.create({ repositoryId: "321", owner: "octo", name: "other", visibility: "public" });
    const tokenB = "Bearer " + second.token;
    await post(envelope("321")).expect(403);
    expect(await collections(db).runs.countDocuments({})).toBe(0);
    await post(envelope()).expect(201);
    await post(envelope("123", "test/1/upload")).expect(201);
    const attempt = envelope();
    attempt.metadata.runAttempt = 2;
    attempt.metadata.variant = "Windows;node=24";
    await post(attempt).expect(201);
    await post(envelope("321"), tokenB).expect(201);
    expect(await collections(db).runs.countDocuments({ repoId: auth._id })).toBe(3);
    expect(await collections(db).runs.countDocuments({ repoId: second.repoId })).toBe(1);
    const keys = (await collections(db).tests.find({}).toArray()).map((doc) => Buffer.from(doc._id.value()).toString("hex"));
    expect(new Set(keys).size).toBe(2);
  });

  it("rejects metadata, malicious XML and duplicate identities without writing runs or registry", async () => {
    const body = envelope();
    await post({ ...body, metadata: { ...body.metadata, sha: { $ne: null } } }).expect(400);
    await post({ ...body, metadata: { ...body.metadata, seed: 1 } }).expect(400);
    await post(envelope("123", "test/0/bad", "<!DOCTYPE testsuite [<!ENTITY a 'x'>]><testsuite>&a;</testsuite>")).expect(400);
    await post(envelope("123", "test/0/malformed", "<testsuite>")).expect(400);
    const failing = testCase.replace("/>", "><failure>synthetic failure</failure></testcase>");
    const duplicate = await post(envelope("123", "test/0/duplicates", "<testsuite>" + testCase + failing + "</testsuite>")).expect(400);
    expect(duplicate.body.code).toBe("DUPLICATE_TEST_IDENTITY");
    expect(await collections(db).tests.countDocuments({})).toBe(0);
    expect(await collections(db).runs.countDocuments({})).toBe(0);
    await post(envelope("123", "test/0/pass", "<testsuite>" + testCase + "</testsuite>")).expect(201);
    await post(envelope("123", "test/0/fail", "<testsuite>" + failing + "</testsuite>", "failure")).expect(201);
    const runs = await collections(db).runs.find({}).toArray();
    expect(runs.flatMap((run) => run.results.map((row) => row.o)).sort()).toEqual([0, 1]);
  });

  it("returns report-validation codes without echoing submitted values", async () => {
    const fakeSecret = "synthetic-metadata-secret";
    for (const [report, code] of [
      ['<testsuite><testcase name="x" classname="A"/></testsuite>', "MISSING_TEST_FILE"],
      ['<testsuite><testcase file="/' + fakeSecret + '/a.js" classname="A" name="x"/></testsuite>', "INVALID_TEST_PATH"],
      ["<testsuite/>", "EMPTY_REPORT"],
      ["<testsuite>" + testCase.replace("/>", "><unexpected/></testcase>") + "</testsuite>", "INVALID_REPORT"],
    ] as const) {
      const rejected = await post(envelope("123", "test/0/validation", report)).expect(400);
      expect(rejected.body.code).toBe(code);
      expect(JSON.stringify(rejected.body).includes(fakeSecret)).toBe(false);
    }
    const tooMany = "<testsuite>" + testCase.repeat(LIMITS.testCases + 1) + "</testsuite>";
    const oversized = await post(envelope("123", "test/0/limit", tooMany)).expect(413);
    expect(oversized.body.code).toBe("REPORT_LIMIT_EXCEEDED");
    expect(await collections(db).runs.countDocuments({})).toBe(0);
    expect(await collections(db).tests.countDocuments({})).toBe(0);
  });

  it("keeps credentials, raw XML and failure text out of logs and responses", async () => {
    const fakeSecret = "ghp_" + "Z".repeat(36);
    const rawMarker = "synthetic-private-console-output";
    const branchMarker = "synthetic-private-branch";
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const report = "<testsuite>" + testCase.replace("/>", "><failure>" + fakeSecret + "</failure></testcase>") +
      "<system-out>" + rawMarker + "</system-out></testsuite>";
    const input = envelope("123", "test/0/private", report, "failure");
    input.metadata.branch = branchMarker;
    const stored = await post(input).expect(201);
    const conflict = await post({ ...input, metadata: { ...input.metadata, branch: branchMarker + "-changed" } }).expect(409);
    const messages = JSON.stringify([stored.body, conflict.body, log.mock.calls, errorLog.mock.calls]);
    for (const secret of [fakeSecret, rawMarker, branchMarker, authorization.slice(7)]) expect(messages.includes(secret)).toBe(false);
    const run = await collections(db).runs.findOne({ repoId: auth._id });
    expect(run?.results[0]?.m).toContain("[redacted]");
    expect(JSON.stringify(run).includes(rawMarker)).toBe(false);
    expect(JSON.stringify(run).includes(fakeSecret)).toBe(false);
  });

  it("records partial reports as partial and stores only observed executions", async () => {
    const report = '<testsuite tests="2">' + testCase + '</testsuite>';
    const r = await post(envelope("123", "test/0/partial", report)).expect(201);
    expect(r.body.evidence).toBe("partial");
    expect(r.body.totals).toEqual({ tests: 1, passed: 1, failed: 0, skipped: 0 });
    const stored = await collections(db).runs.findOne({ repoId: auth._id });
    expect(stored?.results).toHaveLength(1);
    expect(stored?.evidence).toBe("partial");
  });

  it("recovers after registry writes and before run commit", async () => {
    const insert = vi.spyOn(IngestStore.prototype, "insertRun").mockRejectedValueOnce(new MongoNetworkError("injected failure"));
    await expect(service.ingest(auth, envelope())).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(await collections(db).runs.countDocuments({})).toBe(0);
    expect(await collections(db).tests.countDocuments({})).toBe(1);
    insert.mockRestore();
    expect((await service.ingest(auth, envelope())).status).toBe("stored");
    expect(await collections(db).runs.countDocuments({})).toBe(1);
    expect(await collections(db).tests.countDocuments({})).toBe(1);
  });

  it("repairs a partially written registry on retry", async () => {
    const original = IngestStore.prototype.saveTests;
    const secondCase = testCase.replace('name="works"', 'name="second"');
    const body = envelope("123", "test/0/partial-registry", "<testsuite>" + testCase + secondCase + "</testsuite>");
    vi.spyOn(IngestStore.prototype, "saveTests").mockImplementationOnce(async function(this: IngestStore, repo, parsed, now, beforeWrite) {
      await original.call(this, repo, { ...parsed, results: parsed.results.slice(0, 1) }, now, beforeWrite);
      throw new MongoNetworkError("injected partial registry failure");
    });
    await expect(service.ingest(auth, body)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(await collections(db).tests.countDocuments({})).toBe(1);
    expect(await collections(db).runs.countDocuments({})).toBe(0);
    expect((await service.ingest(auth, body)).totals.tests).toBe(2);
    expect(await collections(db).tests.countDocuments({})).toBe(2);
    expect(await collections(db).runs.countDocuments({})).toBe(1);
  });

  it("recovers an uncertain commit and returns the original run on retry", async () => {
    const original = IngestStore.prototype.insertRun;
    vi.spyOn(IngestStore.prototype, "insertRun").mockImplementationOnce(async function(this: IngestStore, run) {
      await original.call(this, run);
      throw new MongoNetworkError("injected response loss");
    });
    await expect(service.ingest(auth, envelope())).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(await collections(db).runs.countDocuments({})).toBe(1);
    expect((await service.ingest(auth, envelope())).status).toBe("duplicate");
  });

  it("retries failed index initialization on the next authorized request", async () => {
    const fresh = new IngestService(db);
    vi.spyOn(db, "createCollection").mockRejectedValueOnce(new MongoNetworkError("injected index setup failure"));
    await expect(fresh.authenticate(hashAuthorization(authorization)!)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(await collections(db).runs.countDocuments({})).toBe(0);
    expect((await fresh.authenticate(hashAuthorization(authorization)!))?._id).toEqual(auth._id);
  });

  it("has all required indexes, enforces schema validators, and uses the query indexes", async () => {
    await createIndexInitializer(db)();
    for (const name of ["repos", "runs", "tests", "scores", "series_state"] as const) {
      const actual = await db.collection(name).indexes();
      for (const index of indexes[name]) expect(actual).toContainEqual(expect.objectContaining(index));
    }
    await expect(db.collection("runs").insertOne({ bogus: true })).rejects.toMatchObject({ code: 121 });
    await expect(db.collection("repos").insertOne({ bogus: true })).rejects.toMatchObject({ code: 121 });
    await expect(db.collection("tests").insertOne({ bogus: true })).rejects.toMatchObject({ code: 121 });
    await expect(db.collection("scores").insertOne({ bogus: true })).rejects.toMatchObject({ code: 121 });
    await service.ingest(auth, envelope());
    const stored = await collections(db).runs.findOne({ repoId: auth._id });
    await expect(collections(db).runs.insertOne({
      ...stored!, _id: new ObjectId(), uploadKey: "invalid/totals",
      totals: { tests: 1, passed: 0, failed: 1, skipped: 0 },
    })).rejects.toMatchObject({ code: 121 });
    await expect(collections(db).runs.insertOne({
      ...stored!, _id: new ObjectId(), uploadKey: "invalid/duplicate",
      results: [stored!.results[0]!, { ...stored!.results[0]!, o: 1 }],
      totals: { tests: 2, passed: 1, failed: 1, skipped: 0 },
    })).rejects.toMatchObject({ code: 121 });
    const recent = await collections(db).runs.find({ repoId: auth._id }).sort({ executedAt: -1 }).explain("queryPlanner");
    const pending = await collections(db).runs.find({ scoringPendingAt: { $exists: true } }).sort({ scoringPendingAt: 1 }).explain("queryPlanner");
    expect(JSON.stringify(recent.queryPlanner.winningPlan)).toContain("repo_recent");
    expect(JSON.stringify(pending.queryPlanner.winningPlan)).toContain("scoring_pending");
  });

  it("keeps registry TTL beyond runs and avoids a second lastSeenAt update within a day", async () => {
    await service.ingest(auth, envelope());
    const before = await collections(db).tests.findOne({ repoId: auth._id });
    await service.ingest(auth, envelope("123", "test/1/upload"));
    const after = await collections(db).tests.findOne({ repoId: auth._id });
    expect(after?.lastSeenAt).toEqual(before?.lastSeenAt);
    const past = new Date(Date.now() - 2 * DAY_MS);
    await collections(db).tests.updateOne({ repoId: auth._id, _id: before!._id }, { $set: { lastSeenAt: past } });
    await service.ingest(auth, envelope("123", "test/2/upload"));
    const refreshed = await collections(db).tests.findOne({ repoId: auth._id });
    expect(refreshed!.lastSeenAt.getTime()).toBeGreaterThan(past.getTime());
  });

  it("stores a 10,000-case report below 1 MB and rejects the identity capacity overflow", async () => {
    const big = "<testsuite>" + Array.from({ length: LIMITS.testCases }, (_, i) =>
      '<testcase file="a.test.js" classname="A" name="test-' + i + '"/>').join("") + "</testsuite>";
    await service.ingest(auth, envelope("123", "test/0/big", big));
    const stored = await collections(db).runs.findOne({ repoId: auth._id });
    expect(stored?.results).toHaveLength(10_000);
    expect(BSON.calculateObjectSize(stored!)).toBeLessThan(1_000_000);
    const now = new Date();
    const remaining = MAX_IDENTITIES - 10_000;
    const extra: TestDocument[] = Array.from({ length: remaining }, (_, i) => ({
      _id: new Binary(randomBytes(16)), repoId: auth._id, file: "other.js", suite: "A", name: "seed-" + i,
      firstSeenAt: now, lastSeenAt: now, expiresAt: new Date(now.getTime() + 97 * DAY_MS),
    }));
    await collections(db).tests.insertMany(extra);
    await expect(service.ingest(auth, envelope("123", "test/1/overflow"))).rejects.toMatchObject({ code: "REPORT_LIMIT_EXCEEDED" });
    expect(await collections(db).tests.countDocuments({ repoId: auth._id })).toBe(MAX_IDENTITIES);
    expect(await collections(db).runs.countDocuments({})).toBe(1);
  }, 60_000);

  it("safely returns 503 from an unreachable local database", async () => {
    const down = new MongoClient("mongodb://127.0.0.1:1", { serverSelectionTimeoutMS: 100, directConnection: true });
    try {
      const response = await request(createApp({ corsOrigins: [], ingest: new IngestService(down.db("hs204_unavailable")) }))
        .post("/ingest").set("Authorization", authorization).send(envelope());
      expect(response.status).toBe(503);
      expect(response.body).toEqual({ error: "Ingestion temporarily unavailable.", code: "UNAVAILABLE" });
      expect(response.headers["retry-after"]).toBe("5");
    } finally { await down.close(); }
  });

  it("recovers ingestion and readiness on the same client after the first connection fails", async () => {
    const reservation = createServer();
    reservation.listen(0, "127.0.0.1");
    await once(reservation, "listening");
    const port = (reservation.address() as AddressInfo).port;
    await new Promise<void>((resolve) => reservation.close(() => resolve()));
    const target = new URL(uri!);
    const connections = new Set<Socket>();
    const proxy = createServer((incoming) => {
      const upstream = connect(Number(target.port || 27017), target.hostname);
      for (const socket of [incoming, upstream]) {
        connections.add(socket);
        socket.once("close", () => connections.delete(socket));
      }
      incoming.on("error", () => upstream.destroy());
      upstream.on("error", () => incoming.destroy());
      incoming.pipe(upstream).pipe(incoming);
    });
    const reconnecting = new MongoClient("mongodb://127.0.0.1:" + port + "/" + db.databaseName, {
      directConnection: true, serverSelectionTimeoutMS: 300, connectTimeoutMS: 300, socketTimeoutMS: 5000,
    });
    const boundary = createApp({
      corsOrigins: [], ingest: new IngestService(reconnecting.db(db.databaseName)),
      checkMongo: () => checkMongoReadiness(reconnecting),
    });
    try {
      await request(boundary).post("/ingest").set("Authorization", authorization).send(envelope()).expect(503);
      // Restore the API's network path to the real, isolated MongoDB instance.
      proxy.listen(port, "127.0.0.1");
      await once(proxy, "listening");
      await request(boundary).post("/ingest").set("Authorization", authorization).send(envelope()).expect(201);
      await request(boundary).get("/ready").expect(200);
      await request(boundary).post("/ingest").set("Authorization", authorization).send(envelope()).expect(200);
      expect(await collections(db).runs.countDocuments({ repoId: auth._id })).toBe(1);
      process.stdout.write("Real MongoDB initial connection recovery: 503 -> 201 -> readiness 200 -> duplicate 200\n");
    } finally {
      await reconnecting.close();
      for (const socket of connections) socket.destroy();
      if (proxy.listening) await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  }, 30_000);

  it("allows a valid repository after 300 invalid well-formed anonymous tokens", async () => {
    const boundary = app();
    for (let i = 0; i < 300; i++) {
      await request(boundary).post("/ingest").set("Authorization", "Bearer " + issueToken().plaintext).send({}).expect(401);
    }
    await request(boundary).post("/ingest").set("Authorization", authorization).send(envelope()).expect(201);
    expect(await collections(db).runs.countDocuments({ repoId: auth._id })).toBe(1);
  }, 30_000);

  it("distinguishes permanent MongoDB errors from transient outages", async () => {
    vi.spyOn(IngestStore.prototype, "insertRun").mockRejectedValueOnce(new MongoServerError({ code: 121, message: "fake-internal-value" }));
    const rejected = await post(envelope()).expect(500);
    expect(rejected.body).toEqual({ error: "Database rejected ingestion.", code: "DATABASE_ERROR" });
    expect(rejected.headers["retry-after"]).toBeUndefined();
    expect(await collections(db).runs.countDocuments({})).toBe(0);
    await post(envelope()).expect(201);
    const fresh = new IngestService(db);
    vi.spyOn(db, "createCollection").mockRejectedValueOnce(new MongoServerError({ code: 13, message: "fake-configuration-value" }));
    const configuration = await request(createApp({ corsOrigins: [], ingest: fresh }))
      .post("/ingest").set("Authorization", authorization).send(envelope("123", "test/0/permanent"));
    expect(configuration.status).toBe(500);
    expect(configuration.body.code).toBe("DATABASE_ERROR");
    expect(configuration.headers["retry-after"]).toBeUndefined();
  });

  it("persists explicit outcomes and marks contradictory or infrastructure-error reports partial", async () => {
    const noOutcome = envelope();
    await post({ ...noOutcome, metadata: { ...noOutcome.metadata, testOutcome: undefined } }).expect(400);
    await post({ ...noOutcome, metadata: { ...noOutcome.metadata, testOutcome: "unknown" } }).expect(400);
    const fail = "<testsuite>" + testCase.replace("/>", "><failure>bad</failure></testcase>") + "</testsuite>";
    const contradiction = await post(envelope("123", "test/0/contradiction", fail)).expect(201);
    expect(contradiction.body.evidence).toBe("partial");
    expect(contradiction.body.warnings).toContainEqual({ code: "CONTRADICTORY_OUTCOME", count: 1 });
    for (const testOutcome of ["infrastructure_error", "cancelled", "failure"] as const) {
      const result = await post(envelope("123", "test/0/" + testOutcome, xml, testOutcome)).expect(201);
      expect(result.body.evidence).toBe("partial");
      expect((await collections(db).runs.findOne({ repoId: auth._id, uploadKey: "test/0/" + testOutcome }))?.testOutcome).toBe(testOutcome);
    }
  });

  it("normalizes stored file hashes and rejects aliases with conflicting hashes", async () => {
    const input = envelope();
    const sha = "a".repeat(40);
    const fileHashes = [{ path: "tests\\a.test.js", blobSha: sha }, { path: "./tests/a.test.js", blobSha: sha }];
    const body = { ...input, metadata: { ...input.metadata, fileHashes } };
    await post(body).expect(201);
    const stored = await collections(db).runs.findOne({ repoId: auth._id });
    expect(stored?.fileHashes).toEqual([{ p: "tests/a.test.js", h: sha }]);
    await post(body).expect(200);
    await post({ ...body, metadata: { ...body.metadata, uploadKey: "test/0/conflict",
      fileHashes: [...fileHashes, { path: "tests/x/../a.test.js", blobSha: "b".repeat(40) }] } }).expect(400);
    expect(await collections(db).runs.countDocuments({})).toBe(1);
  });

  it("acknowledges accepted retries after a clock rollback while rejecting new future timestamps", async () => {
    const base = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(base);
    const trusted = vi.spyOn(serverClock, "read").mockResolvedValue(new Date(base));
    const body = envelope();
    body.metadata.executedAt = new Date(base + 600_000).toISOString();
    await post(body).expect(201);
    clock.mockReturnValue(base - 1);
    trusted.mockResolvedValue(new Date(base - 1));
    expect(validateIngestRequest(body).success).toBe(false);
    await post(body).expect(200);
    await post({ ...body, metadata: { ...body.metadata, uploadKey: "test/0/new-future" } }).expect(400);
    expect(await collections(db).runs.countDocuments({})).toBe(1);
  });

  it("enforces per-repository logical storage budgets under concurrent writes and preserves retries", async () => {
    const first = envelope("123", "test/0/quota-0");
    await service.ingest(auth, first);
    const usage = await inspectRepositoryStorage(db, "123");
    expect(usage.quotaBytes).toBe(DEFAULT_REPO_STORAGE_QUOTA_BYTES);
    expect(usage.usedBytes).toBe(usage.runs.bytes + usage.tests.bytes);
    const quota = usage.usedBytes + usage.runs.bytes;
    await collections(db).repos.updateOne({ _id: auth._id }, { $set: { storageQuotaBytes: quota } });
    const other = new IngestService(db);
    const concurrent = await Promise.allSettled([
      service.ingest(auth, envelope("123", "test/0/quota-1")),
      other.ingest(auth, envelope("123", "test/0/quota-2")),
    ]);
    expect(concurrent.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(concurrent.filter((result) => result.status === "rejected")).toHaveLength(1);
    for (const result of concurrent) if (result.status === "rejected") {
      expect(result.reason).toMatchObject({ code: "REPOSITORY_STORAGE_LIMIT" });
    }
    const full = await inspectRepositoryStorage(db, "123");
    expect(full.usedBytes).toBe(quota);
    expect(full.runs.count).toBe(2);
    await post(first).expect(200);
    const rejected = await post(envelope("123", "test/0/quota-3")).expect(507);
    expect(rejected.body.code).toBe("REPOSITORY_STORAGE_LIMIT");
    const second = await repos.create({ repositoryId: "321", owner: "octo", name: "other", visibility: "public" });
    await post(envelope("321"), "Bearer " + second.token).expect(201);
    expect(await collections(db).runs.countDocuments({ repoId: auth._id })).toBe(2);
    expect(await collections(db).runs.countDocuments({ repoId: second.repoId })).toBe(1);
  }, 30_000);

  it("inspects and dry-runs a repository purge; confirmed isolated purge preserves other repositories and tokens", async () => {
    await post(envelope()).expect(201);
    const second = await repos.create({ repositoryId: "321", owner: "octo", name: "other", visibility: "public" });
    await post(envelope("321"), "Bearer " + second.token).expect(201);
    const dry = await purgeRepositoryStorage(db, "123", { execute: false });
    expect(dry).toMatchObject({ dryRun: true, before: { runs: { count: 1 }, tests: { count: 1 }, scores: { count: 0 } },
      deletedRuns: 0, deletedTests: 0, deletedScores: 0 });
    await expect(purgeRepositoryStorage(db, "123", { execute: true, yes: true, confirmation: "321" })).rejects.toThrow();
    expect(await collections(db).runs.countDocuments({})).toBe(2);
    const result = await purgeRepositoryStorage(db, "123", { execute: true, yes: true, confirmation: "123" });
    expect(result).toMatchObject({ dryRun: false, deletedRuns: 1, deletedTests: 1 });
    expect((await inspectRepositoryStorage(db, "123")).usedBytes).toBe(0);
    expect((await inspectRepositoryStorage(db, "321")).runs.count).toBe(1);
    expect((await service.authenticate(hashAuthorization(authorization)!))?._id).toEqual(auth._id);
  });

  it("runs administrative storage commands only against the selected disposable database", async () => {
    await post(envelope()).expect(201);
    const localUri = new URL(uri!);
    localUri.pathname = "/" + db.databaseName;
    const execute = promisify(execFile);
    const admin = async (...args: string[]) => {
      const result = await execute(process.execPath, ["--import", "tsx", "src/admin/repo.ts", ...args], {
        env: { ...process.env, MONGODB_URI: localUri.toString() }, windowsHide: true, timeout: 15_000,
      });
      return JSON.parse(result.stdout);
    };
    const selection = ["--repository-id", "123"];
    const inspected = await admin("inspect-storage", ...selection);
    expect(inspected).toMatchObject({ repositoryId: "123", quotaBytes: DEFAULT_REPO_STORAGE_QUOTA_BYTES, runs: { count: 1 } });
    expect(await admin("purge-storage", ...selection)).toMatchObject({ dryRun: true, deletedRuns: 0, deletedTests: 0 });
    await expect(admin("purge-storage", ...selection, "--execute", "--yes", "--confirm-repository-id", "321")).rejects.toThrow();
    expect(await collections(db).runs.countDocuments({ repoId: auth._id })).toBe(1);
    expect(await admin("set-quota", ...selection, "--quota-bytes", "52428799")).toEqual({ repositoryId: "123", storageQuotaBytes: 52428799 });
    const confirmed = ["--execute", "--yes", "--confirm-repository-id", "123"];
    await expect(admin("purge-storage", ...selection, ...confirmed)).rejects.toMatchObject({ stderr: expect.stringContaining("--writers-stopped") });
    await expect(admin("purge-storage", ...selection, ...confirmed, "--writers-stopped", "--recover", "a".repeat(24))).rejects.toMatchObject({ stderr: expect.stringContaining("no interrupted operation") });
    await expect(admin("inspect-storage", ...selection, "--writers-stopped")).rejects.toThrow();
    expect(await collections(db).runs.countDocuments({ repoId: auth._id })).toBe(1);
    expect(await admin("purge-storage", ...selection, ...confirmed, "--writers-stopped"))
      .toMatchObject({ dryRun: false, deletedRuns: 1, deletedTests: 1 });
    expect((await inspectRepositoryStorage(db, "123")).usedBytes).toBe(0);
  }, 60_000);

  it("refuses new uploads over the storage guard but still acknowledges stored retries (injected dbStats)", async () => {
    await service.ingest(auth, envelope());
    const fresh = new IngestService(db);
    await fresh.authenticate(hashAuthorization(authorization)!);
    const command = db.command.bind(db);
    const stats = vi.fn(() => Promise.resolve({ dataSize: STORAGE_LIMIT_BYTES - 1, indexSize: 2 }));
    vi.spyOn(db, "command").mockImplementation((request, options) => "dbStats" in request ? stats() : command(request, options));
    const boundary = createApp({ corsOrigins: [], ingest: fresh });
    const retry = await request(boundary).post("/ingest").set("Authorization", authorization).send(envelope()).expect(200);
    expect(retry.body.status).toBe("duplicate");
    for (const key of ["test/1/full", "test/2/full"]) {
      const rejected = await request(boundary).post("/ingest").set("Authorization", authorization).send(envelope("123", key)).expect(507);
      expect(rejected.body.code).toBe("STORAGE_LIMIT");
    }
    expect(stats).toHaveBeenCalledTimes(1);
    expect(await collections(db).runs.countDocuments({})).toBe(1);
    expect(await collections(db).tests.countDocuments({})).toBe(1);
  });

  it("replays all 50 sanitized zoo reports into MongoDB and proves repeated uploads are stable", async () => {
    const directory = new URL("../../../packages/shared/test/junit/fixtures/zoo/", import.meta.url);
    const files = readdirSync(directory).filter((name) => name.endsWith(".xml")).sort();
    const bodies = files.map((name, i) => {
      const report = readFileSync(new URL(name, directory), "utf8");
      const failed = /<testsuites[^>]*\bfailures="[1-9][0-9]*"/.test(report);
      return envelope("123", "zoo/0/upload/" + i, report, failed ? "failure" : "success");
    });
    for (const body of bodies) expect((await service.ingest(auth, body)).status).toBe("stored");
    const runs = collections(db).runs;
    async function measure() {
      const [executions] = await runs.aggregate<{ executions: number; passes: number; failures: number }>([
        { $match: { repoId: auth._id } }, { $unwind: "$results" },
        { $group: { _id: null, executions: { $sum: 1 }, passes: { $sum: { $cond: [{ $eq: ["$results.o", 0] }, 1, 0] } },
          failures: { $sum: { $cond: [{ $eq: ["$results.o", 1] }, 1, 0] } } } },
      ]).toArray();
      return {
        reports: await runs.countDocuments({ repoId: auth._id }),
        identities: await collections(db).tests.countDocuments({ repoId: auth._id }),
        executions: executions?.executions, passes: executions?.passes, failures: executions?.failures,
        pending: await runs.countDocuments({ repoId: auth._id, scoringPendingAt: { $exists: true } }),
        embeddedIdentities: (await runs.distinct("results.t", { repoId: auth._id })).length,
        complete: await runs.countDocuments({ repoId: auth._id, evidence: "complete" }),
      };
    }
    const actual = await measure();
    process.stdout.write("Real MongoDB zoo replay: " + JSON.stringify(actual) + "\n");
    expect(actual).toEqual({ reports: 50, identities: 40, executions: 2000, passes: 1570, failures: 430, pending: 50, embeddedIdentities: 40, complete: 50 });
    for (const body of bodies) expect((await service.ingest(auth, body)).status).toBe("duplicate");
    expect(await measure()).toEqual(actual);
  }, 60_000);
});
