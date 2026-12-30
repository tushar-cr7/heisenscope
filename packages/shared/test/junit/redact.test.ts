import { describe, expect, it } from "vitest";
import { parseReport } from "../../src/junit/index.js";
import { sanitizeFailure } from "../../src/junit/redact.js";
import { LIMITS } from "../../src/ingest/contract.js";

const secrets = [
  "ghp_" + "G".repeat(36),
  "github_pat_" + "p".repeat(40),
  "AKIA" + "A".repeat(16),
  "AIza" + "Z".repeat(35),
  "sk-" + "a".repeat(40),
  "gsk_" + "K".repeat(30),
  "hsc_" + "Q".repeat(43),
  "Bearer " + "B".repeat(20),
  "https://example-user:example-pass@domain.invalid/path",
  "mongodb+srv://user:password@cluster.invalid/db",
  "example-person@domain.invalid",
  "-----BEGIN PRIVATE KEY-----\nFAKE KEY CONTENT\n-----END PRIVATE KEY-----",
];
const parse = (cases: string) => parseReport({
  githubRepoId: "123", framework: "jest", xml: "<testsuite>" + cases + "</testsuite>",
});
const failure = (text: string, name = "failed", classname = "A", file = "tests/a.test.js") =>
  '<testcase name="' + name + '" classname="' + classname + '" file="' + file + '"><failure><![CDATA[' + text + ']]></failure></testcase>';

describe("bounded failure evidence", () => {
  it("redacts common cloud, payment, messaging, registry, JWT and password credentials", () => {
    const synthetic = [
      "AWS_SECRET_ACCESS_KEY=syntheticAwsSecret1234567890",
      'AWS_SESSION_TOKEN="synthetic session token with spaces"',
      '"secretAccessKey": "syntheticSdkSecret1234567890"',
      'sessionToken="synthetic-sdk-session"',
      "sk_live_" + "s".repeat(32),
      "rk_test_" + "r".repeat(32),
      "whsec_" + "h".repeat(32),
      "xoxb-" + "a".repeat(32),
      "xoxc-" + "c".repeat(32),
      "xapp-" + "b".repeat(32),
      "https://hooks.slack.com/services/synthetic/secret/path",
      "npm_" + "n".repeat(32),
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzeW50aGV0aWMifQ.syntheticSignature",
      "Basic " + Buffer.from("example:synthetic-basic-password").toString("base64"),
      'password="synthetic password with spaces"',
      'DB_PASSWORD="synthetic-database-password"',
      "PGPASSWORD=synthetic-pg-password",
      '"passwd": "synthetic-json-password"',
      "_authToken=synthetic-npm-token",
    ];
    const clean = sanitizeFailure(synthetic.join("\n") + "\nExpected: false");
    for (const fragment of ["syntheticAwsSecret", "synthetic session token", "syntheticSdkSecret", "synthetic-sdk-session",
      "sk_live_", "rk_test_", "whsec_", "xoxb-", "xoxc-", "xapp-", "hooks.slack.com/services", "npm_", "eyJhbGci", "syntheticSignature",
      "synthetic password with spaces", "synthetic-json-password", "synthetic-npm-token",
      "synthetic-database-password", "synthetic-pg-password",
      Buffer.from("example:synthetic-basic-password").toString("base64")]) {
      expect(clean.includes(fragment)).toBe(false);
    }
    expect(clean).toContain("Expected: false");
    expect(clean).toContain("[redacted]");
  });
  it("redacts credential patterns before storing failures and suite errors", () => {
    const input = secrets.join("\n");
    const r = parse(failure(input) + failure(input, "tests/a.test.js", "Test suite failed to run"));
    const message = r.results[0]?.failureMessage ?? "";
    const suiteMessage = r.suiteErrors[0]?.message ?? "";
    for (const secret of secrets) {
      expect(message).not.toContain(secret);
      expect(suiteMessage).not.toContain(secret);
    }
    for (const fragment of ["FAKE KEY CONTENT", "example-pass", "password", "cluster.invalid", "B".repeat(20)]) {
      expect(message).not.toContain(fragment);
      expect(suiteMessage).not.toContain(fragment);
    }
    expect(message).toContain("[redacted]");
    expect(suiteMessage).toBe(message);
  });

  it("redacts tokens crossing both the output and raw capture boundaries", () => {
    const token = "ghp_" + "G".repeat(36);
    const acrossOutput = "x ".repeat(1019) + token;
    const output = parse(failure(acrossOutput)).results[0]?.failureMessage ?? "";
    expect(output.length).toBeLessThanOrEqual(LIMITS.failureChars);
    expect(output).not.toContain("ghp_");
    expect(output).not.toContain("GGGG");
    const rawBoundary = "x ".repeat((LIMITS.rawFailureBytes - 8) / 2) + token;
    const captured = parse(failure(rawBoundary)).results[0]?.failureMessage ?? "";
    expect(captured).not.toContain("ghp_");
    expect(captured.length).toBeLessThanOrEqual(LIMITS.failureChars);
  });

  it("shortens home paths and removes ANSI while preserving assertion text and relative locations", () => {
    const sample = "\u001b[31mExpected: false\u001b[0m\n[31mReceived: true[0m\n" +
      "at C:\\Users\\example-person\\checkout\\tests\\a.test.js:3:2\n" +
      "at /home/example-person/checkout/tests/a.test.js:3:2\nLocation: tests/a.test.js:3:2";
    const result = sanitizeFailure(sample);
    expect(result).toContain("Expected: false");
    expect(result).toContain("Received: true");
    expect(result).toContain("Location: tests/a.test.js:3:2");
    expect(result).not.toContain("example-person");
    expect(result).not.toContain("[31m");
    expect(result).not.toContain("\u001b");
  });

  it("shares the run text budget across errors and preserves every later outcome", () => {
    const message = "safe detail ".repeat(300);
    const r = parse(Array.from({ length: 132 }, (_, i) => failure(message, "test " + i)).join(""));
    expect(r.totals.failed).toBe(132);
    const size = r.results.reduce((total, test) => total + (test.failureMessage?.length ?? 0), 0);
    expect(size).toBe(LIMITS.failureCharsPerRun);
    expect(r.results.at(-1)).toMatchObject({ outcome: "failed" });
    expect(r.results.at(-1)?.failureMessage).toBeUndefined();
  });

  it("handles a nearly 5 MB adversarial message within the processing limits", () => {
    const r = parse(failure("a".repeat(LIMITS.bodyBytes - 200)));
    expect(r.totals.failed).toBe(1);
    expect((r.results[0]?.failureMessage ?? "").length).toBeLessThanOrEqual(LIMITS.failureChars);
  }, 5000);

  it("bounds UTF-8 evidence without splitting Unicode characters", () => {
    const message = parse(failure("💫".repeat(2000))).results[0]?.failureMessage ?? "";
    expect(Buffer.byteLength(message, "utf8")).toBe(2048);
    expect(message).toBe("💫".repeat(512));
  });
});
