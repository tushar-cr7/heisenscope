import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const root = new URL("../../../", import.meta.url);
const gate = fileURLToPath(new URL(".github/scripts/require-tests.mjs", root));

describe("release gate", () => {
  let directory: string;
  beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "hs-gate-")); });
  afterEach(() => { rmSync(directory, { recursive: true, force: true }); });

  /** A report as Vitest writes it: per file, how each of its tests ended. */
  function report(name: string, files: Record<string, string[]>) {
    const testResults = Object.entries(files).map(([file, statuses]) => ({
      name: "/repo/test/" + file, status: "passed", assertionResults: statuses.map((status, i) => ({ fullName: "test " + i, status })),
    }));
    const path = join(directory, name);
    writeFileSync(path, JSON.stringify({ success: !testResults.some(({ assertionResults }) => assertionResults.some(({ status }) => status === "failed")), testResults }));
    return path;
  }
  const run = (...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [gate, ...args], { encoding: "utf8" });
    // A crash also ends with 1. Only a stated decision counts.
    expect(stdout).toMatch(status === 0 ? /Release gate open/ : /::error title=Release gate::[^]*Release gate closed/);
    return { status, output: stdout + stderr };
  };
  const passed = (count: number) => Array<string>(count).fill("passed");

  it("accepts the expected number of distinct tests, repeated or not", () => {
    const first = report("1.json", { "queue.test.ts": passed(3) }), second = report("2.json", { "queue.test.ts": passed(3) }), restart = report("r.json", { "restart.test.ts": passed(2) });
    expect(run("--distinct=5", first + "=3", second + "=3", restart + "=2").status).toBe(0);
  });

  it.each([
    ["everything was skipped", { "queue.test.ts": ["skipped", "skipped", "skipped"] }], ["one was skipped", { "queue.test.ts": ["passed", "passed", "skipped"] }],
    ["one is pending", { "queue.test.ts": ["passed", "passed", "passed", "pending"] }], ["one failed", { "queue.test.ts": ["passed", "passed", "failed"] }],
    ["one is missing", { "queue.test.ts": passed(2) }], ["one is new and not accounted for", { "queue.test.ts": passed(4) }], ["nothing ran", {}],
  ])("refuses a run in which %s", (_, files) => {
    expect(run("--distinct=3", report("1.json", files) + "=3").status).toBe(1);
  });

  it("refuses repetitions that do not add up to the distinct tests", () => {
    const paths = [1, 2].map(i => report(i + ".json", { "queue.test.ts": passed(3) }) + "=3");
    const { status, output } = run("--distinct=6", ...paths);
    expect([status, output]).toEqual([1, expect.stringContaining("3 distinct")]);
  });

  it("allows exactly the named skips", () => {
    const files = { "a.test.ts": passed(9), "redis-restart.test.ts": ["skipped", "skipped"] };
    expect(run("--skipped=redis-restart.test.ts:2", report("1.json", files)).status).toBe(0);
    expect(run("--skipped=redis-restart.test.ts:2", report("1.json", { ...files, "b.test.ts": ["skipped"] })).status).toBe(1);
    expect(run("--skipped=redis-restart.test.ts:2", report("1.json", { "a.test.ts": passed(9) })).status).toBe(1);
    expect(run(report("1.json", files)).status).toBe(1);
  });

  it("refuses a missing report, a report that is none, and no report", () => {
    expect(run(join(directory, "none.json")).status).toBe(1);
    writeFileSync(join(directory, "bad.json"), "{}");
    expect(run(join(directory, "bad.json")).status).toBe(1);
    expect(run().status).toBe(1);
  });
});

// Text checks, because no YAML parser belongs to this project. They keep what a reviewer relied on.
describe("workflows", () => {
  const workflow = (name: string) => readFileSync(new URL(`.github/workflows/${name}`, root), "utf8").replaceAll("\r\n", "\n");

  it.each(["ci.yml", "release-candidate.yml"])("%s can only read, keeps no credentials and uses no secret", name => {
    const text = workflow(name), code = text.replace(/^\s*#.*$/gm, "");
    expect(code.match(/permissions:\n(?: +.*\n)+/g)).toEqual(["permissions:\n  contents: read\n"]);
    expect(code).not.toMatch(/secrets|: write|write-all|printenv|run: env\b|pull_request_target|environment:|deploy|upload-artifact/i);
    expect(code.match(/actions\/checkout@/g)?.length).toBe(code.match(/actions\/checkout@\S+\n\s+with:\n\s+persist-credentials: false/g)?.length);
  });

  it("requires as many live Redis tests as there are", () => {
    const count = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8").match(/^\s*it\(/gm)?.length;
    const queue = count("queue.integration.test.ts"), restart = count("redis-restart.integration.test.ts");
    expect([queue, restart]).toEqual([14, 2]);
    const text = workflow("release-candidate.yml");
    expect(text).toContain("--distinct=16");
    expect(text.match(/queue-[1-5]\.json=14/g)).toHaveLength(5);
    expect(text).toContain("restart.json=2");
    expect(workflow("ci.yml")).toContain("--skipped=redis-restart.integration.test.ts:2");
  });
});
