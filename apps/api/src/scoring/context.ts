import { createHash } from "node:crypto";
import { Binary, MongoServerError, ObjectId, type Db } from "mongodb";
import { SCORING_PARAMETERS as model, ScoringInputError, stableIdentifier } from "@heisenscope/shared/scoring";
import { collections, type RunDocument } from "../db/collections.js";
import { ScoringError } from "./errors.js";

export type SeriesContext = Pick<RunDocument, "repoId" | "branch" | "workflow" | "workflowPath" | "workflowCallId" | "job" | "variant">;
export const majority = { readConcern: { level: "majority" as const }, readPreference: "primary" as const };
export const durable = { writeConcern: { w: "majority" as const } };

export function normalized({ repoId, branch, variant, workflow, workflowPath, workflowCallId, job }: SeriesContext): SeriesContext {
  return { repoId, branch, variant, ...(workflowPath && { workflowPath }), ...(workflowCallId && { workflowCallId }),
    workflow: stableIdentifier(workflow), job: stableIdentifier(job) };
}

export function comparisonScope(input: SeriesContext) {
  const { repoId, branch, workflow, workflowPath, workflowCallId, job } = normalized(input);
  const identity = workflowPath ? ["path", workflowPath, workflowCallId ?? null] : ["legacy", workflow];
  return [repoId.toHexString(), branch, identity, job];
}

export function seriesKey(input: SeriesContext) {
  const key = JSON.stringify([...comparisonScope(input), input.variant]);
  return new Binary(createHash("sha256").update(key).digest().subarray(0, 16));
}

const contextProjection = {
  repoId: 1, branch: 1, variant: 1, workflow: 1, workflowPath: 1, workflowCallId: 1, job: 1,
};

/** Upgrade retained pre-R1 runs in restartable pages. Never infer a path from the display name.
 * Run at worker startup even for repositories with no outstanding markers.
 * Returns the number of pages left in the budget, so zero means there may be more. */
export async function backfillLegacyRuns(db: Db, repoId: ObjectId, maxPages = Infinity): Promise<number> {
  const { runs } = collections(db);
  const missing = { repoId, seriesId: { $exists: false } };
  for (; maxPages > 0; maxPages--) {
    const page = await runs.find(missing, {
      ...majority, hint: "test_history", projection: { ...contextProjection, receivedAt: 1 }, limit: 250,
    }).toArray();
    if (!page.length) return maxPages;
    await runs.bulkWrite(page.map(run => ({
      updateOne: { filter: { ...missing, _id: run._id },
        update: { $set: { seriesId: seriesKey(run), scoringPendingAt: run.receivedAt, scoringRevision: new ObjectId() } } },
    })), durable);
  }
  return 0;
}

export async function contextOfRun(db: Db, runObjectId: ObjectId): Promise<SeriesContext | null> {
  const run = await collections(db).runs.findOne({ _id: runObjectId }, {
    ...majority, projection: contextProjection,
  });
  return run && normalized(run);
}

/** Largest accepted difference between a caller's clock and MongoDB's. */
export const CLOCK_TOLERANCE_MS = 10 * 60_000;

/** MongoDB's own clock, shared by every worker. */
export const serverClock = {
  async read(db: Db): Promise<Date> {
    const { localTime } = await db.command({ hello: 1 });
    if (!(localTime instanceof Date)) throw new Error("Database clock is unavailable");
    return localTime;
  },
};

/** Outstanding requests. Matched by type, not existence, so that an index can answer alone. */
export const requested = { scoringPendingAt: { $type: "date" as const } };

/** Requests that can be scored now. A report dated further ahead than clocks normally drift stays
 * out of the way until its time comes, or until it expires. */
export function eligible(now: Date) {
  return { ...requested, executedAt: { $lte: new Date(+now + model.futureAllowanceMs) } };
}

/** Claim the next generation. The scoring time defaults to the database clock. */
export async function claimSeries(db: Db, input: SeriesContext, requested?: Date) {
  // Check the time before any write. The stored horizon only moves forward, so one
  // future reading would otherwise empty the evidence window of this series for good.
  const trusted = await serverClock.read(db);
  const now = requested ?? trusted;
  if (!Number.isFinite(+now)) throw new ScoringInputError("Invalid scoring time");
  if (Math.abs(+now - +trusted) > CLOCK_TOLERANCE_MS) throw new ScoringError("CLOCK_SKEW");
  const latest = new Date(+trusted + CLOCK_TOLERANCE_MS);
  const context = normalized(input);
  const seriesId = seriesKey(context);
  const { state } = collections(db);
  const filter = { _id: seriesId, repoId: context.repoId };
  // Keep the selection horizon monotone through clock rollback. Only the counter orders writers.
  const claim = (upsert: boolean) => state.findOneAndUpdate({ ...filter, asOf: { $lte: latest } }, {
    $inc: { generation: 1 }, $max: { asOf: now }, ...(upsert && { $setOnInsert: { epoch: new ObjectId() } }),
  }, { ...durable, upsert, returnDocument: "after" });
  const ticket = await claim(true).catch(error => {
    if (!(error instanceof MongoServerError && error.code === 11000)) throw error;
    return claim(false); // Concurrent first insert, or a horizon that failed the filter.
  });
  if (!ticket) {
    const stored = await state.findOne(filter, majority);
    throw new ScoringError(stored && stored.asOf > latest ? "HORIZON_POISONED" : "CLAIM_LOST");
  }
  if (!context.workflowPath) await backfillLegacyRuns(db, context.repoId);
  const { epoch, generation, asOf } = ticket;
  return { context, seriesId, epoch, generation, asOf };
}

export type Claim = Awaited<ReturnType<typeof claimSeries>>;
