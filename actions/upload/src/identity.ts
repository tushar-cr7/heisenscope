import { createHash } from "node:crypto";
import { uploadKeySchema } from "@heisenscope/shared/ingest";
import { ActionProblem } from "./problem.js";

type Json = null | boolean | string | number | Json[] | { [key: string]: Json };
export type Matrix = { [key: string]: Json };

function canonical(value: unknown, depth = 0): Json {
  if (depth > 12) throw new ActionProblem("INVALID_MATRIX");
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map((item) => canonical(item, depth + 1));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, entry]) => [key, canonical(entry, depth + 1)]));
  }
  throw new ActionProblem("INVALID_MATRIX");
}

export function parseMatrix(input: string): Matrix {
  if (!input) return {};
  if (Buffer.byteLength(input, "utf8") > 16_384) throw new ActionProblem("INVALID_MATRIX");
  try {
    const value: unknown = JSON.parse(input);
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw new ActionProblem("INVALID_MATRIX");
    return canonical(value) as Matrix;
  } catch {
    throw new ActionProblem("INVALID_MATRIX");
  }
}

const coordinateKeys = new Set([
  "runid", "runattempt", "runnumber", "githubrunid", "githubrunattempt", "githubrunnumber", "attempt",
  "execution", "executionid", "executionindex", "executioncount",
  "repetition", "repetitionindex", "repeat", "repeatindex", "iteration", "iterationindex", "jobindex", "matrixindex", "matrixjobindex",
  "shard", "shardid", "shardindex", "shardcount", "shardtotal", "workflowcallid",
  "timestamp", "executedat", "startedat", "finishedat", "completedat", "createdat", "durationms", "time", "date",
]);

function comparableMatrix(value: Json): Json {
  if (Array.isArray(value)) return value.map(comparableMatrix);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => {
    const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
    return !coordinateKeys.has(normalized) && !normalized.includes("seed") && !normalized.includes("timestamp");
  }).map(([key, entry]) => [key, comparableMatrix(entry)]));
}

function digest(value: Json): string {
  return createHash("sha256").update(JSON.stringify(canonical(value)), "utf8").digest("hex");
}

export interface UploadCoordinates {
  workflowRef: string;
  job: string;
  action: string;
  matrix: Matrix;
  matrixJobIndex: number | null;
  shard: string;
  workflowCall: string;
  execution: string;
  reportPath: string;
  override?: string;
}

export function buildUploadKey(coordinates: UploadCoordinates): string {
  if (coordinates.override !== undefined && coordinates.override !== "") {
    if (!uploadKeySchema.safeParse(coordinates.override).success) throw new ActionProblem("INVALID_UPLOAD_KEY");
    return coordinates.override;
  }
  const { workflowRef, job, action, matrix, matrixJobIndex, shard, workflowCall, execution, reportPath } = coordinates;
  // The outer API identity supplies repository ID, run ID and run attempt.
  return "action-v1/" + digest([workflowRef, job, action, matrix, matrixJobIndex, shard, workflowCall, execution, reportPath]);
}

export interface ComparableEnvironment {
  runnerOs: string;
  runnerArch: string;
  osRelease: string;
  runtime: string;
  runtimePlatform: string;
  runtimeArch: string;
  framework: string;
  environment: string;
  variant: string;
  matrix: Matrix;
}

export function buildVariant(environment: ComparableEnvironment): string {
  const { matrix, ...stable } = environment;
  return "env-v1/" + digest({ ...stable, matrix: comparableMatrix(matrix) });
}
