import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, rm, symlink, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { readInputs, resolveEndpoint } from "../src/inputs.js";
import { prepareUpload, requireTrustedEvent } from "../src/prepare.js";
import { runAction, diagnostic, outputLines, exitCode } from "../src/action.js";
import { buildUploadKey, buildVariant, parseMatrix } from "../src/identity.js";
import { childEnvironment, reportPath } from "../src/checkout.js";

const token = "hsc_" + "A".repeat(43);
const xml = '<testsuite><testcase file="tests/./smoke.test.js" classname="suite" name="assertion" time="0.020"/></testsuite>';
const failureXml = xml.replace("/></testsuite>", "><failure>assertion failed</failure></testcase></testsuite>");
const source = "test('assertion', () => {});\n";
const coordinates = {
  workflowRef: "octo/shop/.github/workflows/ci.yml@refs/heads/main", job: "test", action: "heisenscopeupload",
  matrix: parseMatrix('{"node":24,"os":"ubuntu"}'), matrixJobIndex: 0, shard: "", workflowCall: "", execution: "", reportPath: "junit.xml",
};
const environment = {
  runnerOs: "Linux", runnerArch: "X64", osRelease: "6.8", runtime: "v24.12.0",
  runtimePlatform: "linux", runtimeArch: "x64", framework: "jest", environment: "node", variant: "",
  matrix: parseMatrix('{"node":24,"seed":123,"nested":{"seed":7,"browser":"chrome"}}'),
};

describe("upload identity", () => {
  it("is deterministic with ordered or reordered matrix values", () => {
    expect(buildUploadKey(coordinates)).toBe(buildUploadKey({ ...coordinates, matrix: parseMatrix('{"os":"ubuntu","node":24}') }));
    expect(buildUploadKey(coordinates)).toMatch(/^action-v1\/[a-f0-9]{64}$/);
  });
  it.each([
    { job: "integration" }, { action: "heisenscopeupload2" }, { matrixJobIndex: 1 }, { shard: "2" },
    { workflowCall: "call-b" }, { execution: "second" }, { reportPath: "other.xml" },
    { matrix: { node: 22 } }, { workflowRef: "octo/shop/.github/workflows/other.yml@refs/heads/main" },
  ])("distinguishes independent executions %j", (change) => {
    expect(buildUploadKey({ ...coordinates, ...change })).not.toBe(buildUploadKey(coordinates));
  });
  it("validates an explicit override", () => {
    expect(buildUploadKey({ ...coordinates, override: "job/4/upload/2" })).toBe("job/4/upload/2");
    expect(() => buildUploadKey({ ...coordinates, override: "key with spaces" })).toThrow("INVALID_UPLOAD_KEY");
  });
  it("does not group by seed, run, time, shard or repetition", () => {
    expect(buildVariant(environment)).toBe(buildVariant({ ...environment, matrix: parseMatrix(
      '{"nested":{"browser":"chrome","seed":88},"node":24,"test_seed":234,"run_id":"987","GITHUB_RUN_ID":"123","executedAt":"now","timestamp_ms":1,"shard":2,"repeatIndex":7}'
    ) }));
  });
  it.each([{ runtime: "v22" }, { runnerOs: "Windows" }, { runnerArch: "ARM64" }, { framework: "vitest" },
    { matrix: { node: 22 } }, { variant: "browser-edge" }, { environment: "integration" }])("separates relevant environments %j", (change) => {
    expect(buildVariant({ ...environment, ...change })).not.toBe(buildVariant(environment));
  });
  it.each(["[]", "null", "{broken", '{"deep":' + "[".repeat(15) + "0" + "]".repeat(15) + "}"])("rejects invalid matrix %s", (value) => {
    expect(() => parseMatrix(value)).toThrow("INVALID_MATRIX");
  });
});

describe("input validation", () => {
  it.each(["http://example.com", "http://localhost:3000", "ftp://example.com", "https://u:p@example.com",
    "https://example.com?token=1", "https://example.com#secret", "not a URL"])("rejects unsafe URL %s", (url) => {
    expect(() => resolveEndpoint(url, false)).toThrow("INVALID_API_URL");
  });
  it("supports HTTPS base paths and explicitly allowed loopback", () => {
    expect(resolveEndpoint("https://example.com/api/", false).href).toBe("https://example.com/api/ingest");
    expect(resolveEndpoint("http://127.0.0.1:1234", true).href).toBe("http://127.0.0.1:1234/ingest");
    expect(() => resolveEndpoint("http://localhost.evil.test", true)).toThrow("INVALID_API_URL");
  });
  it.each(["../test.xml", "dir/../junit.xml", "/tmp/junit.xml", "C:\\tmp\\test.xml", ".git/junit.xml", "junit.json"])("rejects unsafe report path %s", (file) => {
    expect(() => reportPath(file)).toThrow("INVALID_REPORT_PATH");
  });
  it("normalizes portable report paths", () => {
    expect(reportPath("./reports\\test.xml")).toBe("reports/test.xml");
  });
  it("excludes credentials and Git/Node overrides from spawned tools", () => {
    expect(childEnvironment({ PATH: "path", INPUT_TOKEN: token, GIT_DIR: "outside", NODE_OPTIONS: "danger" })).toEqual({ PATH: "path" });
  });
});

describe("prepare and execute", () => {
  let temporary: string;
  let root: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(async () => {
    temporary = await mkdtemp(path.join(tmpdir(), "hs205-action-"));
    root = await realpath(await mkdir(path.join(temporary, "repo"), { recursive: true }).then(() => path.join(temporary, "repo")));
    await mkdir(path.join(root, "tests"));
    await writeFile(path.join(root, "tests", "smoke.test.js"), source);
    await writeFile(path.join(root, "junit.xml"), xml);
    env = {
      ...childEnvironment(process.env), GITHUB_WORKSPACE: root, GITHUB_REPOSITORY: "octo/shop", GITHUB_REPOSITORY_ID: "123",
      GITHUB_RUN_ID: "456", GITHUB_RUN_ATTEMPT: "2", GITHUB_SHA: "a".repeat(40), GITHUB_REF_NAME: "main",
      GITHUB_EVENT_NAME: "push", GITHUB_WORKFLOW: "CI", GITHUB_WORKFLOW_REF: coordinates.workflowRef,
      GITHUB_JOB: "test", GITHUB_ACTION: coordinates.action, RUNNER_OS: "Linux", RUNNER_ARCH: "X64",
      INPUT_TOKEN: token, "INPUT_TEST-OUTCOME": "success", HEISENSCOPE_API_URL: "https://api.example.test",
    };
  });
  afterEach(async () => { await rm(temporary, { recursive: true, force: true }); });

  function git(...args: string[]) {
    return execFileSync("git", args, { cwd: root, env: childEnvironment(process.env), encoding: "utf8", windowsHide: true }).trim();
  }
  function commit() {
    git("init", "-q");
    git("-c", "core.autocrlf=false", "add", "tests");
    git("-c", "user.name=HS205 Test", "-c", "user.email=hs205@example.invalid", "-c", "core.autocrlf=false",
      "commit", "-q", "--no-gpg-sign", "-m", "test fixture");
    return git("rev-parse", "HEAD");
  }
  it("constructs trusted metadata, normalized Git blob hashes and original failure", async () => {
    const sha = commit();
    await writeFile(path.join(root, "junit.xml"), failureXml);
    env["INPUT_TEST-OUTCOME"] = "failure";
    const built = await prepareUpload(readInputs(env), env, new Date("2026-01-01T00:00:00Z"));
    expect(built.request.metadata).toMatchObject({
      repository: "octo/shop", repositoryId: "123", sha, branch: "main", runId: "456", runAttempt: 2,
      testOutcome: "failure", job: "test", workflow: "CI", workflowPath: ".github/workflows/ci.yml", durationMs: 20,
      fileHashes: [{ path: "tests/smoke.test.js", blobSha: createHash("sha1").update("blob " + Buffer.byteLength(source) + "\0").update(source).digest("hex") }],
    });
    expect(built.request.report.xml).toBe(failureXml);
    expect(JSON.stringify(built.request)).not.toContain(source);
    expect(built.request.metadata.uploadKey).toMatch(/^action-v1\//);
  });
  it("sends a stable caller path and reusable call ID without changing env-v1", async () => {
    const first = (await prepareUpload(readInputs(env), env)).request.metadata;
    env.GITHUB_WORKFLOW_REF = "octo/shop/.github/workflows/ci.yml@refs/heads/other@ref";
    env["INPUT_WORKFLOW-CALL-ID"] = "test-b";
    const second = (await prepareUpload(readInputs(env), env)).request.metadata;
    expect(second).toMatchObject({ workflowPath: ".github/workflows/ci.yml", workflowCallId: "test-b", variant: first.variant });
    expect(second.uploadKey).not.toBe(first.uploadKey);
  });

  it.each(["elsewhere/repo/.github/workflows/ci.yml@refs/heads/main", "octo/shop/.github/workflows/../a.yml@main",
    "octo/shop/.github/workflows/ci.yml", "octo/shop/.github/workflows/ci.yml@"])("rejects unsafe workflow reference %s", async ref => {
    await expect(prepareUpload(readInputs(env), { ...env, GITHUB_WORKFLOW_REF: ref })).rejects.toThrow();
  });

  it("omits modified, untracked and missing source hashes", async () => {
    commit();
    await writeFile(path.join(root, "tests", "smoke.test.js"), "modified");
    await writeFile(path.join(root, "tests", "untracked.test.js"), "test");
    await writeFile(path.join(root, "junit.xml"), '<testsuite>' +
      ["smoke", "untracked", "missing"].map((name) => '<testcase file="tests/' + name + '.test.js" classname="suite" name="a"/>').join("") + '</testsuite>');
    const built = await prepareUpload(readInputs(env), env);
    expect(built.request.metadata.fileHashes).toBeUndefined();
  });
  it("compresses larger envelopes without changing the validated JSON or observation metadata", async () => {
    await writeFile(path.join(root, "junit.xml"), xml.replace("<testsuite>", "<testsuite>" + " ".repeat(2048)));
    const built = await prepareUpload(readInputs(env), env);
    expect(built.gzip).toBe(true);
    expect(JSON.parse(gunzipSync(built.body).toString("utf8"))).toEqual(built.request);
  });
  it("omits hashes if a tracked directory is replaced by a link outside the checkout", async () => {
    commit();
    await mkdir(path.join(temporary, "outside"));
    await writeFile(path.join(temporary, "outside", "smoke.test.js"), source);
    await rm(path.join(root, "tests"), { recursive: true });
    await symlink(path.join(temporary, "outside"), path.join(root, "tests"), "junction");
    const built = await prepareUpload(readInputs(env), env);
    expect(built.request.metadata.fileHashes).toBeUndefined();
    expect(built.hashCount).toBe(0);
  });
  it("blocks report symlink escapes before any upload", async () => {
    await mkdir(path.join(temporary, "outside"));
    await writeFile(path.join(temporary, "outside", "junit.xml"), xml);
    await symlink(path.join(temporary, "outside"), path.join(root, "link"), "junction");
    env["INPUT_REPORT-PATH"] = "link/junit.xml";
    const fetch = vi.fn();
    expect(await runAction(env, new AbortController().signal, { fetch })).toEqual({ status: "failed", errorCode: "INVALID_REPORT_PATH" });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("handles missing reports and invalid XML safely", async () => {
    env["INPUT_REPORT-PATH"] = "missing.xml";
    const fetch = vi.fn();
    expect(await runAction(env, new AbortController().signal, { fetch })).toEqual({ status: "failed", errorCode: "REPORT_MISSING" });
    env["INPUT_REPORT-PATH"] = "junit.xml";
    await writeFile(path.join(root, "junit.xml"), "<testsuite>broken");
    expect(await runAction(env, new AbortController().signal, { fetch })).toEqual({ status: "failed", errorCode: "INVALID_REPORT" });
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each(["", "unknown", "passed"])("requires the original test outcome %s", async (value) => {
    env["INPUT_TEST-OUTCOME"] = value;
    const fetch = vi.fn();
    expect(await runAction(env, new AbortController().signal, { fetch })).toEqual({ status: "failed", errorCode: "INVALID_TEST_OUTCOME" });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("takes no action when tests were skipped", async () => {
    env["INPUT_TEST-OUTCOME"] = "skipped";
    expect(await runAction(env, new AbortController().signal)).toEqual({ status: "skipped", errorCode: "TEST_NOT_RUN" });
  });
  it.each([456, null, undefined])("skips missing or foreign PR repository %s before token validation", async (headId) => {
    env.GITHUB_EVENT_NAME = "pull_request";
    env.GITHUB_EVENT_PATH = path.join(temporary, "event.json");
    delete env.INPUT_TOKEN;
    await writeFile(env.GITHUB_EVENT_PATH, JSON.stringify({ pull_request: { head: { repo: { id: headId } }, base: { repo: { id: 123 } } } }));
    const fetch = vi.fn();
    expect(await runAction(env, new AbortController().signal, { fetch })).toEqual({ status: "skipped", errorCode: "UNTRUSTED_PULL_REQUEST" });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("accepts a verified same-repository PR", async () => {
    env.GITHUB_EVENT_NAME = "pull_request";
    env.GITHUB_EVENT_PATH = path.join(temporary, "event.json");
    await writeFile(env.GITHUB_EVENT_PATH, JSON.stringify({ pull_request: { head: { repo: { id: 123 } }, base: { repo: { id: 123 } } } }));
    await expect(requireTrustedEvent(env)).resolves.toBeUndefined();
  });
  it.each(["pull_request_target", "workflow_run", "issue_comment"])("skips privileged event %s", async (name) => {
    env.GITHUB_EVENT_NAME = name;
    const fetch = vi.fn();
    expect(await runAction(env, new AbortController().signal, { fetch })).toEqual({ status: "skipped", errorCode: "UNTRUSTED_EVENT" });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("provides safe logs/outputs and opt-in failure without leaking rejected response data", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ code: token, error: "Bearer " + token }), { status: 401 }));
    const result = await runAction(env, new AbortController().signal, { fetch });
    expect(result).toEqual({ status: "failed", errorCode: "HTTP_401" });
    expect(diagnostic(result) + outputLines(result)).not.toContain(token);
    expect(exitCode(env, result)).toBe(0);
    env["INPUT_FAIL-ON-ERROR"] = "true";
    expect(exitCode(env, result)).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

