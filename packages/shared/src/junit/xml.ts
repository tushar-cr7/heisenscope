import { SaxError, SaxParser } from "@federicocarboni/saxe";
import type { Attributes } from "@federicocarboni/saxe";
import { LIMITS, ReportError } from "../ingest/contract.js";

interface Counts { tests: number; failures: number; errors: number; skipped: number }

export interface RawCase {
  file: string | undefined;
  suiteFile: string | undefined;
  suiteName: string | undefined;
  classname: string | undefined;
  name: string;
  durationMs: number;
  failed: boolean;
  errored: boolean;
  skipped: boolean;
  failureText: string;
  clipped: boolean;
  capturedBytes: number;
}

type Frame =
  | { kind: "summary"; tag: "testsuite" | "testsuites"; name?: string | undefined; file?: string | undefined;
      expected: Partial<Counts>; counts: Counts }
  | { kind: "case"; value: RawCase }
  | { kind: "failure" | "skipped" | "ignored" };

function duration(attrs: Attributes): number {
  const value = attrs.get("time");
  if (value === undefined) return 0;
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value) || value.length > 40) {
    throw new ReportError("INVALID_REPORT");
  }
  const ms = Number(value) * 1000;
  if (!Number.isFinite(ms) || ms > LIMITS.durationMs) throw new ReportError("INVALID_REPORT");
  return Math.round(ms);
}

const summaryFields = ["tests", "failures", "errors", "skipped"] as const;
function expectedCounts(attrs: Attributes): Partial<Counts> {
  const result: Partial<Counts> = {};
  for (const field of summaryFields) {
    const value = attrs.get(field);
    if (value === undefined) continue;
    if (!/^\d{1,12}$/.test(value)) throw new ReportError("INVALID_REPORT");
    result[field] = Number(value);
  }
  return result;
}

function appendFailure(test: RawCase, text: string) {
  if (test.clipped) return;
  const available = LIMITS.rawFailureBytes - test.capturedBytes;
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= available) {
    test.failureText += text;
    test.capturedBytes += bytes;
    return;
  }
  // Cut only at character boundaries and discard the remainder of this case.
  for (const char of text) {
    const size = Buffer.byteLength(char, "utf8");
    if (test.capturedBytes + size > LIMITS.rawFailureBytes) break;
    test.failureText += char;
    test.capturedBytes += size;
  }
  test.clipped = true;
}

export function readJUnit(xml: string): { cases: RawCase[]; countMismatches: number } {
  if (Buffer.byteLength(xml, "utf8") > LIMITS.bodyBytes) throw new ReportError("REPORT_LIMIT_EXCEEDED");
  if (xml.startsWith("\uFEFF")) xml = xml.slice(1);
  if (!xml.trim()) throw new ReportError("MALFORMED_XML");
  const frames: Frame[] = [];
  const cases: RawCase[] = [];
  let countMismatches = 0;
  let elements = 0;
  let seenRoot = false;

  function nearestSummary() {
    for (let i = frames.length - 1; i >= 0; i--) {
      const frame = frames[i];
      if (frame?.kind === "summary") return frame;
    }
    return undefined;
  }
  function activeCase() {
    const frame = frames.at(-2);
    if (frame?.kind !== "case") throw new ReportError("INVALID_REPORT");
    return frame.value;
  }

  const parser = new SaxParser({
    startTag(tag, attrs) {
      if (++elements > LIMITS.xmlElements || frames.length >= LIMITS.xmlDepth) {
        throw new ReportError("REPORT_LIMIT_EXCEEDED");
      }
      const parent = frames.at(-1);
      if (parent?.kind === "ignored") {
        frames.push({ kind: "ignored" });
        return;
      }
      if (tag.includes(":") || attrs.get("xmlns")) throw new ReportError("INVALID_REPORT");
      if (!parent) {
        if (seenRoot) throw new ReportError("MALFORMED_XML");
        seenRoot = true;
        if (tag !== "testsuite" && tag !== "testsuites") throw new ReportError("INVALID_REPORT");
      }
      if ((tag === "testsuite" || tag === "testsuites") && (!parent || parent.kind === "summary")) {
        duration(attrs);
        frames.push({
          kind: "summary", tag, name: attrs.get("name"), file: attrs.get("file"),
          expected: expectedCounts(attrs), counts: { tests: 0, failures: 0, errors: 0, skipped: 0 },
        });
      } else if (tag === "testcase" && parent?.kind === "summary" && parent.tag === "testsuite") {
        if (cases.length >= LIMITS.testCases) throw new ReportError("REPORT_LIMIT_EXCEEDED");
        if (Array.from(attrs.keys()).some((key) => !["name", "classname", "file", "time", "assertions", "line", "column"].includes(key))) {
          throw new ReportError("INVALID_REPORT");
        }
        const name = attrs.get("name");
        if (name === undefined) throw new ReportError("INVALID_REPORT");
        const value: RawCase = {
          file: attrs.get("file"), suiteFile: parent.file, suiteName: parent.name,
          classname: attrs.get("classname"), name, durationMs: duration(attrs),
          failed: false, errored: false, skipped: false, failureText: "", clipped: false, capturedBytes: 0,
        };
        cases.push(value);
        frames.push({ kind: "case", value });
      } else if ((tag === "failure" || tag === "error" || tag === "skipped") && parent?.kind === "case") {
        if (tag === "skipped") {
          parent.value.skipped = true;
          frames.push({ kind: "skipped" });
        } else {
          if (tag === "failure") parent.value.failed = true;
          else parent.value.errored = true;
          if (parent.value.failureText) appendFailure(parent.value, "\n");
          const message = attrs.get("message");
          if (message) appendFailure(parent.value, message + "\n");
          frames.push({ kind: "failure" });
        }
      } else if (["system-out", "system-err", "properties"].includes(tag) &&
        (parent?.kind === "summary" || parent?.kind === "case")) {
        frames.push({ kind: "ignored" });
      } else {
        throw new ReportError("INVALID_REPORT");
      }
    },
    endTag() {
      const frame = frames.pop();
      if (frame?.kind === "case") {
        const summary = nearestSummary();
        if (!summary) throw new ReportError("INVALID_REPORT");
        summary.counts.tests++;
        if (frame.value.failed) summary.counts.failures++;
        if (frame.value.errored) summary.counts.errors++;
        if (frame.value.skipped) summary.counts.skipped++;
      } else if (frame?.kind === "summary") {
        if (summaryFields.some((field) => frame.expected[field] !== undefined &&
          frame.expected[field] !== frame.counts[field])) countMismatches++;
        const parent = nearestSummary();
        if (parent) for (const field of summaryFields) parent.counts[field] += frame.counts[field];
      }
    },
    text(text) {
      const frame = frames.at(-1);
      if (frame?.kind === "failure") appendFailure(activeCase(), text);
      else if (frame?.kind !== "ignored" && frame?.kind !== "skipped" && text.trim()) {
        throw new ReportError("INVALID_REPORT");
      }
    },
  }, {
    dtd: "prohibit", incrementalText: true,
    maxElementDepth: LIMITS.xmlDepth,
    maxAttributesLength: LIMITS.xmlAttributeChars,
    maxNameLength: 256,
    maxTextLength: LIMITS.bodyBytes,
  });
  try {
    for (let offset = 0; offset < xml.length; offset += 8192) {
      parser.parse(xml.slice(offset, offset + 8192), { stream: true });
    }
    parser.parse();
  } catch (error) {
    if (error instanceof ReportError) throw error;
    // Raw parser errors may contain input attributes or element names.
    throw new ReportError(error instanceof SaxError && error.name === "LimitExceeded"
      ? "REPORT_LIMIT_EXCEEDED" : "MALFORMED_XML");
  }
  if (!seenRoot) throw new ReportError("MALFORMED_XML");
  return { cases, countMismatches };
}
