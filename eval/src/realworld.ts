// Scores the JS-TOD replication package (Zenodo 13852085, CC BY 4.0). See ../realworld/protocol.md.
//   node eval/src/realworld.ts [--check]        scores data/realworld/histories.ndjson.gz
// The histories are made from the archive by ../realworld/extract.py, which knows no detector.
import { readFileSync } from "node:fs";
import process from "node:process";
import { BUDGETS, LONG_BUDGET } from "./config.ts";
import { predictAll, type Series } from "./detect.ts";
import { at, readJson, readLines, writeJson, writeText } from "./files.ts";
import { DETECTORS, flags, type Detector } from "./metrics.ts";
import { clopperPearson } from "./stats.ts";

interface History { project: string; file: string; test: string; o: string }
interface Labels { projects: Record<string, { orderDependentTests: number; tests: number }>; archiveMd5: string; skipped: Record<string, number> }

const check = process.argv.includes("--check");
const { rows, sha256 } = readLines<History>(at("data", "realworld", "histories.ndjson.gz"));
const labels = readJson<Labels>(at("data", "realworld", "labels.json"));
const projects = Object.keys(labels.projects).sort();
// The detector sees an index and outcomes, as elsewhere. Names are joined back afterwards.
const series = rows.map((row, i): Series => ({ h: "real", t: String(i), o: row.o }));

const exact = (hits: number, n: number) => n ? { estimate: hits / n, hits, n, interval: clopperPearson(hits, n) } : { estimate: null, hits, n, interval: null };
const budgets = Object.fromEntries([...BUDGETS, LONG_BUDGET].map(k => {
  const eligible = series.filter(row => row.o.length >= k);
  const predictions = predictAll(eligible, [{ name: "base", k, perCommit: 0, policy: "commit" }]);
  const labelsUsed: Record<string, number> = {};
  const perProject = Object.fromEntries(projects.map(project => [project, { published: labels.projects[project]!.orderDependentTests, tests: 0, mixed: 0,
    ...Object.fromEntries(DETECTORS.map(d => [d, 0])) as Record<Detector, number> }]));
  for (const row of predictions) {
    const own = perProject[rows[Number(row.t)]!.project]!, hit = flags(row);
    own.tests++;
    if (row.p && row.f) own.mixed++;
    for (const d of DETECTORS) if (hit[d]) own[d]++;
    const key = row.label === "unknown" ? `unknown ${row.reason}` : row.label;
    labelsUsed[key] = (labelsUsed[key] ?? 0) + 1;
  }
  const scored = Object.values(perProject).filter(project => project.tests > 0);
  const agreement = Object.fromEntries(DETECTORS.map(d => {
    const n = (positive: boolean, flagged: boolean) => scored.filter(p => (p.published > 0) === positive && (p[d] > 0) === flagged).length;
    const tp = n(true, true), fp = n(false, true), fn = n(true, false), tn = n(false, false);
    return [d, { tp, fp, fn, tn, precision: exact(tp, tp + fp), recall: exact(tp, tp + fn), falsePositiveRate: exact(fp, fp + tn) }];
  }));
  return [k, { projects: scored.length, tests: eligible.length, tooFewExecutions: series.length - eligible.length, labels: labelsUsed, agreement,
    perProject: Object.fromEntries(Object.entries(perProject).filter(([, p]) => p.published || p.mixed)) }];
}));

// Every test the model flags at any budget in a project without published order-dependent tests.
const flaggedOutside = [...BUDGETS, LONG_BUDGET].flatMap(k => predictAll(series.filter(row => row.o.length >= k), [{ name: "base", k, perCommit: 0, policy: "commit" }])
  .filter(row => row.label === "flaky" && labels.projects[rows[Number(row.t)]!.project]!.orderDependentTests === 0)
  .map(row => ({ k, project: rows[Number(row.t)]!.project, file: rows[Number(row.t)]!.file, test: rows[Number(row.t)]!.test, failures: row.f, passes: row.p })));

const results = { source: "Zenodo 13852085, CC BY 4.0", archiveMd5: labels.archiveMd5, historiesSha256: sha256, skipped: labels.skipped,
  histories: rows.length, publishedPositiveProjects: projects.filter(p => labels.projects[p]!.orderDependentTests > 0).length, budgets, flaggedOutside };

const pct = (x: ReturnType<typeof exact>) => x.interval ? `${x.hits}/${x.n} = ${(x.estimate! * 100).toFixed(0)}% [${(x.interval[0] * 100).toFixed(0)}, ${(x.interval[1] * 100).toFixed(0)}]` : "undefined";
const names: Record<Detector, string> = { flagged: "Model: flagged", suspected: "Model: flagged or suspected", b1: "B1", b2: "B2" };
const agreementTable = ["| K | Projects | Tests | Detector | Projects flagged that the authors also report | Reported projects found | Unreported projects flagged |", "|---:|---:|---:|---|---:|---:|---:|",
  ...Object.entries(budgets).flatMap(([k, b]) => DETECTORS.map(d => `| ${k} | ${b.projects} | ${b.tests.toLocaleString("en-US")} | ${names[d]} | ${pct(b.agreement[d]!.precision)} | ${pct(b.agreement[d]!.recall)} | ${pct(b.agreement[d]!.falsePositiveRate)} |`))].join("\n");
const last = budgets[20]!;
const projectTable = ["| Project | Published order-dependent tests | Tests scored | With both outcomes | Model: flagged | Flagged or suspected | B1 | B2 |", "|---|---:|---:|---:|---:|---:|---:|---:|",
  ...Object.entries(last.perProject).map(([name, p]) => `| ${name} | ${p.published} | ${p.tests} | ${p.mixed} | ${p.flagged} | ${p.suspected} | ${p.b1} | ${p.b2} |`)].join("\n");
const template = readFileSync(at("realworld", "results.template.md"), "utf8").replaceAll("\r\n", "\n");
const report = template.replace("<!-- agreement -->", agreementTable).replace("<!-- projects -->", projectTable);

if (check) {
  if (JSON.stringify(readJson(at("results", "realworld.json"))) !== JSON.stringify(results)) throw new Error("Real-world results are not reproduced");
  if (readFileSync(at("realworld", "results.md"), "utf8").replaceAll("\r\n", "\n") !== report) throw new Error("Real-world report does not match");
} else {
  writeJson(at("results", "realworld.json"), results);
  writeText(at("realworld", "results.md"), report);
}
process.stdout.write(`${rows.length} real histories, results ${check ? "reproduced" : "written"}\n`);
