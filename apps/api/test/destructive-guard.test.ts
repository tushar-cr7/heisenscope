import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { MongoClient, type Db } from "mongodb";
import { describe, expect, it, vi } from "vitest";
import { assertDestructiveAllowed, assertLocalAddress, DESTRUCTIVE_OPERATIONS_APPROVED } from "../src/db/destructive.js";
import { withPausedScoring } from "../src/scoring/activity.js";

const refused = { code: "DESTRUCTIVE_DISABLED" };
/** A database whose server introduces itself as given. */
function database(uri: string, hello: object = {}) {
  const db = new MongoClient(uri).db("app");
  const command = vi.spyOn(db, "command").mockResolvedValue({ ok: 1, ...hello });
  return { db: db as Db, command };
}

describe("guard of destructive commands", () => {
  it("is closed until an independent review approves the fix", () => {
    expect(DESTRUCTIVE_OPERATIONS_APPROVED).toBe(false);
  });

  it.each(["mongodb://127.0.0.1:27017/app", "mongodb://localhost/app", "mongodb://[::1]:27017/app"])("allows %s", async uri => {
    await expect(assertDestructiveAllowed(database(uri).db)).resolves.toBeUndefined();
  });

  it.each(["mongodb://db.example.invalid/app", "mongodb://127.0.0.1,db.example.invalid/app", "mongodb://127.0.0.1.example.invalid/app", "mongodb://10.0.0.5/app"])(
    "refuses %s before asking the server", async uri => {
      const { db, command } = database(uri);
      await expect(assertDestructiveAllowed(db)).rejects.toMatchObject(refused);
      expect(command).not.toHaveBeenCalled();
    });

  it("refuses production, whatever the address", () => {
    expect(() => assertLocalAddress(new MongoClient("mongodb://127.0.0.1/app"), "production")).toThrow(expect.objectContaining(refused));
  });

  it.each([
    ["a tunnel to a hosted replica set", { hosts: ["cluster0-shard-00-00.example.mongodb.net:27017"], me: "cluster0-shard-00-00.example.mongodb.net:27017" }],
    ["one remote member", { hosts: ["127.0.0.1:27017"], passives: ["10.0.0.5:27017"] }],
    ["a router", { msg: "isdbgrid" }],
  ])("refuses %s behind a local address", async (_, hello) => {
    await expect(assertDestructiveAllowed(database("mongodb://127.0.0.1/app", hello).db)).rejects.toMatchObject(refused);
  });

  it("applies to every purge and reset, not only to the command line", async () => {
    const work = vi.fn();
    const { db } = database("mongodb://db.example.invalid/app");
    await expect(withPausedScoring(db, {} as never, { kind: "purge" }, work)).rejects.toMatchObject(refused);
    expect(work).not.toHaveBeenCalled();
  });

  it.each([
    ["repo.ts", ["purge-storage", "--repository-id", "123", "--execute", "--yes", "--confirm-repository-id", "123"]],
    ["scoring.ts", ["reset-series", "--repository-id", "123", "--series-id", "a".repeat(32), "--yes"]],
  ])("cannot be overridden with the options of %s", async (file, args) => {
    const cli = fileURLToPath(new URL("../src/admin/" + file, import.meta.url));
    const run = (uri: string, NODE_ENV: string) => promisify(execFile)(process.execPath, ["--import", "tsx", cli, ...args], {
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, MONGODB_URI: uri, NODE_ENV }, windowsHide: true,
    }).then(() => ({ code: 0, stderr: "" }), (error: { code: number; stderr: string }) => error);
    const results = await Promise.all([run("mongodb://user:s3cret@db.example.invalid/app", "development"), run("mongodb://127.0.0.1:1/app", "production")]);
    for (const { code, stderr } of results) {
      expect(code).toBe(1);
      expect(stderr).toContain("disabled outside a local database");
      expect(stderr).not.toContain("s3cret");
    }
  }, 30_000);
});
