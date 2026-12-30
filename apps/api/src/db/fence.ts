import type { Binary, Collection, Db, Document, Filter, ObjectId } from "mongodb";
import { durable, majority } from "../scoring/context.js";
import { collections, type ScoringFailure } from "./collections.js";

/** Throws once another command has taken over. */
export type Confirm = () => Promise<void>;

const PAGE = 1_000;

const named = <T extends Document>(filter: Filter<T>, stamp: string | null, page: Document[]) => ({
  ...filter, _id: { $in: page.map(row => row._id) }, ...(stamp && { [stamp]: { $in: page.map(row => row[stamp] ?? null) } }),
}) as Filter<T>;

/** Delete the matching documents, page by page, naming each one.
 *
 * The order is what makes a late delete harmless:
 * 1. Read the page.
 * 2. Prove, with a write, that this command still owns the repository. Ownership never returns once
 *    lost, so the page was read by the owner and shows nothing that a successor allowed.
 * 3. Delete exactly those documents.
 *
 * `stamp` names a random value that a document gets when it is created. IDs of runs are never used
 * twice and need none. The other IDs are hashes, so a document created later can have the same ID,
 * but never the same stamp. Whenever step 3 reaches the database, it can only remove documents that
 * existed in step 1, and any successor had to remove those as well.
 *
 * Documents from before stamps existed have none. They match `null`, and new documents never do. */
export async function deleteSeen<T extends Document>(collection: Collection<T>, filter: Filter<T>, stamp: string | null, confirm: Confirm): Promise<number> {
  let deleted = 0;
  for (;;) {
    const page = await collection.find(filter, { ...majority, projection: { _id: 1, ...(stamp && { [stamp]: 1 }) }, limit: PAGE }).toArray() as Document[];
    if (!page.length) return deleted;
    await confirm();
    deleted += (await collection.deleteMany(named(filter, stamp, page), durable)).deletedCount;
  }
}

/** Forget attempts and failures without owning the repository: exactly those stored now, once. */
export async function deleteFailures(db: Db, filter: Filter<ScoringFailure>): Promise<number> {
  const { failures } = collections(db);
  const rows = await failures.find(filter, { ...majority, projection: { incarnation: 1 } }).toArray();
  return rows.length ? (await failures.deleteMany(named(filter, "incarnation", rows), durable)).deletedCount : 0;
}

/** Derived state of a repository or of one of its series: ownership first, so that no worker can
 * confirm a claim on it, then the scores, then the attempts and failures. */
export async function deleteDerived(db: Db, repoId: ObjectId, seriesId: Binary | undefined, confirm: Confirm): Promise<number> {
  const { state, scores, failures } = collections(db);
  await deleteSeen(state, { repoId, ...(seriesId && { _id: seriesId }) }, "epoch", confirm);
  const deletedScores = await deleteSeen(scores, { repoId, ...(seriesId && { seriesId }) }, "epoch", confirm);
  // This also takes any attempt in progress away from its worker.
  await deleteSeen(failures, { repoId, ...(seriesId && { "_id.seriesId": seriesId }) }, "incarnation", confirm);
  return deletedScores;
}
