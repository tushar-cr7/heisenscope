import { ObjectId, type Db } from "mongodb";
import { IngestError } from "../ingest/errors.js";
import { errorCode, log } from "../log.js";
import { durable, majority } from "../scoring/context.js";
import { collections, type UploadAdmission } from "./collections.js";
import { mayResume, thisWriter, track } from "./writer.js";

/** How long a refused client should wait for a purge or reset. */
const MAINTENANCE_RETRY_S = 30;

/** Keep the admissions that match, and no empty list. */
const keep = (condition: object) => [
  { $set: { activeUploads: { $filter: { input: { $ifNull: ["$activeUploads", []] }, cond: condition } } } },
  { $set: { activeUploads: { $cond: [{ $eq: ["$activeUploads", []] }, "$$REMOVE", "$activeUploads"] } } },
];

/** False if the admission was gone already. */
async function withdraw(db: Db, repoId: ObjectId, id: ObjectId): Promise<boolean> {
  const { matchedCount } = await collections(db).repos.updateOne({ _id: repoId, "activeUploads.id": id }, keep({ $ne: ["$$this.id", id] }), durable);
  return matchedCount === 1;
}

/** Do every write of one upload while the repository records it.
 *
 * The admission and the hold of a purge or reset are conditional writes to the same document, so
 * they cannot both succeed: a purge that finds no admission will not meet an upload later, and an
 * upload that was admitted has the repository for itself until it ends. The caller holds the write
 * lock of the repository, so this process has at most one upload in it. */
export async function admitUpload<T>(db: Db, repoId: ObjectId, write: () => Promise<T>): Promise<T> {
  const { repos } = collections(db);
  const id = new ObjectId(), ended = track(id);
  try {
    // Replaces an earlier admission of this process that it could not withdraw.
    const { matchedCount } = await repos.updateOne({ _id: repoId, scoringOperation: { $exists: false } }, [
      ...keep({ $not: [{ $and: [{ $eq: ["$$this.machine", { $literal: thisWriter.machine }] }, { $eq: ["$$this.pid", thisWriter.pid] }] }] }),
      { $set: { activeUploads: { $concatArrays: [{ $ifNull: ["$activeUploads", []] },
        [{ id, machine: { $literal: thisWriter.machine }, pid: thisWriter.pid, startedAt: "$$NOW" }]] } } },
    ], durable);
    if (!matchedCount) {
      if (!await repos.findOne({ _id: repoId }, { ...majority, projection: { _id: 1 } })) throw new IngestError("UNAUTHORIZED");
      throw new IngestError("UNAVAILABLE", undefined, MAINTENANCE_RETRY_S);
    }
    let result: T;
    try {
      result = await write();
    } catch (error) {
      await withdraw(db, repoId, id).catch(() => {});
      throw error;
    }
    const held = await withdraw(db, repoId, id).catch((error: unknown) => {
      // The upload is complete. Until this process admits another one or ends, a purge will wait.
      log("warn", "ingest.admission_not_withdrawn", { repoId: repoId.toHexString(), code: errorCode(error) });
      return true;
    });
    // Somebody removed it by hand, so a purge may have run in between. The retry finds out.
    if (!held) throw new IngestError("UNAVAILABLE", undefined, 5);
    return result;
  } finally {
    ended();
  }
}

/** Uploads that a purge or reset must wait for. Those whose process has ended are withdrawn: they
 * stored either names only, or a run with all its names. */
export async function remainingUploads(db: Db, repoId: ObjectId): Promise<UploadAdmission[]> {
  const repo = await collections(db).repos.findOne({ _id: repoId }, { ...majority, projection: { activeUploads: 1 } });
  const remaining: UploadAdmission[] = [];
  for (const upload of repo?.activeUploads ?? []) {
    if (mayResume(upload.id, upload)) remaining.push(upload);
    else await withdraw(db, repoId, upload.id);
  }
  return remaining;
}
