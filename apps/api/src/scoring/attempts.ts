import { ObjectId, type Db, type Document, type Filter } from "mongodb";
import { collections, DAY_MS, RETENTION_DAYS, type ScoringFailure } from "../db/collections.js";
import { CLOCK_TOLERANCE_MS, durable, majority } from "./context.js";
import type { ClassifiedFailure } from "./errors.js";
import { MAX_RETRY_DELAY_MS, planRetry } from "./failures.js";
import type { SeriesWork } from "./load.js";

/** How long an attempt may stay silent before it counts as crashed. */
export const LEASE_MS = 60_000;
// Outlives every run it could concern, then cleans itself up.
const KEEP_MS = (RETENTION_DAYS + 7) * DAY_MS;

/** A time from now, by the database clock. */
export const fromNow = (ms: number) => ({ $add: ["$$NOW", ms] });

/** Whether a stored time has been reached. A time further ahead than anything here ever sets was
 * written with a wrong clock. Waiting for it could outlast the evidence, so it counts as reached. */
export const reached = (field: string, longestMs: number) =>
  ({ $or: [{ $lte: [field, "$$NOW"] }, { $gt: [field, fromNow(longestMs + CLOCK_TOLERANCE_MS)] }] });

/** due: may start. deferred: backing off. running: another worker owns it. expired: its worker
 * went silent. dead: waits for an operator. Decided inside MongoDB by one clock. */
export type WorkState = "due" | "deferred" | "running" | "expired" | "dead";
export const workState = { $switch: { branches: [
  { case: { $eq: ["$status", "dead"] }, then: "dead" },
  { case: { $ne: [{ $type: "$attempt" }, "missing"] }, then: { $cond: [reached("$attempt.leaseUntil", LEASE_MS), "expired", "running"] } },
  { case: { $and: [{ $ne: [{ $type: "$nextAttemptAt" }, "missing"] }, { $not: [reached("$nextAttemptAt", MAX_RETRY_DELAY_MS)] }] }, then: "deferred" },
], default: "due" } } satisfies Document;

export type WorkRow = ScoringFailure & { state: WorkState };

export async function readWork(db: Db, { seriesId, kind }: SeriesWork): Promise<WorkRow | null> {
  return collections(db).failures.aggregate<WorkRow>([
    { $match: { _id: { seriesId, kind } } }, { $set: { state: workState } },
  ], majority).next();
}

export interface Settled { row: ScoringFailure; delayMs: number }

/** Count one failure and give up the attempt. Null if the attempt is no longer ours to end: a reset,
 * a purge, an operator's retry or a later attempt has replaced it, and nothing is changed. */
async function settle(db: Db, own: Filter<ScoringFailure>, previous: ScoringFailure, failure: ClassifiedFailure): Promise<Settled | null> {
  const { fields, delayMs } = planRetry(previous, failure);
  const row = await collections(db).failures.findOneAndUpdate(own, [
    { $set: { ...fields, nextAttemptAt: fromNow(delayMs), firstFailedAt: { $ifNull: ["$firstFailedAt", "$$NOW"] },
      lastFailedAt: "$$NOW", expiresAt: fromNow(KEEP_MS) } },
    { $unset: "attempt" },
  ], { ...durable, returnDocument: "after" });
  return row && { row, delayMs };
}

/** One registered attempt. Every change names its token and never inserts, so an attempt that was
 * replaced can neither undo what followed nor bring back a record that recovery has deleted. */
export class Attempt {
  private readonly own: Filter<ScoringFailure>;

  constructor(private readonly db: Db, private readonly row: ScoringFailure, token: ObjectId, private readonly leaseMs: number) {
    this.own = { _id: row._id, "attempt.token": token };
  }

  /** False once the attempt has been replaced. */
  async renew(): Promise<boolean> {
    const { matchedCount } = await collections(this.db).failures.updateOne(this.own,
      [{ $set: { "attempt.leaseUntil": fromNow(this.leaseMs) } }], durable);
    return matchedCount === 1;
  }

  /** Renew until the returned function is called. A failed renewal is repaired by the next one. */
  keepAlive(): () => void {
    const timer = setInterval(() => { this.renew().catch(() => {}); }, this.leaseMs / 6);
    return () => { clearInterval(timer); };
  }

  fail(failure: ClassifiedFailure) { return settle(this.db, this.own, this.row, failure); }

  /** The work succeeded, which settles any earlier failure of the same kind. */
  async resolve(): Promise<void> {
    await collections(this.db).failures.deleteOne(this.own, durable);
  }

  /** Stop without having done anything. An earlier failure stays on record. */
  async release(): Promise<void> {
    const { failures } = collections(this.db);
    const { deletedCount } = await failures.deleteOne({ ...this.own, status: "running" }, durable);
    if (!deletedCount) await failures.updateOne(this.own, { $unset: { attempt: "" } }, durable);
  }
}

/** Register an attempt before any expensive work, so that a crash leaves a trace in MongoDB
 * whatever happens to the queue. Null if the series is not due or another worker was faster. */
export async function openAttempt(db: Db, { repoId, seriesId, kind }: SeriesWork, unit: string, leaseMs = LEASE_MS): Promise<Attempt | null> {
  const token = new ObjectId();
  const row = await collections(db).failures.findOneAndUpdate({ _id: { seriesId, kind } }, [{ $set: {
    repoId, status: { $ifNull: ["$status", "running"] },
    failures: { $ifNull: ["$failures", 0] }, crashes: { $ifNull: ["$crashes", 0] }, deferrals: { $ifNull: ["$deferrals", 0] },
    attempt: { $cond: [{ $eq: [workState, "due"] }, { token, unit, startedAt: "$$NOW", leaseUntil: fromNow(leaseMs) }, "$attempt"] },
    expiresAt: fromNow(KEEP_MS), incarnation: { $ifNull: ["$incarnation", token] },
  } }], { ...durable, upsert: true, returnDocument: "after" });
  return row?.attempt?.token.equals(token) ? new Attempt(db, row, token, leaseMs) : null;
}

/** Close an attempt whose worker went silent. It is charged once, and only if its first piece of
 * work is still first: otherwise that work was acknowledged and just the closing was lost. */
export async function closeExpired(db: Db, row: ScoringFailure, unit: string | null): Promise<Settled | "progressed" | "renewed"> {
  if (!row.attempt) return "progressed";
  const own: Filter<ScoringFailure> = { _id: row._id, "attempt.token": row.attempt.token, $expr: reached("$attempt.leaseUntil", LEASE_MS) };
  if (row.attempt.unit === unit) return await settle(db, own, row, { category: "crash", code: "ATTEMPT_ABANDONED" }) ?? "renewed";
  const { deletedCount } = await collections(db).failures.deleteOne(own, durable);
  return deletedCount ? "progressed" : "renewed";
}

/** Nothing is outstanding, so a failure that was waiting to be retried has become irrelevant.
 * A dead series stays dead, and a failure recorded since `row` was read is kept. */
export async function forgetRetry(db: Db, { _id, lastFailedAt }: ScoringFailure): Promise<void> {
  if (!lastFailedAt) return;
  await collections(db).failures.deleteOne({ _id, status: "retrying", lastFailedAt, attempt: { $exists: false } }, durable);
}
