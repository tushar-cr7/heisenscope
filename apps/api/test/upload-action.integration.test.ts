import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, copyFile, readFile, writeFile, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import type { Db, MongoClient } from "mongodb";
import { createApp } from "../src/app.js";
import { collections } from "../src/db/collections.js";
import { createIndexInitializer } from "../src/db/indexes.js";
import { Repos } from "../src/db/repos.js";
import { IngestService } from "../src/ingest/service.js";
import { makeTestClient, uniqueTestDatabase } from "./test-db.js";

const uri = process.env.MONGODB_TEST_URI;
if (!uri && process.env.CI && process.env.CI !== "false") throw new Error("CI requires MONGODB_TEST_URI for the Action integration test.");
const execute = promisify(execFile);

describe.skipIf(!uri)("HS-205 bundled Action against real local ingestion", () => {
  let client: MongoClient;
  let db: Db;
  let server: Server;
  let temporary: string;
  let checkout: string;
  let bundle: string;
  let env: NodeJS.ProcessEnv;
  let token: string;
  let sha: string;
  let blob: string;

  beforeAll(async () => {
    client = makeTestClient(uri!);
    db = uniqueTestDatabase(client);
    await createIndexInitializer(db)();
    const repository = await new Repos(collections(db).repos).create({
      repositoryId: "205", owner: "octo", name: "action-integration", visibility: "public",
    });
    token = repository.token;
    server = createApp({ corsOrigins: [], ingest: new IngestService(db) }).listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as AddressInfo).port;

    temporary = await mkdtemp(path.join(tmpdir(), "hs205-integration-"));
    checkout = path.join(temporary, "checkout");
    await mkdir(path.join(checkout, "tests"), { recursive: true });
    checkout = await realpath(checkout);
    const runtime = path.join(temporary, "downloaded-action");
    await mkdir(path.join(runtime, "dist"), { recursive: true });
    await copyFile(new URL("../../../actions/upload/package.json", import.meta.url), path.join(runtime, "package.json"));
    bundle = path.join(runtime, "dist", "index.js");
    await copyFile(new URL("../../../actions/upload/dist/index.js", import.meta.url), bundle);
    await writeFile(path.join(checkout, "tests", "a.test.js"), "test('assertion', () => {});\n");
    const child = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(path|pathext|systemroot|windir|home|userprofile|tmp|temp|tmpdir|lang)$/i.test(key)));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: checkout, env: child, encoding: "utf8", windowsHide: true }).trim();
    git("init", "-q");
    git("-c", "core.autocrlf=false", "add", "tests");
    git("-c", "user.name=HS205 Integration", "-c", "user.email=hs205@example.invalid", "commit", "-q", "--no-gpg-sign", "-m", "fixture");
    sha = git("rev-parse", "HEAD");
    blob = git("rev-parse", "HEAD:tests/a.test.js");
    await writeFile(path.join(checkout, "junit.xml"), '<testsuite><testcase file="tests/./a.test.js" classname="suite" name="assertion" time="0.013"><failure>Expected 1, received 2</failure></testcase></testsuite>');
    env = {
      ...child, GITHUB_WORKSPACE: checkout, GITHUB_REPOSITORY: "octo/action-integration", GITHUB_REPOSITORY_ID: "205",
      GITHUB_RUN_ID: "901", GITHUB_RUN_ATTEMPT: "1", GITHUB_SHA: sha, GITHUB_REF_NAME: "main", GITHUB_EVENT_NAME: "push",
      GITHUB_WORKFLOW: "CI", GITHUB_WORKFLOW_REF: "octo/action-integration/.github/workflows/ci.yml@refs/heads/main",
      GITHUB_JOB: "test", GITHUB_ACTION: "heisenscopeupload", RUNNER_OS: "local", RUNNER_ARCH: process.arch,
      INPUT_TOKEN: token, "INPUT_API-URL": "http://127.0.0.1:" + port, "INPUT_ALLOW-LOCAL-HTTP": "true",
      "INPUT_TEST-OUTCOME": "failure", "INPUT_EXECUTED-AT": new Date().toISOString(), "INPUT_RUNTIME": process.version,
    };
  }, 30_000);

  afterAll(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (db?.databaseName.startsWith("hs203_test_")) await db.dropDatabase();
    await client?.close();
    if (temporary) await rm(temporary, { recursive: true, force: true });
  }, 30_000);

  async function action(overrides: NodeJS.ProcessEnv = {}) {
    const output = path.join(temporary, "outputs.txt");
    await writeFile(output, "");
    let stdout: string, stderr: string;
    let exit = 0;
    try {
      ({ stdout, stderr } = await execute(process.execPath, [bundle], {
        cwd: checkout, env: { ...env, ...overrides, GITHUB_OUTPUT: output }, timeout: 20_000, windowsHide: true,
      }));
    } catch (error) {
      const failure = error as { stdout?: string; stderr?: string; code?: number };
      stdout = failure.stdout ?? "";
      stderr = failure.stderr ?? "";
      exit = typeof failure.code === "number" ? failure.code : -1;
    }
    const result = await readFile(output, "utf8");
    expect((stdout + stderr + result).includes(token)).toBe(false);
    expect((stdout + stderr + result).includes("Bearer ")).toBe(false);
    return { exit, values: Object.fromEntries(result.trimEnd().split("\n").map((line) => line.split("="))) };
  }

  it("stores actual failure evidence and an identical replay returns the original upload ID", async () => {
    const one = await action();
    expect(one.exit).toBe(0);
    expect(one.values).toMatchObject({ status: "stored", evidence: "complete", "error-code": "" });
    const two = await action();
    expect(two.exit).toBe(0);
    expect(two.values).toMatchObject({ status: "duplicate", "upload-id": one.values["upload-id"], evidence: "complete" });
    const runs = await collections(db).runs.find().toArray();
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      sha, workflowPath: ".github/workflows/ci.yml", testOutcome: "failure", totals: { tests: 1, passed: 0, failed: 1, skipped: 0 },
      fileHashes: [{ p: "tests/a.test.js", h: blob }], results: [{ o: 1, d: 13, m: "Expected 1, received 2" }],
    });
    expect(runs[0]?.scoringPendingAt).toBeInstanceOf(Date);
    expect(await collections(db).tests.countDocuments()).toBe(1);
    const independent = await action({ "INPUT_SHARD-ID": "2" });
    expect(independent.values.status).toBe("stored");
    expect(independent.values["upload-id"]).not.toBe(one.values["upload-id"]);
    expect(await collections(db).runs.countDocuments()).toBe(2);
    expect(await collections(db).tests.countDocuments()).toBe(1);
  }, 30_000);

  it("keeps authorization errors nonfatal by default and honors explicit fail-on-error", async () => {
    const invalid = "hsc_" + "A".repeat(43);
    const first = await action({ INPUT_TOKEN: invalid });
    expect(first).toMatchObject({ exit: 0, values: { status: "failed", "error-code": "UNAUTHORIZED" } });
    const second = await action({ INPUT_TOKEN: invalid, "INPUT_FAIL-ON-ERROR": "true" });
    expect(second).toMatchObject({ exit: 1, values: { status: "failed", "error-code": "UNAUTHORIZED" } });
  }, 30_000);
});

