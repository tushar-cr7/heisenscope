// Builds the injected-failure arms. Truth is assigned and written before any outcome is drawn,
// and faults are drawn from their own streams, independent of every detector.
import { INJECTION_SEED, OVERLAY, REGIMES, REPOSITORY_ID, SIMULATION as S, type Regime, type Split } from "./config.ts";
import { toSeries, type Series, type ZooExecution } from "./detect.ts";
import { shuffle, stream } from "./random.ts";

export type FaultEvent = [history: string, test: string, execution: number];

/** Arm A. Turn recorded passes into unmarked failures. The input series are not modified. */
export function overlay(executions: readonly ZooExecution[], rate: number, split: Split, replicates: number = OVERLAY.replicates) {
  const clean = toSeries(executions, REPOSITORY_ID), series: Series[] = [], events: FaultEvent[] = [];
  for (let r = 0; r < replicates; r++) {
    for (const row of clean) {
      // The same draws serve every rate, so a higher rate adds faults to those of a lower one.
      const random = stream(`${INJECTION_SEED[split]}/overlay/${r}/${row.h}/${row.t}`);
      const h = `n${String(r).padStart(3, "0")}-${row.h}`;
      let o = "";
      for (const [i, outcome] of [...row.o].entries()) {
        const hit = random() < rate && outcome === "P";
        if (hit) events.push([h, row.t, i + 1]);
        o += hit ? "F" : outcome;
      }
      series.push({ h, t: row.t, o, hash: row.hash! });
    }
  }
  return { series, events };
}

export interface SimulatedTest {
  h: string; t: string;
  cause: "stable" | "broken" | "regression" | "intermittent";
  rate: number | null;          // failure probability of an intermittent test
  brokenFrom: number | null;    // first failing execution, 1-based
}

/** Arm B, step 1. Classes are shuffled before IDs are given, so an ID says nothing about its class. */
export function assignTruth(split: Split, repositories: number = S.repositories): SimulatedTest[] {
  const tests: SimulatedTest[] = [];
  for (let r = 0; r < repositories; r++) {
    const random = stream(`${INJECTION_SEED[split]}/truth/${r}`);
    const kinds: Omit<SimulatedTest, "h" | "t">[] = [
      ...Array.from({ length: S.stable }, () => ({ cause: "stable" as const, rate: null, brokenFrom: null })),
      ...Array.from({ length: S.broken }, () => ({ cause: "broken" as const, rate: null, brokenFrom: 1 })),
      ...Array.from({ length: S.regression }, () => ({ cause: "regression" as const, rate: null,
        brokenFrom: (1 + Math.floor(random() * 3)) * S.runsPerCommit + 1 })),
      ...S.intermittentRates.map(rate => ({ cause: "intermittent" as const, rate, brokenFrom: null })),
    ];
    for (const [i, kind] of shuffle(kinds, random).entries()) {
      tests.push({ h: `r${String(r).padStart(3, "0")}`, t: `t${String(i).padStart(2, "0")}`, ...kind });
    }
  }
  return tests;
}

/** Arm B, step 2. Underlying outcomes are shared by all regimes; only the faults differ. */
export function simulate(tests: readonly SimulatedTest[], regime: Regime, split: Split) {
  const seed = INJECTION_SEED[split], events: FaultEvent[] = [];
  const outages = new Map<string, boolean[]>();
  const rate = regime.startsWith("iid-") ? Number(regime.slice(4)) : 0;
  const series = tests.map((test): Series => {
    const genuine = stream(`${seed}/outcome/${test.h}/${test.t}`), fault = stream(`${seed}/fault/${test.h}/${test.t}`);
    let hit = outages.get(test.h);
    if (!hit) {
      const random = stream(`${seed}/outage/${test.h}`);
      outages.set(test.h, hit = Array.from({ length: S.executions }, () => random() < S.outageRate));
    }
    let o = "", x = "";
    for (let i = 0; i < S.executions; i++) {
      const u = genuine(), v = fault();
      const fails = test.rate !== null ? u < test.rate : test.brokenFrom !== null && i + 1 >= test.brokenFrom;
      const faulty = regime.startsWith("outage") ? hit[i]! && v < S.outageFailure : v < rate;
      if (!fails && faulty) events.push([test.h, test.t, i + 1]);
      o += fails || faulty ? "F" : "P";
      x += regime === "outage-marked" && hit[i] ? "i" : ".";
    }
    return regime === "outage-marked" ? { h: test.h, t: test.t, o, x } : { h: test.h, t: test.t, o };
  });
  return { series, events };
}

export { REGIMES };
