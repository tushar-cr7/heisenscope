// Runs the detectors in a process that can read only its own input. Started by run.ts as
//   node --permission --allow-fs-read=<code and one input> --allow-fs-write=<predictions> detect-cli.ts <kind> <in> <out>
import path from "node:path";
import process from "node:process";
import { BUDGETS, COHORT_RUNS, LONG_BUDGET, REPOSITORY_ID, SIMULATION } from "./config.ts";
import { joinHistories, predictAll, toSeries, type Series, type View, type ZooExecution } from "./detect.ts";
import { at, readLines, writeLines } from "./files.ts";

const [kind, input, output] = process.argv.slice(2);
if (!input || !output) throw new Error("Usage: detect-cli.ts zoo|overlay|simulation <input> <output>");

const forbidden = [at("data", "truth"), at(".work", "truth"), at("results"), at("data", "manifests"), at("protocol.md")];
if (!process.permission) throw new Error("The detector must run under the Node permission model");
for (const file of forbidden) {
  for (const name of [path.resolve(file), file[0]!.toUpperCase() + file.slice(1), file[0]!.toLowerCase() + file.slice(1)]) {
    if (process.permission.has("fs.read", name)) throw new Error(`The detector can read ${file}`);
  }
}

const base = (perCommit = 0): View[] => BUDGETS.map(k => ({ name: "base", k, perCommit, policy: "commit" }));
let predictions;
if (kind === "zoo") {
  const series = toSeries(readLines<ZooExecution>(input).rows, REPOSITORY_ID);
  predictions = [
    ...predictAll(series, [
      ...base(),
      ...BUDGETS.map((k): View => ({ name: "verified", k, perCommit: 0, policy: "verified" })),
      { name: "commits-10x2", k: COHORT_RUNS, perCommit: 2, policy: "commit" },
      { name: "commits-20x1", k: COHORT_RUNS, perCommit: 1, policy: "commit" },
    ]),
    ...predictAll(joinHistories(series, LONG_BUDGET), [{ name: "long", k: LONG_BUDGET, perCommit: 0, policy: "commit" }]),
  ];
} else if (kind === "overlay") {
  predictions = predictAll(readLines<Series>(input).rows, base());
} else if (kind === "simulation") {
  predictions = predictAll(readLines<Series>(input).rows,
    [...base(SIMULATION.runsPerCommit), { name: "base", k: LONG_BUDGET, perCommit: SIMULATION.runsPerCommit, policy: "commit" }]);
} else throw new Error("Unknown input kind");

process.stdout.write(`${writeLines(output, predictions)}\n`);
