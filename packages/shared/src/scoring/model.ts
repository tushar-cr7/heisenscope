import { SCORING_PARAMETERS as p } from "./parameters.js";

const logFactorial = new Float64Array(257);
for (let i = 1; i < logFactorial.length; i++) logFactorial[i] = logFactorial[i - 1]! + Math.log(i);
const logNoise = Math.log(p.epsilon);
const logUsual = Math.log1p(-p.epsilon);

function checkCounts(...counts: number[]) {
  let total = 1; // largest factorial is (F + S + m + 1)!
  for (const n of counts) {
    if (!Number.isInteger(n) || n < 0) throw new RangeError("Expected non-negative integer counts");
    total += n;
  }
  if (total >= logFactorial.length) throw new RangeError("Counts exceed the factorial table");
}

function logAdd(x: number, y: number) {
  return Math.max(x, y) + Math.log1p(Math.exp(-Math.abs(x - y)));
}

function logBetaEvidence(f: number, s: number) {
  return logFactorial[f]! + logFactorial[s]! - logFactorial[f + s + 1]!;
}

function weights(f: number, s: number) {
  return {
    stable: Math.log(p.priorStable) + f * logNoise + s * logUsual,
    broken: Math.log(p.priorBroken) + f * logUsual + s * logNoise,
    flaky: Math.log(p.priorFlaky) + logBetaEvidence(f, s),
  };
}

/** Posterior mass of the intermittent hypothesis for the supplied counts. */
export function flakinessScore(failures: number, passes: number): number {
  checkCounts(failures, passes);
  if (!failures && !passes) return p.priorFlaky;
  const { stable, broken, flaky } = weights(failures, passes);
  return Math.exp(flaky - logAdd(flaky, logAdd(stable, broken)));
}

/** Formula 3 uses pre-streak history, including unresolved failures. */
export function brokenProbability(failures: number, passes: number, streak: number): number {
  checkCounts(failures, passes, streak);
  if (!streak) return 0;
  const { stable, flaky } = weights(failures, passes);
  const predictive = logBetaEvidence(failures + streak, passes) - logBetaEvidence(failures, passes);
  const alternative = Math.log1p(-p.priorBroken) +
    logAdd(stable + streak * logNoise, flaky + predictive) - logAdd(stable, flaky);
  const broken = Math.log(p.priorBroken) + streak * logUsual;
  return Math.exp(broken - logAdd(broken, alternative));
}

export function betaQuantile(probability: number, a: number, b: number): number {
  checkCounts(a - 1, b - 1);
  if (!(probability >= 0 && probability <= 1)) throw new RangeError("Invalid probability");
  if (probability === 0 || probability === 1) return probability;
  // Reflect the upper tail to avoid subtracting nearly equal probabilities.
  if (probability > 0.5) return 1 - betaQuantile(1 - probability, b, a);
  const n = a + b - 1;
  const coefficients = new Float64Array(b);
  for (let j = a; j <= n; j++) {
    coefficients[j - a] = logFactorial[n]! - logFactorial[j]! - logFactorial[n - j]!;
  }
  let lo = 0, hi = 1;
  for (let step = 0; step < 60; step++) {
    const x = (lo + hi) / 2;
    const logX = Math.log(x), logOther = Math.log1p(-x);
    let cdf = 0;
    for (let j = a; j <= n; j++) {
      cdf += Math.exp(coefficients[j - a]! + j * logX + (n - j) * logOther);
    }
    if (cdf < probability) lo = x;
    else hi = x;
  }
  return (lo + hi) / 2;
}

/** k of U unresolved failures intermittent, U-k due to commit breakage. O(U) time, O(1) space. */
export function scoreSensitivity(f: number, s: number, u: number) {
  checkCounts(f, s, u);
  if (f + s + u > p.windowExecutions) throw new RangeError("Evidence exceeds the observation window");
  let min = flakinessScore(f, s), max = min;
  for (let k = 1; k <= u; k++) {
    const scenario = flakinessScore(f + k, s);
    min = Math.min(min, scenario);
    max = Math.max(max, scenario);
  }
  return { min, max };
}
