import { setTimeout as delay } from "node:timers/promises";
import { frameworkSchema, githubIdSchema, LIMITS, pathPrefixSchema, workflowPathSchema } from "@heisenscope/shared/ingest";
import { parseReport } from "@heisenscope/shared/junit";
import { quarantinesResponseSchema, type QuarantineEffect } from "@heisenscope/shared/quarantine";
import { checkoutRoot, readCheckoutFile, reportPath } from "../checkout.js";
import { input, resolveEndpoint } from "../inputs.js";
import { requireTrustedEvent } from "../prepare.js";
import { ActionProblem } from "../problem.js";

/** Only "passed" and "suppressed" let the job succeed. */
export type GateResult =
  | { result: "passed" }
  | { result: "suppressed"; tests: string[] }
  | { result: "failed"; reason: string; tests?: string[] };

export interface GateOptions {
  fetch?: typeof fetch;
  sleep?: (ms: number, signal: AbortSignal) => Promise<unknown>;
  now?: () => number;
}

const MAX_ANSWER_BYTES = 8 * 1024 * 1024, POLL_MS = 5_000, TIMEOUT_MS = 15_000;

interface Failure { id: string; label: string }

/** The failed tests of this run, if they alone can explain why the test step failed. */
async function failures(env: NodeJS.ProcessEnv, repositoryId: string): Promise<Failure[]> {
  const framework = frameworkSchema.safeParse(input(env, "framework") || "jest"), pathPrefix = input(env, "path-prefix");
  if (!framework.success || (pathPrefix && !pathPrefixSchema.safeParse(pathPrefix).success)) throw new ActionProblem("INVALID_INPUT");
  let report;
  try {
    const bytes = await readCheckoutFile(await checkoutRoot(env), reportPath(input(env, "report-path") || "junit.xml"), LIMITS.bodyBytes);
    const xml = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    // Scoring counts JUnit errors as failures. A gate cannot assume an error was an assertion.
    if (/<error[\s/>]/.test(xml)) throw new ActionProblem("INCOMPLETE_REPORT");
    report = parseReport({ githubRepoId: repositoryId, framework: framework.data, xml,
      testOutcome: "failure", ...(pathPrefix && { pathPrefix }) });
  } catch (error) {
    if (error instanceof ActionProblem && error.code === "INCOMPLETE_REPORT") throw error;
    throw new ActionProblem("INVALID_REPORT");
  }
  // A file or hook that crashed, or a report with gaps, can hide any number of failures.
  if (report.evidence !== "complete" || report.suiteErrors.length) throw new ActionProblem("INCOMPLETE_REPORT");
  const failed = report.results.filter(test => test.outcome === "failed");
  if (!failed.length) throw new ActionProblem("NO_FAILED_TEST");
  return failed.map(test => ({ id: Buffer.from(test.testKey).toString("hex"), label: [test.file, test.suite, test.name].filter(Boolean).join(" > ") }));
}

async function readJson(response: Response): Promise<unknown> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += (chunk as Uint8Array).length;
    if (size > MAX_ANSWER_BYTES) throw new ActionProblem("INVALID_RESPONSE");
    chunks.push(chunk as Uint8Array);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new ActionProblem("INVALID_RESPONSE"); }
}

/** Decide whether the job may pass. The tests have already run and their report has been uploaded, so
 * a quarantine hides nothing from the evidence. Whatever is missing, late, unclear or unauthorized
 * leaves the failure as it is. */
export async function runGate(env: NodeJS.ProcessEnv, signal: AbortSignal, { fetch: send = fetch, sleep = (ms, stop) => delay(ms, undefined, { signal: stop }), now = Date.now }: GateOptions = {}): Promise<GateResult> {
  let tests: Failure[] | undefined;
  const labels = () => tests && { tests: tests.map(test => test.label) };
  try {
    const outcome = input(env, "test-outcome");
    if (outcome === "success") return { result: "passed" };
    if (outcome !== "failure") throw new ActionProblem("TESTS_NOT_COMPLETED");
    await requireTrustedEvent(env);
    if (env.GITHUB_REF_TYPE !== "branch" || (env.GITHUB_EVENT_NAME?.startsWith("pull_request") && !env.GITHUB_HEAD_REF)) {
      throw new ActionProblem("INVALID_GITHUB_CONTEXT");
    }
    const repositoryId = githubIdSchema.safeParse(env.GITHUB_REPOSITORY_ID), branch = env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME, job = env.GITHUB_JOB;
    const repository = env.GITHUB_REPOSITORY ?? "", workflowRef = env.GITHUB_WORKFLOW_REF ?? "";
    const workflowPath = workflowPathSchema.safeParse(workflowRef.slice(repository.length + 1, workflowRef.indexOf("@")));
    if (!repositoryId.success || !branch || !job || !repository || !workflowRef.startsWith(repository + "/") || !workflowPath.success) throw new ActionProblem("INVALID_GITHUB_CONTEXT");
    tests = await failures(env, repositoryId.data);
    if (!["stored", "duplicate"].includes(input(env, "upload-status"))) throw new ActionProblem("REPORT_NOT_UPLOADED");
    const token = input(env, "read-token");
    if (!/^hsr_[A-Za-z0-9_-]{43}$/.test(token)) throw new ActionProblem("INVALID_TOKEN");
    const wait = input(env, "wait-seconds") || "90", allowLocal = input(env, "allow-local-http");
    if (!/^\d{1,3}$/.test(wait) || Number(wait) > 300 || !["", "true", "false"].includes(allowLocal)) throw new ActionProblem("INVALID_INPUT");
    const url = resolveEndpoint(input(env, "api-url") || (env.HEISENSCOPE_API_URL ?? "").trim(), allowLocal === "true");
    url.pathname = url.pathname.replace(/\/ingest$/, `/v1/repositories/${repositoryId.data}/quarantines`);
    url.searchParams.set("branch", branch);
    const callId = input(env, "workflow-call-id");

    for (const deadline = now() + Number(wait) * 1000; ;) {
      let reason: string;
      try {
        const response = await send(url, { headers: { authorization: "Bearer " + token }, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) });
        if (response.status === 200) {
          const answer = quarantinesResponseSchema.safeParse(await readJson(response));
          if (!answer.success || answer.data.repositoryId !== repositoryId.data || answer.data.branch !== branch) throw new ActionProblem("INVALID_RESPONSE");
          // A decision covers one test in this very workflow file, call and job.
          const effects = new Map<string, QuarantineEffect>();
          for (const { scope, testId, effect } of answer.data.items) {
            if (scope.workflowPath !== workflowPath.data || (scope.workflowCallId ?? "") !== callId || scope.job !== job) continue;
            if (effects.has(testId)) throw new ActionProblem("INVALID_RESPONSE");
            effects.set(testId, effect);
          }
          signal.throwIfAborted();
          const blocking: Failure[] = tests.filter(test => effects.get(test.id) !== "suppressing");
          if (!blocking.length) return { result: "suppressed", tests: tests.map(test => test.label) };
          // Recheck every failure on every poll. A previous decision may have been released.
          // Waiting helps only while every remaining test is quarantined and just not scored yet.
          if (blocking.some(test => effects.get(test.id) !== "pending")) {
            throw new ActionProblem(blocking.every(test => effects.has(test.id)) ? "QUARANTINE_NOT_IN_EFFECT" : "NOT_QUARANTINED");
          }
          reason = "NOT_SCORED_IN_TIME";
        } else {
          await response.body?.cancel();
          if (![408, 429, 500, 502, 503, 504].includes(response.status)) throw new ActionProblem(response.status === 401 ? "UNAUTHORIZED" : "HTTP_" + response.status);
          reason = "UNAVAILABLE";
        }
      } catch (error) {
        if (error instanceof ActionProblem) throw error;
        reason = "UNAVAILABLE";
      }
      if (signal.aborted) throw new ActionProblem("CANCELLED");
      if (now() + POLL_MS > deadline) throw new ActionProblem(reason);
      await sleep(POLL_MS, signal);
    }
  } catch (error) {
    return { result: "failed", reason: error instanceof ActionProblem ? error.code : signal.aborted ? "CANCELLED" : "ACTION_ERROR", ...labels() };
  }
}

const explanations: Record<string, string> = {
  NOT_QUARANTINED: "At least one failed test is not quarantined for this branch, workflow and job.",
  QUARANTINE_NOT_IN_EFFECT: "A failed test is quarantined, but its current evidence no longer shows a flaky test.",
  NOT_SCORED_IN_TIME: "This run has not been scored yet, so the quarantine cannot be confirmed.",
  REPORT_NOT_UPLOADED: "The report of this run was not stored.",
  INCOMPLETE_REPORT: "The report contains suite errors or gaps, which no quarantine covers.",
  NO_FAILED_TEST: "The test step failed, but no test did.",
};

/** Lines for the log. A test's name is untrusted, so it is quoted and never begins a line, where
 * GitHub would read a command. */
export function describe(result: GateResult): string[] {
  if (result.result === "passed") return ["The tests passed."];
  const names = (result.tests ?? []).slice(0, 50).map(name => "  - " + JSON.stringify(name));
  if (result.result === "suppressed") return [`::warning::${result.tests.length} failed test(s) are quarantined and do not fail this job. The failures are recorded.`, ...names];
  return [`::error::The test failure stands (${result.reason}). ${explanations[result.reason] ?? ""}`.trim(), ...names];
}

export const gateOutputs = (result: GateResult) => `result=${result.result}\nreason=${result.result === "failed" ? result.reason : ""}\n`;
