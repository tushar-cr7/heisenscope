import { execFile } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testKey } from "@heisenscope/shared/junit";
import { describe as lines, runGate, type GateOptions } from "../src/quarantine/gate.js";

const token = "hsr_" + "A".repeat(43);
const testcase = (name: string, failed: boolean) => `<testcase file="tests/a.test.js" classname="suite" name="${name}">${failed ? "<failure>oops</failure>" : ""}</testcase>`;
const report = (...failed: string[]) => `<testsuite>${["one", "two", "three"].map(name => testcase(name, failed.includes(name))).join("")}</testsuite>`;
const id = (name: string) => Buffer.from(testKey("123", "tests/a.test.js", "suite", name)).toString("hex");
const item = (name: string, effect = "suppressing", scope: object = {}) => ({
  testId: id(name), scopeId: "b".repeat(16), identity: null, scope: { workflow: "CI", workflowPath: ".github/workflows/ci.yml", job: "test", ...scope },
  effect, since: "2026-12-28T10:00:00.000Z", operator: "Ada", reason: "Races with the stub.",
});
const answer = (items: object[], more: object = {}) => ({ repositoryId: "123", branch: "main", asOf: "2026-12-28T10:00:00.000Z", items, ...more });

describe("quarantine gate", () => {
  let root: string, env: NodeJS.ProcessEnv;
  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), "gate-")));
    await writeFile(path.join(root, "junit.xml"), report("one"));
    env = {
      GITHUB_WORKSPACE: root, GITHUB_REPOSITORY: "octo/shop", GITHUB_REPOSITORY_ID: "123", GITHUB_EVENT_NAME: "push", GITHUB_REF_TYPE: "branch", GITHUB_REF_NAME: "main", GITHUB_JOB: "test",
      GITHUB_WORKFLOW_REF: "octo/shop/.github/workflows/ci.yml@refs/heads/main", HEISENSCOPE_API_URL: "https://api.example.test/base",
      "INPUT_READ-TOKEN": token, "INPUT_TEST-OUTCOME": "failure", "INPUT_UPLOAD-STATUS": "stored",
    };
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  /** Answers in turn. The last one repeats. Time passes only while the gate sleeps. */
  function api(...answers: (object | number | Error)[]) {
    let time = 0;
    const send = vi.fn<typeof fetch>().mockImplementation(async () => {
      const next = answers.length > 1 ? answers.shift()! : answers[0]!;
      if (next instanceof Error) throw next;
      return typeof next === "number" ? new Response("{}", { status: next }) : new Response(JSON.stringify(next));
    });
    const options: GateOptions = { fetch: send, now: () => time, sleep: async ms => { time += ms; } };
    return { send, run: (more: NodeJS.ProcessEnv = {}) => runGate({ ...env, ...more }, new AbortController().signal, options) };
  }

  it("passes when every failed test is quarantined and still flaky", async () => {
    await writeFile(path.join(root, "junit.xml"), report("one", "two"));
    const { send, run } = api(answer([item("one"), item("two"), item("three", "broken")]));
    expect(await run()).toEqual({ result: "suppressed", tests: ["tests/a.test.js > suite > one", "tests/a.test.js > suite > two"] });
    const [url, init] = send.mock.calls[0]!;
    expect(String(url)).toBe("https://api.example.test/base/v1/repositories/123/quarantines?branch=main");
    expect(init).toMatchObject({ headers: { authorization: "Bearer " + token }, redirect: "error" });
  });

  it("asks nothing when the tests passed", async () => {
    const { send, run } = api(answer([]));
    expect(await run({ "INPUT_TEST-OUTCOME": "success", "INPUT_READ-TOKEN": "" })).toEqual({ result: "passed" });
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ["conflicting decisions", [item("one", "broken"), item("one"), item("two")]],
    ["one that is not quarantined", [item("one")]], ["another branch's list", [item("one"), item("two")], { branch: "dev" }], ["another repository's list", [item("one"), item("two")], { repositoryId: "9" }],
    ["another workflow", [item("one"), item("two", "suppressing", { workflowPath: ".github/workflows/nightly.yml" })]], ["another job", [item("one"), item("two", "suppressing", { job: "e2e" })]],
    ["another call", [item("one"), item("two", "suppressing", { workflowCallId: "contract" })]], ["a scope without a path", [item("one"), item("two", "suppressing", { workflowPath: undefined })]],
    ...["broken", "stable", "unknown", "historical", "incomplete", "unavailable"].map(effect => ["one that is now " + effect, [item("one"), item("two", effect)]] as [string, object[]]),
    ["a malformed answer", [{ testId: id("one"), effect: "suppressing" }]],
  ] as [string, object[], object?][])("lets the failure stand for %s", async (_name, items, more) => {
    await writeFile(path.join(root, "junit.xml"), report("one", "two"));
    const { send, run } = api(answer(items, more));
    expect((await run()).result).toBe("failed");
    expect(send).toHaveBeenCalledOnce(); // waiting would not help
  });

  it("uses the pull request's own branch and the workflow call", async () => {
    await writeFile(path.join(root, "event.json"), JSON.stringify({ pull_request: { head: { repo: { id: 123 } }, base: { repo: { id: 123 } } } }));
    const { send, run } = api(answer([item("one", "suppressing", { workflowCallId: "contract" })], { branch: "feature/a b" }));
    expect((await run({ GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: path.join(root, "event.json"), GITHUB_HEAD_REF: "feature/a b", GITHUB_REF_NAME: "7/merge", "INPUT_WORKFLOW-CALL-ID": "contract" })).result).toBe("suppressed");
    expect(new URL(String(send.mock.calls[0]![0])).searchParams.get("branch")).toBe("feature/a b");
  });

  it("requires a single poll to authorize all failures, including previously eligible tests", async () => {
    await writeFile(path.join(root, "junit.xml"), report("one", "two"));
    const waiting = answer([item("one"), item("two", "pending")]);
    expect(await api(waiting, answer([item("two")])).run()).toMatchObject({ result: "failed", reason: "NOT_QUARANTINED" });
    expect(await api(waiting, answer([item("one"), item("two")])).run()).toMatchObject({ result: "suppressed", tests: [expect.any(String), expect.any(String)] });
  });

  it("waits for this run's report to be scored, but not forever", async () => {
    const scored = api(answer([item("one", "pending")]), 503, new Error("reset"), answer([item("one")]));
    expect((await scored.run()).result).toBe("suppressed");
    expect(scored.send).toHaveBeenCalledTimes(4);
    const late = api(answer([item("one", "pending")]));
    expect(await late.run({ "INPUT_WAIT-SECONDS": "20" })).toMatchObject({ result: "failed", reason: "NOT_SCORED_IN_TIME" });
    expect(late.send).toHaveBeenCalledTimes(5);
    expect(await api(503).run({ "INPUT_WAIT-SECONDS": "0" })).toMatchObject({ result: "failed", reason: "UNAVAILABLE" });
  });

  it.each([
    ["a tag named like a branch", { GITHUB_REF_TYPE: "tag" }, "INVALID_GITHUB_CONTEXT"],
    ["a cancelled test step", { "INPUT_TEST-OUTCOME": "cancelled" }, "TESTS_NOT_COMPLETED"], ["no outcome", { "INPUT_TEST-OUTCOME": "" }, "TESTS_NOT_COMPLETED"],
    ["a report that was not stored", { "INPUT_UPLOAD-STATUS": "failed" }, "REPORT_NOT_UPLOADED"], ["no upload", { "INPUT_UPLOAD-STATUS": "" }, "REPORT_NOT_UPLOADED"],
    ["an upload token", { "INPUT_READ-TOKEN": "hsc_" + "A".repeat(43) }, "INVALID_TOKEN"], ["a management token", { "INPUT_READ-TOKEN": "hsm_" + "A".repeat(43) }, "INVALID_TOKEN"], ["no token", { "INPUT_READ-TOKEN": "" }, "INVALID_TOKEN"],
    ["plain HTTP", { HEISENSCOPE_API_URL: "http://api.example.test" }, "INVALID_API_URL"], ["a long wait", { "INPUT_WAIT-SECONDS": "301" }, "INVALID_INPUT"],
    ["a privileged event", { GITHUB_EVENT_NAME: "pull_request_target" }, "UNTRUSTED_EVENT"], ["a fork", { GITHUB_EVENT_NAME: "pull_request" }, "UNTRUSTED_PULL_REQUEST"],
    ["another repository's workflow", { GITHUB_WORKFLOW_REF: "evil/shop/.github/workflows/ci.yml@refs/heads/main" }, "INVALID_GITHUB_CONTEXT"], ["a missing report", { "INPUT_REPORT-PATH": "none.xml" }, "INVALID_REPORT"],
  ])("lets the failure stand after %s, without asking", async (_name, more, reason) => {
    const { send, run } = api(answer([item("one")]));
    expect(await run(more)).toMatchObject({ result: "failed", reason });
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ["a runtime error on a quarantined test", report("one").replace("<failure>oops</failure>", "<error>worker crashed</error>")],
    ["a file that did not run", `<testsuites><testsuite name="x">${testcase("one", true)}<testcase file="tests/b.test.js" classname="Test suite failed to run" name="tests/b.test.js"><error>SyntaxError</error></testcase></testsuite></testsuites>`],
    ["no failed test, so something else failed", report()], ["no tests", "<testsuite/>"], ["broken XML", "<testsuite>"],
  ])("lets the failure stand for a report with %s", async (_name, xml) => {
    await writeFile(path.join(root, "junit.xml"), xml);
    const { send, run } = api(answer([item("one"), item("two"), item("three")]));
    expect((await run()).result).toBe("failed");
    expect(send).not.toHaveBeenCalled();
  });

  it.each([[401, "UNAUTHORIZED"], [404, "HTTP_404"], [302, "HTTP_302"]])("gives up at once on status %i", async (status, reason) => {
    const { send, run } = api(status);
    expect(await run()).toMatchObject({ result: "failed", reason });
    expect(send).toHaveBeenCalledOnce();
  });

  it("cannot be made to print a workflow command by a test's name", () => {
    const output = lines({ result: "suppressed", tests: ["a\n::set-output name=x::y", "::error::z"] });
    expect(output.slice(1).join("\n").split("\n").every(line => line.startsWith("  - \""))).toBe(true);
  });

  it("sets the exit code that GitHub sees, in the published bundle", { timeout: 30_000 }, async () => {
    const seen: string[] = [];
    let items = [item("one")];
    const server = createServer((req, res) => { seen.push(`${req.method} ${req.url} ${req.headers.authorization === "Bearer " + token}`); res.setHeader("content-type", "application/json").end(JSON.stringify(answer(items))); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const run = () => new Promise<{ code: number; stdout: string }>(resolve => {
      execFile(process.execPath, [fileURLToPath(new URL("../../quarantine/dist/index.js", import.meta.url))], { cwd: root,
        env: { ...process.env, ...env, HEISENSCOPE_API_URL: `http://127.0.0.1:${port}`, "INPUT_ALLOW-LOCAL-HTTP": "true", GITHUB_OUTPUT: path.join(root, "out") } },
        (error, stdout) => { resolve({ code: error ? Number(error.code) : 0, stdout }); });
    });
    try {
      expect(await run()).toMatchObject({ code: 0, stdout: expect.stringContaining("::warning::1 failed test(s) are quarantined") });
      items = [];
      const refused = await run();
      expect(refused).toMatchObject({ code: 1, stdout: expect.stringContaining("NOT_QUARANTINED") });
      expect(refused.stdout).not.toContain(token);
      expect(seen).toEqual(Array(2).fill("GET /v1/repositories/123/quarantines?branch=main true"));
      expect(await readFile(path.join(root, "out"), "utf8")).toBe("result=suppressed\nreason=\nresult=failed\nreason=NOT_QUARANTINED\n");
    } finally { server.close(); }
  });
});
