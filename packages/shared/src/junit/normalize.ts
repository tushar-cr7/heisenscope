import type { Framework, ParsedReport, ParsedTest, SuiteError, TestStepOutcome, WarningCode } from "../ingest/contract.js";
import { LIMITS, ReportError } from "../ingest/contract.js";
import { resolveRepositoryPath } from "../ingest/path.js";
import { normalizeIdentityText, normalizeTestPath, testKey } from "./identity.js";
import { sanitizeFailure, truncateUtf8 } from "./redact.js";
import type { RawCase } from "./xml.js";

interface Case {
  raw: RawCase;
  file: string;
  suite: string;
  name: string;
  fullName: string;
  failed: boolean;
}

function missingFile(framework: Framework): never {
  throw new ReportError("MISSING_TEST_FILE", [{
    path: "report.xml",
    message: framework === "jest"
      ? 'Set addFileAttribute to "true" in jest-junit (JEST_JUNIT_ADD_FILE_ATTRIBUTE).'
      : "Use Vitest's JUnit reporter with repository-relative testsuite names or explicit testcase file attributes.",
  }]);
}

function isFileName(value: string | undefined): value is string {
  // Vitest's default testsuite name is a test source path. Arbitrary suite
  // titles cannot serve as source paths when a file attribute is absent.
  return value !== undefined && /\.[cm]?[jt]sx?$/i.test(value);
}

function mapCase(raw: RawCase, framework: Framework, prefix: string): Case {
  const fallback = framework === "vitest" && isFileName(raw.suiteName) ? raw.suiteName : undefined;
  const file = raw.file ?? fallback;
  if (!file?.trim()) missingFile(framework);
  const normalizedFile = normalizeTestPath(file, prefix);
  for (const other of [raw.suiteFile, fallback]) {
    if (other !== undefined && normalizeTestPath(other, prefix) !== normalizedFile) {
      throw new ReportError("INVALID_TEST_PATH", [{
        path: "report.xml", message: "Configure the reporter to emit one consistent repository-relative file path per case.",
      }]);
    }
  }
  const fullName = normalizeIdentityText(raw.name);
  let suite: string;
  let name: string;
  if (framework === "jest") {
    if (raw.classname === undefined) throw new ReportError("INVALID_REPORT");
    suite = normalizeIdentityText(raw.classname, true);
    name = fullName;
  } else {
    const original = raw.name.normalize("NFC");
    const separator = original.lastIndexOf(" > ");
    suite = separator === -1 ? "" : normalizeIdentityText(original.slice(0, separator), true);
    name = separator === -1 ? fullName : normalizeIdentityText(original.slice(separator + 3));
  }
  return { raw, file: normalizedFile, suite, name, fullName, failed: raw.failed || raw.errored };
}

export function normalizeReport(
  cases: RawCase[], countMismatches: number, githubRepoId: string,
  framework: Framework, prefix: string, testOutcome?: TestStepOutcome,
): ParsedReport {
  const mapped = cases.map((test) => mapCase(test, framework, prefix));
  const normalizedPrefix = resolveRepositoryPath(prefix, "", true) ?? "";
  const results: ParsedTest[] = [];
  const seen = new Map<string, SuiteError["scope"] | "test">();
  const suiteErrors = new Map<string, SuiteError>();
  const warnings = new Map<WarningCode, number>();
  const vitestFiles = new Map<string, { count: number; describes: Set<string> }>();
  let remainingText = LIMITS.failureCharsPerRun;

  function warn(code: WarningCode, count = 1) {
    if (count) warnings.set(code, (warnings.get(code) ?? 0) + count);
  }
  function failureText(test: Case): string {
    if (!remainingText) return "";
    const sanitized = sanitizeFailure(test.raw.failureText, test.raw.clipped);
    const text = truncateUtf8(sanitized, Math.min(remainingText, LIMITS.failureChars));
    remainingText -= Buffer.byteLength(text, "utf8");
    return text;
  }

  if (framework === "vitest") {
    for (const test of mapped) {
      const file = vitestFiles.get(test.file) ?? { count: 0, describes: new Set<string>() };
      file.count++;
      if (test.suite) for (const name of test.suite.split(" > ")) file.describes.add(name);
      vitestFiles.set(test.file, file);
    }
  }
  warn("COUNT_MISMATCH", countMismatches);
  if (framework === "jest" && mapped.length && mapped.every((test) => test.suite === test.name)) {
    warn("SUITE_NOT_SEPARATED");
  }

  for (const test of mapped) {
    const file = vitestFiles.get(test.file);
    let scope: SuiteError["scope"] | undefined;
    if (test.failed) {
      if (framework === "jest" && test.suite === "Test suite failed to run" &&
        resolveRepositoryPath(test.fullName, normalizedPrefix) === test.file) scope = "file";
      else if (framework === "jest" && test.name === "Test execution failure: could be caused by test hooks like 'afterAll'.") scope = "hook";
      else if (file) {
        const fileMarker = test.raw.suiteName !== undefined && test.fullName === test.raw.suiteName.normalize("NFC").trim();
        if (fileMarker) scope = file.count === 1 ? "file" : "hook";
        else if (file.describes.has(test.fullName)) scope = "hook";
      }
    }
    const key = testKey(githubRepoId, test.file, test.suite, test.name);
    const hex = Buffer.from(key).toString("hex");
    const previous = seen.get(hex);
    // Jest emits two synthetic file-crash markers; neither is a test execution.
    if (previous !== undefined && !(framework === "jest" && previous === "file" && scope === "file")) {
      throw new ReportError("DUPLICATE_TEST_IDENTITY", [{
        path: "report.xml",
        message: "Give repeated or parameterized tests distinct names. Upload independent executions under distinct upload keys.",
      }]);
    }
    seen.set(hex, scope ?? "test");
    if (scope) {
      const name = scope === "hook" ? test.fullName : undefined;
      const key = JSON.stringify([scope, test.file, name]);
      if (!suiteErrors.has(key)) {
        suiteErrors.set(key, { scope, file: test.file, ...(name === undefined ? {} : { name }), message: failureText(test) });
      }
      continue;
    }

    const outcome = test.failed ? "failed" : test.raw.skipped ? "skipped" : "passed";
    const message = test.failed ? failureText(test) : "";
    results.push({
      testKey: key, file: test.file, suite: test.suite, name: test.name, outcome,
      durationMs: test.raw.durationMs, ...(message ? { failureMessage: message } : {}),
    });
  }

  if (!results.length && !suiteErrors.size) throw new ReportError("EMPTY_REPORT");
  const totals = { tests: results.length, passed: 0, failed: 0, skipped: 0 };
  for (const test of results) totals[test.outcome]++;
  const unexplained = testOutcome === "failure" && totals.failed === 0 && suiteErrors.size === 0;
  const contradictory = testOutcome === "success" && (totals.failed > 0 || suiteErrors.size > 0);
  if (unexplained) warn("UNEXPLAINED_FAILURE");
  if (contradictory) warn("CONTRADICTORY_OUTCOME");
  if (testOutcome === undefined) warn("MISSING_TEST_OUTCOME");
  return {
    identityVersion: 1,
    evidence: suiteErrors.size || countMismatches || unexplained || contradictory ||
      testOutcome === undefined || testOutcome === "cancelled" || testOutcome === "infrastructure_error" ? "partial" : "complete",
    totals, results, suiteErrors: Array.from(suiteErrors.values()),
    warnings: Array.from(warnings, ([code, count]) => ({ code, count })),
  };
}
