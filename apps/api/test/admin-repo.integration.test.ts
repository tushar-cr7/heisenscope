import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MongoClient } from "mongodb";
import { requireInCi, scoringFixture, type Fixture } from "./scoring-fixture.js";
import { localTestUri, makeTestClient } from "./test-db.js";

const uri = requireInCi("MONGODB_TEST_URI");

describe.skipIf(!uri)("repository administration", { timeout: 60_000 }, () => {
  let client: MongoClient, f: Fixture;
  beforeAll(async () => { client = makeTestClient(uri!); await client.connect(); f = await scoringFixture(client); }, 30_000);
  afterAll(async () => { await f?.drop(); await client?.close(); }, 30_000);

  function run(...args: string[]) {
    return new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("../src/admin/repo.ts", import.meta.url)), ...args], {
        env: { ...process.env, MONGODB_URI: `${localTestUri(uri!).replace(/\/$/, "")}/${f.db.databaseName}` }, windowsHide: true,
      });
      let out = "", err = "";
      child.stdout.on("data", chunk => { out += chunk; });
      child.stderr.on("data", chunk => { err += chunk; });
      child.on("close", code => { resolve({ code, out, err }); });
    });
  }

  it("clears a repository for named providers only, on explicit confirmation", async () => {
    const allow = ["allow-disclosure", "--repository-id", "123", "--provider", "groq", "--operator", "Ada Example"];
    const [unconfirmed, unknown, unnamed, none, nameless] = await Promise.all([
      run(...allow), run(...allow, "--provider", "elsewhere", "--yes"), run("allow-disclosure", "--repository-id", "123", "--provider", "groq", "--yes"),
      run("allow-disclosure", "--repository-id", "123", "--operator", "Ada Example", "--yes"), run("add-manage-token", "--repository-id", "123"),
    ]);
    expect(unconfirmed).toMatchObject({ code: 1, err: expect.stringContaining("leave this system for groq") });
    for (const refused of [unknown, unnamed, none, nameless]) expect(refused).toMatchObject({ code: 1, out: "" });
    const stored = () => f.c.repos.findOne({ githubRepoId: "123" });
    expect((await stored())?.disclosure).toBeUndefined();
    expect((await run(...allow, "--yes")).code).toBe(0);
    expect((await stored())?.disclosure).toMatchObject({ providers: ["groq"], operator: "Ada Example" });
    expect((await run("revoke-disclosure", "--repository-id", "123")).code).toBe(0);
    expect((await stored())?.disclosure).toBeUndefined();
  });
});
