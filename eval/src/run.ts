// Runs injection, isolated detection and evaluation for one split.
//   node eval/src/run.ts <development|heldout> [--check]
// --check recomputes everything and compares it with the committed results without writing them.
import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { BOOTSTRAP, OVERLAY, REGIMES, SIMULATION, SPLITS, ZOO, type Split } from "./config.ts";
import type { Prediction, ZooExecution } from "./detect.ts";
import { criteria, evaluateOverlay, evaluateSimulation, evaluateZoo, readLabels } from "./evaluate.ts";
import { at, evalRoot, readJson, readLines, writeJson, writeLines, writeText } from "./files.ts";
import { MODEL_COMMIT, verifyFreeze } from "./freeze.ts";
import { assignTruth, overlay, simulate } from "./inject.ts";

const split = process.argv[2] as Split, check = process.argv.includes("--check");
if (!(split in SPLITS)) throw new Error("Usage: run.ts <development|heldout> [--check]");
if (split === "heldout") verifyFreeze({ committed: true });
const started = performance.now();
const log = (text: string) => process.stdout.write(`[${((performance.now() - started) / 1000).toFixed(1)} s] ${text}\n`);
const work = (...parts: string[]) => at(".work", split, ...parts);
const inputs = at("data", split, "inputs.ndjson.gz");
const manifest = readJson<{ inputsSha256: string }>(at("data", "manifests", `${split}.json`));
const evidence = readLines<ZooExecution>(inputs);
if (evidence.sha256 !== manifest.inputsSha256) throw new Error("The recorded evidence changed");

// 1. Truth first, then outcomes and faults. Truth and events go where the detector cannot read.
const hashes: Record<string, string> = { zooInputs: evidence.sha256 }, faults: Record<string, number> = {};
const truthFile = at(".work", "truth", split, "simulation.json");
const tests = assignTruth(split);
writeText(truthFile, JSON.stringify(tests));
const jobs: [name: string, kind: string, input: string][] = [["zoo", "zoo", inputs]];
for (const [name, kind, make] of [
  ...OVERLAY.rates.map(rate => [`overlay-${rate}`, "overlay", () => overlay(evidence.rows, rate, split)] as const),
  ...REGIMES.map(regime => [`simulation-${regime}`, "simulation", () => simulate(tests, regime, split)] as const),
]) {
  const { series, events } = make(), file = work("inputs", `${name}.ndjson.gz`);
  hashes[`${name} inputs`] = writeLines(file, series);
  hashes[`${name} events`] = writeLines(at(".work", "truth", split, `${name}-events.ndjson.gz`), events);
  faults[name] = events.length;
  jobs.push([name, kind, file]);
}
log("inputs ready");

// 2. Every detector process may read the code and its own input, nothing else.
const repository = path.join(evalRoot, "..");
const code = ["src", "package.json"].map(file => at(file)).concat(
  ["node_modules", "package.json", "packages/shared/dist", "packages/shared/package.json", "packages/shared/node_modules"]
    .map(file => path.join(repository, file)).filter(existsSync));
// Grants compare text, and a Windows drive letter has two spellings, so allow the canonical one too.
const spellings = (file: string) => [...new Set([file, realpathSync.native(file)])];
async function detect([name, kind, input]: (typeof jobs)[number]) {
  const output = work("predictions", `${name}.ndjson.gz`);
  writeText(output, "");
  const child = spawn(process.execPath, ["--permission", ...[...code, input].flatMap(spellings).map(file => `--allow-fs-read=${file}`),
    ...spellings(path.dirname(output)).map(file => `--allow-fs-write=${file}`), at("src", "detect-cli.ts"), kind, input, output],
  { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
  let text = "";
  child.stdout.on("data", chunk => text += chunk);
  if (await new Promise(resolve => child.on("close", resolve)) !== 0) throw new Error(`Detector failed on ${name}`);
  hashes[`${name} predictions`] = text.trim();
}
const queue = [...jobs];
await Promise.all(Array.from({ length: 4 }, async () => { for (let job = queue.shift(); job; job = queue.shift()) await detect(job); }));
log("predictions on disk");

// 3. Only now are labels read.
const load = (name: string) => {
  const { rows, sha256 } = readLines<Prediction>(work("predictions", `${name}.ndjson.gz`));
  if (sha256 !== hashes[`${name} predictions`]) throw new Error(`Predictions changed: ${name}`);
  return rows;
};
const labels = readLabels(at("data", "truth", "zoo-labels.json"));
const zoo = evaluateZoo(load("zoo"), labels);
log("zoo evaluated");
const overlays = Object.fromEntries(OVERLAY.rates.map(rate => [rate, evaluateOverlay(load(`overlay-${rate}`), labels)]));
log("overlay evaluated");
const simulation = Object.fromEntries(REGIMES.map(regime => [regime, evaluateSimulation(load(`simulation-${regime}`), tests, regime)]));
log("simulation evaluated");

const provenance = { split, eligibleForEvaluation: split === "heldout", modelCommit: MODEL_COMMIT, zooCommit: ZOO.commit,
  bootstrap: BOOTSTRAP };
const zooHashes = Object.fromEntries(Object.entries(hashes).filter(([name]) => name.startsWith("zoo")));
const otherHashes = Object.fromEntries(Object.entries(hashes).filter(([name]) => !name.startsWith("zoo")).sort(([a], [b]) => a < b ? -1 : 1));
const results = {
  [`${split}.json`]: { provenance, sha256: zooHashes, ...zoo },
  [`${split}-injected.json`]: { provenance, sha256: otherHashes, faults, overlay: { ...OVERLAY, byRate: overlays },
    simulation: { ...SIMULATION, byRegime: simulation }, criteria: criteria(overlays, simulation) },
};
for (const [name, value] of Object.entries(results)) {
  const file = at("results", name);
  if (!check) writeJson(file, value);
  else if (JSON.stringify(readJson(file)) !== JSON.stringify(value)) throw new Error(`${name} is not reproduced`);
}
if (split === "heldout" && !check) writeLines(at("results", "heldout-predictions.ndjson.gz"), load("zoo"));
log(check ? "all results reproduced exactly" : "results written");
