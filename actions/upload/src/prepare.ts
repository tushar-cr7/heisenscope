import { open } from "node:fs/promises";
import { release } from "node:os";
import { gzipSync } from "node:zlib";
import { LIMITS, validateIngestRequest, workflowPathSchema } from "@heisenscope/shared/ingest";
import { parseReport, ReportError } from "@heisenscope/shared/junit";
import { checkoutRoot, reportPath, readCheckoutFile, checkedOutCommit, fileHashes, testedRuntime } from "./checkout.js";
import { buildUploadKey, buildVariant } from "./identity.js";
import { ActionProblem } from "./problem.js";
import type { Inputs } from "./inputs.js";

function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key];
  if (!value || value.length > 4096 || /[\p{Cc}\p{Cs}]/u.test(value)) throw new ActionProblem("INVALID_GITHUB_CONTEXT");
  return value;
}

/** Fail closed on fork PRs and privileged events commonly used with untrusted artifacts. */
export async function requireTrustedEvent(env: NodeJS.ProcessEnv): Promise<void> {
  const event = required(env, "GITHUB_EVENT_NAME");
  if (["pull_request_target", "workflow_run", "issue_comment"].includes(event)) {
    throw new ActionProblem("UNTRUSTED_EVENT", true);
  }
  if (!event.startsWith("pull_request")) return;
  try {
    const handle = await open(required(env, "GITHUB_EVENT_PATH"), "r");
    let raw: string;
    try {
      const buffer = Buffer.alloc(1024 * 1024 + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead === buffer.length) throw new Error();
      raw = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, bytesRead));
    } finally { await handle.close(); }
    const payload = JSON.parse(raw);
    const head = payload?.pull_request?.head?.repo?.id;
    const base = payload?.pull_request?.base?.repo?.id;
    if (Number.isSafeInteger(head) && head === base && String(base) === env.GITHUB_REPOSITORY_ID) return;
  } catch { /* Missing or malformed event context is untrusted. */ }
  throw new ActionProblem("UNTRUSTED_PULL_REQUEST", true);
}

export async function prepareUpload(inputs: Inputs, env: NodeJS.ProcessEnv, now = new Date()) {
  const root = await checkoutRoot(env);
  const file = reportPath(inputs.reportPath);
  const repositoryId = required(env, "GITHUB_REPOSITORY_ID");
  let xml: string;
  try {
    const bytes = await readCheckoutFile(root, file, LIMITS.bodyBytes);
    xml = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new ActionProblem("REPORT_MISSING");
    if (error instanceof ActionProblem && error.code === "FILE_TOO_LARGE") throw new ActionProblem("PAYLOAD_TOO_LARGE");
    throw new ActionProblem("INVALID_REPORT_PATH");
  }
  let report;
  try {
    report = parseReport({ githubRepoId: repositoryId, framework: inputs.framework, xml,
      testOutcome: inputs.testOutcome, ...(inputs.pathPrefix && { pathPrefix: inputs.pathPrefix }) });
  } catch (error) {
    throw new ActionProblem(error instanceof ReportError ? error.code : "INVALID_REPORT");
  }
  const commit = await checkedOutCommit(root, env);
  const files = [...report.results.map((test) => test.file), ...report.suiteErrors.map((error) => error.file)];
  const hashes = commit ? await fileHashes(root, env, commit, files) : [];
  const runtime = await testedRuntime(root, env);
  const repository = required(env, "GITHUB_REPOSITORY");
  const workflowRef = required(env, "GITHUB_WORKFLOW_REF");
  const separator = workflowRef.indexOf("@");
  const path = workflowPathSchema.safeParse(workflowRef.slice(repository.length + 1, separator));
  if (!workflowRef.startsWith(repository + "/") || !path.success || separator < 0 ||
      !/^(refs\/\S+|[0-9a-f]{40})$/.test(workflowRef.slice(separator + 1))) {
    throw new ActionProblem("INVALID_GITHUB_CONTEXT");
  }
  const job = required(env, "GITHUB_JOB");
  const attempt = required(env, "GITHUB_RUN_ATTEMPT");
  const data = validateIngestRequest({
    schemaVersion: 1,
    metadata: {
      repository, repositoryId, workflowPath: path.data,
      ...(inputs.workflowCall && { workflowCallId: inputs.workflowCall }),
      runId: required(env, "GITHUB_RUN_ID"), runAttempt: /^\d+$/.test(attempt) ? Number(attempt) : NaN,
      uploadKey: buildUploadKey({
        workflowRef, job, action: required(env, "GITHUB_ACTION"),
        matrix: inputs.matrix, matrixJobIndex: inputs.matrixJobIndex, shard: inputs.shard,
        workflowCall: inputs.workflowCall, execution: inputs.execution, reportPath: file, override: inputs.uploadKey,
      }),
      sha: commit ?? required(env, "GITHUB_SHA"),
      branch: env.GITHUB_HEAD_REF || required(env, "GITHUB_REF_NAME"),
      event: required(env, "GITHUB_EVENT_NAME"), workflow: required(env, "GITHUB_WORKFLOW"), job,
      variant: buildVariant({
        runnerOs: env.RUNNER_OS ?? process.platform, runnerArch: env.RUNNER_ARCH ?? process.arch,
        osRelease: release(), runtime: inputs.runtime || runtime.version, runtimePlatform: runtime.platform, runtimeArch: runtime.arch,
        framework: inputs.framework, environment: inputs.environment, variant: inputs.variant, matrix: inputs.matrix,
      }),
      executedAt: inputs.executedAt ?? now.toISOString(),
      durationMs: inputs.durationMs ?? report.results.reduce((sum, test) => sum + test.durationMs, 0),
      testOutcome: inputs.testOutcome,
      ...(inputs.pathPrefix && { pathPrefix: inputs.pathPrefix }), ...(hashes.length > 0 && { fileHashes: hashes }),
    },
    report: { format: "junit", framework: inputs.framework, xml },
  });
  if (!data.success) throw new ActionProblem("INVALID_REQUEST");
  const body = Buffer.from(JSON.stringify(data.data), "utf8");
  if (body.length > LIMITS.bodyBytes) throw new ActionProblem("PAYLOAD_TOO_LARGE");
  const compressed = body.length > 1024 ? gzipSync(body) : body;
  const gzip = compressed.length < body.length;
  return { body: gzip ? compressed : body, gzip, request: data.data, hashCount: hashes.length };
}

