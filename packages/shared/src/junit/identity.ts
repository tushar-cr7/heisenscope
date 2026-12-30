import { createHash } from "node:crypto";
import { githubIdSchema, LIMITS, ReportError } from "../ingest/contract.js";
import { resolveRepositoryPath } from "../ingest/path.js";

export function normalizeTestPath(file: string, prefix = ""): string {
  // Resolve the prefix separately so a test path cannot repair an invalid prefix.
  const normalizedPrefix = resolveRepositoryPath(prefix, "", true);
  const normalized = normalizedPrefix === undefined ? undefined : resolveRepositoryPath(file, normalizedPrefix);
  if (normalized === undefined) throw new ReportError("INVALID_TEST_PATH", [{
    path: "report.xml", message: "Use repository-relative paths and a repository-relative pathPrefix.",
  }]);
  return normalized;
}

export function normalizeIdentityText(value: string, allowEmpty = false): string {
  const normalized = value.normalize("NFC").trim();
  if ((!allowEmpty && !normalized) || value.length > LIMITS.identityChars ||
    normalized.length > LIMITS.identityChars || /[\p{Cc}\p{Cs}]/u.test(value)) {
    throw new ReportError("INVALID_REPORT");
  }
  return normalized;
}

export function testKey(githubRepoId: string, file: string, suite: string, name: string): Uint8Array<ArrayBuffer> {
  if (!githubIdSchema.safeParse(githubRepoId).success) throw new ReportError("INVALID_REPORT");
  const fields = ["v1", githubRepoId, normalizeTestPath(file), normalizeIdentityText(suite, true), normalizeIdentityText(name)];
  return new Uint8Array(createHash("sha256").update(JSON.stringify(fields), "utf8").digest().subarray(0, 16));
}
