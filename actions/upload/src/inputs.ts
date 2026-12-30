import { frameworkSchema, testStepOutcomeSchema, pathPrefixSchema, LIMITS } from "@heisenscope/shared/ingest";
import type { Framework, TestStepOutcome } from "@heisenscope/shared/ingest";
import { ActionProblem } from "./problem.js";
import { parseMatrix } from "./identity.js";
import type { Matrix } from "./identity.js";

export function input(env: NodeJS.ProcessEnv, name: string): string {
  return (env["INPUT_" + name.toUpperCase().replaceAll(" ", "_")] ?? "").trim();
}

function booleanInput(env: NodeJS.ProcessEnv, name: string): boolean {
  const value = input(env, name);
  if (value === "" || value === "false") return false;
  if (value === "true") return true;
  throw new ActionProblem("INVALID_INPUT");
}

export function resolveEndpoint(base: string, allowLocalHttp: boolean): URL {
  if (base.length > 2048 || !/^https?:\/\//i.test(base) || /[\\\p{Cc}\p{Cs}]/u.test(base)) throw new ActionProblem("INVALID_API_URL");
  let url: URL;
  try { url = new URL(base); } catch { throw new ActionProblem("INVALID_API_URL"); }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && local && allowLocalHttp))) {
    throw new ActionProblem("INVALID_API_URL");
  }
  url.pathname = url.pathname.replace(/\/+$/, "") + "/ingest";
  return url;
}

function optionalText(env: NodeJS.ProcessEnv, name: string, limit = 256): string {
  const value = input(env, name);
  if (value.length > limit || /[\p{Cc}\p{Cs}]/u.test(value)) throw new ActionProblem("INVALID_INPUT");
  return value;
}

function optionalInteger(env: NodeJS.ProcessEnv, name: string, maximum: number): number | undefined {
  const value = input(env, name);
  if (value === "") return undefined;
  if (!/^(?:0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > maximum) {
    throw new ActionProblem("INVALID_INPUT");
  }
  return Number(value);
}

export interface Inputs {
  endpoint: URL;
  token: string;
  reportPath: string;
  framework: Framework;
  testOutcome: TestStepOutcome;
  pathPrefix?: string;
  runtime: string;
  environment: string;
  variant: string;
  matrix: Matrix;
  matrixJobIndex: number | null;
  shard: string;
  workflowCall: string;
  execution: string;
  uploadKey: string;
  executedAt?: string;
  durationMs?: number;
}

export function readInputs(env: NodeJS.ProcessEnv): Inputs {
  booleanInput(env, "fail-on-error");
  const testOutcome = input(env, "test-outcome");
  if (testOutcome === "skipped") throw new ActionProblem("TEST_NOT_RUN", true);
  if (!testStepOutcomeSchema.safeParse(testOutcome).success) throw new ActionProblem("INVALID_TEST_OUTCOME");
  const framework = input(env, "framework") || "jest";
  if (!frameworkSchema.safeParse(framework).success) throw new ActionProblem("INVALID_FRAMEWORK");
  const token = input(env, "token");
  if (!/^hsc_[A-Za-z0-9_-]{43}$/.test(token)) throw new ActionProblem("INVALID_TOKEN");
  const endpoint = resolveEndpoint(input(env, "api-url") || (env.HEISENSCOPE_API_URL ?? "").trim(), booleanInput(env, "allow-local-http"));
  const pathPrefix = optionalText(env, "path-prefix", LIMITS.identityChars);
  if (pathPrefix && !pathPrefixSchema.safeParse(pathPrefix).success) throw new ActionProblem("INVALID_PATH_PREFIX");
  const durationMs = optionalInteger(env, "duration-ms", LIMITS.durationMs);
  const executedAt = optionalText(env, "executed-at");
  return {
    endpoint, token, reportPath: optionalText(env, "report-path", LIMITS.identityChars) || "junit.xml",
    framework: frameworkSchema.parse(framework), testOutcome: testStepOutcomeSchema.parse(testOutcome),
    ...(pathPrefix && { pathPrefix }),
    runtime: optionalText(env, "runtime"), environment: optionalText(env, "environment"), variant: optionalText(env, "variant"),
    matrix: parseMatrix(input(env, "matrix")), matrixJobIndex: optionalInteger(env, "matrix-job-index", Number.MAX_SAFE_INTEGER) ?? null,
    shard: optionalText(env, "shard-id"), workflowCall: optionalText(env, "workflow-call-id"),
    execution: optionalText(env, "execution-id"), uploadKey: optionalText(env, "upload-key", 200),
    ...(executedAt && { executedAt }), ...(durationMs !== undefined && { durationMs }),
  };
}

