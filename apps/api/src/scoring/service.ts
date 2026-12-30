import type { Db } from "mongodb";
import { loadStale, loadPending, type SeriesContext } from "./load.js";
import { storeScores } from "./store.js";

export { backfillLegacyRuns, contextOfRun, type SeriesContext } from "./context.js";

/** Score one bounded batch. Repeat until runs is zero. Omit the time to use the database clock. */
export async function scorePendingSeries(db: Db, context: SeriesContext, now?: Date) {
  const batch = await loadPending(db, context, now);
  if (batch.requests.length) await storeScores(db, batch);
  return { runs: batch.requests.length, tests: batch.summaries.length };
}

export async function refreshStaleSeries(db: Db, context: SeriesContext, now?: Date) {
  const batch = await loadStale(db, context, now);
  if (batch.summaries.length) await storeScores(db, batch);
  return batch.summaries.length;
}
