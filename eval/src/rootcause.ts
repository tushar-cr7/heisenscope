// Root-cause classification by the deterministic rules. Rules of the study: ../rootcause/protocol.md
//   node eval/src/rootcause.ts zoo <clean zoo clone>   run the new seeds and store the inputs of cohort B
//   node eval/src/rootcause.ts score [--check]         classify, then join the labels
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { classifyByRules, observe, redactExcerpt, type Execution, type Hypothesis, type Observation } from "@heisenscope/shared/diagnosis";
import { parseReport } from "@heisenscope/shared/junit";
import { ZOO } from "./config.ts";
import { at, hashFile, readJson, readLines, sha256, writeJson, writeLines } from "./files.ts";
import { stream } from "./random.ts";

const SEED = 4_000_020, COHORTS = 10, RUNS = 20;
export const CLASSES = ["async_timing", "network", "environment", "date_time", "state_or_order", "randomness"] as const;
export type Class = typeof CLASSES[number];
export const joined = (cause: Hypothesis["cause"]): Class | "unknown" => cause === "shared_state" || cause === "test_order" ? "state_or_order" : cause;

interface ZooCase { cohort: number; id: string; observations: Observation[] }
const zooInputs = at("data", "rootcause", "zoo-observations.ndjson.gz");
const [command, argument] = import.meta.main ? process.argv.slice(2) : [];

async function collect(zoo: string) {
  if (hashFile(path.join(zoo, "labels.json")) !== ZOO.labelsSha256) throw new Error("Unexpected zoo");
  const reports = path.join(zoo, "reports", "ordinary");
  const experiments = () => new Map((existsSync(reports) ? readdirSync(reports) : []).map(name =>
    [readJson<{ baseSeed: number }>(path.join(reports, name, "experiment.json")).baseSeed, path.join(reports, name)] as const));
  const done = experiments(), queue = Array.from({ length: COHORTS }, (_, i) => SEED + i * RUNS).filter(seed => !done.has(seed));
  await Promise.all(Array.from({ length: 5 }, async () => {
    for (let seed = queue.shift(); seed !== undefined; seed = queue.shift()) {
      const child = spawn(process.execPath, ["scripts/run.mjs", "--mode", "ordinary", "--count", String(RUNS), "--seed", String(seed)], { cwd: zoo, stdio: "ignore", windowsHide: true });
      await new Promise(resolve => child.on("close", resolve));
    }
  }));
  const directories = experiments(), cases: ZooCase[] = [];
  for (let cohort = 0; cohort < COHORTS; cohort++) {
    const root = directories.get(SEED + cohort * RUNS)!, histories = new Map<string, Execution[]>();
    const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter(name => name.endsWith("junit.xml")).sort();
    if (files.length !== RUNS) throw new Error(`Cohort ${cohort} has ${files.length} reports`);
    for (const file of files) {
      const { results } = parseReport({ githubRepoId: "1", framework: "jest", xml: readFileSync(path.join(root, file), "utf8") });
      const failed = results.filter(result => result.outcome === "failed").length;
      for (const result of results) {
        if (result.outcome === "skipped") continue;
        const id = [result.file, result.suite, result.name].join("::"), own = result.outcome === "failed";
        histories.set(id, [{ environment: "one", failed: own, durationMs: result.durationMs, othersFailed: failed > (own ? 1 : 0),
          ...(result.failureMessage && { message: result.failureMessage }) }, ...histories.get(id) ?? []]);
      }
    }
    for (const [id, executions] of [...histories].sort(([a], [b]) => a < b ? -1 : 1)) {
      if (executions.some(item => item.failed) && executions.some(item => !item.failed)) cases.push({ cohort, id, observations: observe(executions) });
    }
  }
  writeLines(zooInputs, cases);
  process.stdout.write(`${cases.length} histories with both outcomes\n`);
}

/** Exact interval. The one in stats.ts stops at the size of the model's factorial table. */
export function clopperPearson(hits: number, n: number): [number, number] {
  const logs = [0];
  for (let i = 1; i <= n; i++) logs.push(logs[i - 1]! + Math.log(i));
  const atMost = (k: number, p: number) => {
    let sum = 0;
    for (let i = 0; i <= k; i++) sum += Math.exp(logs[n]! - logs[i]! - logs[n - i]! + i * Math.log(p) + (n - i) * Math.log1p(-p));
    return sum;
  };
  const solve = (above: (p: number) => boolean) => {
    let low = 0, high = 1;
    for (let i = 0; i < 60; i++) { const middle = (low + high) / 2; if (above(middle)) high = middle; else low = middle; }
    return (low + high) / 2;
  };
  return [hits === 0 ? 0 : solve(p => 1 - atMost(hits - 1, p) > 0.025), hits === n ? 1 : solve(p => atMost(hits, p) < 0.025)];
}

export interface Pair { truth: Class; said: Class | "unknown" }
export const share = (hits: number, n: number) => ({ hits, n, estimate: n ? hits / n : null, interval: n ? clopperPearson(hits, n) : null });
function macroF1(pairs: readonly Pair[], classes: readonly Class[]) {
  let sum = 0;
  for (const name of classes) {
    let tp = 0, said = 0, truth = 0;
    for (const pair of pairs) { if (pair.said === name) said++; if (pair.truth === name) { truth++; if (pair.said === name) tp++; } }
    sum += said + truth ? 2 * tp / (said + truth) : 0;
  }
  return sum / classes.length;
}
export function measure(pairs: Pair[], seed: string) {
  const classes = CLASSES.filter(name => pairs.some(pair => pair.truth === name));
  const right = pairs.filter(pair => pair.said === pair.truth).length, answered = pairs.filter(pair => pair.said !== "unknown").length;
  const random = stream(seed), resampled = Array.from({ length: 10_000 }, () =>
    macroF1(Array.from(pairs, () => pairs[Math.floor(random() * pairs.length)]!), classes)).sort((a, b) => a - b);
  return {
    n: pairs.length, accuracy: share(right, pairs.length), coverage: share(answered, pairs.length), accuracyWhenAnswering: share(right, answered),
    abstention: share(pairs.length - answered, pairs.length), macroF1: { estimate: macroF1(pairs, classes), interval: [resampled[250]!, resampled[9_749]!] },
    perClass: Object.fromEntries(classes.map(name => {
      const tp = pairs.filter(pair => pair.truth === name && pair.said === name).length;
      return [name, { precision: share(tp, pairs.filter(pair => pair.said === name).length), recall: share(tp, pairs.filter(pair => pair.truth === name).length) }];
    })),
    confusion: Object.fromEntries(classes.map(name => [name, Object.fromEntries([...CLASSES, "unknown" as const].map(said =>
      [said, pairs.filter(pair => pair.truth === name && pair.said === said).length]))])),
  };
}
export const majority = (pairs: Pair[]) => {
  const most = [...CLASSES].sort((a, b) => pairs.filter(p => p.truth === b).length - pairs.filter(p => p.truth === a).length)[0]!;
  return { always: most, ...measure(pairs.map(pair => ({ ...pair, said: most })), "HS-302/rootcause/v1") };
};

const published: Record<string, Class> = { "concurrency": "async_timing", "async wait": "async_timing", "os": "environment", "platform": "environment", "hardware": "environment",
  "environment": "environment", "test env": "environment", "browser": "environment", "network": "network", "time": "date_time", "test order": "state_or_order", "random": "randomness" };
const zooCauses: Record<string, Class> = { async_timing: "async_timing", randomness: "randomness", shared_state_order: "state_or_order", date_timezone: "date_time", intermittent_network: "network" };

/** Cohort A as the classifiers see it, with the published causes kept beside it. */
export function loadCommits() {
  const file = at(".work", "rootcause", "hashemi.json");
  const { archiveSha256, items } = readJson<{ archiveSha256: string; items: { cause: string; text: string | null }[] }>(file);
  const usable = items.map(({ text }) => {
    const clean = redactExcerpt(text ?? ""), parts = clean.match(/[^]{1,400}/g)?.slice(0, 5) ?? [];
    return parts.map((part, i): Observation => ({ id: `F${i + 1}`, kind: "failure", text: part, count: 1 }));
  });
  return { file, archiveSha256, items, usable };
}

/** The class a published cause counts as, "hard" where the authors found none, or null if not scored. */
export function publishedClass(cause: string): Class | "hard" | null {
  const name = cause.toLowerCase();
  return published[name] ?? (name === "hard" ? "hard" : null);
}

function commits() {
  const { file, archiveSha256, items, usable } = loadCommits();
  const started = performance.now(), said = usable.map(observations => joined(classifyByRules(observations).cause)), elapsed = performance.now() - started;
  // Labels are only looked at from here on.
  const pairs: Pair[] = [], hard: string[] = [], excluded: Record<string, number> = {};
  items.forEach(({ cause }, i) => {
    const name = cause.toLowerCase();
    if (!usable[i]!.length) excluded["no message available"] = (excluded["no message available"] ?? 0) + 1;
    else if (published[name]) pairs.push({ truth: published[name], said: said[i]! });
    else if (name === "hard") hard.push(said[i]!);
    else { const key = name.includes("/") ? "several causes" : name; excluded[key] = (excluded[key] ?? 0) + 1; }
  });
  return { source: "Zenodo 7111773", archiveSha256, inputsSha256: sha256(readFileSync(file)), items: items.length, excluded,
    rules: measure(pairs, "HS-302/rootcause/v1"), majority: majority(pairs), undeterminedByAuthors: { n: hard.length, abstention: share(hard.filter(x => x === "unknown").length, hard.length) }, microseconds: elapsed * 1000 / items.length };
}

/** Cohort B: the histories of the zoo, and the published cause of each flaky test. */
export function loadZoo() {
  const cases = readLines<ZooCase>(zooInputs).rows;
  const labels = new Map(readJson<{ id: string; file: string; suite: string; testName: string; classification: string; rootCause: string }[]>(at("data", "truth", "zoo-labels.json"))
    .map(row => [[row.file, row.suite, row.testName].join("::"), row]));
  return { cases, truthOf: (id: string): Class | null => {
    const row = labels.get(id);
    if (!row) throw new Error(`No label for ${id}`);
    return row.classification === "flaky" ? zooCauses[row.rootCause]! : null;
  } };
}

/** One vote per test: the most frequent answer over its cohorts. */
export const votes = (answers: readonly { id: string; truth: Class; said: Pair["said"] }[]): Pair[] => {
  const tests = new Map<string, { truth: Class; said: Record<string, number> }>();
  for (const { id, truth, said } of answers) {
    const entry = tests.get(id) ?? { truth, said: {} };
    entry.said[said] = (entry.said[said] ?? 0) + 1;
    tests.set(id, entry);
  }
  return [...tests.values()].map(({ truth, said }): Pair => ({ truth, said: Object.entries(said).sort((a, b) => b[1] - a[1])[0]![0] as Pair["said"] }));
};

function zoo() {
  const { cases, truthOf } = loadZoo(), said = cases.map(item => joined(classifyByRules(item.observations).cause));
  const pairs: Pair[] = [], tests = new Map<string, { truth: Class; said: Record<string, number> }>();
  cases.forEach(({ id }, i) => {
    const truth = truthOf(id);
    if (!truth) return;
    const entry = tests.get(id) ?? { truth, said: {} };
    entry.said[said[i]!] = (entry.said[said[i]!] ?? 0) + 1;
    tests.set(id, entry);
    pairs.push({ truth, said: said[i]! });
  });
  const perTest = votes(cases.flatMap(({ id }, i) => { const truth = truthOf(id); return truth ? [{ id, truth, said: said[i]! }] : []; }));
  return { seeds: [SEED, SEED + COHORTS * RUNS - 1], zooCommit: ZOO.commit, inputsSha256: hashFile(zooInputs), histories: pairs.length, tests: tests.size,
    rules: measure(perTest, "HS-302/rootcause/v1"), majority: majority(perTest), perTest: Object.fromEntries([...tests].sort(([a], [b]) => a < b ? -1 : 1)) };
}

if (command === "zoo" && argument) await collect(path.resolve(argument));
else if (command === "score") {
  const source = ["contract.ts", "observe.ts", "rules.ts"].map(name => readFileSync(at("..", "packages", "shared", "src", "diagnosis", name), "utf8").replaceAll("\r\n", "\n")).join("\n");
  const { microseconds, ...cohortA } = commits();
  const results = { classifierSha256: sha256(source), languageModel: "not measured", cohortA, cohortB: zoo() };
  if (argument === "--check") {
    if (JSON.stringify(readJson(at("results", "rootcause.json"))) !== JSON.stringify(results)) throw new Error("Root-cause results are not reproduced");
  } else writeJson(at("results", "rootcause.json"), results);
  process.stdout.write(`Root-cause results ${argument === "--check" ? "reproduced" : "written"}, ${microseconds.toFixed(0)} µs per classification\n`);
} else if (command) throw new Error("Usage: rootcause.ts zoo <clone> | score [--check]");
