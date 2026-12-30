// Turns results/*.json into results.md and charts. Presentation only: it computes no statistic.
//   node eval/src/report.ts [--check]
import { readFileSync } from "node:fs";
import process from "node:process";
import { BUDGETS, LONG_BUDGET, REGIMES } from "./config.ts";
import { confusionChart, intervalChart, SERIES, type Row } from "./charts.ts";
import type { criteria, evaluateOverlay, evaluateSimulation, evaluateZoo } from "./evaluate.ts";
import { at, readJson, writeText } from "./files.ts";
import { DETECTORS, TRUTHS, LABELS, type Detector } from "./metrics.ts";
import type { Interval } from "./stats.ts";

type Zoo = ReturnType<typeof evaluateZoo>;
interface Injected { faults: Record<string, number>; overlay: { byRate: Record<string, ReturnType<typeof evaluateOverlay>> };
  simulation: { byRegime: Record<string, ReturnType<typeof evaluateSimulation>> }; criteria: ReturnType<typeof criteria> }
const zoo = readJson<Zoo>(at("results", "heldout.json")), injected = readJson<Injected>(at("results", "heldout-injected.json"));
const outputs: Record<string, string> = {};

const pct = (value: number | null, digits = 1) => value === null ? "undefined" : `${(value * 100).toFixed(digits)}%`;
function cell(value: Interval, digits = 1) {
  if (value.estimate === null) return "undefined";
  if (value.lower === null) return `${pct(value.estimate, digits)}`;
  return `${pct(value.estimate, digits)} [${(value.lower * 100).toFixed(digits)}, ${(value.upper! * 100).toFixed(digits)}]${value.method === "clopper-pearson" ? "ᵉ" : ""}`;
}
/** Differences in percentage points. A hyphen-minus would read as a dash next to a range. */
function difference(value: Interval, digits = 1) {
  const sign = (x: number) => { const text = Math.abs(x * 100).toFixed(digits); return `${Number(text) === 0 ? "" : x < 0 ? "−" : "+"}${text}`; };
  if (value.estimate === null) return "undefined";
  return value.lower === null ? sign(value.estimate) : `${sign(value.estimate)} [${sign(value.lower)}, ${sign(value.upper!)}]`;
}
const table = (head: string[], rows: string[][], left = 1) =>
  [`| ${head.join(" | ")} |`, `|${head.map((_, i) => i < left ? "---" : "---:").join("|")}|`, ...rows.map(row => `| ${row.join(" | ")} |`)].join("\n");
const count = (value: number) => Number.isInteger(value) ? value.toLocaleString("en-US") : value.toFixed(1);
const row = (series: Detector, value: Interval): Row => ({ series, estimate: value.estimate!, lower: value.lower, upper: value.upper });

outputs["charts/recall-clean.svg"] = intervalChart("Recall on the held-out zoo, by number of runs",
  "Share of flaky test histories found. 12 flaky tests × 20 cohorts. Lines are 95% intervals.",
  BUDGETS.map(k => ({ name: `K = ${k} runs`, rows: DETECTORS.map(d => row(d, zoo.budgets[k]!.metrics[d].recall)) })), 1, [0, 0.25, 0.5, 0.75, 1], 1);
outputs["charts/confusion-clean.svg"] = confusionChart("What the model says, by number of runs",
  "Held-out zoo. Rows: true class. Columns: label. Counts of test × cohort histories.",
  BUDGETS.map(k => ({ name: `K = ${k} runs`, matrix: zoo.budgets[k]!.matrix })));
outputs["charts/false-alarms-overlay.svg"] = intervalChart("False alarms when 1% of passes fail for infrastructure reasons",
  "Share of non-flaky zoo histories flagged. 28 stable or broken tests. Lines are 95% intervals.",
  BUDGETS.map(k => ({ name: `K = ${k} runs`, rows: DETECTORS.map(d => row(d, injected.overlay.byRate["0.01"]![k]!.metrics[d].falsePositiveRate)) })), 0.2, [0, 0.05, 0.1, 0.15, 0.2], 1);
const regimeNames: Record<string, string> = { none: "No faults", "iid-0.001": "0.1% independent faults", "iid-0.01": "1% independent faults",
  "outage-unmarked": "Outages, not marked", "outage-marked": "Same outages, marked by CI" };
outputs["charts/false-alarms-simulation.svg"] = intervalChart("False alarms in simulated repositories after 20 runs",
  "Share of non-flaky tests flagged. 200 repositories, 7,000 non-flaky tests. Lines are 95% intervals.",
  REGIMES.map(regime => ({ name: regimeNames[regime]!, rows: DETECTORS.map(d => row(d, injected.simulation.byRegime[regime]![20]!.metrics[d].falsePositiveRate)) })),
  0.25, [0, 0.05, 0.1, 0.15, 0.2, 0.25], 1);

const name = (d: Detector) => SERIES[d][0];
const metricRows = (label: string, block: { metrics: Zoo["budgets"][number]["metrics"] }) => DETECTORS.map(d => {
  const m = block.metrics[d];
  return [label, name(d), cell(m.precision), cell(m.recall), cell(m.conditionalRecall), cell(m.f1), cell(m.falsePositiveRate), cell(m.falseNegativeRate)];
});
const metricHead = (first: string) => [first, "Detector", "Precision", "Recall", "Conditional recall", "F1", "False-positive rate", "False-negative rate"];
const countRows = (label: string, block: { counts: Zoo["budgets"][number]["counts"] }) => DETECTORS.map(d => {
  const n = block.counts[d];
  return [label, name(d), count(n.tp), count(n.fp), count(n.fn), count(n.tn)];
});
const pairs = [["flagged-b1", "flagged − B1"], ["flagged-b2", "flagged − B2"], ["suspected-b1", "flagged or suspected − B1"], ["suspected-b2", "flagged or suspected − B2"]] as const;
const differenceRows = (label: string, block: { differences: Zoo["budgets"][number]["differences"] }) => pairs.map(([key, title]) => {
  const d = block.differences[key]!;
  return [label, title, difference(d.precision), difference(d.recall), difference(d.f1), difference(d.falsePositiveRate)];
});
const differenceHead = (first: string) => [first, "Difference, points", "Precision", "Recall", "F1", "False-positive rate"];
const matrixRows = (label: string, matrix: Zoo["budgets"][number]["matrix"]) => TRUTHS.map(t => [label, t, ...LABELS.map(l => count(matrix[t][l]))]);
const matrixHead = (first: string) => [first, "True class", ...LABELS.map(l => `Labelled ${l}`)];

const overlayRates = Object.keys(injected.overlay.byRate).sort((a, b) => Number(b) - Number(a));
const sections = {
  clean: table(metricHead("K"), BUDGETS.flatMap(k => metricRows(String(k), zoo.budgets[k]!)), 2),
  cleanCounts: table(["K", "Detector", "True positives", "False positives", "False negatives", "True negatives"], BUDGETS.flatMap(k => countRows(String(k), zoo.budgets[k]!)), 2),
  cleanDifferences: table(differenceHead("K"), BUDGETS.flatMap(k => differenceRows(String(k), zoo.budgets[k]!)), 2),
  ap: table(["K", "PR-AUC of the model score", "A random ranking"], BUDGETS.map(k => [String(k), cell(zoo.budgets[k]!.averagePrecision), pct(zoo.budgets[k]!.chanceAveragePrecision)])),
  confusion: table(matrixHead("K"), [...BUDGETS.flatMap(k => matrixRows(String(k), zoo.budgets[k]!.matrix)), ...matrixRows(String(LONG_BUDGET), zoo.long.matrix)], 2),
  coverage: table(["K", "Histories", "Coverage, all", "Stable", "Broken", "Flaky", "Labels that were right"],
    ([...BUDGETS.map(k => [k, zoo.budgets[k]!.coverage]), [LONG_BUDGET, zoo.long.coverage]] as [number, Zoo["long"]["coverage"]][]).map(([k, c]) =>
      [String(k), count(c.all.histories), pct(c.all.coverage), pct(c.stable.coverage), pct(c.broken.coverage), pct(c.flaky.coverage), pct(c.all.accuracyWhenDecided)])),
  fragmented: table(metricHead("Layout"), Object.entries(zoo.fragmented).flatMap(([layout, block]) => metricRows(layout.replace("commits-", "").replace("x", " commits × ") + " runs", block)), 2),
  long: table(metricHead("K"), metricRows(String(LONG_BUDGET), zoo.long), 2),
  perTest: table(["Flaky test", "Cause", "Failed", ...BUDGETS.flatMap(k => [`Model, K = ${k}`, `B1, K = ${k}`])],
    zoo.perTest.filter(test => test.truth === "flaky").map(test => {
      const at20 = test.byBudget[20]!;
      return [test.id.split("::").at(-1)!, test.mechanism.replaceAll("_", " "), pct(at20.failureShare, 0),
        ...BUDGETS.flatMap(k => { const b = test.byBudget[k]! as unknown as Record<Detector, number>; return [String(b.flagged), String(b.b1)]; })];
    }), 2),
  prevalence: table(["K", "Share of flaky tests", "Precision if no false alarms", "Precision at the upper limit of the false-alarm rate"],
    ([10, 20] as const).flatMap(k => zoo.budgets[k]!.precisionAtPrevalence["flagged"]!.map(p => [String(k), pct(p.share, 0), pct(p.precision), pct(p.ifFalseAlarmsAtUpperLimit)]))),
  overlay: overlayRates.map(rate => `**${pct(Number(rate))} noise**, ${injected.faults[`overlay-${rate}`]!.toLocaleString("en-US")} faults injected over 50 replicates\n\n` +
    table(metricHead("K"), BUDGETS.flatMap(k => metricRows(String(k), injected.overlay.byRate[rate]![k]!)), 2)).join("\n\n"),
  overlayDifferences: table(differenceHead("Noise, K"), overlayRates.flatMap(rate => BUDGETS.flatMap(k => differenceRows(`${pct(Number(rate))}, ${k}`, injected.overlay.byRate[rate]![k]!).slice(0, 2))), 2),
  overlayConfusion: table(matrixHead("Noise, K"), overlayRates.flatMap(rate => BUDGETS.flatMap(k => matrixRows(`${pct(Number(rate))}, ${k}`, injected.overlay.byRate[rate]![k]!.matrix))), 2),
  overlayAp: table(["K", ...overlayRates.map(rate => `PR-AUC, ${pct(Number(rate))} noise`)], BUDGETS.map(k => [String(k), ...overlayRates.map(rate => cell(injected.overlay.byRate[rate]![k]!.averagePrecision))])),
  simulation: [20, LONG_BUDGET].map(k => `**K = ${k}**\n\n` + table(metricHead("Regime"), REGIMES.flatMap(regime => metricRows(regimeNames[regime]!, injected.simulation.byRegime[regime]![k]!)), 2)).join("\n\n"),
  simulationSmall: table(["Regime", "K", ...DETECTORS.flatMap(d => [`${name(d)}: recall`, "False-positive rate"]), "PR-AUC"], REGIMES.flatMap(regime => [...BUDGETS, LONG_BUDGET].map(k => {
    const block = injected.simulation.byRegime[regime]![k]!;
    return [regimeNames[regime]!, String(k), ...DETECTORS.flatMap(d => [pct(block.metrics[d].recall.estimate), pct(block.metrics[d].falsePositiveRate.estimate, 2)]), pct(block.averagePrecision.estimate)];
  }))),
  simulationRates: table(["Failure rate", "K", ...DETECTORS.map(name)], ["0.01", "0.05", "0.1", "0.3", "0.5"].flatMap(rate => [10, 20, LONG_BUDGET].map(k => {
    const block = injected.simulation.byRegime["none"]![k]!.recallByFailureRate[rate] as unknown as Record<Detector, number>;
    return [pct(Number(rate), 0), String(k), ...DETECTORS.map(d => pct(block[d]))];
  }))),
  simulationConfusion: table(matrixHead("Regime"), REGIMES.flatMap(regime => matrixRows(`${regimeNames[regime]}, K = 20`, injected.simulation.byRegime[regime]![20]!.matrix)
    .concat(matrixRows(`${regimeNames[regime]}, K = 100`, injected.simulation.byRegime[regime]![LONG_BUDGET]!.matrix))), 2),
  criteria: table(["ID", "Claim", "Difference in false-positive rate, points", "Outcome"], injected.criteria.map(c => [c.id, c.statement.replace(/^(Primary|Secondary): /, ""), difference(c.difference, 2), c.supported ? "Supported" : "Not supported"]), 2),
};
const template = readFileSync(at("results.template.md"), "utf8").replaceAll("\r\n", "\n");
outputs["results.md"] = template.replace(/<!-- (\w+) -->/g, (_, key: string) => {
  if (!(key in sections)) throw new Error(`Unknown section ${key}`);
  return sections[key as keyof typeof sections];
});

for (const [file, value] of Object.entries(outputs)) {
  if (!process.argv.includes("--check")) writeText(at(file), value);
  else if (readFileSync(at(file), "utf8").replaceAll("\r\n", "\n") !== value) throw new Error(`${file} does not match the results`);
}
process.stdout.write(`${Object.keys(outputs).join(", ")}\n`);
