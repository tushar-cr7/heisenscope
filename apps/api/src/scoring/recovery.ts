import { Binary, ObjectId, type Db } from "mongodb";
import { collections, type ScoringKind } from "../db/collections.js";
import { deleteDerived, deleteFailures, type Confirm } from "../db/fence.js";
import { durable, majority } from "./context.js";
import { withPausedScoring } from "./activity.js";

const BATCH = 1_000;

/** Ask for every stored run of a series to be scored, pending or not. Each gets a new revision, so a
 * batch that read an earlier one cannot acknowledge it. Only runs that still have the revision read
 * here are changed: once a successor has asked again, a late write of this command matches none. */
async function requestSeries(db: Db, repoId: ObjectId, seriesId: Binary, confirm: Confirm): Promise<number> {
  const { runs } = collections(db);
  const seen = await runs.find({ repoId, seriesId }, { ...majority, hint: "series_recent", projection: { scoringRevision: 1 } }).toArray();
  let requested = 0;
  for (let i = 0; i < seen.length; i += BATCH) {
    const page = seen.slice(i, i + BATCH);
    await confirm();
    requested += (await runs.updateMany({
      repoId, seriesId, _id: { $in: page.map(run => run._id) },
      // null stands for a run stored before revisions existed.
      scoringRevision: { $in: page.map(run => run.scoringRevision ?? null) as ObjectId[] },
    }, [{ $set: { scoringPendingAt: { $ifNull: ["$scoringPendingAt", "$receivedAt"] }, scoringRevision: new ObjectId() } }], durable)).matchedCount;
  }
  return requested;
}

/** Rebuild one series from its retained runs.
 * Repairs a poisoned horizon and any other unusable derived state. Runs are never deleted. */
export async function resetSeries(db: Db, repoId: ObjectId, seriesId: Binary, drainTimeoutMs?: number, recover?: ObjectId) {
  return withPausedScoring(db, repoId, { kind: "reset", seriesId }, async confirm => {
    // Ask before deleting anything, so an interrupted reset can only cause extra scoring.
    await requestSeries(db, repoId, seriesId, confirm);
    const deletedScores = await deleteDerived(db, repoId, seriesId, confirm);
    // Ask again. A worker that was suspended until now may have read the first request, and could
    // still acknowledge it for scores that have just been deleted.
    return { requeuedRuns: await requestSeries(db, repoId, seriesId, confirm), deletedScores };
  }, { ...(drainTimeoutMs !== undefined && { drainTimeoutMs }), ...(recover && { recover }) });
}

export const FAILURE_PAGE = 200;
const LOOKUPS = 10;

/** One page of the failed work of one repository, in a stable order. `next` is the position to
 * continue from. Entries that fail or recover between two pages do not move the others. */
export async function listFailedSeries(db: Db, repoId: ObjectId, { limit = FAILURE_PAGE, after }: { limit?: number; after?: string } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > FAILURE_PAGE) throw new RangeError("Invalid page size");
  const [, series, kind] = after === undefined ? [] : /^([a-f0-9]{32}):(score|refresh)$/.exec(after) ?? [];
  if (after !== undefined && !series) throw new RangeError("Invalid page position");
  const { failures, runs } = collections(db);
  const rows = await failures.find({
    repoId, status: { $ne: "running" },
    ...(series && { _id: { $gt: { seriesId: new Binary(Buffer.from(series, "hex")), kind: kind as ScoringKind } } }),
  }, { ...majority, hint: "repo_failures", sort: { _id: 1 }, limit: limit + 1 }).toArray();
  const page = rows.slice(0, limit), entries = [];
  for (let i = 0; i < page.length; i += LOOKUPS) {
    entries.push(...await Promise.all(page.slice(i, i + LOOKUPS).map(async row => ({
      seriesId: row._id.seriesId.toString("hex"), kind: row._id.kind, status: row.status, category: row.category, code: row.code,
      failures: row.failures, crashes: row.crashes, deferrals: row.deferrals, firstFailedAt: row.firstFailedAt, lastFailedAt: row.lastFailedAt,
      nextAttemptAt: row.status === "dead" ? null : row.nextAttemptAt,
      ...await runs.findOne({ repoId, seriesId: row._id.seriesId },
        { ...majority, hint: "series_recent", projection: { _id: 0, workflow: 1, job: 1, branch: 1, variant: 1 } }),
    }))));
  }
  const last = rows.length > limit ? page[limit - 1]! : null;
  return { failures: entries, truncated: last !== null, next: last && `${last._id.seriesId.toString("hex")}:${last._id.kind}` };
}

/** Give failed work a fresh allowance and take it away from any worker that still holds it.
 * The reconciler dispatches it on its next pass. */
export async function retryFailedSeries(db: Db, repoId: ObjectId, seriesId?: Binary): Promise<number> {
  return deleteFailures(db, { repoId, ...(seriesId ? { "_id.seriesId": seriesId } : { status: "dead" }) });
}
