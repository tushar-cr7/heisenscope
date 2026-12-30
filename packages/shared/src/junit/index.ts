import { frameworkSchema, githubIdSchema, ReportError, testStepOutcomeSchema } from "../ingest/contract.js";
import type { Framework, ParsedReport, TestStepOutcome } from "../ingest/contract.js";
import { normalizeReport } from "./normalize.js";
import { readJUnit } from "./xml.js";
import { resolveRepositoryPath } from "../ingest/path.js";

export { ReportError } from "../ingest/contract.js";
export type { ParsedReport, ReportErrorCode } from "../ingest/contract.js";
export { normalizeTestPath, testKey } from "./identity.js";

export interface ParseReportInput {
  githubRepoId: string;
  framework: Framework;
  xml: string;
  pathPrefix?: string;
  testOutcome?: TestStepOutcome;
}

export function parseReport(input: ParseReportInput): ParsedReport {
  if (!input || typeof input.xml !== "string" || !githubIdSchema.safeParse(input.githubRepoId).success ||
    !frameworkSchema.safeParse(input.framework).success ||
    !testStepOutcomeSchema.optional().safeParse(input.testOutcome).success) {
    throw new ReportError("INVALID_REPORT");
  }
  const prefix = input.pathPrefix === undefined ? "" : input.pathPrefix;
  if (typeof prefix !== "string" || resolveRepositoryPath(prefix, "", true) === undefined) {
    throw new ReportError("INVALID_TEST_PATH");
  }
  const { cases, countMismatches } = readJUnit(input.xml);
  return normalizeReport(cases, countMismatches, input.githubRepoId, input.framework, prefix, input.testOutcome);
}
