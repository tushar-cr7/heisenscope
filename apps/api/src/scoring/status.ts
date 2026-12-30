import type { Db } from "mongodb";
import { collections } from "../db/collections.js";
import { liveWorkers } from "./activity.js";
import { attention } from "./health.js";
import { eligible, majority, requested, serverClock } from "./context.js";

const COUNT_LIMIT = 10_000;

/** What an operator needs to see. Counts stop at 10,000 so a large backlog stays cheap to report. */
export async function scoringStatus(db: Db) {
  const { runs, failures, repos } = collections(db);
  const count = { ...majority, limit: COUNT_LIMIT };
  const now = await serverClock.read(db);
  const [pendingUploads, futureDated, oldest, retrying, dead, paused, operations, workers] = await Promise.all([
    runs.countDocuments(requested, { ...count, hint: "scoring_pending" }),
    runs.countDocuments({ ...requested, executedAt: { $gt: eligible(now).executedAt.$lte } }, { ...count, hint: "series_requests" }),
    runs.findOne(requested, { ...majority, hint: "scoring_pending", sort: { scoringPendingAt: 1 }, projection: { scoringPendingAt: 1 } }),
    failures.countDocuments({ status: "retrying" }, count),
    failures.countDocuments({ status: "dead" }, count),
    repos.countDocuments({ scoringPausedAt: { $exists: true } }, count),
    repos.countDocuments({ scoringOperation: { $exists: true } }, count),
    liveWorkers(db),
  ]);
  const age = (field: "reconciledAt" | "progressAt") => {
    const newest = Math.max(...workers.map(worker => worker[field] ? +worker[field] : -Infinity));
    return Number.isFinite(newest) ? Math.max(0, +now - newest) : null;
  };
  const work = {
    pendingUploads, futureDatedUploads: futureDated,
    oldestPendingMs: oldest?.scoringPendingAt ? Math.max(0, +now - +oldest.scoringPendingAt) : null,
    retryingSeries: retrying, deadSeries: dead, pausedRepositories: paused, unfinishedOperations: operations,
    liveWorkers: workers.length, activeWorkers: workers.filter(worker => worker.activeRepoId).length,
    stalledWorkers: workers.filter(worker => worker.stalled).length,
    // Of the live workers. A heartbeat alone says nothing about either.
    lastReconciledMs: age("reconciledAt"), lastProgressMs: age("progressAt"),
  };
  return { ...work, attention: attention(work) };
}
