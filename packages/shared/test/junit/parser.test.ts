import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseReport, ReportError } from "../../src/junit/index.js";
import { testKey, normalizeTestPath } from "../../src/junit/identity.js";
import { LIMITS } from "../../src/ingest/contract.js";

const fixture = (name: string) => readFileSync(new URL("fixtures/" + name, import.meta.url), "utf8");
const parse = (xml: string, options: Partial<Parameters<typeof parseReport>[0]> = {}) =>
  parseReport({ githubRepoId: "123", framework: "jest", xml, testOutcome: "success", ...options });
const key = (file: string, suite = "A > B", name = "works", repo = "123") =>
  Buffer.from(testKey(repo, file, suite, name)).toString("hex");
const tc = (attrs = 'file="tests/a.test.js" classname="A" name="works"', content = "") =>
  '<testcase ' + attrs + '>' + content + '</testcase>';
const report = (content: string) => '<testsuite name="tests/a.test.js">' + content + '</testsuite>';
function rejects(xml: string, code: string, options: Partial<Parameters<typeof parseReport>[0]> = {}) {
  try { parse(xml, options); } catch (error) {
    expect(error).toBeInstanceOf(ReportError);
    expect(error).toMatchObject({ code });
    return;
  }
  throw new Error("Report unexpectedly accepted");
}

describe("stable identity", () => {
  it("uses the versioned canonical hash and preserves field boundaries", () => {
    expect(key("tests/a.test.js")).toBe("62d8aebd7f580fde8cbb1c6144f24d2b");
    for (const file of ["tests\\a.test.js", "./tests/a.test.js", "tests/x/../a.test.js"]) {
      expect(key(file)).toBe(key("tests/a.test.js"));
    }
    expect(key("tests/a.test.js", "A", "BC")).not.toBe(key("tests/a.test.js", "AB", "C"));
    expect(key("tests/b.test.js")).not.toBe(key("tests/a.test.js"));
    expect(key("tests/a.test.js", "C")).not.toBe(key("tests/a.test.js"));
    expect(key("tests/a.test.js", "A > B", "other")).not.toBe(key("tests/a.test.js"));
    expect(key("tests/a.test.js", "A > B", "works", "124")).not.toBe(key("tests/a.test.js"));
    expect(key("tests/a.test.js", "café")).toBe(key("tests/a.test.js", "cafe\u0301"));
    expect(key("Tests/a.test.js")).not.toBe(key("tests/a.test.js"));
    expect(key("tests/a.test.js", "A", "x".repeat(513) + "a")).not.toBe(key("tests/a.test.js", "A", "x".repeat(513) + "b"));
    expect(normalizeTestPath("../b/x.test.ts", "packages/a")).toBe("packages/b/x.test.ts");
    expect(parse(report(tc()), { pathPrefix: "packages/a" }).results[0]?.testKey)
      .not.toEqual(parse(report(tc()), { pathPrefix: "packages/b" }).results[0]?.testKey);
  });

  it.each(["/a.js", "C:\\a.js", "\\\\server\\a.js", "../../a.js", "C:a.js", "file:///a.js"])("rejects unsafe file paths", (path) => {
    rejects(report(tc('file="' + path + '" classname="A" name="works"')), "INVALID_TEST_PATH");
  });
  it("matches equivalent Jest and Vitest outcomes and normalizes Unicode and escaped names", () => {
    const jest = parse(report(tc('file="tests\\a.test.js" classname="A > B" name="cafe\u0301 &amp; tea"')));
    const vitest = parse(report(tc('classname="tests/a.test.js" name="A &gt; B &gt; café &amp; tea"')), { framework: "vitest" });
    expect(jest.results[0]?.testKey).toEqual(vitest.results[0]?.testKey);
    expect(vitest.results[0]?.name).toBe("café & tea");
  });
});

describe("JUnit normalization", () => {
  it("maps four cases, handles nested suites and rounds durations", () => {
    const xml = '<testsuites tests="5"><testsuite name="outer"><testsuite tests="4">' +
      tc('file="a.js" classname="" name="a" time="0.0006"') +
      tc('file="a.js" classname="A" name="b"', '<failure message="oops"/>') +
      tc('file="a.js" classname="A" name="c"', '<error>broken</error><skipped/>') +
      tc('file="a.js" classname="A" name="d"', '<skipped/>') +
      '</testsuite></testsuite></testsuites>';
    const result = parse(xml);
    expect(result.totals).toEqual({ tests: 4, passed: 1, failed: 2, skipped: 1 });
    expect(result.results[0]?.durationMs).toBe(1);
    expect(result.results[1]?.failureMessage).toBe("oops");
    expect(result.warnings).toContainEqual({ code: "COUNT_MISMATCH", count: 1 });
  });

  it("requires reliable file identity with guidance", () => {
    expect(() => parse(report(tc('classname="A" name="works"')))).toThrow(/file/i);
    try {
      parse(report(tc('classname="A" name="works"')));
    } catch (error) {
      expect(error).toMatchObject({ details: [{ path: "report.xml", message: expect.stringContaining("addFileAttribute") }] });
    }
    rejects(report(tc('classname="A" name="works"')), "MISSING_TEST_FILE");
    rejects('<testsuite name="A">' + tc('classname="A" name="works"') + '</testsuite>', "MISSING_TEST_FILE", { framework: "vitest" });
    rejects('<testsuite name="a.js">' + tc('file="b.js" name="works"') + '</testsuite>', "INVALID_TEST_PATH", { framework: "vitest" });
    rejects('<testsuite file="a.js">' + tc('file="b.js" classname="A" name="works"') + '</testsuite>', "INVALID_TEST_PATH");
    expect(parse(report(tc('file="a.js" classname="works" name="works"'))).warnings)
      .toContainEqual({ code: "SUITE_NOT_SEPARATED", count: 1 });
  });

  it.each([false, true])("rejects conflicting pass/fail duplicates independent of order (%s)", (reversed) => {
    const a = tc('file="a.js" classname="A" name="x" time="0.1"');
    const b = tc('file="a.js" classname="A" name="x" time="0.2"', '<failure>bad</failure>');
    rejects(report(reversed ? b + a : a + b), "DUPLICATE_TEST_IDENTITY");
  });

  it("rejects pass/skip and same-outcome duplicate identities", () => {
    const pass = tc();
    const skip = tc(undefined, "<skipped/>");
    for (const xml of [pass + skip, skip + pass, pass + pass]) {
      rejects(report(xml), "DUPLICATE_TEST_IDENTITY");
    }
  });

  it("rejects duplicates even if a failing case resembles a Vitest hook", () => {
    rejects(report(tc('name="A"') + tc('name="A"', "<failure>bad</failure>") + tc('name="A > child"')),
      "DUPLICATE_TEST_IDENTITY", { framework: "vitest" });
  });

  it("handles incomplete report evidence", () => {
    const result = parse(report(tc()), { testOutcome: "failure" });
    expect(result.evidence).toBe("partial");
    expect(result.warnings).toContainEqual({ code: "UNEXPLAINED_FAILURE", count: 1 });
    expect(parse(report(tc()), { testOutcome: "cancelled" }).evidence).toBe("partial");
    rejects("<testsuite/>", "EMPTY_REPORT");
    const crashed = tc('file="a.js" classname="Test suite failed to run" name="a.js"', '<error>crash</error>');
    expect(parse(report(crashed + crashed))).toMatchObject({ evidence: "partial", results: [], suiteErrors: [{ scope: "file", file: "a.js", message: "crash" }] });
  });

  it("keeps missing, contradictory and infrastructure-error step outcomes partial", () => {
    const missing = parseReport({ githubRepoId: "123", framework: "jest", xml: report(tc()) });
    expect(missing.evidence).toBe("partial");
    expect(missing.warnings).toContainEqual({ code: "MISSING_TEST_OUTCOME", count: 1 });
    const failed = parse(report(tc(undefined, "<failure>bad</failure>")), { testOutcome: "success" });
    expect(failed.evidence).toBe("partial");
    expect(failed.totals.failed).toBe(1);
    expect(failed.warnings).toContainEqual({ code: "CONTRADICTORY_OUTCOME", count: 1 });
    expect(parse(report(tc()), { testOutcome: "infrastructure_error" }).evidence).toBe("partial");
  });

  it.each(["-1", "Infinity", "NaN", "abc", "999999999"])("rejects invalid duration %s", (time) => {
    rejects(report(tc('file="a.js" classname="A" name="a" time="' + time + '"')), "INVALID_REPORT");
  });
  it.each(["<flakyFailure/>", "<rerunFailure/>", "<unknown/>"])("rejects unknown test outcome %s", (marker) => {
    rejects(report(tc(undefined, marker)), "INVALID_REPORT");
  });
  it("rejects status attributes and preserves known marker precedence", () => {
    rejects(report(tc('file="a.js" classname="A" name="a" status="unknown"')), "INVALID_REPORT");
    expect(parse(report(tc(undefined, "<skipped/><failure>failed</failure>"))).results[0]?.outcome).toBe("failed");
  });

  it("keeps an ordinary Vitest failure as a test even if it is alone in its file", () => {
    const r = parse(report(tc('name="only test"', "<failure>broken</failure>")), { framework: "vitest", testOutcome: "failure" });
    expect(r.results).toHaveLength(1);
    expect(r.suiteErrors).toEqual([]);
    expect(r.evidence).toBe("complete");
  });

  it("rejects missing, empty and excessively long identity fields", () => {
    rejects(report(tc('file="a.js" classname="A"')), "INVALID_REPORT");
    rejects(report(tc('file="a.js" name="works"')), "INVALID_REPORT");
    rejects(report(tc('file="a.js" classname="A" name=" "')), "INVALID_REPORT");
    rejects(report(tc('file="a.js" classname="A" name="' + "x".repeat(LIMITS.identityChars + 1) + '"')), "INVALID_REPORT");
    rejects(report(tc('name="A &gt; "')), "INVALID_REPORT", { framework: "vitest" });
  });
  it("does not repeat input paths or parser errors in validation failures", () => {
    const secret = "synthetic-do-not-repeat";
    for (const xml of [
      report(tc('file="/home/' + secret + '/a.js" classname="A" name="x"')),
      "<testsuite>&" + secret + ";</testsuite>",
    ]) {
      try {
        parse(xml);
        throw new Error("Report unexpectedly accepted");
      } catch (error) {
        expect(error).toBeInstanceOf(ReportError);
        expect(JSON.stringify(error)).not.toContain(secret);
        expect(String(error)).not.toContain(secret);
      }
    }
  });
});

describe("hostile and bounded XML", () => {
  it.each([
    "<!DOCTYPE testsuite><testsuite/>",
    '<!DOCTYPE testsuite SYSTEM "file:///etc/passwd"><testsuite/>',
    '<!DOCTYPE testsuite [<!ENTITY a "123"><!ENTITY b "&a;&a;">]><testsuite>&b;</testsuite>',
    "<testsuite>&unknown;</testsuite>", "<testsuite/><testsuite/>", "<testsuite>",
    "<testsuite>\u0000</testsuite>", "", '<testsuite name="a" name="b"/>',
  ])("rejects malformed or malicious XML", (xml) => rejects(xml, "MALFORMED_XML"));

  it("bounds bytes, depth, raw case and element counts", () => {
    rejects("é".repeat(LIMITS.bodyBytes / 2 + 1), "REPORT_LIMIT_EXCEEDED");
    rejects("<testsuite>".repeat(17) + "</testsuite>".repeat(17), "REPORT_LIMIT_EXCEEDED");
    expect(parse("<testsuite>".repeat(15) + tc() + "</testsuite>".repeat(15)).totals.tests).toBe(1);
    rejects(report(tc(undefined, '<failure message="' + "x".repeat(LIMITS.xmlAttributeChars + 1) + '"/>')), "REPORT_LIMIT_EXCEEDED");
    const cases = Array.from({ length: LIMITS.testCases }, (_, i) => tc('file="a.js" classname="A" name="n' + i + '"')).join("");
    expect(parse(report(cases)).results).toHaveLength(LIMITS.testCases);
    rejects(report(cases + tc()), "REPORT_LIMIT_EXCEEDED");
    rejects(report("<properties>" + "<property/>".repeat(LIMITS.xmlElements) + "</properties>"), "REPORT_LIMIT_EXCEEDED");
  });

  it("ignores console, hostname and properties and treats prototype names ordinarily", () => {
    const r = parse('<testsuite hostname="never-store">' + tc('file="a.js" classname="__proto__" name="constructor"',
      '<system-out>never-store</system-out><system-err>never-store</system-err><properties><property name="never-store"/></properties>') + '</testsuite>');
    expect(r.results[0]).toMatchObject({ suite: "__proto__", name: "constructor", outcome: "passed" });
    expect(JSON.stringify(r)).not.toContain("never-store");
  });
  it("handles a UTF-8 BOM and Unicode characters crossing a parser chunk", () => {
    const prefix = '<testsuite><system-out>';
    const xml = prefix + "x".repeat(8191 - prefix.length) + "💫</system-out>" + tc() + "</testsuite>";
    expect(parse("\uFEFF" + xml).totals.passed).toBe(1);
  });
});

describe("reporter and reference fixtures", () => {
  it("still has the reference reports that were accepted, byte for byte", () => {
    const folder = new URL("fixtures/zoo/", import.meta.url), digest = createHash("sha256");
    for (const file of readdirSync(folder).sort()) digest.update(file + "\0").update(readFileSync(new URL(file, folder)));
    expect(digest.digest("hex")).toBe("f29e346776b72a9ed629a815738f8f6b500a5ef5de03104e2078fe35493e2f04");
  });
  it("replays all sanitized reference reports using XML alone", () => {
    const files = readdirSync(new URL("fixtures/zoo/", import.meta.url)).filter((file) => file.endsWith(".xml")).sort();
    const keys = new Set<string>();
    const totals = { reports: files.length, executions: 0, passed: 0, failed: 0, skipped: 0 };
    for (const file of files) {
      const xml = fixture("zoo/" + file);
      // These reference inputs contain XML only, so replay derives a synthetic
      // step outcome from the reporter summary without using ground-truth labels.
      const failed = /<testsuites[^>]*\bfailures="[1-9][0-9]*"/.test(xml);
      const r = parse(xml, { testOutcome: failed ? "failure" : "success" });
      expect(r.evidence).toBe("complete");
      expect(r.warnings).toEqual([]);
      r.results.forEach((test) => keys.add(Buffer.from(test.testKey).toString("hex")));
      totals.executions += r.totals.tests;
      totals.passed += r.totals.passed;
      totals.failed += r.totals.failed;
      totals.skipped += r.totals.skipped;
    }
    expect({ ...totals, identities: keys.size }).toEqual({ reports: 50, executions: 2000, passed: 1570, failed: 430, skipped: 0, identities: 40 });
  });
  it("rejects real default Jest output and real ambiguous Jest and Vitest reports", () => {
    rejects(fixture("jest-default.xml"), "MISSING_TEST_FILE");
    rejects(fixture("jest-recommended.xml"), "DUPLICATE_TEST_IDENTITY");
    rejects(fixture("vitest.xml"), "DUPLICATE_TEST_IDENTITY", { framework: "vitest" });
  });
  it("handles the remaining golden reporter outcomes when parameterized names are distinct", () => {
    function distinctNames(xml: string) {
      for (const name of ["duplicate", "unlabeled"]) {
        let index = 0;
        xml = xml.replace(new RegExp('(name="[^"]*' + name + ')"', "g"), (_, title: string) => title + " " + (++index) + '"');
      }
      return xml;
    }
    const jest = parse(distinctNames(fixture("jest-recommended.xml")));
    const vitest = parse(distinctNames(fixture("vitest.xml")), { framework: "vitest" });
    expect(jest.evidence).toBe("partial");
    expect(vitest.evidence).toBe("partial");
    expect(jest.totals).toEqual({ tests: 16, passed: 10, failed: 5, skipped: 1 });
    expect(vitest.totals).toEqual({ tests: 16, passed: 9, failed: 3, skipped: 4 });
    expect(jest.suiteErrors.some((error) => error.scope === "file")).toBe(true);
    expect(vitest.suiteErrors.some((error) => error.scope === "file")).toBe(true);
    expect(vitest.suiteErrors.map(({ scope, file, name }) => [scope, file, name])).toEqual([
      ["hook", "after.test.js", "after.test.js"],
      ["hook", "before.test.js", "before.test.js"],
      ["file", "import.test.js", undefined],
      ["hook", "nested.test.js", "B"],
      ["hook", "nested.test.js", "C"],
    ]);
    const normalJest = jest.results.filter((result) => result.file === "normal.test.js");
    const normalVitest = vitest.results.filter((result) => result.file === "normal.test.js");
    const keys = (records: typeof normalJest) => records.map((test) => Buffer.from(test.testKey).toString("hex")).sort();
    expect(keys(normalJest)).toEqual(keys(normalVitest));
    expect(normalJest.find((test) => test.name === "todo")?.outcome).toBe("passed");
    expect(normalVitest.find((test) => test.name === "todo")?.outcome).toBe("skipped");
    expect(normalJest.filter((test) => test.name.startsWith("duplicate")).map((test) => test.outcome)).toEqual(["passed", "failed"]);
    expect(normalVitest.filter((test) => test.name.startsWith("unlabeled")).map((test) => test.outcome)).toEqual(["passed", "passed"]);
  });
});
