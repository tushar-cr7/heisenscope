import { describe, expect, it } from "vitest";
import { testResponseSchema, testsQuerySchema, testsResponseSchema } from "../../src/dashboard/contract.js";

const current = {
  testId: "a".repeat(32), identity: null, scopeId: "b".repeat(16), scope: { workflow: "CI", job: "unit" }, status: "current", classification: "flaky",
  reason: "SAME_COMMIT_CONTRADICTION", score: 0.97, quarantineEligible: true, previous: null, historicalFlaky: false, pendingUploads: 0, pendingSince: null, environments: [],
};
const response = (item: object) => ({
  repositoryId: "1", branch: "main", next: null, items: [item],
  summary: { asOf: "2026-12-26T12:00:00.000Z", lastUploadAt: null, modelVersion: 1, pendingUploads: 0, quarantineEligible: 0,
    counts: { total: 1, current: 1, pending: 0, incomplete: 0, historical: 0, unavailable: 0 }, classifications: { broken: 0, flaky: 1, stable: 0, unknown: 0 } },
});
const accepts = (item: object) => testsResponseSchema.safeParse(response(item)).success;

describe("dashboard contract", () => {
  it.each(["pending", "incomplete", "historical", "unavailable"])("allows no decision on %s evidence", status => {
    const withheld = { ...current, status, classification: "unknown", score: null, quarantineEligible: false };
    expect(accepts(withheld)).toBe(true);
    for (const decision of [{ classification: "flaky" }, { score: 0.97 }, { quarantineEligible: true }]) expect(accepts({ ...withheld, ...decision })).toBe(false);
  });

  it("allows quarantine for a current flaky test only", () => {
    expect(accepts(current)).toBe(true);
    for (const classification of ["broken", "stable", "unknown"]) expect(accepts({ ...current, classification })).toBe(false);
  });

  it("allows no label in the list of workflows and jobs unless current", () => {
    const list = (status: string, classification: string) => testResponseSchema.safeParse({
      repositoryId: "1", branch: "main", asOf: "2026-12-26T12:00:00.000Z", pendingUploads: 0, testId: "a".repeat(32), identity: null, standing: null,
      scopes: [{ scopeId: "b".repeat(16), scope: { workflow: "CI", job: "unit" }, status, classification, reason: null }], scopeCount: 1, next: null,
    }).success;
    expect(list("current", "flaky")).toBe(true);
    expect(list("pending", "unknown")).toBe(true);
    expect(list("pending", "flaky")).toBe(false);
  });

  it("limits what a query may ask", () => {
    expect(testsQuerySchema.parse({ branch: "main" })).toEqual({ branch: "main", limit: 50 });
    for (const query of [{}, { branch: "main", limit: "101" }, { branch: "main", limit: "1e2" }, { branch: ["main"] }, { branch: "main", search: "x" }]) {
      expect(testsQuerySchema.safeParse(query).success).toBe(false);
    }
  });
});
