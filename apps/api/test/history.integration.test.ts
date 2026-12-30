import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { MongoClient } from "mongodb";
import { historyResponseSchema, testResponseSchema, HISTORY_LIMIT } from "@heisenscope/shared/dashboard";
import { createApp } from "../src/app.js";
import { DashboardService } from "../src/dashboard/service.js";
import { Repos } from "../src/db/repos.js";
import { scorePendingSeries } from "../src/scoring/service.js";
import { requireInCi, scoringFixture, type Fixture } from "./scoring-fixture.js";
import { makeTestClient } from "./test-db.js";

const uri = requireInCi("MONGODB_TEST_URI");

describe.skipIf(!uri)("execution history API", { timeout: 60_000 }, () => {
  let client: MongoClient, f: Fixture, server: ReturnType<typeof createApp>, token: string, testId: string, scope: string, environment: string;
  beforeAll(async () => { client = makeTestClient(uri!); await client.connect(); });
  beforeEach(async () => {
    f = await scoringFixture(client);
    server = createApp({ corsOrigins: [], dashboard: new DashboardService(f.db) });
    ({ token } = (await new Repos(f.c.repos).addToken({ repositoryId: "123", owner: "octo", name: "app123", visibility: "public" }, "readTokens"))!);
  }, 30_000);
  afterEach(async () => { await f?.drop(); }, 30_000);
  afterAll(async () => { await client?.close(); });

  const score = async () => { while ((await scorePendingSeries(f.db, f.series)).runs); };
  const get = (path: string, query: Record<string, string>, bearer = token, repo = "123") =>
    request(server).get(`/v1/repositories/${repo}${path}`).query(query).set("Authorization", "Bearer " + bearer);
  async function standing() {
    testId = (await f.c.tests.findOne({ file: "src/a.js" }))!._id.toString("hex");
    const { standing } = testResponseSchema.parse((await get("/tests/" + testId, { branch: "main" }).expect(200)).body);
    scope = standing!.scopeId!;
    environment = standing!.environments[0]!.id;
    return standing!;
  }
  const history = async () => historyResponseSchema.parse((await get(`/tests/${testId}/history`, { branch: "main", scope, environment }).expect(200)).body);

  it("shows every stored execution oldest first and marks exactly what the score leaves out", async () => {
    const other = "b".repeat(40);
    await f.upload({ failed: true, message: "secret-looking failure text" });
    await f.upload();
    await f.upload({ meta: { testOutcome: "cancelled" } });
    await f.upload({ meta: { sha: other, testOutcome: "infrastructure_error" }, failed: true });
    await f.upload({ failed: true, meta: { sha: other } });
    await f.upload({ meta: { sha: other } });
    await score();
    const { evidence } = (await standing()).environments[0]!;
    const response = await get(`/tests/${testId}/history`, { branch: "main", scope, environment }).expect(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.text).not.toContain("secret-looking");
    const { executions, truncated, pendingUploads, variant } = historyResponseSchema.parse(response.body);
    expect([truncated, pendingUploads, variant]).toEqual([false, 0, "linux"]);
    expect(executions.map(item => [item.sha[0], item.outcome, item.excluded, item.runId])).toEqual([
      ["a", "failed", null, "1"], ["a", "passed", null, "2"], ["a", "passed", "CANCELLED", "3"],
      ["b", "failed", "INFRASTRUCTURE_ERROR", "4"], ["b", "failed", null, "5"], ["b", "passed", null, "6"],
    ]);
    // The timeline and the score rest on the same executions.
    const counted = executions.filter(item => item.excluded === null);
    expect(counted).toHaveLength(evidence.eligible);
    expect(counted.filter(item => item.outcome === "passed")).toHaveLength(evidence.passes);
  });

  it("marks a commit whose test file differs between reports as conflicting, like the score does", async () => {
    await f.upload({ meta: { fileHashes: [{ path: "src/a.js", blobSha: "1".repeat(40) }] } });
    await f.upload({ failed: true, meta: { fileHashes: [{ path: "src/a.js", blobSha: "2".repeat(40) }] } });
    await f.upload({ meta: { sha: "c".repeat(40) } });
    await score();
    const { evidence } = (await standing()).environments[0]!;
    const { executions } = await history();
    expect(executions.map(item => item.excluded)).toEqual(["SOURCE_CONFLICT", "SOURCE_CONFLICT", null]);
    expect(evidence.excluded.SOURCE_CONFLICT).toBe(2);
  });

  it("includes reports that still wait, and says how many", async () => {
    await f.upload();
    await score();
    await standing();
    await f.upload({ failed: true });
    const { executions, pendingUploads } = await history();
    expect([executions.length, pendingUploads]).toEqual([2, 1]);
  });

  it("keeps the newest executions and says that older ones exist", async () => {
    for (let i = 0; i < HISTORY_LIMIT + 2; i++) await f.upload();
    await score();
    await standing();
    const { executions, truncated } = await history();
    expect([executions.length, truncated, executions[0]!.runId, executions.at(-1)!.runId]).toEqual([HISTORY_LIMIT, true, "3", String(HISTORY_LIMIT + 2)]);
  });

  it("answers only for this repository, test, scope and environment", async () => {
    await f.upload();
    await score();
    await standing();
    const path = `/tests/${testId}/history`, query = { branch: "main", scope, environment };
    await get(path, { ...query, environment: "0".repeat(32) }).expect(404);
    await get(path, { ...query, scope: "0".repeat(16) }).expect(404);
    await get(path, { ...query, branch: "other" }).expect(404);
    await get(`/tests/${"0".repeat(32)}/history`, query).expect(404);
    await get(path, query, token, "456").expect(404);
    await get(path, { branch: "main", scope }).expect(400);
    await get(path, { ...query, extra: "1" }).expect(400);
    const upload = (await new Repos(f.c.repos).addToken({ repositoryId: "123", owner: "octo", name: "app123", visibility: "public" }))!.token;
    await get(path, query, upload).expect(401);
  });
});
