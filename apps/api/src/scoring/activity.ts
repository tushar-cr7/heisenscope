import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { ObjectId, type Binary, type Db } from "mongodb";
import { remainingUploads } from "../db/admission.js";
import { collections, type ScoringOperation, type UploadAdmission } from "../db/collections.js";
import { assertDestructiveAllowed } from "../db/destructive.js";
import type { Confirm } from "../db/fence.js";
import { mayResume, thisWriter, track } from "../db/writer.js";
import { fromNow } from "./attempts.js";
import { durable, majority } from "./context.js";

export const HEARTBEAT_MS = 10_000;
/** A worker silent for this long is treated as dead. Epochs still fence it if it wakes up. */
export const WORKER_STALE_MS = 60_000;
export const DRAIN_TIMEOUT_MS = 90_000;

/** Repositories whose scores must be left alone, whoever asked for it. */
export const held = { $or: [{ scoringPausedAt: { $exists: true } }, { scoringOperation: { $exists: true } }] };

const live = { $expr: { $gt: ["$heartbeatAt", { $subtract: ["$$NOW", WORKER_STALE_MS] }] } };

/** Announces which repository this process is scoring.
 *
 * The worker writes its announcement and then reads the pause. An operator writes the pause and
 * then reads the announcements. Both use majority writes and primary majority reads, so at least
 * one of them sees the other and no batch can start unnoticed after a drain. */
export class WorkerActivity {
  readonly id = randomUUID();
  constructor(private readonly db: Db) {}

  private async announce(activeRepoId?: ObjectId | null) {
    await collections(this.db).workers.updateOne({ _id: this.id }, {
      ...(activeRepoId !== undefined ? { $set: { activeRepoId } } : { $setOnInsert: { activeRepoId: null } }),
      $currentDate: { heartbeatAt: true },
    }, { ...durable, upsert: true });
  }

  /** Say that this process runs, and once it has reconciled, what it has achieved. */
  async heartbeat(done?: { lastReconciledMs: number; lastProgressMs: number | null; stalled: boolean }): Promise<void> {
    if (!done) return this.announce();
    await collections(this.db).workers.updateOne({ _id: this.id }, [{ $set: {
      heartbeatAt: "$$NOW", activeRepoId: { $ifNull: ["$activeRepoId", null] }, stalled: done.stalled,
      reconciledAt: fromNow(-done.lastReconciledMs), ...(done.lastProgressMs !== null && { progressAt: fromNow(-done.lastProgressMs) }),
    } }], { ...durable, upsert: true });
  }

  /** False means the repository is paused and nothing may be scored. */
  async begin(repoId: ObjectId): Promise<boolean> {
    await this.announce(repoId);
    const paused = await collections(this.db).repos.findOne({ _id: repoId, ...held },
      { ...majority, projection: { _id: 1 } });
    if (paused) await this.end();
    return !paused;
  }

  end(): Promise<void> {
    return this.announce(null);
  }

  async close(): Promise<void> {
    await collections(this.db).workers.deleteOne({ _id: this.id }, durable);
  }
}

export function liveWorkers(db: Db) {
  return collections(db).workers.find(live, majority).toArray();
}

/** An administrative operation that could not run. The message is meant for the operator. */
export class OperationError extends Error {
  constructor(readonly code: "WORKER_BUSY" | "UPLOADS_ACTIVE" | "WRITES_IN_PROGRESS" | "OPERATION_IN_PROGRESS" | "OPERATION_UNFINISHED" |
    "OPERATION_NOT_FOUND" | "OPERATION_LOST", message: string) {
    super(message);
    this.name = "OperationError";
  }
}

/** The operator's own pause. It neither starts nor ends a purge or reset. */
export async function pauseScoring(db: Db, repoId: ObjectId): Promise<void> {
  await collections(db).repos.updateOne({ _id: repoId, scoringPausedAt: { $exists: false } },
    { $currentDate: { scoringPausedAt: true } }, durable);
}

export async function resumeScoring(db: Db, repoId: ObjectId): Promise<void> {
  await collections(db).repos.updateOne({ _id: repoId }, { $unset: { scoringPausedAt: "" } }, durable);
}

export type OperationTarget = { kind: "purge" } | { kind: "reset"; seriesId: Binary };

/** Whether completing `target` also completes `left`. A purge covers everything, a reset only its own
 * series. Anything else would open the repository on top of a half-finished change. */
const covers = (target: OperationTarget, left: ScoringOperation) => target.kind === "purge" ||
  (left.kind === "reset" && left.seriesId?.toString("hex") === target.seriesId.toString("hex"));

/** Hold the repository for one purge or reset. A hold never expires. To replace one, the operator must
 * name it, and its process must be unable to go on: it reported its end, or it no longer exists. */
async function claimOperation(db: Db, repoId: ObjectId, target: OperationTarget, id: ObjectId, recover?: ObjectId): Promise<void> {
  const { repos } = collections(db);
  const read = async () => {
    const repo = await repos.findOne({ _id: repoId }, { ...majority, projection: { scoringOperation: 1 } });
    if (!repo) throw new Error("Repository not found.");
    return repo.scoringOperation;
  };
  const refuse = (left: ScoringOperation) => {
    if (left.endedAt || !mayResume(left.id, left)) {
      return new OperationError("OPERATION_UNFINISHED", `An interrupted ${left.kind} of this repository must be completed first. ` +
        `Repeat that ${left.kind}${left.kind === "reset" ? ", or purge the repository," : ""} with --recover ${left.id.toHexString()}. Nothing was changed.`);
    }
    const where = left.pid === undefined ? "It was started by an earlier release, which must complete it."
      : `Process ${left.pid} ${left.machine === thisWriter.machine ? "on this computer" : "on another computer"} may still continue it.`;
    return new OperationError("OPERATION_IN_PROGRESS", `Another ${left.kind} of this repository is running or suspended. ${where} Nothing was changed.`);
  };
  if (recover) {
    const left = await read();
    if (left?.id.equals(recover) && ((!left.endedAt && mayResume(left.id, left)) || !covers(target, left))) throw refuse(left);
  }
  const claimed = await repos.findOneAndUpdate({ _id: repoId, ...(recover ? { "scoringOperation.id": recover } : { scoringOperation: { $exists: false } }) }, [
    { $unset: "scoringOperation" }, // $set alone would merge the two operations
    { $set: { scoringOperation: { id, ...target, startedAt: "$$NOW", machine: { $literal: thisWriter.machine }, pid: thisWriter.pid } } },
  ], { ...durable, projection: { _id: 1 } });
  if (claimed) return;
  const left = await read();
  if (left && !recover) throw refuse(left);
  throw recover ? new OperationError("OPERATION_NOT_FOUND", "There is no interrupted operation with this ID. Nothing was changed.")
    : new OperationError("OPERATION_IN_PROGRESS", "Another command held this repository a moment ago. Nothing was changed. Try again.");
}

/** Writes that the server is executing in this database. One of them can outlive the process that sent
 * it, or a client that gave up waiting for it. */
async function writesInProgress(db: Db): Promise<unknown[]> {
  const names = Object.values(collections(db)).map(collection => collection.namespace);
  const operations = await db.client.db("admin").aggregate([
    { $currentOp: { allUsers: true } },
    { $match: { active: true, ns: { $in: names }, $or: [{ op: { $in: ["insert", "update", "remove"] } },
      ...["insert", "update", "delete", "findAndModify"].map(name => ({ ["command." + name]: { $exists: true } }))] } },
    { $project: { opid: 1 } },
  ]).toArray();
  return operations.map(({ opid }) => opid as unknown);
}

/** Wait until nothing that began before the hold can still write. */
async function drain(db: Db, repoId: ObjectId, timeoutMs: number): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  const until = async (done: () => Promise<boolean>, error: () => OperationError) => {
    while (!await done()) {
      if (performance.now() >= deadline) throw error();
      await sleep(100);
    }
  };
  await until(async () => !await collections(db).workers.findOne({ ...live, activeRepoId: repoId }, majority),
    () => new OperationError("WORKER_BUSY", "The scoring worker did not drain in time. This command changed nothing."));
  let uploads: UploadAdmission[] = [];
  await until(async () => !(uploads = await remainingUploads(db, repoId)).length, () => new OperationError("UPLOADS_ACTIVE",
    "Uploads to this repository have not ended: " + uploads.map(({ pid, machine }) => `process ${pid}${machine === thisWriter.machine ? "" : " on another computer"}`).join(", ") +
    ". Stop the API and try again. This command changed nothing."));
  // Later writes belong to other repositories, so only those that run now matter.
  const running = new Set(await writesInProgress(db));
  await until(async () => !running.size || !(await writesInProgress(db)).some(id => running.has(id)),
    () => new OperationError("WRITES_IN_PROGRESS", "The database is still executing earlier writes. This command changed nothing. Try again."));
}

/** Run a purge or reset as maintenance: alone in its repository.
 *
 * 1. Take the hold. From then on no upload is admitted and no worker begins.
 * 2. Wait for the worker, for the uploads that were admitted before, and for writes that the
 *    server is still executing. If they do not end in time, let go. Nothing has changed.
 * 3. Do the work and let go.
 *
 * If step 3 fails, the hold stays until an operator recovers it by its ID (`claimOperation`).
 *
 * `confirm` proves ownership and throws if the hold is gone. That takes somebody who edits the
 * database by hand, and even then the deletes stay harmless (see `deleteSeen`). */
export async function withPausedScoring<T>(db: Db, repoId: ObjectId, target: OperationTarget, operation: (confirm: Confirm) => Promise<T>,
  { drainTimeoutMs = DRAIN_TIMEOUT_MS, recover }: { drainTimeoutMs?: number; recover?: ObjectId } = {}): Promise<T> {
  const { repos } = collections(db);
  await assertDestructiveAllowed(db);
  const id = new ObjectId(), ended = track(id);
  const own = { _id: repoId, "scoringOperation.id": id };
  const release = () => repos.updateOne(own, { $unset: { scoringOperation: "" } }, durable);
  const lost = () => new OperationError("OPERATION_LOST", "Something removed the hold of this command, so it stopped.");
  let changed = recover !== undefined; // Then the interrupted operation may have changed something.
  try {
    await claimOperation(db, repoId, target, id, recover);
    await drain(db, repoId, drainTimeoutMs);
    changed = true;
    const result = await operation(async () => {
      if (!(await repos.updateOne(own, { $set: { "scoringOperation.confirmation": new ObjectId() } }, durable)).matchedCount) throw lost();
    });
    if (!(await release()).matchedCount) throw lost();
    return result;
  } catch (error) {
    // If this fails too, recovery has to wait until this process has ended.
    await (changed ? repos.updateOne(own, { $currentDate: { "scoringOperation.endedAt": true } }, durable) : release()).catch(() => {});
    throw error;
  } finally {
    ended();
  }
}
