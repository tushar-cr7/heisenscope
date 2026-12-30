// Frozen protocol constants (HS-301). Changing any of these after the freeze makes the held-out
// cohorts exploratory. See ../protocol.md.
export const BUDGETS = [3, 5, 10, 20] as const;
export const LONG_BUDGET = 100;
export const COHORT_RUNS = 20;

export const ZOO = {
  commit: "b4d61ad11afec60207f88475387ee3fd9cc36c87",
  labelsSha256: "0ab1ce3433531fda0eb1df503e3bc3ab5df4da1bdd4a67c5ebaca784176a02bd",
} as const;

export const SPLITS = {
  development: { mode: "ordinary", baseSeed: 2_000_000, cohorts: 10 },
  heldout: { mode: "holdout", baseSeed: 3_000_000, cohorts: 20 },
} as const;
export type Split = keyof typeof SPLITS;

export const BOOTSTRAP = { resamples: 10_000, seed: "HS-301/bootstrap/v1" } as const;

/** Arm A: unmarked infrastructure failures laid over the recorded zoo outcomes. */
export const OVERLAY = { rates: [0.001, 0.01], replicates: 50 } as const;

/** Arm B: simulated repositories whose classes are assigned before any outcome is drawn. */
export const SIMULATION = {
  repositories: 200,
  stable: 30, broken: 2, regression: 3,
  intermittentRates: [0.01, 0.05, 0.1, 0.3, 0.5],
  runsPerCommit: 5, executions: 100,
  outageRate: 0.02, outageFailure: 0.5,
} as const;
export const REGIMES = ["none", "iid-0.001", "iid-0.01", "outage-unmarked", "outage-marked"] as const;
export type Regime = (typeof REGIMES)[number];

/** Seeds for injected faults and simulated outcomes, one namespace per split. */
export const INJECTION_SEED: Record<Split, string> = {
  development: "HS-301/injection/development/v1",
  heldout: "HS-301/injection/evaluation/v1",
};

export const PREVALENCES = [0.01, 0.05, 0.16] as const;
export const REPOSITORY_ID = "1"; // placeholder used only to derive opaque test keys
