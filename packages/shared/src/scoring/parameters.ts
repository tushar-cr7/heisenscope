export const SCORING_PARAMETERS = Object.freeze({
  modelVersion: 1,
  epsilon: 0.001,
  priorStable: 0.9, priorBroken: 0.05, priorFlaky: 0.05,
  flakyThreshold: 0.95, brokenThreshold: 0.9, stableThreshold: 0.05,
  maxStableFailureRate: 0.1,
  minBrokenStreak: 2, minContradictions: 2,
  windowExecutions: 100, windowDays: 90,
  futureAllowanceMs: 600_000,
  tailProbability: 0.025,
} as const);
