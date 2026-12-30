import { createHash } from "node:crypto";
import type { ObjectId } from "mongodb";
import { comparisonScope } from "./context.js";
import type { TestStanding } from "./read.js";

export const digest = (value: unknown, length = 16) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, length);

/** Public name of one workflow and job on one branch of one repository. */
export const scopeIdOf = (repoId: ObjectId, branch: string, scope: NonNullable<TestStanding["scope"]>) =>
  digest(comparisonScope({ repoId, branch, variant: "", ...scope }));

/** Names the evidence that makes a standing eligible for quarantine, and null if nothing does. Another
 * counted report, score or environment gives another name, so a decision can say what it rests on. */
export function evidenceRevision(repoId: ObjectId, branch: string, item: TestStanding): string | null {
  if (!item.quarantineEligible || !item.scope) return null;
  const { t, scope, classification, reason, score, series } = item;
  return digest(["evidence-v1", scopeIdOf(repoId, branch, scope), t.toString("hex"), classification, reason, score,
    series.filter(row => row.current).map(row => [row.seriesId.toString("hex"), row.classification, row.reason, row.score, row.evidence, row.latest, row.windowTo])
      .sort(([a], [b]) => a! < b! ? -1 : 1)], 32);
}
