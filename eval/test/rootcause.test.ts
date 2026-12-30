import { expect, it } from "vitest";
import { clopperPearson } from "../src/rootcause.ts";
import { clopperPearson as modelInterval } from "../src/stats.ts";

it("agrees with the interval used by the other studies, and works beyond its table", () => {
  for (const [k, n] of [[0, 12], [3, 12], [12, 12], [7, 40]] as const) {
    const [low, high] = clopperPearson(k, n), [a, b] = modelInterval(k, n);
    expect(low).toBeCloseTo(a, 8);
    expect(high).toBeCloseTo(b, 8);
  }
  // Solved separately with exact fractions in Python.
  const [low, high] = clopperPearson(150, 300);
  expect(low).toBeCloseTo(0.4419977, 6);
  expect(high).toBeCloseTo(0.5580023, 6);
});
