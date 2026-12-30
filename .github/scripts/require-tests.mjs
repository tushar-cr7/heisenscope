// Decides from Vitest's JSON reports whether tests really ran. Vitest itself is satisfied when they are skipped.
//
//   node require-tests.mjs [--distinct=<n>] [--skipped=<file>:<n>]... <report.json>[=<passed>]...
//
// Every test of every report must have passed, apart from exactly the skips that are named. "=<passed>" is how
// many must have passed in that report, "--distinct" how many different ones over all reports.
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import process from "node:process";

const { stdout } = process;

const problems = [], distinct = new Set(), allowed = new Map(), reports = [];
let required;
for (const argument of process.argv.slice(2)) {
  const [, option, value] = /^--(distinct|skipped)=(.+)$/.exec(argument) ?? [];
  if (option === "distinct" && /^\d+$/.test(value)) required = Number(value);
  else if (option === "skipped" && /^.+:\d+$/.test(value)) allowed.set(value.replace(/:\d+$/, ""), Number(/\d+$/.exec(value)[0]));
  else if (argument.startsWith("--")) problems.push(`unknown option ${argument}`);
  else reports.push(argument);
}
if (reports.length === 0) problems.push("no report given");

const skipped = new Map();
for (const argument of reports) {
  const [, path, expected] = /^(.+?)(?:=(\d+))?$/.exec(argument);
  let files;
  try {
    const report = JSON.parse(readFileSync(path, "utf8"));
    if (!Array.isArray(report.testResults) || report.testResults.length === 0) throw new Error("contains no tests");
    if (report.success !== true) problems.push(`${path}: Vitest did not report success`);
    files = report.testResults;
  } catch (error) {
    problems.push(`${path}: ${error.message}`);
    continue;
  }
  let passed = 0;
  for (const { name, assertionResults } of files) {
    const file = basename(name.replaceAll("\\", "/"));
    if (assertionResults.length === 0) problems.push(`${path}: ${file} ran no test`);
    for (const { fullName, status } of assertionResults) {
      if (status === "passed") {
        passed++;
        distinct.add(JSON.stringify([name, fullName]));
      } else if (status === "skipped" && allowed.has(file)) skipped.set(file, (skipped.get(file) ?? 0) + 1);
      else problems.push(`${path}: ${status}: ${file}: ${fullName}`);
    }
  }
  if (passed === 0) problems.push(`${path}: no test passed`);
  if (expected !== undefined && passed !== Number(expected)) problems.push(`${path}: ${passed} passed, ${expected} required`);
  stdout.write(`${path}: ${passed} passed\n`);
}
for (const [file, count] of allowed) {
  if ((skipped.get(file) ?? 0) !== count) problems.push(`${file}: ${skipped.get(file) ?? 0} skipped, exactly ${count} expected`);
}
if (required !== undefined && distinct.size !== required) problems.push(`${distinct.size} distinct tests passed, ${required} required`);

for (const problem of problems) stdout.write(`::error title=Release gate::${problem.replace(/[\r\n]+/g, " ")}\n`);
stdout.write(problems.length === 0 ? `Release gate open: ${distinct.size} distinct tests passed\n` : "Release gate closed\n");
process.exitCode = problems.length === 0 ? 0 : 1;
