import { readFileSync } from "node:fs";
import { BSON, type Db, type Document } from "mongodb";

export type Release = "382900f" | "5198d15" | "9917c3a";

interface Dump {
  seededAt: Date;
  collections: Record<string, { options: Document; indexes: (Document & { key: Document; name: string })[]; documents: (Document & { _id: unknown })[] }>;
}

/** Recreate the database that an earlier release left behind. The files hold what the code of that
 * commit itself created and stored. Times move with the present, so nothing has expired. */
export async function restoreRelease(db: Db, release: Release) {
  const dump = BSON.EJSON.parse(readFileSync(new URL(`fixtures/schema/${release}.json`, import.meta.url), "utf8"),
    { relaxed: false }) as Dump; // Keeps whole doubles doubles, which the validators check.
  const shift = Date.now() - +dump.seededAt;
  const current = (value: unknown): unknown => value instanceof Date ? new Date(+value + shift)
    : Array.isArray(value) ? value.map(current)
    : value?.constructor === Object ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, current(inner)])) : value;
  for (const [name, { options, indexes, documents }] of Object.entries(dump.collections)) {
    await db.createCollection(name, options);
    if (indexes.length) await db.collection(name).createIndexes(indexes);
    // The old validators check every row, so these are rows that the old release could store.
    // Its worker stopped a while ago.
    if (name === "scoring_workers") for (const row of documents) row.heartbeatAt = new Date(+row.heartbeatAt - 300_000);
    if (documents.length) await db.collection<Document & { _id: unknown }>(name).insertMany(documents.map(row => current(row) as Document & { _id: unknown }) as never);
  }
}

/** The schema that HS-207 and HS-208 used while they were developed. It was never committed, so it
 * is rebuilt here from the documents of that time: other indexes, scores without an epoch, and
 * failures filed under the series alone. */
export async function restoreUnreleased(db: Db) {
  await restoreRelease(db, "5198d15");
  const runs = db.collection("runs"), scores = db.collection("scores");
  for (const name of ["series_recent", "series_requests", "test_history"]) await runs.dropIndex(name);
  await runs.createIndexes([
    { key: { repoId: 1, variant: 1, workflow: 1, job: 1, executedAt: -1 }, name: "series_recent" },
    { key: { repoId: 1, seriesId: 1, scoringPendingAt: 1 }, name: "series_pending", partialFilterExpression: { scoringPendingAt: { $exists: true } } },
  ]);
  await scores.dropIndexes(["branch_test", "series_epoch"] as never);
  await scores.createIndexes([{ key: { repoId: 1, t: 1 }, name: "repo_test" }, { key: { repoId: 1, seriesId: 1, staleAfter: 1 }, name: "series_stale" }]);
  await db.command({ collMod: "scores", validator: {}, validationLevel: "off" });
  await scores.updateMany({}, { $unset: { epoch: "", generation: "" } });
  await db.collection("series_state").drop();
  const failures = db.collection<Document & { _id: unknown }>("scoring_failures"), old = await failures.find().toArray();
  await failures.drop();
  await db.createCollection("scoring_failures");
  await failures.insertMany(old.map(({ _id, repoId, failures: count, code, status, expiresAt }) => ({ _id: (_id as { seriesId: unknown }).seriesId, repoId, failures: count, code, status, expiresAt })) as never);
  await runs.updateMany({ scoringPendingAt: { $exists: true } }, { $unset: { scoringRevision: "" } });
}
