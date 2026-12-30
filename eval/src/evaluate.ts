// Evaluation side. Joins labels to predictions that are already on disk.
import { testKey } from "@heisenscope/shared/junit";
import { BOOTSTRAP, BUDGETS, COHORT_RUNS, LONG_BUDGET, OVERLAY, PREVALENCES, REPOSITORY_ID, ZOO, type Regime } from "./config.ts";
import type { Prediction } from "./detect.ts";
import type { SimulatedTest } from "./inject.ts";
import { averagePrecision, confusion, coverage, DETECTORS, flags, rank, rates, RATES,
  type Counts, type Detector, type Ranking, type Truth } from "./metrics.ts";
import { interval, resample, type Interval } from "./stats.ts";
import { readFileSync } from "node:fs";
import { sha256 } from "./files.ts";

export interface Label { id: string; file: string; suite: string; testName: string; classification: Truth; rootCause: string }

export function readLabels(file: string): Map<string, Label> {
  const text = readFileSync(file);
  if (sha256(text) !== ZOO.labelsSha256) throw new Error("The label file is not the pinned version");
  return new Map((JSON.parse(text.toString("utf8")) as Label[])
    .map(label => [Buffer.from(testKey(REPOSITORY_ID, label.file, label.suite, label.testName)).toString("hex"), label]));
}

const COMPARED = ["precision", "recall", "f1", "falsePositiveRate"] as const;
const PAIRS = [["flagged", "b1"], ["flagged", "b2"], ["suspected", "b1"], ["suspected", "b2"]] as const;
const METRICS = [...RATES, "conditionalRecall"] as const;
type Values = Record<(typeof METRICS)[number], number>;

/** Flags per test and cohort. Noise replicates share a cell and add no sample size. Cells hold whole
 * numbers of replicates, so a perfect result stays exactly perfect. */
interface Grid {
  tests: string[]; cohorts: string[]; positive: boolean[]; replicates: number;
  flag: Record<Detector, Float64Array>;      // [test * cohorts + cohort]
  both: Record<Detector, Float64Array>;      // flagged and both outcomes observed
  mixed: Float64Array;
  rankings: Ranking[][];                     // per cohort, one per replicate
}

const cohortOf = (h: string) => h.slice(h.lastIndexOf("-") + 1);

export function buildGrid(rows: readonly Prediction[], truth: ReadonlyMap<string, Truth>): Grid {
  const tests = [...truth.keys()].sort(), cohorts = [...new Set(rows.map(row => cohortOf(row.h)))].sort();
  const replicates = rows.length / (tests.length * cohorts.length);
  if (!Number.isInteger(replicates)) throw new Error("Predictions and labels do not cover the same tests");
  const t = new Map(tests.map((id, i) => [id, i])), c = new Map(cohorts.map((id, i) => [id, i]));
  const empty = () => new Float64Array(tests.length * cohorts.length);
  const table = () => Object.fromEntries(DETECTORS.map(d => [d, empty()])) as Record<Detector, Float64Array>;
  const grid: Grid = { tests, cohorts, positive: tests.map(id => truth.get(id) === "flaky"), replicates, flag: table(), both: table(), mixed: empty(), rankings: [] };
  const scores = new Map<string, number[]>();
  for (const row of rows) {
    const i = t.get(row.t);
    if (i === undefined) throw new Error("A prediction has no label");
    const cell = i * cohorts.length + c.get(cohortOf(row.h))!, mixed = row.p > 0 && row.f > 0, hit = flags(row);
    if (mixed) grid.mixed[cell]!++;
    for (const d of DETECTORS) if (hit[d]) {
      grid.flag[d][cell]!++;
      if (mixed) grid.both[d][cell]!++;
    }
    let list = scores.get(row.h);
    if (!list) scores.set(row.h, list = Array<number>(tests.length).fill(NaN));
    if (!Number.isNaN(list[i])) throw new Error("Duplicate prediction");
    list[i] = row.score;
  }
  grid.rankings = cohorts.map(() => []);
  for (const [h, list] of scores) {
    if (list.some(Number.isNaN)) throw new Error("A labelled test has no prediction");
    grid.rankings[c.get(cohortOf(h))!]!.push(rank(list, grid.positive));
  }
  return grid;
}

function pooled(grid: Grid, d: Detector, wt?: ArrayLike<number>, wc?: ArrayLike<number>): Counts & { mixed: number; both: number } {
  const n = { tp: 0, fp: 0, fn: 0, tn: 0, mixed: 0, both: 0 }, size = grid.cohorts.length;
  for (let t = 0; t < grid.tests.length; t++) {
    const a = wt ? wt[t]! : 1;
    if (!a) continue;
    let hit = 0, all = 0, mixed = 0, both = 0;
    for (let c = 0; c < size; c++) {
      const w = wc ? wc[c]! : 1;
      hit += w * grid.flag[d][t * size + c]!;
      mixed += w * grid.mixed[t * size + c]!;
      both += w * grid.both[d][t * size + c]!;
      all += w * grid.replicates;
    }
    if (grid.positive[t]) {
      n.tp += a * hit; n.fn += a * (all - hit); n.mixed += a * mixed; n.both += a * both;
    } else { n.fp += a * hit; n.tn += a * (all - hit); }
  }
  return n;
}

function values(n: ReturnType<typeof pooled>): Values {
  return { ...rates(n), conditionalRecall: n.mixed ? n.both / n.mixed : NaN };
}

/** Mean counts per noise replicate. */
const per = ({ tp, fp, fn, tn }: Counts, replicates = 1): Counts => ({ tp: tp / replicates, fp: fp / replicates, fn: fn / replicates, tn: tn / replicates });
const seenIn = (cells: Float64Array, size: number, t: number) => cells.subarray(t * size, (t + 1) * size).some(value => value > 0);

export interface Comparison {
  counts: Record<Detector, Counts>;
  metrics: Record<Detector, Record<(typeof METRICS)[number], Interval>>;
  averagePrecision: Interval; chanceAveragePrecision: number;
  differences: Record<string, Record<(typeof COMPARED)[number], Interval>>;
  resampled: string; units: Record<string, number>;
}

type Draws = Record<Detector, Record<(typeof METRICS)[number], Float64Array>>;
function summarize(point: Record<Detector, Values>, draws: Draws, units: (d: Detector, m: (typeof METRICS)[number]) => number) {
  const metrics = Object.fromEntries(DETECTORS.map(d => [d, Object.fromEntries(METRICS.map(m =>
    [m, interval(point[d][m], draws[d][m], units(d, m))]))])) as Comparison["metrics"];
  const differences = Object.fromEntries(PAIRS.map(([a, b]) => [`${a}-${b}`, Object.fromEntries(COMPARED.map(m =>
    [m, interval(point[a][m] - point[b][m], draws[a][m].map((value, i) => value - draws[b][m][i]!))]))])) as Comparison["differences"];
  return { metrics, differences };
}
const emptyDraws = () => Object.fromEntries(DETECTORS.map(d => [d, Object.fromEntries(METRICS.map(m =>
  [m, new Float64Array(BOOTSTRAP.resamples)]))])) as Draws;

/** Zoo and overlay: resample tests within their true class and, independently, cohorts. */
export function compareGrid(rows: readonly Prediction[], truth: ReadonlyMap<string, Truth>): Comparison {
  const grid = buildGrid(rows, truth), size = grid.cohorts.length;
  const strata = (["stable", "broken", "flaky"] as const).map(kind => grid.tests.flatMap((id, i) => truth.get(id) === kind ? [i] : []));
  // The same label gives every detector, budget and arm the same resamples.
  const wt = resample(strata, BOOTSTRAP.resamples, `${BOOTSTRAP.seed}/tests`);
  const wc = resample([grid.cohorts.map((_, i) => i)], BOOTSTRAP.resamples, `${BOOTSTRAP.seed}/cohorts`);
  const counts = {} as Comparison["counts"], point = {} as Record<Detector, Values>, draws = emptyDraws();
  for (const d of DETECTORS) {
    const n = pooled(grid, d);
    counts[d] = per(n, grid.replicates);
    point[d] = values(n);
    for (let b = 0; b < BOOTSTRAP.resamples; b++) {
      const drawn = values(pooled(grid, d, wt[b], wc[b]));
      for (const m of METRICS) draws[d][m][b] = drawn[m];
    }
  }
  const perCohort = (w?: ArrayLike<number>) => (c: number) =>
    grid.rankings[c]!.reduce((sum, ranking) => sum + averagePrecision(ranking, w), 0) / grid.rankings[c]!.length;
  const ap = grid.cohorts.reduce((sum, _, c) => sum + perCohort()(c), 0) / size;
  const apDraws = Float64Array.from(wt, (w, b) => {
    const mean = perCohort(w);
    let sum = 0;
    for (let c = 0; c < size; c++) if (wc[b]![c]) sum += wc[b]![c]! * mean(c);
    return sum / size;
  });
  const positives = grid.positive.filter(Boolean).length;
  const distinct = (cells: Float64Array, positiveOnly: boolean) =>
    grid.tests.filter((_, t) => (!positiveOnly || grid.positive[t]) && seenIn(cells, size, t)).length;
  const { metrics, differences } = summarize(point, draws, (d, m) =>
    m === "precision" ? distinct(grid.flag[d], false) : m === "conditionalRecall" ? distinct(grid.mixed, true)
      : m === "falsePositiveRate" ? grid.tests.length - positives : m === "f1" ? 0 : positives);
  return { counts, metrics, differences, averagePrecision: interval(ap, apDraws), chanceAveragePrecision: positives / grid.tests.length,
    resampled: "tests within true class, and cohorts", units: { tests: grid.tests.length, flakyTests: positives, cohorts: size } };
}

/** Simulation: whole repositories are resampled, because an outage hits every test of one execution. */
export function compareClusters(rows: readonly Prediction[], truth: ReadonlyMap<string, Truth>, correlated: boolean): Comparison {
  const repositories = [...new Set(rows.map(row => row.h))].sort(), index = new Map(repositories.map((h, i) => [h, i]));
  const zero = () => ({ tp: 0, fp: 0, fn: 0, tn: 0, mixed: 0, both: 0 });
  const cells = Object.fromEntries(DETECTORS.map(d => [d, repositories.map(zero)])) as Record<Detector, ReturnType<typeof zero>[]>;
  const ranked = repositories.map(() => ({ scores: [] as number[], positive: [] as boolean[] }));
  let positives = 0, mixedPositives = 0;
  for (const row of rows) {
    const r = index.get(row.h)!, positive = truth.get(`${row.h}/${row.t}`) === "flaky", hit = flags(row), mixed = row.p > 0 && row.f > 0;
    if (positive) { positives++; if (mixed) mixedPositives++; }
    ranked[r]!.scores.push(row.score); ranked[r]!.positive.push(positive);
    for (const d of DETECTORS) {
      const n = cells[d][r]!;
      n[positive ? hit[d] ? "tp" : "fn" : hit[d] ? "fp" : "tn"]++;
      if (positive && mixed) { n.mixed++; if (hit[d]) n.both++; }
    }
  }
  // Six columns per repository, flat, because the bootstrap adds them up millions of times.
  const COLUMNS = ["tp", "fp", "fn", "tn", "mixed", "both"] as const;
  const flat = Object.fromEntries(DETECTORS.map(d => [d, Float64Array.from(cells[d].flatMap(n => COLUMNS.map(key => n[key])))])) as Record<Detector, Float64Array>;
  const total = (d: Detector, w?: ArrayLike<number>) => {
    const from = flat[d];
    let tp = 0, fp = 0, fn = 0, tn = 0, mixed = 0, both = 0;
    for (let r = 0, i = 0; r < repositories.length; r++, i += 6) {
      const a = w ? w[r]! : 1;
      tp += a * from[i]!; fp += a * from[i + 1]!; fn += a * from[i + 2]!;
      tn += a * from[i + 3]!; mixed += a * from[i + 4]!; both += a * from[i + 5]!;
    }
    return { tp, fp, fn, tn, mixed, both };
  };
  const weights = resample([repositories.map((_, i) => i)], BOOTSTRAP.resamples, `${BOOTSTRAP.seed}/repositories`);
  const counts = {} as Comparison["counts"], point = {} as Record<Detector, Values>, draws = emptyDraws();
  for (const d of DETECTORS) {
    counts[d] = per(total(d));
    point[d] = values(total(d));
    for (const [b, w] of weights.entries()) {
      const drawn = values(total(d, w));
      for (const m of METRICS) draws[d][m][b] = drawn[m];
    }
  }
  const aps = ranked.map(({ scores, positive }) => averagePrecision(rank(scores, positive)));
  const mean = (w?: ArrayLike<number>) => aps.reduce((sum, ap, r) => sum + ap * (w ? w[r]! : 1), 0) / aps.length;
  const { metrics, differences } = summarize(point, draws, (d, m) => correlated ? repositories.length
    : m === "precision" ? counts[d].tp + counts[d].fp : m === "conditionalRecall" ? mixedPositives
      : m === "falsePositiveRate" ? rows.length - positives : m === "f1" ? 0 : positives);
  return { counts, metrics, differences, averagePrecision: interval(mean(), Float64Array.from(weights, w => mean(w))),
    chanceAveragePrecision: positives / rows.length, resampled: "repositories",
    units: { tests: rows.length, flakyTests: positives, repositories: repositories.length } };
}

const select = (rows: readonly Prediction[], view: string, k: number) => rows.filter(row => row.v === view && row.k === k);

function confusionFor(rows: readonly Prediction[], truth: ReadonlyMap<string, Truth>, replicates = 1) {
  const matrix = confusion(rows.map(row => ({ truth: truth.get(row.t)!, label: row.label })), replicates);
  return { matrix, coverage: coverage(matrix) };
}

function reasons(rows: readonly Prediction[], truth: ReadonlyMap<string, Truth>) {
  const table: Record<string, Record<string, number>> = {};
  for (const row of rows) {
    const line = table[truth.get(row.t)!] ??= {};
    line[row.reason] = (line[row.reason] ?? 0) + 1;
  }
  return table;
}

/** Extrapolation only: the same recall and false-alarm rate at another share of flaky tests. */
function atPrevalence(comparison: Comparison, d: Detector) {
  const { recall, falsePositiveRate } = comparison.metrics[d];
  const precision = (share: number, fpr: number | null) => recall.estimate && fpr !== null
    ? share * recall.estimate / (share * recall.estimate + (1 - share) * fpr) : null;
  return PREVALENCES.map(share => ({ share, precision: precision(share, falsePositiveRate.estimate),
    ifFalseAlarmsAtUpperLimit: precision(share, falsePositiveRate.upper) }));
}

export function evaluateZoo(predictions: readonly Prediction[], labels: ReadonlyMap<string, Label>) {
  const truth = new Map([...labels].map(([id, label]) => [id, label.classification]));
  const budgets = Object.fromEntries(BUDGETS.map(k => {
    const rows = select(predictions, "base", k), comparison = compareGrid(rows, truth);
    const verified = select(predictions, "verified", k);
    return [k, { ...comparison, ...confusionFor(rows, truth), reasons: reasons(rows, truth),
      precisionAtPrevalence: Object.fromEntries(DETECTORS.map(d => [d, atPrevalence(comparison, d)])),
      verifiedPolicyIdentical: verified.length === rows.length && verified.every((row, i) =>
        JSON.stringify({ ...row, v: "base" }) === JSON.stringify(rows[i])) }];
  }));
  const fragmented = Object.fromEntries(["base", "commits-10x2", "commits-20x1"].map(view => {
    const rows = select(predictions, view, COHORT_RUNS);
    const { counts, metrics } = compareGrid(rows, truth);
    return [view === "base" ? "commits-1x20" : view, { counts, metrics, ...confusionFor(rows, truth), reasons: reasons(rows, truth) }];
  }));
  const longRows = select(predictions, "long", LONG_BUDGET);
  const { counts, metrics } = compareGrid(longRows, truth);
  const perTest = [...labels].map(([id, label]) => ({ id: label.id, truth: label.classification, mechanism: label.rootCause,
    byBudget: Object.fromEntries(BUDGETS.map(k => {
      const rows = select(predictions, "base", k).filter(row => row.t === id);
      return [k, { cohorts: rows.length, failureShare: rows.reduce((sum, row) => sum + row.f, 0) / (rows.length * k),
        ...Object.fromEntries(DETECTORS.map(d => [d, rows.filter(row => flags(row)[d]).length])) }];
    })) }));
  return { budgets, fragmented, long: { k: LONG_BUDGET, histories: new Set(longRows.map(row => row.h)).size, counts, metrics,
    ...confusionFor(longRows, truth), reasons: reasons(longRows, truth) }, perTest };
}

export function evaluateOverlay(predictions: readonly Prediction[], labels: ReadonlyMap<string, Label>, replicates: number = OVERLAY.replicates) {
  const truth = new Map([...labels].map(([id, label]) => [id, label.classification]));
  return Object.fromEntries(BUDGETS.map(k => {
    const rows = select(predictions, "base", k);
    return [k, { ...compareGrid(rows, truth), ...confusionFor(rows, truth, replicates),
      falseAlarmsByTruth: Object.fromEntries((["stable", "broken"] as const).map(kind => {
        const own = rows.filter(row => truth.get(row.t) === kind);
        return [kind, Object.fromEntries(DETECTORS.map(d => [d, own.filter(row => flags(row)[d]).length / own.length]))];
      })) }];
  }));
}

export function evaluateSimulation(predictions: readonly Prediction[], tests: readonly SimulatedTest[], regime: Regime) {
  const byId = new Map(tests.map(test => [`${test.h}/${test.t}`, test]));
  return Object.fromEntries([...BUDGETS, LONG_BUDGET].map(k => {
    const rows = select(predictions, "base", k);
    // A regression is stable until its breaking commit is inside the budget. It is never intermittent.
    const truth = new Map(tests.map(test => [`${test.h}/${test.t}`,
      (test.cause === "intermittent" ? "flaky" : test.brokenFrom !== null && test.brokenFrom <= k ? "broken" : "stable") as Truth]));
    const matrix = confusion(rows.map(row => ({ truth: truth.get(`${row.h}/${row.t}`)!, label: row.label })));
    const share = (own: Prediction[]) => ({ tests: own.length,
      ...Object.fromEntries(DETECTORS.map(d => [d, own.filter(row => flags(row)[d]).length / own.length])) });
    const cause = (row: Prediction) => byId.get(`${row.h}/${row.t}`)!;
    return [k, { ...compareClusters(rows, truth, regime.startsWith("outage")), matrix, coverage: coverage(matrix),
      falseAlarmsByCause: Object.fromEntries((["stable", "broken", "regression"] as const).map(kind => [kind, share(rows.filter(row => cause(row).cause === kind))])),
      recallByFailureRate: Object.fromEntries([...new Set(tests.flatMap(test => test.rate ?? []))].sort((a, b) => a - b)
        .map(rate => [rate, share(rows.filter(row => cause(row).rate === rate))])) }];
  }));
}

/** Success criteria from protocol.md. "Supported" needs the whole 95% interval below zero. */
export function criteria(overlays: Record<string, ReturnType<typeof evaluateOverlay>>, simulation: Record<string, ReturnType<typeof evaluateSimulation>>) {
  const check = (id: string, statement: string, difference: Interval) => ({ id, statement, difference,
    supported: difference.upper !== null && difference.upper < 0 });
  const overlayAt = (rate: number, k: number) => overlays[rate]![k]!.differences["flagged-b1"]!.falsePositiveRate;
  return [
    check("C1", "Primary: with 1% unmarked noise on the zoo, K = 10, the model raises fewer false alarms than B1", overlayAt(0.01, 10)),
    ...([[0.01, 20], [0.001, 10], [0.001, 20]] as const).map(([rate, k], i) =>
      check(`C2${"abc"[i]}`, `Secondary: the same with ${rate * 100}% noise, K = ${k}`, overlayAt(rate, k))),
    ...(["iid-0.001", "iid-0.01", "outage-unmarked"] as const).map((regime, i) =>
      check(`C3${"abc"[i]}`, `Secondary: simulation, ${regime}, K = 20, fewer false alarms than B1`, simulation[regime]![20]!.differences["flagged-b1"]!.falsePositiveRate)),
  ];
}
