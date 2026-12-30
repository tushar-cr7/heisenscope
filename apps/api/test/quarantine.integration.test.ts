import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { MongoClient } from "mongodb";
import { testResponseSchema } from "@heisenscope/shared/dashboard";
import { quarantineResponseSchema, quarantinesResponseSchema } from "@heisenscope/shared/quarantine";
import { createApp } from "../src/app.js";
import { DashboardService } from "../src/dashboard/service.js";
import { MAX_DECISIONS } from "../src/db/indexes.js";
import { Repos } from "../src/db/repos.js";
import { purgeRepositoryStorage } from "../src/db/storage.js";
import { IngestLimits } from "../src/ingest/limits.js";
import { MAX_ACTIVE, QuarantineService } from "../src/quarantine/service.js";
import { serverClock } from "../src/scoring/context.js";
import { scorePendingSeries } from "../src/scoring/service.js";
import { requireInCi, scoringFixture, type Fixture } from "./scoring-fixture.js";
import { makeTestClient } from "./test-db.js";

const uri = requireInCi("MONGODB_TEST_URI");
const DAY = 86_400_000;

describe.skipIf(!uri)("quarantine", { timeout: 30_000 }, () => {
  let client: MongoClient, f: Fixture, server: ReturnType<typeof createApp>, repos: Repos;
  let read: string, upload: string, manage: string, manageId: string;
  const publicRepo = (id: string) => ({ repositoryId: id, owner: "octo", name: "app" + id, visibility: "public" as const });
  beforeAll(async () => { client = makeTestClient(uri!); await client.connect(); });
  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    f = await scoringFixture(client);
    repos = new Repos(f.c.repos);
    server = createApp({ corsOrigins: [], ingest: f.service, dashboard: new DashboardService(f.db), quarantine: new QuarantineService(f.db), manageLimits: new IngestLimits(undefined, 10_000) });
    read = (await repos.addToken(publicRepo("123"), "readTokens"))!.token;
    upload = (await repos.addToken(publicRepo("123")))!.token;
    ({ token: manage, tokenId: manageId } = (await repos.addToken(publicRepo("123"), "manageTokens", "Ada Example"))!);
  }, 30_000);
  afterEach(async () => { vi.restoreAllMocks(); await f?.drop(); }, 30_000);
  afterAll(async () => { await client?.close(); });

  const score = (variant = "linux", more = {}) => scorePendingSeries(f.db, { ...f.series, variant, ...more });
  async function flaky(meta: Record<string, unknown> = {}, names = ["a"]) {
    for (let i = 0; i < 4; i++) await f.upload({ names, failed: i < 2, meta });
  }
  const id = async (name = "a") => (await f.c.tests.findOne({ file: `src/${name}.js` }))!._id.toString("hex");
  const get = (path: string, query: Record<string, string> = {}, bearer = read, repo = "123") =>
    request(server).get(`/v1/repositories/${repo}${path}`).query(query).set("Authorization", "Bearer " + bearer);
  /** What the operator sees before deciding. */
  async function seen(query: Record<string, string> = {}) {
    const { testId, standing } = testResponseSchema.parse((await get("/tests/" + await id(), { branch: "main", ...query }).expect(200)).body);
    return { testId, scope: standing!.scopeId!, evidenceRevision: standing!.evidenceRevision };
  }
  const post = (testId: string, body: object, bearer = manage, repo = "123") =>
    request(server).post(`/v1/repositories/${repo}/tests/${testId}/quarantine`).set("Authorization", "Bearer " + bearer).send(body);
  const reason = "Races with the payment stub, see the ticket.";
  const ask = ({ scope, evidenceRevision }: Awaited<ReturnType<typeof seen>>, more = {}) => ({ action: "quarantine", branch: "main", scope, reason, evidenceRevision, revision: 0, ...more });
  const release = (scope: string, revision: number) => ({ action: "release", branch: "main", scope, reason: "The race is fixed.", revision });
  const state = async (testId: string, scope: string, branch = "main") => quarantineResponseSchema.parse((await get(`/tests/${testId}/quarantine`, { branch, scope }).expect(200)).body);
  const list = async (branch = "main") => quarantinesResponseSchema.parse((await get("/quarantines", { branch }).expect(200)).body).items;

  it("records who decided what, when, why and on which evidence, and changes no evidence", async () => {
    await flaky();
    await score();
    const stored = async () => JSON.stringify([await f.c.runs.find().sort({ _id: 1 }).toArray(), await f.c.scores.find().toArray(), await f.c.state.find().toArray()]);
    const before = await stored(), view = await seen();
    expect(await state(view.testId, view.scope)).toMatchObject({ quarantined: false, effect: null, revision: 0, history: [] });
    const answer = quarantineResponseSchema.parse((await post(view.testId, ask(view)).expect(200)).body);
    expect(answer).toMatchObject({ repositoryId: "123", quarantined: true, effect: "suppressing", revision: 1, history: [{
      revision: 1, action: "quarantine", operator: "Ada Example", credential: manageId, reason,
      evidence: { revision: view.evidenceRevision, modelVersion: 1, environments: [{ variant: "linux", eligible: 4, passes: 2, failures: 2, contradictoryCommits: 1, runId: "4" }] },
    }] });
    expect(Math.abs(Date.parse(answer.history[0]!.at) - Date.now())).toBeLessThan(60_000);
    expect({ ...await state(view.testId, view.scope), asOf: "" }).toEqual({ ...answer, asOf: "" });
    expect(await list()).toMatchObject([{ testId: view.testId, scopeId: view.scope, effect: "suppressing", operator: "Ada Example", reason, identity: { file: "src/a.js" }, scope: { workflow: "CI", job: "unit" } }]);
    // Failures, scores and the ranking are what they were.
    expect(await stored()).toBe(before);
    expect(await seen()).toEqual(view);
  });

  it("keeps the whole history through release and repeated quarantine", async () => {
    await flaky();
    await score();
    const view = await seen();
    await post(view.testId, ask(view)).expect(200);
    const released = quarantineResponseSchema.parse((await post(view.testId, release(view.scope, 1)).expect(200)).body);
    expect(released).toMatchObject({ quarantined: false, effect: null, revision: 2, history: [{ action: "release", evidence: null, reason: "The race is fixed." }, { action: "quarantine" }] });
    expect(await list()).toEqual([]);
    const again = (await post(view.testId, ask(view, { revision: 2, reason: "$literal {{text}} $$NOW stays text" })).expect(200)).body;
    expect(again.history.map((event: { action: string; reason: string }) => [event.action, event.reason])).toEqual([["quarantine", "$literal {{text}} $$NOW stays text"], ["release", "The race is fixed."], ["quarantine", reason]]);
  });

  describe("authorization", () => {
    it("takes a management token and nothing else", async () => {
      await flaky();
      await score();
      const view = await seen();
      for (const bearer of [read, upload, "hsm_" + "x".repeat(43), "hsm_" + read.slice(4)]) {
        const response = await post(view.testId, ask(view), bearer);
        expect([response.status, response.body.code]).toEqual([401, "UNAUTHORIZED"]);
        await request(server).get("/v1/operator").set("Authorization", "Bearer " + bearer).expect(401);
      }
      expect(await f.c.quarantines.countDocuments()).toBe(0);
      // It opens nothing else.
      await get("/tests", { branch: "main" }, manage).expect(401);
      await get(`/tests/${view.testId}/quarantine`, { branch: "main", scope: view.scope }, manage).expect(401);
      await request(server).post("/ingest").set("Authorization", "Bearer " + manage).send({}).expect(401);
      expect((await request(server).get("/v1/operator").set("Authorization", "Bearer " + manage).expect(200)).body).toEqual({ repositoryId: "123", operator: "Ada Example" });
      expect(JSON.stringify(await f.c.repos.findOne({ githubRepoId: "123" }))).not.toContain(manage);
    });

    it("ends with the token, and allows five operators", async () => {
      await flaky();
      await score();
      const view = await seen();
      expect(await repos.revoke("123", manageId, "readTokens")).toBe(false);
      expect(await repos.revoke("123", manageId, "manageTokens")).toBe(true);
      await post(view.testId, ask(view)).expect(401);
      const issued = await Promise.all(Array.from({ length: 7 }, (_, i) => repos.addToken(publicRepo("123"), "manageTokens", "Operator " + i)));
      expect(issued.filter(Boolean)).toHaveLength(5);
      await expect(repos.addToken(publicRepo("123"), "manageTokens")).rejects.toThrow();
      await expect(repos.addToken(publicRepo("123"), "readTokens", "Ada")).rejects.toThrow();
    });

    it("never crosses repositories", async () => {
      const other = await f.register("456");
      const theirs = (await repos.addToken(publicRepo("456"), "manageTokens", "Mallory"))!.token;
      await flaky();
      await score();
      const view = await seen();
      const foreign = await post(view.testId, ask(view), theirs), missing = await post(view.testId, ask(view), theirs, "999");
      expect([foreign.status, foreign.body]).toEqual([404, missing.body]);
      // Their own repository, but the test and scope of another.
      await post(view.testId, ask(view), theirs, "456").expect(404);
      await post(view.testId, ask(view)).expect(200);
      await post(view.testId, release(view.scope, 1), theirs, "456").expect(404);
      const reader = (await repos.addToken(publicRepo("456"), "readTokens"))!.token;
      await get(`/tests/${view.testId}/quarantine`, { branch: "main", scope: view.scope }, reader, "456").expect(404);
      expect((await get("/quarantines", { branch: "main" }, reader, "456").expect(200)).body.items).toEqual([]);
      expect(await f.c.quarantines.countDocuments({ repoId: other._id })).toBe(0);
      expect((await state(view.testId, view.scope)).quarantined).toBe(true);
    });
  });

  it("applies to exactly one branch, workflow and job", async () => {
    const paths = { ci: { workflowPath: ".github/workflows/ci.yml" }, nightly: { workflowPath: ".github/workflows/nightly.yml" } };
    for (const meta of [paths.ci, paths.nightly, { ...paths.ci, job: "e2e" }, { ...paths.ci, branch: "dev" }]) {
      await flaky(meta);
      await score("linux", meta);
    }
    const testId = await id();
    const { scopes } = testResponseSchema.parse((await get("/tests/" + testId, { branch: "main" }).expect(200)).body);
    expect(scopes).toHaveLength(3);
    const target = scopes.find(entry => entry.scope?.workflowPath === paths.nightly.workflowPath)!;
    const view = await seen({ scope: target.scopeId! });
    // Evidence of one workflow cannot authorize another.
    const elsewhere = scopes.find(entry => entry.scopeId !== target.scopeId)!;
    expect((await post(testId, ask({ ...view, scope: elsewhere.scopeId! }))).body.code).toBe("EVIDENCE_CHANGED");
    expect((await post(testId, ask(view, { branch: "dev" }))).body.code).toBe("NOT_ELIGIBLE");
    await post(testId, ask(view)).expect(200);
    expect(await state(testId, view.scope, "dev")).toMatchObject({ quarantined: false, history: [] });
    await post(testId, { ...release(view.scope, 1), branch: "dev" }).expect(404);
    expect((await list()).map(item => item.scope.workflowPath)).toEqual([paths.nightly.workflowPath]);
    expect(await list("dev")).toEqual([]);
    expect((await state(testId, elsewhere.scopeId!)).quarantined).toBe(false);
    expect((await state(testId, target.scopeId!)).quarantined).toBe(true);
  });

  describe("evidence", () => {
    it("refuses what no longer matches the evidence that was shown", async () => {
      await flaky();
      await score();
      const view = await seen();
      await f.upload({ names: ["a"] });
      // Waiting to be scored: nobody can tell yet.
      expect((await post(view.testId, ask(view))).body.code).toBe("NOT_ELIGIBLE");
      await score();
      const now = await seen();
      expect(now.evidenceRevision).not.toBe(view.evidenceRevision);
      expect((await post(view.testId, ask(view))).body.code).toBe("EVIDENCE_CHANGED");
      expect(await f.c.quarantines.countDocuments({ state: "quarantined" })).toBe(0);
      await post(view.testId, ask(now)).expect(200);
    });

    it.each([
      ["stable", async () => { for (let i = 0; i < 40; i++) await f.upload(); await score(); }],
      ["unknown", async () => { await f.upload(); await score(); }],
      ["pending", async () => { await flaky(); await score(); await f.upload(); }],
      ["never scored", async () => { await flaky(); }],
      ["truncated history", async () => { await flaky(); await score(); await f.c.scores.updateMany({}, { $set: { reason: "HISTORY_TRUNCATED", classification: "unknown", "history.complete": false } }); }],
      ["being purged", async () => { await flaky(); await score(); await f.c.repos.updateOne({ githubRepoId: "123" }, { $set: { scoringOperation: { id: f.repo._id, kind: "purge", startedAt: new Date() } } }); }],
    ])("does not accept a test that is %s", async (_name, prepare) => {
      await prepare();
      const testId = await id();
      const { standing } = testResponseSchema.parse((await get("/tests/" + testId, { branch: "main" }).expect(200)).body);
      expect(standing?.evidenceRevision ?? null).toBeNull();
      const response = await post(testId, ask({ testId, scope: standing?.scopeId ?? "0".repeat(16), evidenceRevision: "0".repeat(32) }));
      expect([response.status, response.body.code]).toEqual([409, "NOT_ELIGIBLE"]);
      expect(await f.c.quarantines.countDocuments()).toBe(0);
    });

    it("does not accept evidence that has aged out", async () => {
      await flaky();
      await score();
      const view = await seen();
      const later = new Date(Date.now() + 60 * DAY);
      vi.spyOn(serverClock, "read").mockResolvedValue(later);
      expect((await post(view.testId, ask(view))).body.code).toBe("NOT_ELIGIBLE");
    });

    it("stops suppressing as soon as the label no longer holds, and keeps the decision", async () => {
      await flaky();
      await score();
      const view = await seen();
      await post(view.testId, ask(view)).expect(200);
      await f.upload();
      expect(await state(view.testId, view.scope)).toMatchObject({ quarantined: true, effect: "pending", revision: 1 });
      expect((await list())[0]!.effect).toBe("pending");
      await score();
      expect((await list())[0]!.effect).toBe("suppressing");
      // Fails on every new commit now: a real defect must not hide behind an old quarantine.
      for (let i = 0; i < 12; i++) await f.upload({ failed: true, meta: { sha: String(i % 4).repeat(40) } });
      await score();
      expect((await list())[0]!.effect).toBe("broken");
      expect((await state(view.testId, view.scope)).history).toHaveLength(1);
      await post(view.testId, release(view.scope, 1)).expect(200); // needs no evidence
    });

    it("does not write a decision long after its evidence was read", async () => {
      await flaky();
      await score();
      const view = await seen();
      // The reading is half a minute old by the time of the write.
      const old = new Date(Date.now() - 30_000);
      vi.spyOn(serverClock, "read").mockResolvedValue(old);
      const response = await post(view.testId, ask(view));
      expect([response.status, response.body.code, response.headers["retry-after"]]).toEqual([503, "UNAVAILABLE", "1"]);
      vi.restoreAllMocks();
      expect(await state(view.testId, view.scope)).toMatchObject({ quarantined: false, revision: 0 });
    });
  });

  describe("concurrency and limits", () => {
    it("rejects an upload arriving between the eligibility check and the decision", async () => {
      await flaky();
      await score();
      const view = await seen(), clock = serverClock.read;
      vi.spyOn(serverClock, "read").mockImplementationOnce(clock).mockImplementationOnce(async db => {
        await f.upload();
        return clock(db);
      });
      expect((await post(view.testId, ask(view))).body.code).toBe("EVIDENCE_CHANGED");
      expect(await state(view.testId, view.scope)).toMatchObject({ quarantined: false, revision: 0, history: [] });
    });

    it("omits a decision released while reading the branch scores", async () => {
      await flaky();
      await score();
      const view = await seen(), clock = serverClock.read;
      await post(view.testId, ask(view)).expect(200);
      vi.spyOn(serverClock, "read").mockImplementationOnce(async db => {
        await post(view.testId, release(view.scope, 1)).expect(200);
        return clock(db);
      });
      expect(await list()).toEqual([]);
    });

    it("lets exactly one of several simultaneous decisions through", async () => {
      await flaky();
      await score();
      const view = await seen();
      const codes = async (body: object) => (await Promise.all(Array.from({ length: 4 }, () => post(view.testId, body)))).map(response => response.body.code ?? response.status).sort();
      expect(await codes(ask(view))).toEqual([200, "QUARANTINE_CHANGED", "QUARANTINE_CHANGED", "QUARANTINE_CHANGED"]);
      expect(await codes(release(view.scope, 1))).toEqual([200, "QUARANTINE_CHANGED", "QUARANTINE_CHANGED", "QUARANTINE_CHANGED"]);
      expect((await state(view.testId, view.scope)).history).toHaveLength(2);
    });

    it("refuses stale, repeated and impossible requests", async () => {
      await flaky();
      await score();
      const view = await seen();
      expect((await post(view.testId, release(view.scope, 1))).body.code).toBe("NOT_FOUND");
      expect((await post(view.testId, ask(view, { revision: 3 }))).body.code).toBe("QUARANTINE_CHANGED");
      await post(view.testId, ask(view)).expect(200);
      expect((await post(view.testId, ask(view, { revision: 1 }))).body.code).toBe("QUARANTINE_CHANGED"); // already is
      expect((await post(view.testId, release(view.scope, 2))).body.code).toBe("QUARANTINE_CHANGED");
      expect((await post("0".repeat(32), ask(view))).body.code).toBe("NOT_FOUND");
      expect((await state(view.testId, view.scope)).revision).toBe(1);
    });

    it("bounds quarantined tests and decisions, and never blocks a release", async () => {
      await flaky();
      await score();
      const view = await seen();
      await post(view.testId, ask(view)).expect(200);
      const row = (await f.c.quarantines.findOne())!, [first] = row.events;
      const history = Array.from({ length: MAX_DECISIONS - 1 }, (_, i) => i % 2 ? { ...first!, action: "release" as const } : first!);
      await f.c.quarantines.updateOne({ _id: row._id }, { $set: { events: history, revision: history.length } });
      await post(view.testId, release(view.scope, MAX_DECISIONS - 1)).expect(200);
      expect((await post(view.testId, ask(view, { revision: MAX_DECISIONS }))).body.code).toBe("QUARANTINE_LIMIT");
      await f.c.quarantines.deleteMany({});
      await f.c.quarantines.insertMany(Array.from({ length: MAX_ACTIVE }, (_, i) => ({ ...row, _id: i.toString(16).padStart(32, "0"), branch: "other" })));
      expect((await post(view.testId, ask(view))).body.code).toBe("QUARANTINE_LIMIT");
    });

    it("is refused by the database if state and history disagree", async () => {
      await flaky();
      await score();
      const view = await seen();
      await post(view.testId, ask(view)).expect(200);
      await expect(f.c.quarantines.updateOne({}, { $set: { state: "released" } })).rejects.toThrow("validation");
      await expect(f.c.quarantines.updateOne({}, { $set: { events: [] } })).rejects.toThrow("validation");
    });
  });

  it("survives a purge, without effect", async () => {
    await flaky();
    await score();
    const view = await seen();
    await post(view.testId, ask(view)).expect(200);
    await purgeRepositoryStorage(f.db, "123", { execute: true, yes: true, confirmation: "123" });
    expect(await state(view.testId, view.scope)).toMatchObject({ quarantined: true, effect: "unavailable", history: [{ operator: "Ada Example" }] });
    expect(await list()).toMatchObject([{ effect: "unavailable", identity: { file: "src/a.js" } }]);
  });
});
