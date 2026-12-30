import { describe, expect, it, vi } from "vitest";
import { createUploadKey, ingestRequestSchema, validateIngestRequest, normalizeFileHashes, LIMITS } from "../../src/ingest/contract.js";

const request = {
  schemaVersion: 1,
  metadata: {
    repository: "octo-org/shop", repositoryId: "123456789", runId: "50638971743",
    runAttempt: 1, uploadKey: "test/0/__heisenscope_upload", sha: "06866bb27de1d5353a1933b01dd9ef4ba8acd167",
    branch: "main", event: "push", workflow: "CI", job: "test", variant: "Linux;node=24",
    executedAt: "2026-12-19T13:51:51.000Z", durationMs: 973, testOutcome: "failure",
    pathPrefix: "packages/cart", fileHashes: [{ path: "packages/cart/tests/a.test.ts", blobSha: "a".repeat(40) }],
  },
  report: { format: "junit", framework: "vitest", xml: "<testsuite/>" },
};

describe("ingestion contract", () => {
  it("creates retry-stable, distinct job, shard, step and repeated execution keys", () => {
    const coords = { job: "test", jobIndex: 0, step: "__heisenscope_upload", executionIndex: 17 };
    const base = createUploadKey(coords);
    expect(base).toBe("test/0/__heisenscope_upload/17");
    expect(createUploadKey({ ...coords })).toBe(base);
    const others = [
      { ...coords, job: "build" }, { ...coords, jobIndex: 1 }, { ...coords, step: "other" },
      { ...coords, executionIndex: 18 }, { job: coords.job, jobIndex: 0, step: coords.step },
    ];
    expect(new Set([base, ...others.map(createUploadKey)]).size).toBe(6);
    expect(() => createUploadKey({ ...coords, job: "test/0" })).toThrow();
  });
  it("accepts the ADR example and returns canonical schema key order", () => {
    expect(ingestRequestSchema.parse(request)).toEqual(request);
    expect(ingestRequestSchema.parse({ report: request.report, metadata: request.metadata, schemaVersion: 1 }))
      .toEqual(ingestRequestSchema.parse(request));
  });

  it.each([
    ["repository", "missing-slash"], ["repository", "x".repeat(140) + "/r"],
    ["repositoryId", "01"], ["repositoryId", "0"], ["repositoryId", "1".repeat(21)],
    ["runId", "0"], ["runId", "1".repeat(21)], ["runAttempt", 0], ["runAttempt", 1001], ["runAttempt", 1.1],
    ["uploadKey", ""], ["uploadKey", "a".repeat(201)], ["uploadKey", "a b"],
    ["sha", "A".repeat(40)], ["sha", "a".repeat(39)],
    ["branch", ""], ["branch", "b".repeat(257)], ["event", ""], ["event", "e".repeat(257)],
    ["workflowPath", ".github/workflows/../ci.yml"], ["workflowPath", "other/.github/workflows/a.yml"],
    ["workflowPath", ".github/workflows/a.yml@main"], ["workflowPath", ".github/workflows/a.txt"],
    ["workflowPath", ".github/workflows/sub/a.yaml"], ["workflowPath", ".github/workflows/cafe\u0301.yml"],
    ["workflowCallId", "without-path"], ["workflow", ""], ["workflow", "w".repeat(257)], ["job", ""], ["job", "j".repeat(257)],
    ["variant", "v".repeat(257)], ["branch", "main\0"], ["durationMs", -1], ["durationMs", 86400001],
    ["durationMs", 1.5], ["executedAt", "not-date"], ["executedAt", "2099-01-01T00:00:00Z"],
    ["executedAt", "2026-12-19T13:51:51+01:00"], ["testOutcome", "unknown"], ["testOutcome", undefined],
    ["pathPrefix", "../escape"], ["pathPrefix", "C:\\absolute"], ["pathPrefix", "x".repeat(LIMITS.identityChars + 1)],
    ["fileHashes", [{ path: "../a", blobSha: "a".repeat(40) }]],
    ["fileHashes", [{ path: { $ne: null }, blobSha: "a".repeat(40) }]],
    ["fileHashes", [{ path: "a", blobSha: { $ne: null } }]],
    ["fileHashes", [{ path: "a", blobSha: "a".repeat(39) }]],
    ["fileHashes", Array.from({ length: 5001 }, () => ({ path: "a", blobSha: "a".repeat(40) }))],
  ])("rejects invalid metadata %s", (field, value) => {
    expect(ingestRequestSchema.safeParse({ ...request, metadata: { ...request.metadata, [field as string]: value } }).success).toBe(false);
  });

  it("accepts inclusive boundaries and optional empty variant", () => {
    expect(ingestRequestSchema.safeParse({ ...request, metadata: {
      ...request.metadata, repository: "a/" + "b".repeat(138), repositoryId: "9".repeat(20),
      runId: "9".repeat(20), runAttempt: 1000, uploadKey: "a".repeat(200), branch: "b".repeat(256),
      workflow: "w".repeat(256), job: "j".repeat(256), event: "e".repeat(256), variant: "", durationMs: 86400000,
      fileHashes: Array.from({ length: 5000 }, (_, i) => ({ path: "a" + i, blobSha: "a".repeat(40) })),
    } }).success).toBe(true);
  });

  it("accepts the exact future time boundary", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-21T13:00:00Z"));
      expect(ingestRequestSchema.safeParse({ ...request, metadata: {
        ...request.metadata, executedAt: "2026-12-21T13:10:00Z",
      } }).success).toBe(true);
      expect(ingestRequestSchema.safeParse({ ...request, metadata: {
        ...request.metadata, executedAt: "2026-12-21T13:10:00.001Z",
      } }).success).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("normalizes file-hash aliases and rejects conflicting normalized paths", () => {
    const hash = "a".repeat(40);
    const entries = [
      { path: "tests\\cafe\u0301.test.ts", blobSha: hash },
      { path: "./tests/café.test.ts", blobSha: hash },
      { path: "tests/other/../café.test.ts", blobSha: hash },
    ];
    expect(normalizeFileHashes(entries)).toEqual([{ path: "tests/café.test.ts", blobSha: hash }]);
    const conflicting = [...entries, { path: "tests/café.test.ts", blobSha: "b".repeat(40) }];
    expect(ingestRequestSchema.safeParse({ ...request, metadata: { ...request.metadata, fileHashes: conflicting } }).success).toBe(false);
    for (const path of ["../escape.js", "C:\\tests\\x.js", "/tests/x.js"]) {
      expect(ingestRequestSchema.safeParse({ ...request, metadata: {
        ...request.metadata, fileHashes: [{ path, blobSha: hash }],
      } }).success).toBe(false);
    }
  });

  it.each(Object.entries(request.metadata).filter(([, v]) => typeof v === "string").map(([k]) => k))(
    "rejects operator objects in %s", (field) => {
      expect(ingestRequestSchema.safeParse({ ...request, metadata: { ...request.metadata, [field]: { $ne: null } } }).success).toBe(false);
    },
  );

  it("rejects unknown keys at all levels and exposes only safe details", () => {
    for (const input of [
      { ...request, seed: 1 },
      { ...request, metadata: { ...request.metadata, "fake-secret-key": "fake-secret-value" } },
      { ...request, report: { ...request.report, mode: "flaky" } },
      { ...request, metadata: { ...request.metadata, fileHashes: [{ path: "a", blobSha: "a".repeat(40), label: true }] } },
    ]) {
      const result = validateIngestRequest(input);
      expect(result.success).toBe(false);
      expect(JSON.stringify(result)).not.toContain("fake-secret");
    }
  });

  it("bounds report fields, XML bytes and schema version", () => {
    for (const report of [
      { ...request.report, framework: "other" }, { ...request.report, format: "json" },
      { ...request.report, framework: { $ne: null } }, { ...request.report, format: { $ne: null } },
      { ...request.report, xml: { $ne: null } }, { ...request.report, xml: "é".repeat(LIMITS.bodyBytes / 2 + 1) },
    ]) expect(ingestRequestSchema.safeParse({ ...request, report }).success).toBe(false);
    expect(ingestRequestSchema.safeParse({ ...request, schemaVersion: 2 }).success).toBe(false);
  });
});
