import { createHash } from "node:crypto";
import { Binary, Double, ObjectId, type Db } from "mongodb";
import { collections, DAY_MS, RETENTION_DAYS } from "../db/collections.js";
import type { PendingBatch } from "./load.js";
import { durable, majority } from "./context.js";
import { ScoringError, isDuplicateOnly } from "./errors.js";

const nullable = (n: number | null) => n === null ? null : new Double(n);

function document(batch: PendingBatch, item: PendingBatch["summaries"][number]) {
  const { context, asOf, seriesId, generation, epoch } = batch;
  const { t, latest, oldest, history, result: summary, baseline } = item;
  const id = JSON.stringify(["score-v1", t.toString("hex"), seriesId.toString("hex")]);
  const { window, score, scoreSensitivity, pBroken, failureRate, diagnostics, ...result } = summary;
  const retention = RETENTION_DAYS * DAY_MS;
  // A conflicting witness can age out before the selected window, restoring an excluded cell.
  const expiresAt = new Date((window?.to ?? latest?.executedAt ?? +asOf) + retention);
  // The run that decides the cohort can be older than the window. It must not outlive its evidence.
  const from = result.evidence.excluded.SOURCE_CONFLICT ? oldest : window ? Math.min(window.from, latest!.executedAt) : undefined;
  const staleAfter = from === undefined ? expiresAt : new Date(from + retention);
  const { basis, mean, lower, upper } = failureRate;
  return {
    _id: new Binary(createHash("sha256").update(id).digest().subarray(0, 16)),
    ...context, seriesId, generation, epoch, t, ...result, asOf, latest, staleAfter, expiresAt,
    windowFrom: window && new Date(window.from), windowTo: window && new Date(window.to),
    score: new Double(score), pBroken: new Double(pBroken),
    scoreSensitivity: { min: new Double(scoreSensitivity.min), max: new Double(scoreSensitivity.max) },
    failureRate: { basis, mean: new Double(mean), lower: new Double(lower), upper: new Double(upper) },
    history, baseline,
    diagnostics: {
      flips: diagnostics.flips, expectedFlips: new Double(diagnostics.expectedFlips),
      medianPassMs: nullable(diagnostics.medianPassMs), passSpread: nullable(diagnostics.passSpread),
    },
  };
}

type Replacement = ReturnType<typeof document>;

async function replace(db: Db, documents: Replacement[]) {
  // Driver reads doubles as numbers. Force BSON doubles even for whole-valued probabilities.
  const scores = db.collection<Replacement>("scores");
  await scores.bulkWrite(documents.map(replacement => ({
    replaceOne: {
      filter: { _id: replacement._id, repoId: replacement.repoId, epoch: replacement.epoch,
        generation: { $lt: replacement.generation } },
      replacement, upsert: true,
    },
  })), { ...durable, ordered: false });
}

/** Remove scores left by a purged or reset incarnation of this series. Such a row would reject
 * every later write as a duplicate. Read the epochs first and confirm our claim second: an epoch
 * is never reused, so one that was already stored and is not the current one can never become
 * current again. Deleting those exact epochs cannot touch a score of this or a later incarnation. */
async function removeObsoleteScores(db: Db, batch: PendingBatch) {
  const { context: { repoId }, epoch, seriesId } = batch;
  const { scores } = collections(db);
  const stored = await scores.distinct("epoch", { repoId, seriesId }, majority);
  const obsolete = stored.filter(other => !other.equals(epoch));
  if (!obsolete.length) return false;
  await confirmClaim(db, batch);
  return (await scores.deleteMany({ repoId, seriesId, epoch: { $in: obsolete } }, durable)).deletedCount > 0;
}

async function write(db: Db, batch: PendingBatch, documents: Replacement[]) {
  try {
    await replace(db, documents);
  } catch (error) {
    if (!isDuplicateOnly(error)) throw error;
    if (!await removeObsoleteScores(db, batch)) throw new ScoringError("WRITE_CONFLICT");
    const rejected = error.result.getWriteErrors().map(failure => documents[failure.index]!);
    await replace(db, rejected);
  }
}

/** Cheap check before writing. A stale answer is caught by the confirmation. */
async function checkClaim(db: Db, batch: PendingBatch) {
  const { context: { repoId }, epoch, seriesId, generation } = batch;
  const current = await collections(db).state.findOne({ _id: seriesId, repoId, epoch, generation }, majority);
  if (!current) await rejectClaim(db, batch);
}

/** Prove ownership with a write that a majority must replicate. A primary that was replaced can
 * still answer a majority read from its old snapshot, but it can no longer commit this write.
 * The value is always new, because an update that changes nothing would not be replicated. */
async function confirmClaim(db: Db, batch: PendingBatch) {
  const { context: { repoId }, epoch, seriesId, generation } = batch;
  const { matchedCount } = await collections(db).state.updateOne({ _id: seriesId, repoId, epoch, generation },
    { $set: { confirmation: new ObjectId() } }, durable);
  if (!matchedCount) await rejectClaim(db, batch);
}

async function rejectClaim(db: Db, { context: { repoId }, epoch, seriesId }: PendingBatch): Promise<never> {
  const { state, scores } = collections(db);
  // The series was purged under us, so whatever this incarnation wrote is an orphan.
  if (!await state.findOne({ _id: seriesId, repoId, epoch }, majority)) await scores.deleteMany({ repoId, seriesId, epoch }, durable);
  throw new ScoringError("CLAIM_SUPERSEDED");
}

export async function storeScores(db: Db, batch: PendingBatch) {
  await checkClaim(db, batch);
  // Tests that never report again would otherwise keep a purged incarnation's label.
  if (batch.generation === 1) await removeObsoleteScores(db, batch);
  const documents: Replacement[] = [];
  for (const summary of batch.summaries) {
    documents.push(document(batch, summary));
    if (documents.length === 500) {
      await write(db, batch, documents);
      documents.length = 0;
    }
  }
  if (documents.length) await write(db, batch, documents);
  await confirmClaim(db, batch);
  if (!batch.requests.length) return;
  // Guard the acknowledgement itself against a partial set of summaries, and against a reset that
  // asked for the same run again after this batch read it.
  const saved = batch.summaries.map(summary => summary.t);
  const ack = await collections(db).runs.updateMany({
    repoId: batch.context.repoId, seriesId: batch.seriesId, _id: { $in: batch.requests.map(({ _id }) => _id) },
    $or: batch.requests, // each run with the revision that was read
    $expr: { $setIsSubset: ["$results.t", saved] },
  }, { $unset: { scoringPendingAt: "" } }, { ...durable, hint: { _id: 1 } });
  if (ack.matchedCount !== batch.requests.length) throw new ScoringError("INCOMPLETE_ACKNOWLEDGEMENT");
}
