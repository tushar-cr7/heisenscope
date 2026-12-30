import { expect, it } from "vitest";
import { SCORING_PARAMETERS as p, flakinessScore, brokenProbability, betaQuantile } from "../../src/scoring/index.js";

// Independently checked with integer odds using (n+1)*choose(n,F) and SciPy betaincinv.
it("normalizes the frozen v1 priors", () => {
  expect(p.priorStable + p.priorFlaky + p.priorBroken).toBe(1);
  expect(Object.isFrozen(p)).toBe(true);
  expect(p.modelVersion).toBe(1);
});

it.each([
  [0, 0, 0.05],
  [0, 3, 0.0137392426],
  [0, 10, 0.0050753979],
  [0, 35, 0.0015956564],
  [0, 100, 0.0006075659],
  [1, 1, 0.8977579393],
  [1, 2, 0.8226524229],
  [1, 4, 0.650261337],
  [1, 9, 0.3375811035],
  [1, 99, 0.0060366108],
  [2, 1, 0.9879550535],
  [2, 16, 0.9510268406],
  [2, 17, 0.9429320455],
  [3, 7, 0.9999764064],
  [3, 57, 0.9657256718],
  [3, 63, 0.9507371486],
  [3, 64, 0.9478683432],
  [3, 97, 0.7894019094],
  [4, 96, 0.9935657324],
  [5, 1, 0.9598859629],
  [6, 1, 0.9472703487],
  [9, 1, 0.9017019121],
])("score(%i, %i)", (f, s, value) => {
  expect(Math.abs(flakinessScore(f, s) - value)).toBeLessThan(1e-9);
});

it.each([
  [0, 0, 0, 0],
  [0, 0, 1, 0.6585365854],
  [0, 0, 3, 0.7995193158],
  [0, 0, 8, 0.8992773299],
  [0, 0, 9, 0.9083439889],
  [0, 0, 10, 0.9158992026],
  [0, 10, 1, 0.9737415207],
  [0, 10, 2, 0.9987438473],
  [0, 10, 4, 0.9999290752],
  [3, 7, 2, 0.2906369311],
  [3, 7, 6, 0.8851651477],
  [3, 7, 7, 0.932708913],
  [20, 60, 2, 0.436237802],
])("broken(%i, %i, %i)", (f, s, m, value) => {
  expect(Math.abs(brokenProbability(f, s, m) - value)).toBeLessThan(1e-9);
});

it.each([
  [4, 8, 0.109263, 0.609743],
  [1, 4, 0.006309, 0.602365],
  [1, 101, 0.000251, 0.035865],
  [11, 1, 0.715086, 0.997701],
  [2, 2, 0.094299, 0.905701],
  [2, 3, 0.067586, 0.80588],
  [34, 67, 0.248224, 0.431173],
])("Beta(%i, %i)", (a, b, lo, hi) => {
  expect(Math.abs(betaQuantile(0.025, a, b) - lo)).toBeLessThan(1e-6);
  expect(Math.abs(betaQuantile(0.975, a, b) - hi)).toBeLessThan(1e-6);
});

it("checks the entire v1 window and the numerical table edge", () => {
  for (let f = 0; f <= 100; f++) {
    for (let s = 0; s <= 100 - f; s++) {
      const score = flakinessScore(f, s);
      expect(score >= 0 && score <= 1).toBe(true);
      if (score >= 0.95) expect(f >= 2 && s >= 1).toBe(true);
      if (f === 1 && s >= 1) expect(flakinessScore(f, s + 1)).toBeLessThanOrEqual(score);
    }
  }
  expect(flakinessScore(128, 127)).toBe(1);
  expect(brokenProbability(0, 0, 255)).toBeGreaterThan(0.99);
  expect(betaQuantile(0.5, 128, 128)).toBeCloseTo(0.5, 12);
  expect(betaQuantile(0, 1, 2)).toBe(0);
  expect(betaQuantile(1, 1, 2)).toBe(1);
});

it.each([-1, 0.5, NaN, Infinity, 256])("rejects invalid counts %s", (x) => {
  expect(() => flakinessScore(x, 0)).toThrow(RangeError);
  expect(() => brokenProbability(0, x, 0)).toThrow(RangeError);
  expect(() => brokenProbability(0, 0, x)).toThrow(RangeError);
  expect(() => betaQuantile(0.5, x, 2)).toThrow(RangeError);
});

it("validates probabilities, shapes and combined sums", () => {
  for (const p of [-0.1, 1.1, Infinity, NaN]) expect(() => betaQuantile(p, 2, 2)).toThrow(RangeError);
  expect(() => betaQuantile(0.5, 1, 0)).toThrow(RangeError);
  expect(() => brokenProbability(100, 100, 56)).toThrow(RangeError);
});
