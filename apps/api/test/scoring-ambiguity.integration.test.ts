import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { MongoClient } from "mongodb";
import { readTestScores } from "../src/scoring/read.js";
import { scorePendingSeries } from "../src/scoring/service.js";
import { requireInCi, scoringFixture, type Fixture } from "./scoring-fixture.js";
import { makeTestClient } from "./test-db.js";

// Stands in for two scope names with one digest. Only the reader asks for a comparison scope as hex.
const collision = vi.hoisted(() => ({ on: false }));
vi.mock("node:crypto", async (original) => {
  const crypto = await original<typeof import("node:crypto")>();
  return { ...crypto, createHash: (algorithm: string) => {
    const hash = crypto.createHash(algorithm);
    let scope = false;
    const double = {
      update(value: string) { scope = value.startsWith('["'); hash.update(value); return double; },
      digest(encoding?: "hex") { return collision.on && scope && encoding ? "0".repeat(64) : encoding ? hash.digest(encoding) : hash.digest(); },
    };
    return double;
  } };
});

const uri = requireInCi("MONGODB_TEST_URI");

describe.skipIf(!uri)("ambiguous scopes", () => {
  let client: MongoClient, f: Fixture;
  beforeAll(async () => {
    client = makeTestClient(uri!);
    await client.connect();
    f = await scoringFixture(client);
    for (const job of ["unit", "integration", "e2e"]) {
      await f.upload({ meta: { job } });
      await scorePendingSeries(f.db, { ...f.series, job });
    }
  }, 30_000);
  afterAll(async () => { await f?.drop(); await client?.close(); });

  const read = async (query: object) => {
    const test = (await f.c.tests.findOne())!._id;
    return (await readTestScores(f.db, f.repo._id, { branch: "main", tests: [test], ...query }))!;
  };

  it("picks nothing when more than one standing matches", async () => {
    expect((await read({ pick: (item: { scope: { job: string } }) => item.scope.job === "unit" })).picked?.scope?.job).toBe("unit");
    for (const accepted of [["unit", "e2e"], ["unit", "integration", "e2e"]]) {
      expect((await read({ pick: (item: { scope: { job: string } }) => accepted.includes(item.scope.job) })).picked).toBeUndefined();
    }
  });

  it("fails instead of skipping an entry when two ranking keys are equal", async () => {
    collision.on = true;
    try {
      for (const limit of [1, 2, 50]) await expect(read({ limit })).rejects.toThrow("Ambiguous ranking");
    } finally { collision.on = false; }
  });
});
