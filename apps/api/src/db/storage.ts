import type { Db, ObjectId } from "mongodb";
import { collections, DEFAULT_REPO_STORAGE_QUOTA_BYTES } from "./collections.js";
import { deleteDerived, deleteSeen, type Confirm } from "./fence.js";
import { IngestError } from "../ingest/errors.js";
import { OperationError, withPausedScoring } from "../scoring/activity.js";
import { majority } from "../scoring/context.js";

interface StorageUsage {
  count: number;
  bytes: number;
}

async function measure(db: Db, repoId: ObjectId, name: "runs" | "tests" | "scores"): Promise<StorageUsage> {
  const [usage] = await db.collection(name).aggregate<StorageUsage>([
    { $match: { repoId } },
    { $group: { _id: null, count: { $sum: 1 }, bytes: { $sum: { $bsonSize: "$$ROOT" } } } },
  ], { readConcern: { level: "majority" }, maxTimeMS: 10_000 }).toArray();
  return usage ? { count: usage.count, bytes: usage.bytes } : { count: 0, bytes: 0 };
}

/** Derived scores are reported separately and never consume the repository upload quota. */
export async function measureRepositoryStorage(db: Db, repoId: ObjectId) {
  const [runs, tests] = await Promise.all([measure(db, repoId, "runs"), measure(db, repoId, "tests")]);
  return { runs, tests, usedBytes: runs.bytes + tests.bytes };
}

/** Last check before an upload is written. The upload has been admitted, so no purge is running. */
export async function checkRepositoryQuota(db: Db, repoId: ObjectId, additionalBytes: number): Promise<void> {
  const repo = await collections(db).repos.findOne({ _id: repoId }, {
    projection: { storageQuotaBytes: 1 }, readConcern: { level: "majority" }, maxTimeMS: 10_000,
  });
  if (!repo) throw new IngestError("UNAUTHORIZED");
  const quotaBytes = repo.storageQuotaBytes ?? DEFAULT_REPO_STORAGE_QUOTA_BYTES;
  const { usedBytes } = await measureRepositoryStorage(db, repoId);
  if (usedBytes + additionalBytes > quotaBytes) throw new IngestError("REPOSITORY_STORAGE_LIMIT");
}

export async function inspectRepositoryStorage(db: Db, repositoryId: string) {
  const repo = await collections(db).repos.findOne({ githubRepoId: repositoryId }, {
    projection: { _id: 1, githubRepoId: 1, storageQuotaBytes: 1 }, readConcern: { level: "majority" },
  });
  if (!repo) throw new Error("Repository not found.");
  const usage = await measureRepositoryStorage(db, repo._id);
  const scores = await measure(db, repo._id, "scores");
  return { repoId: repo._id, repositoryId, quotaBytes: repo.storageQuotaBytes ?? DEFAULT_REPO_STORAGE_QUOTA_BYTES, ...usage, scores };
}

export class PartialPurgeError extends Error {
  constructor(readonly deletedRuns: number, readonly deletedScores: number) {
    super("Incomplete purge. Scoring and uploads stay off until it is recovered.");
  }
}

export async function purgeRepositoryStorage(db: Db, repositoryId: string, options: {
  execute: boolean; confirmation?: string; yes?: boolean; drainTimeoutMs?: number;
  /** The interrupted purge or reset that this one completes. */
  recover?: ObjectId;
}) {
  if (options.execute && (!options.yes || options.confirmation !== repositoryId)) {
    throw new Error("Purge requires explicit repository confirmation and --yes.");
  }
  const before = await inspectRepositoryStorage(db, repositoryId);
  if (!options.execute) return { dryRun: true, before, deletedRuns: 0, deletedScores: 0, deletedTests: 0 };
  return withPausedScoring(db, before.repoId, { kind: "purge" }, confirm => purge(db, before, confirm), options);
}

async function purge(db: Db, before: Awaited<ReturnType<typeof inspectRepositoryStorage>>, confirm: Confirm) {
  const { runs, tests, diagnoses } = collections(db);
  const { repoId } = before;
  const deleted = { deletedRuns: 0, deletedScores: 0, deletedTests: 0 };
  try {
    do {
      // Evidence first, so a failed purge cannot leave runs without the names of their tests.
      deleted.deletedRuns += await deleteSeen(runs, { repoId }, null, confirm);
      deleted.deletedScores += await deleteDerived(db, repoId, undefined, confirm);
      deleted.deletedTests += await deleteSeen(tests, { repoId }, "incarnation", confirm);
      // Explanations quote the failures. Quarantine decisions are the operators' record and stay.
      await deleteSeen(diagnoses, { repoId }, "incarnation", confirm);
      // Uploads of this release are kept out. Anything new here came from a program that should have
      // been stopped, and it must not keep a run without names.
    } while (await runs.findOne({ repoId }, { ...majority, projection: { _id: 1 } }));
    return { dryRun: false, before, ...deleted };
  } catch (error) {
    if (error instanceof OperationError) throw error;
    throw new PartialPurgeError(deleted.deletedRuns, deleted.deletedScores);
  }
}
