// Executes the reserved zoo cohorts in a separate clean clone and packs what the detector may see.
//   node eval/src/collect-zoo.ts <development|heldout> <zoo clone> [--jobs=6] [--reuse]
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { COHORT_RUNS, SPLITS, ZOO, type Split } from "./config.ts";
import type { ZooExecution } from "./detect.ts";
import { at, hashFile, readJson, sha256, writeJson, writeLines } from "./files.ts";
import { verifyFreeze } from "./freeze.ts";

interface Experiment { experimentId: string; mode: string; baseSeed: number; requestedRuns: number; startedAt: string;
  nodeVersion: string; platform: string; git: { commit: string; dirty: boolean } }
interface Metadata { runIndex: number; seed: number; commit: string; jestExitCode: number; startedAt: string }

const [split, clone, ...flags] = process.argv.slice(2) as [Split, string, ...string[]];
const plan = SPLITS[split];
if (!plan || !clone) throw new Error("Usage: collect-zoo.ts <development|heldout> <zoo clone>");
const zoo = path.resolve(clone);
const jobs = Number(flags.find(flag => flag.startsWith("--jobs="))?.slice(7) ?? 6);
const output = at("data", split, "inputs.ndjson.gz");
if (split === "heldout") {
  verifyFreeze({ committed: true });
  if (existsSync(output)) throw new Error("The held-out cohorts were already generated. They are generated once.");
}

const git = (...args: string[]) => execFileSync("git", args, { cwd: zoo, encoding: "utf8" }).trim();
if (git("rev-parse", "HEAD") !== ZOO.commit || git("status", "--porcelain")) throw new Error("Expected a clean clone at the pinned commit");
if (hashFile(path.join(zoo, "labels.json")) !== ZOO.labelsSha256) throw new Error("Unexpected label file");

const reports = path.join(zoo, "reports", plan.mode);
const seeds = Array.from({ length: plan.cohorts }, (_, i) => plan.baseSeed + i * COHORT_RUNS);
const existing = () => new Map((existsSync(reports) ? readdirSync(reports) : []).map(name => {
  const directory = path.join(reports, name);
  return [readJson<Experiment>(path.join(directory, "experiment.json")).baseSeed, directory] as const;
}));

const recorded = existing();
if (split === "heldout" && recorded.size) throw new Error("This clone already holds held-out executions");
const queue = seeds.filter(seed => !recorded.has(seed));
async function worker() {
  for (let seed = queue.shift(); seed !== undefined; seed = queue.shift()) {
    const child = spawn(process.execPath, ["scripts/run.mjs", "--mode", plan.mode, "--count", String(COHORT_RUNS), "--seed", String(seed)],
      { cwd: zoo, stdio: "ignore", windowsHide: true });
    const code = await new Promise(resolve => child.on("close", resolve));
    process.stdout.write(`cohort at seed ${seed}: exit ${code}\n`);
  }
}
await Promise.all(Array.from({ length: jobs }, worker));

// Blob IDs of the test files, as the upload Action would report them.
const fileHashes = Object.fromEntries(git("ls-tree", "HEAD", "tests/").split("\n").map(line => {
  const [, , blob, file] = /^(\d+) blob ([0-9a-f]{40})\t(.+)$/.exec(line) ?? [];
  return [file!, blob!];
}));

const executions: ZooExecution[] = [], cohorts = [];
const directories = existing();
for (const [i, seed] of seeds.entries()) {
  const directory = directories.get(seed)!;
  const experiment = readJson<Experiment>(path.join(directory, "experiment.json"));
  const history = `h${String(i).padStart(2, "0")}`;
  const bundle = path.join(zoo, "artifacts", `${split}-${history}`);
  if (existsSync(bundle)) rmSync(bundle, { recursive: true }); // our own staging copy, rebuilt from the raw run
  execFileSync(process.execPath, ["scripts/export-inputs.mjs", directory, "--output", bundle], { cwd: zoo, stdio: "ignore" });
  const runs = readdirSync(path.join(bundle, "runs")).sort();
  // Invalid executions are never replaced: the cohort would no longer be the reserved one.
  if (runs.length !== COHORT_RUNS) throw new Error(`Cohort ${history} has ${runs.length} valid executions`);
  for (const [j, run] of runs.entries()) {
    const metadata = readJson<Metadata>(path.join(bundle, "runs", run, "metadata.json"));
    if (metadata.seed !== seed + j || metadata.runIndex !== j + 1 || metadata.commit !== ZOO.commit) throw new Error("Wrong seed or commit");
    executions.push({ history, index: j + 1, sha: metadata.commit, stepOutcome: metadata.jestExitCode === 0 ? "success" : "failure",
      fileHashes, xml: readFileSync(path.join(bundle, "runs", run, "junit.xml"), "utf8") });
  }
  cohorts.push({ history, firstSeed: seed, lastSeed: seed + COHORT_RUNS - 1, experimentId: experiment.experimentId,
    startedAt: experiment.startedAt, validExecutions: runs.length });
}
const inputs = writeLines(output, executions);
writeJson(at("data", "manifests", `${split}.json`), {
  split, eligibleForEvaluation: split === "heldout", mode: plan.mode,
  zoo: { repository: "tushar-cr7/heisenscope-flaky-zoo", commit: ZOO.commit, labelsSha256: ZOO.labelsSha256 },
  environment: { node: process.version, platform: process.platform },
  executions: executions.length, distinctTests: 40, inputsSha256: inputs,
  outcomesSha256: sha256(JSON.stringify(executions.map(run => [run.history, run.index, [...run.xml.matchAll(/ name="([^"]*)" time="[^"]*" file="([^"]*)"(\/?)>/g)]
    .map(match => [match[2], match[1], match[3] === "/"]).sort()]))),
  cohorts,
});
process.stdout.write(`${executions.length} executions, inputs ${inputs}\n`);
