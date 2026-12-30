import { it, expect } from "vitest";
import { betaQuantile, flakinessScore, scoreSensitivity } from "../../src/scoring/index.js";

// Multiply all likelihoods by 20 * (f+s+1)! * 1000^(f+s). Integer arithmetic
// until the final division, independent of log-factorials and log-sum-exp.
const factorial = [1n];
for (let i = 1; i <= 101; i++) factorial.push(factorial[i - 1]! * BigInt(i));
function reference(f: number, s: number) {
  const mass = factorial[f]! * factorial[s]! * 1000n ** BigInt(f + s);
  const rest = factorial[f + s + 1]! * (18n * 999n ** BigInt(s) + 999n ** BigInt(f));
  return Number(mass * 10n ** 18n / (mass + rest)) / 1e18;
}

it("matches exact v1 odds and every envelope, preserving the stable gate on the full grid", () => {
  let worst = 0, cases = 0, switches = 0;
  for (let s = 0; s <= 100; s++) {
    const scores = Array.from({ length: 101 - s }, (_, f) => {
      const value = flakinessScore(f, s);
      worst = Math.max(worst, Math.abs(value - reference(f, s)));
      return value;
    });
    const bandAllowsStable = scores.map((_, f) => betaQuantile(0.975, f + 1, s + 1) <= 0.1);
    for (let f = 0; f < scores.length; f++) {
      for (let u = 0; f + u < scores.length; u++) {
        const { min, max } = scoreSensitivity(f, s, u);
        const scenarios = scores.slice(f, f + u + 1);
        if (min !== Math.min(...scenarios) || max !== Math.max(...scenarios)) throw Error([f, s, u].join());
        // Only this predicate changed. Higher-priority decisions and streak handling are identical.
        if (bandAllowsStable[f + u] && (scores[f + u]! <= 0.05) !== (max <= 0.05)) switches++;
        cases++;
      }
    }
  }
  process.stdout.write("Exact odds verification " + JSON.stringify({ cases, worst, switches }) + "\n");
  expect(worst).toBeLessThan(1e-13);
  expect({ cases, switches }).toEqual({ cases: 176851, switches: 0 });
}, 30000);
