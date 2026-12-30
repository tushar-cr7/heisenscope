import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Binary, type MongoClient } from "mongodb";
import { branchesResponseSchema, repositoriesResponseSchema, testResponseSchema, testsResponseSchema } from "@heisenscope/shared/dashboard";
import { createApp } from "../src/app.js";
import { DashboardService } from "../src/dashboard/service.js";
import { Repos } from "../src/db/repos.js";
import { readTestScores } from "../src/scoring/read.js";
import { scorePendingSeries } from "../src/scoring/service.js";
import { withPausedScoring } from "../src/scoring/activity.js";
import { requireInCi, scoringFixture, type Fixture } from "./scoring-fixture.js";
import { makeTestClient } from "./test-db.js";

const uri = requireInCi("MONGODB_TEST_URI");
const DAY = 86_400_000;

describe.skipIf(!uri)("dashboard API", () => {
  let client: MongoClient, f: Fixture, server: ReturnType<typeof createApp>, token: string, tokenId: string;
  const publicRepo = (id: string) => ({ repositoryId: id, owner: "octo", name: "app" + id, visibility: "public" as const });
  beforeAll(async () => { client = makeTestClient(uri!); await client.connect(); });
  beforeEach(async () => {
    f = await scoringFixture(client);
    server = createApp({ corsOrigins: [], ingest: f.service, dashboard: new DashboardService(f.db) });
    ({ token, tokenId } = (await new Repos(f.c.repos).addToken(publicRepo("123"), "readTokens"))!);
  }, 30_000);
  afterEach(async () => { vi.restoreAllMocks(); await f?.drop(); }, 30_000);
  afterAll(async () => { await client?.close(); });

  const at = (ago: number) => new Date(Date.now() - ago).toISOString();
  const score = (variant = "linux", more = {}) => scorePendingSeries(f.db, { ...f.series, variant, ...more });
  async function flaky(names = ["a"], meta: Record<string, unknown> = {}) {
    for (let i = 0; i < 4; i++) await f.upload({ names, failed: i < 2, meta });
  }
  async function passing(names: string[], times: number, meta: Record<string, unknown> = {}) {
    for (let i = 0; i < times; i++) await f.upload({ names, meta });
  }
  const id = async (name: string) => (await f.c.tests.findOne({ file: `src/${name}.js` }))!._id.toString("hex");
  const get = (path: string, query: Record<string, string> = {}, bearer = token, repo = "123") =>
    request(server).get(`/v1/repositories/${repo}${path}`).query(query).set("Authorization", "Bearer " + bearer);
  // Every successful answer must satisfy the contract the dashboard enforces.
  const tests = async (query: Record<string, string> = {}) => testsResponseSchema.parse((await get("/tests", { branch: "main", ...query }).expect(200)).body);
  const test = async (name: string, branch = "main", query: Record<string, string> = {}) =>
    testResponseSchema.parse((await get("/tests/" + await id(name), { branch, ...query }).expect(200)).body);

  describe("credentials", () => {
    it("separates reading from uploading", async () => {
      const upload = (await new Repos(f.c.repos).addToken(publicRepo("123")))!.token;
      await request(server).post("/ingest").set("Authorization", "Bearer " + token).send({}).expect(401);
      await get("/tests", { branch: "main" }, upload).expect(401);
      const { body } = await request(server).get("/v1/repositories").set("Authorization", "Bearer " + token).expect(200);
      expect(repositoriesResponseSchema.parse(body)).toEqual({ repositories: [{ repositoryId: "123", owner: "octo", name: "app123" }] });
      expect(JSON.stringify(await f.c.repos.findOne({ githubRepoId: "123" }))).not.toContain(token);
    });

    it("stops working once revoked, and allows ten at a time", async () => {
      const repos = new Repos(f.c.repos);
      expect(await repos.revoke("123", tokenId)).toBe(false); // not an upload token
      await get("/branches").expect(200);
      expect(await repos.revoke("123", tokenId, "readTokens")).toBe(true);
      await get("/branches").expect(401);
      const issued = await Promise.all(Array.from({ length: 12 }, () => repos.addToken(publicRepo("123"), "readTokens")));
      expect(issued.filter(Boolean)).toHaveLength(10);
    });

    it("never crosses repositories", async () => {
      const other = await f.register("456");
      const theirs = (await new Repos(f.c.repos).addToken(publicRepo("456"), "readTokens"))!.token;
      await flaky(["a"]);
      await f.upload({ repo: other, names: ["secret"], meta: { branch: "private-work" } });
      await score();
      await score("linux", { repoId: other._id, branch: "private-work" });
      for (const path of ["/branches", "/tests", "/tests/" + await id("secret")]) {
        const foreign = await get(path, { branch: "main" }, token, "456"), missing = await get(path, { branch: "main" }, token, "999");
        expect(foreign.status).toBe(404);
        expect(foreign.body).toEqual(missing.body);
      }
      // The identifier of another repository's test means nothing here, whatever the branch.
      await get("/tests/" + await id("secret"), { branch: "private-work" }).expect(404);
      expect(branchesResponseSchema.parse((await get("/branches")).body).branches.map(branch => branch.name)).toEqual(["main"]);
      const mine = await tests(), foreign = testsResponseSchema.parse((await get("/tests", { branch: "main" }, theirs, "456")).body);
      expect([mine.summary.counts.total, foreign.summary.counts.total]).toEqual([1, 0]);
    });
  });

  it("lists branches by their newest upload from the index alone", async () => {
    await f.upload();
    await f.upload({ meta: { branch: "feature/x" } });
    await f.upload({ meta: { branch: "main" } });
    const { branches, truncated } = branchesResponseSchema.parse((await get("/branches")).body);
    expect(truncated).toBe(false);
    expect(branches.map(branch => branch.name)).toEqual(["main", "feature/x"]); // even though nothing is scored yet
    const newest = await f.c.runs.find({ branch: "main" }).sort({ receivedAt: -1 }).limit(1).next();
    expect(branches[0]!.lastUploadAt).toBe(newest!.receivedAt.toISOString());
    const plan = JSON.stringify(await f.c.runs.aggregate([
      { $match: { repoId: f.repo._id } }, { $sort: { repoId: 1, branch: 1, receivedAt: -1 } },
      { $group: { _id: "$branch", lastUploadAt: { $first: "$receivedAt" } } },
    ], { hint: "branch_uploads" }).explain("queryPlanner"));
    expect(plan).toContain("DISTINCT_SCAN");
    expect(plan).not.toContain('"FETCH"');
  });

  describe("standings", { timeout: 30_000 }, () => {
    /** Flaky a and b, stable c, unknown d. */
    async function mixed() {
      await flaky(["a", "b"]);
      await passing(["c"], 40);
      await passing(["d"], 2);
      while ((await score()).runs);
    }

    it("returns the reader's totals, order and decisions unchanged", async () => {
      await mixed();
      const { summary, items } = await tests();
      const report = (await readTestScores(f.db, f.repo._id, { branch: "main" }))!;
      expect(summary).toMatchObject({ counts: report.counts, classifications: report.classifications, pendingUploads: 0, quarantineEligible: 2, modelVersion: 1 });
      expect(summary.classifications).toEqual({ flaky: 2, stable: 1, unknown: 1, broken: 0 });
      expect(items.map(({ testId, status, classification, reason, score, quarantineEligible }) => ({ testId, status, classification, reason, score, quarantineEligible })))
        .toEqual(report.items.map(({ t, status, classification, reason, score, quarantineEligible }) => ({ testId: t.toString("hex"), status, classification, reason, score, quarantineEligible })));
      const a = items.find(item => item.identity?.file === "src/a.js")!;
      expect(a).toMatchObject({ identity: { file: "src/a.js", suite: "A", name: "works" }, scope: { workflow: "CI", job: "unit" },
        environments: [{ variant: "linux", deciding: true, inNewestRun: true, evidence: { failures: 2, passes: 2 } }] });
      expect(JSON.stringify(items)).not.toContain("oops"); // failure text stays inside
    });

    it("filters without changing the totals", async () => {
      await mixed();
      const all = (await tests()).summary;
      const names = async (query: Record<string, string>) => {
        const { summary, items } = await tests(query);
        expect({ ...summary, asOf: "" }).toEqual({ ...all, asOf: "" });
        return items.map(item => item.identity!.file).sort();
      };
      expect(await names({ classification: "flaky" })).toEqual(["src/a.js", "src/b.js"]);
      expect(await names({ classification: "unknown" })).toEqual(["src/d.js"]);
      expect(await names({ status: "pending" })).toEqual([]);
      expect(await names({ status: "current", classification: "stable" })).toEqual(["src/c.js"]);
    });

    it("pages through every standing once and rejects a cursor of another query", async () => {
      await mixed();
      const seen: string[] = [];
      let after: string | null = null, first = "";
      do {
        const page = await tests({ limit: "1", ...(after && { after }) });
        expect(page.summary.counts.total).toBe(4);
        seen.push(...page.items.map(item => item.testId));
        after = page.next;
        first ||= after!;
      } while (after);
      expect(seen).toEqual((await tests()).items.map(item => item.testId));
      for (const query of [{ after: first, classification: "flaky" }, { after: first, branch: "dev" }, { after: "x" }, { after: first.slice(0, -6) }, { after: first.split(".")[0]! + "." }]) {
        const response = await get("/tests", { branch: "main", limit: "1", ...query }).expect(400);
        expect(response.body).toMatchObject({ code: "INVALID_CURSOR" });
      }
    });

    it("answers an unknown branch with nothing instead of an error", async () => {
      await mixed();
      expect(await tests({ branch: "nope" })).toMatchObject({ items: [], next: null, summary: { counts: { total: 0 } } });
    });

    it("lists one test once for every workflow and job", async () => {
      await flaky(["a"]);
      await passing(["a"], 2, { job: "integration" });
      await score();
      await score("linux", { job: "integration" });
      const { items, summary } = await tests();
      expect(summary.counts.total).toBe(2);
      expect(new Set(items.map(item => item.testId)).size).toBe(1);
      expect(new Set(items.map(item => item.scopeId)).size).toBe(2);
      const { scopes } = await test("a");
      expect(scopes.map(entry => [entry.scopeId, entry.classification])).toEqual(items.map(item => [item.scopeId, item.classification]));
      for (const item of items) {
        expect((await test("a", "main", { scope: item.scopeId! })).standing).toMatchObject({ scopeId: item.scopeId, classification: item.classification, scope: item.scope });
      }
    });
  });

  describe("detail scope selection", { timeout: 120_000 }, () => {
    const absent = "0".repeat(16);

    it("opens every row's own scope, also past one page of 201", async () => {
      for (let job = 0; job <= 200; job++) {
        if (job === 7) await flaky(["a"], { job: "job7" });
        else await passing(["a"], 1, { job: "job" + job });
        await score("linux", { job: "job" + job });
      }
      const rows = [];
      let after: string | null = null;
      do {
        const page = await tests({ limit: "100", ...(after && { after }) });
        rows.push(...page.items);
        after = page.next;
      } while (after);
      expect(rows).toHaveLength(201);

      for (const row of rows) {
        const { standing } = await test("a", "main", { scope: row.scopeId! });
        expect(standing).toMatchObject({ scopeId: row.scopeId, scope: row.scope, classification: row.classification, quarantineEligible: row.quarantineEligible });
      }
      // The first in rank order is another job with another decision.
      const last = rows.at(-1)!, first = (await test("a")).standing!;
      expect(first).toMatchObject({ scope: { job: "job7" }, classification: "flaky" });
      expect(last).toMatchObject({ classification: "unknown", quarantineEligible: false });

      const listed: string[] = [], sizes: number[] = [];
      after = null;
      do {
        const page = await test("a", "main", { scope: last.scopeId!, ...(after && { after }) });
        expect(page.scopeCount).toBe(201);
        expect(page.standing!.scopeId).toBe(last.scopeId); // whatever page of the list is shown
        sizes.push(page.scopes.length);
        listed.push(...page.scopes.map(entry => entry.scopeId!));
        after = page.next;
      } while (after);
      expect(sizes).toEqual([50, 50, 50, 50, 1]);
      expect(listed).toEqual(rows.map(row => row.scopeId));
    });

    it("answers a missing or retired scope with nothing instead of another one", async () => {
      await flaky(["a"]);
      await passing(["a"], 2, { job: "integration" });
      await score();
      await score("linux", { job: "integration" });
      const retired = (await tests()).items.find(item => item.scope!.job === "integration")!.scopeId!;
      await f.c.scores.deleteMany({ job: "integration" });
      for (const scope of [retired, absent]) {
        const body = await test("a", "main", { scope });
        expect(body).toMatchObject({ standing: null, scopeCount: 1 });
        expect(body.scopes.map(entry => entry.scope!.job)).toEqual(["unit"]);
      }
      expect((await test("a")).standing!.scope!.job).toBe("unit"); // no scope asked for
      await get("/tests/" + await id("a"), { branch: "main", scope: "abc" }).expect(400);
    });

    it("tells apart workflows with the same name by path and call", async () => {
      const path = (name: string) => `.github/workflows/${name}.yml`;
      const variants = [{ workflowPath: path("ci") }, { workflowPath: path("release") }, { workflowPath: path("ci"), workflowCallId: "nightly" }];
      await flaky(["a"], variants[0]);
      for (const meta of variants.slice(1)) await passing(["a"], 2, meta);
      for (const meta of variants) await score("linux", meta);
      const { items } = await tests();
      expect(new Set(items.map(item => item.scopeId)).size).toBe(3);
      for (const item of items) {
        expect((await test("a", "main", { scope: item.scopeId! })).standing).toMatchObject({ scope: item.scope, classification: item.classification });
      }
      expect(items.map(item => [item.scope!.workflowPath, item.scope!.workflowCallId, item.classification]).sort()).toEqual([
        [path("ci"), undefined, "flaky"], [path("ci"), "nightly", "unknown"], [path("release"), undefined, "unknown"],
      ]);
    });
  });

  describe("page links", { timeout: 30_000 }, () => {
    const traverse = async (branch: string) => {
      const seen: string[] = [];
      let after: string | null = null;
      do {
        const page = await tests({ branch, limit: "1", ...(after && { after }) });
        expect(page.summary.counts).toMatchObject({ total: 2, current: 2 });
        seen.push(...page.items.map(item => item.testId));
        after = page.next;
        if (after) expect(after.length).toBeLessThan(300);
        expect(seen.length).toBeLessThanOrEqual(2);
      } while (after);
      expect(seen.sort()).toEqual([await id("a"), await id("b")].sort());
    };

    it.each([
      ["the review's counterexample", { workflowPath: `.github/workflows/${"x".repeat(480)}.yml`, workflowCallId: "\u754c".repeat(250), job: "\u754c".repeat(250) }],
      ["quotes, backslashes and the longest branch name", {
        branch: "\u754c".repeat(250) + "/%&+#?", workflow: '"'.repeat(256), workflowPath: `.github/workflows/${'"'.repeat(480)}.yml`, workflowCallId: '\\"'.repeat(128), job: "\u{1f600}".repeat(128),
      }],
    ])("can follow every cursor it issues: %s", async (_name, meta: Record<string, string>) => {
      await f.upload({ names: ["a", "b"], meta });
      await score("linux", meta);
      await traverse(meta.branch ?? "main");
    });

    it("accepts a cursor only exactly as issued", async () => {
      await passing(["a", "b"], 2);
      await score();
      const next = (await tests({ status: "current", limit: "1" })).next!;
      const [owner, cursor] = next.split(".") as [string, string];
      const rank = JSON.parse(Buffer.from(cursor, "base64url").toString()) as unknown[];
      const encode = (text: string) => `${owner}.${Buffer.from(text).toString("base64url")}`;
      for (const after of [
        next + ".junk", next + ".", next + "!", next + "=", next + " ", ` ${next}`, owner, cursor,
        encode(JSON.stringify([...rank, 0])), encode(JSON.stringify(rank, null, 1)), encode(JSON.stringify([0, 0, "short"])),
      ]) {
        const response = await get("/tests", { branch: "main", status: "current", limit: "1", after }).expect(400);
        expect(response.body).toMatchObject({ code: "INVALID_CURSOR" });
      }
      await get("/tests", { branch: "main", status: "current", limit: "1", after: next }).expect(200);
      // A cursor of the test list means nothing to the scope list.
      expect((await get("/tests/" + await id("a"), { branch: "main", after: next }).expect(400)).body.code).toBe("INVALID_CURSOR");
    });
  });

  it("accepts only positions the reader can produce, and keeps them when their row is gone", { timeout: 30_000 }, async () => {
    await passing(["a", "b", "c"], 2);
    await score();
    const all = (await tests()).items.map(item => item.testId);
    const next = (await tests({ limit: "1" })).next!;
    const [owner, cursor] = next.split(".") as [string, string];
    const [, , key] = JSON.parse(Buffer.from(cursor, "base64url").toString()) as [number, number, string];
    const at = (status: number, score: number) => `${owner}.${Buffer.from(JSON.stringify([status, score, key])).toString("base64url")}`;
    for (const [status, value] of [[99, 42], [0, -100], [-1, 0], [0.5, 0], [5, -1], [0, 1.5], [0, -0.5], [1, 0], [1, 0.5], [4, 1]] as const) {
      const response = await get("/tests", { branch: "main", limit: "1", after: at(status, value) });
      expect([status, value, response.status, response.body.code]).toEqual([status, value, 400, "INVALID_CURSOR"]);
    }
    for (const [status, value] of [[0, -1], [0, 0], [0, 1], [1, -1], [4, -1]] as const) {
      await get("/tests", { branch: "main", limit: "1", after: at(status, value) }).expect(200);
    }
    await f.c.scores.deleteMany({ t: new Binary(Buffer.from(all[0]!, "hex")) });
    expect((await tests({ limit: "100", after: next })).items.map(item => item.testId)).toEqual(all.slice(1));
  });

  it("reads the newest upload time together with the standings", async () => {
    expect((await tests()).summary.lastUploadAt).toBeNull();
    const newest = async () => (await f.c.runs.find({ branch: "main" }).sort({ receivedAt: -1 }).limit(1).next())!.receivedAt.toISOString();
    await f.upload();
    await score();
    const first = (await tests()).summary;
    expect(first.lastUploadAt).toBe(await newest());
    await new Promise(resolve => setTimeout(resolve, 5));
    await f.upload();
    await f.upload({ meta: { branch: "other" } });
    const second = (await tests()).summary;
    expect(second).toMatchObject({ pendingUploads: 1, lastUploadAt: await newest() });
    expect(second.lastUploadAt! > first.lastUploadAt!).toBe(true);
  });

  describe("authority", () => {
    it("withholds a label while newer evidence waits and restores one after scoring", async () => {
      await flaky();
      await score();
      expect((await test("a")).standing).toMatchObject({ status: "current", classification: "flaky", quarantineEligible: true });

      await f.upload({ meta: { variant: "windows", executedAt: at(1000) } });
      const pending = await tests();
      expect(pending.summary).toMatchObject({ pendingUploads: 1, quarantineEligible: 0, counts: { pending: 1, current: 0 }, classifications: { flaky: 0 } });
      expect(pending.items[0]).toMatchObject({ status: "pending", classification: "unknown", score: null, quarantineEligible: false, pendingUploads: 1,
        previous: { classification: "flaky" }, environments: [{ classification: "flaky", deciding: false }] });
      expect((await tests({ classification: "flaky" })).items).toEqual([]);
      expect((await test("a")).standing).toMatchObject({ status: "pending", classification: "unknown", score: null, previous: { classification: "flaky" } });

      await score("windows");
      const { standing: settled } = await test("a");
      expect(settled).toMatchObject({ status: "current", classification: "unknown", reason: "INSUFFICIENT_EVIDENCE", historicalFlaky: true, previous: null });
      expect(settled!.environments.map(({ variant, inNewestRun, deciding }) => [variant, inNewestRun, deciding]).sort())
        .toEqual([["linux", false, false], ["windows", true, true]]);
    });

    it("separates incomplete, historical and purged evidence from a current unknown", async () => {
      await flaky(["old"], { executedAt: at(20 * DAY) });
      await f.upload({ names: ["order"], meta: { job: "visual", runId: "9002", executedAt: at(3000) } });
      await f.upload({ names: ["order"], meta: { job: "visual", runId: "9001", variant: "mac", executedAt: at(1000) } });
      await f.upload({ names: ["new"], meta: { job: "fresh" } });
      await score();
      await score("linux", { job: "visual" });
      await score("mac", { job: "visual" });
      await score("linux", { job: "fresh" });
      expect((await test("old")).standing).toMatchObject({ status: "historical", classification: "unknown", reason: "STALE_EVIDENCE", score: null, previous: { classification: "flaky" } });
      expect((await test("order")).standing).toMatchObject({ status: "incomplete", classification: "unknown", reason: "RUN_ORDER_CONFLICT", score: null });
      expect((await test("new")).standing).toMatchObject({ status: "current", classification: "unknown", reason: "INSUFFICIENT_EVIDENCE" });
      expect((await tests()).summary).toMatchObject({ counts: { total: 3, current: 1, historical: 1, incomplete: 1 }, classifications: { unknown: 1 } });
      await withPausedScoring(f.db, f.repo._id, { kind: "purge" }, async () => {
        expect((await tests()).summary.counts).toMatchObject({ total: 3, unavailable: 3 });
      });
    });
  });

  describe("detail", () => {
    it("explains a decision with distinct quantities and observation limits", async () => {
      await flaky();
      await score();
      const body = await test("a");
      const environment = body.standing!.environments[0]!;
      const stored = (await f.c.scores.findOne())!;
      expect(environment).toMatchObject({
        modelVersion: 1, failureRate: { basis: "passable_code", mean: 0.5 }, scoreSensitivity: stored.scoreSensitivity, sourceEvidence: "commit_only",
        evidence: { eligible: 4, failures: 2, passes: 2, commits: 1, contradictoryCommits: 1 }, history: { complete: true, scannedReports: 4 },
        evidenceFrom: stored.windowFrom!.toISOString(), evidenceTo: stored.windowTo!.toISOString(),
      });
      expect(environment.failureRate.lower).toBeLessThan(0.5);
    });

    it("answers for a test that was reported but never scored, and not for one that never existed", async () => {
      await f.upload({ names: ["waiting"] });
      expect(await test("waiting")).toMatchObject({ pendingUploads: 1, standing: { scopeId: null, scope: null, status: "pending", classification: "unknown", environments: [] } });
      expect(await test("waiting", "other")).toMatchObject({ standing: { status: "unavailable" } });
      await get("/tests/" + "0".repeat(32), { branch: "main" }).expect(404);
      await get("/tests/nope", { branch: "main" }).expect(404);
      await get("/tests/" + "0".repeat(32)).expect(400);
    });
  });
});
