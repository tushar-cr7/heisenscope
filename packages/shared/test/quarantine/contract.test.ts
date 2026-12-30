import { describe, expect, it } from "vitest";
import { quarantineRequestSchema, quarantineResponseSchema } from "../../src/quarantine/contract.js";

const time = "2026-12-28T10:00:00.000Z", id = "a".repeat(32), scope = "b".repeat(16);
const event = { revision: 1, action: "quarantine", at: time, operator: "Ada", credential: "c", reason: "Races with the stub.", evidence: null };
const answer = { repositoryId: "1", branch: "main", testId: id, scopeId: scope, asOf: time, quarantined: true, effect: "suppressing", revision: 1, history: [event] };

describe("quarantine contract", () => {
  it("accepts only a state that follows from the history", () => {
    expect(quarantineResponseSchema.safeParse(answer).success).toBe(true);
    for (const wrong of [{ revision: 2 }, { quarantined: false }, { effect: null }, { quarantined: false, effect: null }, { history: [] }, { history: [{ ...event, action: "release" }] }]) {
      expect(quarantineResponseSchema.safeParse({ ...answer, ...wrong }).success).toBe(false);
    }
  });
  it("needs evidence to quarantine and none to release", () => {
    const base = { branch: "main", scope, reason: "Races with the stub.", revision: 1 };
    expect(quarantineRequestSchema.safeParse({ action: "quarantine", ...base }).success).toBe(false);
    expect(quarantineRequestSchema.safeParse({ action: "quarantine", ...base, evidenceRevision: id }).success).toBe(true);
    expect(quarantineRequestSchema.safeParse({ action: "release", ...base }).success).toBe(true);
    expect(quarantineRequestSchema.safeParse({ action: "release", ...base, revision: 0 }).success).toBe(false);
  });
});
