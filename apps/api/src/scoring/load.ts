import { setImmediate } from "node:timers/promises";
import type { Binary, Db, ObjectId } from "mongodb";
import { LIMITS } from "@heisenscope/shared/ingest";
import { baseline, newestRun, scoreSelected, selectEvidence, SCORING_PARAMETERS as model,
  type Observation, type SeriesScore } from "@heisenscope/shared/scoring";
import { collections, DAY_MS, DEFAULT_REPO_STORAGE_QUOTA_BYTES, type RunDocument,
  type ScoreDocument, type ScoringKind, type StoredExecution } from "../db/collections.js";
import { claimSeries, eligible, majority, serverClock, type Claim, type SeriesContext } from "./context.js";
export { claimSeries, contextOfRun, type SeriesContext } from "./context.js";

const outcomes = ["passed", "failed", "skipped"] as const;
const display = (path: string) => Array.from(path).slice(0, LIMITS.displayChars).join("");
const hex = (key: Binary) => key.toString("hex");
const refreshSize = 2_000;
/** Largest key set worth filtering inside MongoDB. That filter compares every result with
 * every key, so above this size the reports are sent whole and filtered here instead. */
export const SERVER_FILTER_KEYS = 64;

export interface SeriesWork { repoId: ObjectId; seriesId: Binary; kind: ScoringKind }

interface Summary {
  t: Binary;
  latest: ScoreDocument["latest"];
  oldest: number | undefined;
  history: ScoreDocument["history"];
  result: SeriesScore;
  baseline: ScoreDocument["baseline"];
}
export interface PendingBatch extends Claim {
  /** The scoring requests this batch answers, exactly as they were read. */
  requests: { _id: ObjectId; scoringRevision: ObjectId | { $exists: false } }[];
  summaries: Summary[];
}

export interface Unit {
  /** Changes as soon as this piece of work is done. */
  id: string;
  uploadId?: string;
  waitedMs: number;
}

/** The first outstanding piece of work, by the database clock: the oldest pending upload, or the
 * score whose window expired first. */
export async function nextUnit(db: Db, { repoId, seriesId, kind }: SeriesWork): Promise<Unit | null> {
  const { runs, state, scores } = collections(db);
  const now = await serverClock.read(db);
  if (kind === "score") {
    const run = await runs.findOne({ repoId, seriesId, ...eligible(now) }, {
      ...majority, hint: "series_requests", sort: { scoringPendingAt: 1, _id: 1 }, projection: { scoringPendingAt: 1, scoringRevision: 1 },
    });
    const uploadId = run?._id.toHexString();
    return run && { id: `${uploadId}:${run.scoringRevision?.toHexString()}`, uploadId: uploadId!, waitedMs: Math.max(0, +now - +run.scoringPendingAt!) };
  }
  const series = await state.findOne({ _id: seriesId, repoId }, { ...majority, projection: { epoch: 1 } });
  const row = series && await scores.findOne({ repoId, seriesId, epoch: series.epoch, staleAfter: { $lt: now }, expiresAt: { $gte: now } }, {
    ...majority, hint: "series_epoch", sort: { staleAfter: 1 }, projection: { generation: 1, staleAfter: 1 },
  });
  return row && { id: `${hex(row._id)}:${row.generation}`, waitedMs: +now - +row.staleAfter };
}

type Projected = Pick<RunDocument, "_id" | "runId" | "runAttempt" | "uploadKey" | "sha" | "executedAt" |
  "testOutcome" | "warnings" | "suiteErrors" | "results" | "fileHashes"> & { bytes: number };
type Common = Omit<Observation, "outcome" | "durationMs" | "fileHadSuiteError">;
/** Reports and file hashes shared by every test of one scan. */
interface History {
  reports: Common[];
  hashes: string[];                 // index 0 means no hash
  hashIndex: Map<string, number>;
}
interface Target {
  t: Binary;
  file?: string;
  // Three small integers per execution: report index, hash index, and duration * 8 + error * 4 + outcome.
  // A full quota holds about a million executions, too many to keep as one object each.
  rows: number[];
  bytes: number;
}

/** One indexed cursor, no skips or blocking numeric sort. Fetch all ties and older hash
 * witnesses in the time window before applying the pure selector's numeric ordering.
 * Both strategies match the same reports. They differ in the index and in where unwanted
 * results are dropped, so the caller must ignore results outside `keys`. */
export function historyCursor(db: Db, ticket: Claim, keys: Binary[], serverFilter = keys.length <= SERVER_FILTER_KEYS) {
  const { asOf, context: { repoId }, seriesId } = ticket;
  const executedAt = { $gte: new Date(+asOf - model.windowDays * DAY_MS), $lte: new Date(+asOf + model.futureAllowanceMs) };
  return collections(db).runs.aggregate<Projected>([
    { $match: { repoId, seriesId, "results.t": { $in: keys }, executedAt } },
    // Mongo can stream a single key in index order. With multiple keys let the
    // selector sort each partition, avoiding a blocking sort or many merge scans.
    ...(keys.length === 1 ? [{ $sort: { executedAt: -1, _id: -1 } }] : []),
    { $project: {
      bytes: { $bsonSize: "$$ROOT" }, runId: 1, runAttempt: 1, uploadKey: 1, sha: 1, executedAt: 1, testOutcome: 1,
      "warnings.code": 1, "suiteErrors.file": 1, fileHashes: 1,
      ...(serverFilter ? { results: { $map: {
        input: { $filter: { input: "$results", cond: { $in: ["$$this.t", keys] } } },
        in: { t: "$$this.t", o: "$$this.o", d: "$$this.d" },
      } } } : { "results.t": 1, "results.o": 1, "results.d": 1 }),
    } },
  ], { ...majority, hint: serverFilter ? "test_history" : "series_recent", batchSize: serverFilter ? 32 : 8, allowDiskUse: false });
}

/** What one stored report says about the source of a test file. The timeline reads it the same way. */
export function sourceOf(doc: Pick<RunDocument, "suiteErrors" | "fileHashes">) {
  const errors = new Set(doc.suiteErrors.map(error => display(error.file)));
  const hashes = new Map(doc.fileHashes?.map(({ p, h }) => [p, h]));
  return (file: string | undefined) => ({
    // A registry path at the truncation boundary cannot prove source identity.
    hash: file && Array.from(file).length < LIMITS.displayChars ? hashes.get(file) : undefined,
    error: errors.size > 0 && (!file || errors.has(file)),
  });
}

function append(targets: Map<string, Target>, history: History, doc: Projected, context: SeriesContext) {
  const { runId, runAttempt, uploadKey, sha, testOutcome } = doc;
  const report = history.reports.push({
    executionId: doc._id.toHexString(), runId, runAttempt, uploadKey, sha, branch: context.branch,
    executedAt: +doc.executedAt, variant: context.variant, ...(testOutcome ? { testOutcome } : {}),
    contradictoryOutcome: doc.warnings.some(w => w.code === "CONTRADICTORY_OUTCOME"),
  }) - 1;
  const source = sourceOf(doc);
  for (const { t, o, d } of doc.results) {
    const target = targets.get(hex(t));
    if (!target) continue;
    target.bytes += doc.bytes;
    const { hash, error } = source(target.file);
    let index = 0;
    if (hash) {
      index = history.hashIndex.get(hash) ?? history.hashes.push(hash) - 1;
      history.hashIndex.set(hash, index);
    }
    target.rows.push(report, index, d * 8 + (error ? 4 : 0) + o);
  }
}

function summarize({ t, rows: packed }: Target, { reports, hashes }: History, asOf: Date, complete: boolean): Summary {
  const scannedReports = packed.length / 3;
  // Discard partial counts, probabilities and baseline evidence rather than ranking a biased prefix.
  const rows: Observation[] = [];
  for (let i = 0; complete && i < packed.length; i += 3) {
    const hash = hashes[packed[i + 1]!], value = packed[i + 2]!;
    rows.push({ ...reports[packed[i]!]!, outcome: outcomes[(value & 3) as StoredExecution["o"]],
      durationMs: Math.floor(value / 8), fileHadSuiteError: (value & 4) !== 0, ...(hash ? { testFileHash: hash } : {}) });
  }
  const selected = selectEvidence(rows, { asOf: +asOf });
  const { rerun, anyContradiction } = baseline(selected);
  const result = scoreSelected(selected);
  if (!complete) {
    result.reason = "HISTORY_TRUNCATED";
    return { t, latest: null, oldest: undefined, history: { complete, scannedReports },
      result, baseline: { rerun, anyContradiction } };
  }
  let oldest: number | undefined;
  for (const { executedAt } of rows) oldest = Math.min(oldest ?? executedAt, executedAt);
  // A cancelled rerun in an obsolete environment cannot bring its old label back.
  // With nothing eligible, retain the execution coordinates only to explain unknowns.
  const latest = selected.latestRun ?? newestRun(rows);
  return { t, latest, oldest, history: { complete, scannedReports },
    result, baseline: { rerun, anyContradiction } };
}

async function loadChunk(db: Db, batch: PendingBatch, keys: Binary[], budget: number): Promise<void> {
  const targets = new Map<string, Target>(keys.map(t => [hex(t), { t, rows: [], bytes: 0 }]));
  const filter = { repoId: batch.context.repoId, _id: { $in: keys } };
  for await (const test of collections(db).tests.find(filter, { ...majority, projection: { file: 1 } })) {
    targets.get(hex(test._id))!.file = test.file;
  }
  let bytes = 0;
  const history: History = { reports: [], hashes: [""], hashIndex: new Map() };
  for await (const doc of historyCursor(db, batch, keys)) {
    bytes += doc.bytes;
    append(targets, history, doc, batch.context);
    if (bytes > budget) break;
  }
  // A custom quota can exceed the default. Never charge another test's reports
  // against a sparse test: bisect before declaring any individual history incomplete.
  if (bytes > budget && keys.length > 1) {
    const remaining: Binary[] = [];
    for (const target of targets.values()) {
      if (target.bytes > budget) batch.summaries.push(summarize(target, history, batch.asOf, false));
      else remaining.push(target.t);
    }
    targets.clear();
    const mid = remaining.length >> 1;
    if (mid) await loadChunk(db, batch, remaining.slice(0, mid), budget);
    if (remaining.length) await loadChunk(db, batch, remaining.slice(mid), budget);
    return;
  }
  for (const target of targets.values()) {
    batch.summaries.push(summarize(target, history, batch.asOf, bytes <= budget));
    if (batch.summaries.length % 50 === 0) await setImmediate();
  }
}

export async function loadPending(db: Db, input: SeriesContext, now?: Date, budget?: number) {
  return readPending(db, await claimSeries(db, input, now), budget);
}

export async function readPending(db: Db, ticket: Claim, budget = DEFAULT_REPO_STORAGE_QUOTA_BYTES): Promise<PendingBatch> {
  if (!Number.isSafeInteger(budget) || budget < 1 || budget > DEFAULT_REPO_STORAGE_QUOTA_BYTES) {
    throw new RangeError("Invalid history budget");
  }
  const { context: { repoId }, seriesId, asOf } = ticket;
  const batch: PendingBatch = { ...ticket, requests: [], summaries: [] };
  const wanted = new Map<string, Binary>();
  const pending = collections(db).runs.find({ repoId, seriesId, ...eligible(asOf) }, {
    ...majority, projection: { "results.t": 1, scoringRevision: 1 }, sort: { scoringPendingAt: 1, _id: 1 },
    hint: "series_requests", limit: 50,
  });
  for await (const run of pending) {
    batch.requests.push({ _id: run._id, scoringRevision: run.scoringRevision ?? { $exists: false } });
    for (const { t } of run.results) wanted.set(hex(t), t);
  }
  // One scan covers every key: the byte budget, not the number of keys, bounds memory.
  if (wanted.size) await loadChunk(db, batch, [...wanted.values()], budget);
  return batch;
}

/** Refresh only due keys. A refresh never acknowledges uploads. */
export async function loadStale(db: Db, context: SeriesContext, now?: Date) {
  const ticket = await claimSeries(db, context, now);
  const { seriesId, epoch, asOf } = ticket;
  const due = await collections(db).scores.find({
    repoId: context.repoId, seriesId, epoch, staleAfter: { $lt: asOf }, expiresAt: { $gte: asOf },
  }, { ...majority, hint: "series_epoch", projection: { t: 1 }, sort: { staleAfter: 1 }, limit: refreshSize }).toArray();
  const batch: PendingBatch = { ...ticket, requests: [], summaries: [] };
  if (due.length) await loadChunk(db, batch, due.map(row => row.t), DEFAULT_REPO_STORAGE_QUOTA_BYTES);
  return batch;
}
