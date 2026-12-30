import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SCORING_PARAMETERS } from "@heisenscope/shared/scoring";
import { BUDGETS, COHORT_RUNS, REPOSITORY_ID, SPLITS } from "../src/config.ts";
import { joinHistories, observations, predict, predictAll, toSeries, type Series, type View, type ZooExecution } from "../src/detect.ts";
import { at, evalRoot, hashFile, readJson, readLines, sha256 } from "../src/files.ts";
import { SCORING_TREE } from "../src/freeze.ts";

const view = (k: number, perCommit = 0): View => ({ name: "base", k, perCommit, policy: "commit" });
const series = (o: string, x?: string): Series => ({ h: "h", t: "t", o, ...(x ? { x } : {}) });
const development = readLines<ZooExecution>(at("data", "development", "inputs.ndjson.gz")).rows;
const repository = path.join(evalRoot, "..");

/** Exact probability of an event over all outcome strings of length k, by counts. */
function probability(k: number, rate: number, event: (failures: number) => boolean) {
  let sum = 0, choose = 1;
  for (let f = 0; f <= k; f++) {
    if (event(f)) sum += choose * rate ** f * (1 - rate) ** (k - f);
    choose = choose * (k - f) / (f + 1);
  }
  return sum;
}

describe("detector input", () => {
  it("contains only the allowlisted fields", () => {
    for (const run of development) {
      expect(Object.keys(run).sort()).toEqual(["fileHashes", "history", "index", "sha", "stepOutcome", "xml"]);
      expect(run.history).toMatch(/^h\d\d$/);
    }
  });

  it("carries no label, cause, seed, mode or experiment ID", () => {
    const labels = readJson<{ rootCause: string; explanation: string }[]>(at("data", "truth", "zoo-labels.json"));
    const causes = [...new Set(labels.map(label => label.rootCause))].filter(cause => cause.includes("_"));
    const text = development.map(run => JSON.stringify(run)).join("\n");
    for (const word of [...causes, ...labels.map(label => label.explanation), "rootCause", "classification", "jestSeed", "experimentId", "holdout"]) {
      expect(text.includes(word), word).toBe(false);
    }
    expect(text).not.toMatch(/\b[23]000\d{3}\b/);
  });

  it("gives the scorer opaque test keys and no names", () => {
    const [first] = toSeries(development.slice(0, 3), REPOSITORY_ID);
    expect(first!.t).toMatch(/^[0-9a-f]{32}$/);
    expect(Object.keys(first!).sort()).toEqual(["h", "hash", "ms", "o", "t"]);
    expect(Object.keys(observations(first!, 3, 0)[0]!)).not.toContain("name");
  });

  it("rejects reordered or missing executions", () => {
    expect(() => toSeries([development[1]!, development[0]!], REPOSITORY_ID)).toThrow(/out of order/);
    expect(() => predict(series("PP"), view(3))).toThrow(/shorter/);
  });
});

describe("isolation", () => {
  it("does not import evaluation code or read labels on the detector side", () => {
    const allowed = { "detect.ts": [], "detect-cli.ts": ["./config.ts", "./detect.ts", "./files.ts"], "files.ts": [], "config.ts": [] };
    for (const [file, imports] of Object.entries(allowed)) {
      const source = readFileSync(at("src", file), "utf8");
      expect([...source.matchAll(/from "(\.[^"]+)"/g)].map(match => match[1]).sort()).toEqual(imports);
    }
  });

  it("refuses to run without the permission model, or when it could read labels", () => {
    const input = at("data", "development", "inputs.ndjson.gz"), args = [at("src", "detect-cli.ts"), "zoo", input, at(".work", "never.gz")];
    const open = spawnSync(process.execPath, args, { encoding: "utf8" });
    expect(open.status).not.toBe(0);
    expect(open.stderr).toMatch(/permission model/);
    const broad = spawnSync(process.execPath, ["--permission", "--allow-fs-read=*", ...args], { encoding: "utf8" });
    expect(broad.status).not.toBe(0);
    expect(broad.stderr).toMatch(/can read/);
    expect(existsSync(at(".work", "never.gz"))).toBe(false);
  });
});

describe("detection", () => {
  it("uses the first K executions, so budgets are nested", () => {
    expect(predict(series("PFPFFFFFFF"), view(3))).toEqual(predict(series("PFPPPPPPPP"), view(3)));
  });

  it("is deterministic, and the cache changes nothing", () => {
    const rows = toSeries(development.slice(0, 40), REPOSITORY_ID), views = BUDGETS.map(k => view(k));
    const direct = views.flatMap(v => rows.map(row => predict(row, v)));
    expect(predictAll(rows, views)).toEqual(direct);
    expect(predictAll(rows, views)).toEqual(predictAll(structuredClone(rows), views));
  });

  // Independent values: the exact table in ADR-005, "What detection can and cannot achieve".
  it.each([[0.05, 10, 0.40, 0.09], [0.1, 20, 0.88, 0.32], [0.3, 5, 0.83, 0.47], [0.3, 10, 0.97, 0.85], [0.5, 3, 0.75, 0.38]])(
    "matches the ADR's exact detection probability at rate %d and K = %d", (rate, k, contradiction, flaky) => {
      const by = Array.from({ length: k + 1 }, (_, f) => predict(series("F".repeat(f) + "P".repeat(k - f)), view(k)));
      const rounding = 0.005 + 1e-9; // the table has two decimals
      expect(Math.abs(probability(k, rate, f => by[f]!.b2) - contradiction)).toBeLessThanOrEqual(rounding);
      expect(Math.abs(probability(k, rate, f => by[f]!.label === "flaky") - flaky)).toBeLessThanOrEqual(rounding);
    });

  it("separates B1 from B2 by order, and neither crosses commits", () => {
    expect(predict(series("FPP"), view(3))).toMatchObject({ b1: "flagged", b2: true });
    expect(predict(series("PPF"), view(3))).toMatchObject({ b1: "not_flagged", b2: true });
    expect(predict(series("FPFPFPFPFP"), view(10, 1))).toMatchObject({ b1: "no_reruns", b2: false });
  });

  it("keeps marked infrastructure failures out of the model and of both baselines", () => {
    expect(predict(series("FPFPP", "i.i.."), view(5))).toMatchObject({ b1: "not_flagged", b2: false, label: "unknown" });
    expect(predict(series("FPFPP"), view(5))).toMatchObject({ b1: "flagged", b2: true, label: "flaky" });
  });

  it("joins cohorts in order without changing outcomes", () => {
    const parts = ["PF", "FP", "PP", "FF"].map((o, i): Series => ({ h: `h0${i}`, t: "t", o, hash: "x" }));
    expect(joinHistories(parts, 4).map(row => row.o)).toEqual(["PFFP", "PPFF"]);
    expect(() => joinHistories(parts, 3)).toThrow();
  });
});

describe("frozen evidence", () => {
  it("uses model v1 exactly as released", () => {
    expect(SCORING_PARAMETERS).toMatchObject({ modelVersion: 1, epsilon: 0.001, priorStable: 0.9, priorBroken: 0.05, priorFlaky: 0.05,
      flakyThreshold: 0.95, brokenThreshold: 0.9, stableThreshold: 0.05, maxStableFailureRate: 0.1, windowExecutions: 100 });
    for (const name of ["parameters", "model", "evidence", "score", "baseline"]) {
      const file = `packages/shared/src/scoring/${name}.ts`;
      const released = execFileSync("git", ["show", `${SCORING_TREE}:${name}.ts`], { cwd: repository });
      expect(sha256(released), name).toBe(hashFile(path.join(repository, file)));
    }
  });

  it("leaves the 50 inspected reference reports untouched and out of every split", () => {
    const directory = "packages/shared/test/junit/fixtures/zoo", files = readdirSync(path.join(repository, directory)).sort();
    expect(files).toHaveLength(50);
    const tree = execFileSync("git", ["ls-tree", "032dc5ecb3b9df9422a2b9d86f97746fc8d08952"], { cwd: repository, encoding: "utf8" });
    const reference = new Set<string>();
    for (const file of files) {
      const blob = execFileSync("git", ["hash-object", `${directory}/${file}`], { cwd: repository, encoding: "utf8" }).trim();
      expect(tree).toContain(blob);
      reference.add(hashFile(path.join(repository, directory, file)));
    }
    for (const split of Object.keys(SPLITS)) {
      const file = at("data", split, "inputs.ndjson.gz");
      if (!existsSync(file)) continue;
      for (const run of readLines<ZooExecution>(file).rows) expect(reference.has(sha256(run.xml))).toBe(false);
    }
  });

  it("allocates disjoint seed blocks that avoid every inspected range", () => {
    const blocks = Object.values(SPLITS).map(s => [s.baseSeed, s.baseSeed + s.cohorts * COHORT_RUNS - 1] as const);
    expect(blocks).toEqual([[2_000_000, 2_000_199], [3_000_000, 3_000_399]]);
    for (const [low, high] of [...blocks]) {
      for (const [a, b] of [[1_052_026, 1_052_075], [4_000_000, 4_000_001], [5_000_000, 5_000_199]] as const) {
        expect(high < a || low > b).toBe(true);
      }
    }
  });

  it.each(Object.entries(SPLITS))("%s evidence matches its manifest", (split, plan) => {
    const file = at("data", split, "inputs.ndjson.gz");
    if (!existsSync(file)) return expect(split).toBe("heldout"); // not generated yet
    const manifest = readJson<{ inputsSha256: string; cohorts: { firstSeed: number; lastSeed: number }[] }>(at("data", "manifests", `${split}.json`));
    const { rows, sha256: digest } = readLines<ZooExecution>(file);
    expect(digest).toBe(manifest.inputsSha256);
    expect(rows).toHaveLength(plan.cohorts * COHORT_RUNS);
    expect(manifest.cohorts.map(cohort => [cohort.firstSeed, cohort.lastSeed]))
      .toEqual(Array.from({ length: plan.cohorts }, (_, i) => [plan.baseSeed + 20 * i, plan.baseSeed + 20 * i + 19]));
  });
});
