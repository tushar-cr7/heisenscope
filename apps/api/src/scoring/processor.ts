import { Binary, ObjectId, type Db } from "mongodb";
import { collections } from "../db/collections.js";
import { log as defaultLog, errorCategory, errorCode } from "../log.js";
import type { WorkerActivity } from "./activity.js";
import { closeExpired, forgetRetry, openAttempt, readWork, type Attempt, type Settled } from "./attempts.js";
import { backfillLegacyRuns, majority, normalized, seriesKey, type SeriesContext } from "./context.js";
import { ScoringError, classifyScoringError } from "./errors.js";
import { scoringJobSchema, type ScoringDispatcher, type ScoringJob } from "./jobs.js";
import { nextUnit, type SeriesWork, type Unit } from "./load.js";
import { refreshStaleSeries, scorePendingSeries } from "./service.js";

/** Reaches BullMQ, which stores and prints it, so it carries a code and nothing else. */
export class ScoringJobError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "ScoringJobError";
  }
}

export interface JobResult {
  /** idle: nothing to do. busy: another worker owns the series. deferred: still backing off.
   * continued: the rest is in another job. */
  status: "scored" | "refreshed" | "continued" | "idle" | "missing" | "busy" | "deferred" | "dead" | "paused";
  batches?: number;
  runs?: number;
  tests?: number;
}

interface Target extends SeriesWork { context: SeriesContext }

interface ProcessorOptions {
  db: Db;
  activity: WorkerActivity;
  dispatcher: ScoringDispatcher;
  log?: typeof defaultLog;
  /** Batches of up to 50 uploads, or 2,000 stale scores, before the rest moves to another job. */
  maxBatches?: number;
  /** Silence after which an attempt counts as crashed. */
  leaseMs?: number;
}

const contextFields = { repoId: 1, branch: 1, variant: 1, workflow: 1, workflowPath: 1, workflowCallId: 1, job: 1 } as const;
// A retry that arrives a moment early would be deferred again.
const RETRY_MARGIN_MS = 250;

/** Runs one job against MongoDB. Knows nothing about Redis: markers and attempt records decide
 * what is done, so a job may be repeated, lost or delivered twice. */
export class ScoringProcessor {
  private readonly db: Db;
  private readonly log: typeof defaultLog;
  private readonly maxBatches: number;
  private stopping = false;

  constructor(private readonly options: ProcessorOptions) {
    this.db = options.db;
    this.log = options.log ?? defaultLog;
    this.maxBatches = options.maxBatches ?? 10;
  }

  /** Finish the current batch and leave the rest pending. */
  stop() { this.stopping = true; }

  async process(input: ScoringJob): Promise<JobResult> {
    const parsed = scoringJobSchema.safeParse(input);
    if (!parsed.success) {
      this.log("error", "scoring.job_invalid");
      throw new ScoringJobError("INVALID_JOB");
    }
    const job = parsed.data;
    const started = performance.now();
    let target: Target | null = null;
    try {
      target = await this.resolve(job);
      if (!target) return this.done(job, null, { status: "missing" }, started);
      const row = await readWork(this.db, target);
      if (row?.state === "dead" || row?.state === "deferred") return this.done(job, target, { status: row.state }, started);
      if (row?.state === "running") return this.done(job, target, { status: "busy" }, started);
      // Look before claiming: a claim made for nothing would only supersede a working one.
      const unit = await nextUnit(this.db, target);
      if (row?.state === "expired") {
        const closed = await closeExpired(this.db, row, unit?.id ?? null);
        if (closed === "renewed") return this.done(job, target, { status: "busy" }, started);
        if (closed !== "progressed") {
          await this.retryLater(job, target, closed, { category: "crash" });
          return this.done(job, target, { status: closed.row.status === "dead" ? "dead" : "deferred" }, started);
        }
      }
      if (!unit) {
        if (row) await forgetRetry(this.db, row);
        return this.done(job, target, { status: "idle" }, started);
      }
      if (!await this.options.activity.begin(target.repoId)) return this.done(job, target, { status: "paused" }, started);
      try {
        return await this.attempt(job, target, unit, started);
      } finally {
        // Only now: a purge or reset must also wait for the accounting of the last batch.
        // The next announcement or the heartbeat timeout repairs a failure here.
        await this.options.activity.end().catch((error: unknown) => this.log("warn", "scoring.worker_status_failed", { code: errorCode(error) }));
      }
    } catch (error) {
      if (error instanceof ScoringJobError) throw error;
      // Nothing was attempted. The markers are untouched and the reconciler tries again later.
      throw this.failed(job, target, error, started);
    }
  }

  private async attempt(job: ScoringJob, target: Target, unit: Unit, started: number): Promise<JobResult> {
    const attempt = await openAttempt(this.db, target, unit.id, this.options.leaseMs);
    if (!attempt) return this.done(job, target, { status: "busy" }, started);
    const stopRenewing = attempt.keepAlive();
    let result: JobResult;
    try {
      result = await this.work(job, target, attempt);
    } catch (error) {
      const failure = classifyScoringError(error);
      // If this fails too, the lease runs out and the next attempt counts this one as abandoned.
      const settled = await attempt.fail(failure).catch((recording: unknown) => {
        this.log("error", "scoring.failure_unrecorded", { ...describe(job, target), code: errorCode(recording) });
        return null;
      });
      if (!settled) throw this.failed(job, target, error, started);
      await this.retryLater(job, target, settled, { category: failure.category, cause: errorCategory(error), durationMs: elapsed(started) });
      throw new ScoringJobError(failure.code);
    } finally {
      stopRenewing();
    }
    // Stopping before the first batch proves nothing about an earlier failure.
    const untouched = result.status === "continued" && !result.batches;
    await (untouched ? attempt.release() : attempt.resolve()).catch((error: unknown) => {
      // The scores are stored and acknowledged. The lease runs out, and nothing is charged for it.
      this.log("warn", "scoring.attempt_unsettled", { ...describe(job, target), code: errorCode(error) });
    });
    return this.done(job, target, result, started, unit.waitedMs);
  }

  private async resolve(job: ScoringJob): Promise<Target | null> {
    const { runs, scores } = collections(this.db);
    if (job.kind === "refresh") {
      const repoId = new ObjectId(job.repoId), seriesId = new Binary(Buffer.from(job.seriesId, "hex"));
      const row = await scores.findOne({ repoId, seriesId }, { ...majority, projection: contextFields });
      return row && { repoId, seriesId, kind: job.kind, context: normalized(row) };
    }
    const run = await runs.findOne({ _id: new ObjectId(job.uploadId) }, { ...majority, projection: { ...contextFields, seriesId: 1 } });
    if (!run) return null;
    if (!run.seriesId) await backfillLegacyRuns(this.db, run.repoId);
    return { repoId: run.repoId, seriesId: seriesKey(run), kind: job.kind, context: normalized(run) };
  }

  private async work(job: ScoringJob, target: Target, attempt: Attempt): Promise<JobResult> {
    const total = { batches: 0, runs: 0, tests: 0 };
    let next: Unit | null = null;
    while (total.batches < this.maxBatches && !this.stopping) {
      // Generations and revisions already protect the data. This only stops needless work early.
      if (total.batches && !await attempt.renew()) throw new ScoringError("ATTEMPT_LOST");
      const { runs, tests } = job.kind === "score" ? await scorePendingSeries(this.db, target.context)
        : { runs: 0, tests: await refreshStaleSeries(this.db, target.context) };
      if (runs || tests) total.batches++;
      total.runs += runs;
      total.tests += tests;
      next = await nextUnit(this.db, target);
      if (!next) return { status: job.kind === "score" ? "scored" : "refreshed", ...total };
      if (!runs && !tests) break; // Outstanding, yet out of reach for now. That settles nothing.
    }
    // Give other series a turn. The reconciler finds this work if the queue cannot take it.
    if (total.batches && !this.stopping && next?.uploadId) await this.options.dispatcher.dispatch({ kind: "score", uploadId: next.uploadId }).catch(() => {});
    return { status: "continued", ...total };
  }

  private done(job: ScoringJob, target: Target | null, result: JobResult, started: number, waitedMs?: number): JobResult {
    this.log("info", "scoring.job_completed", {
      ...describe(job, target), ...result, durationMs: elapsed(started),
      // Age of the oldest upload when scoring finished: the delay a user would notice.
      ...(waitedMs !== undefined && job.kind === "score" && { pendingMs: waitedMs + elapsed(started) }),
    });
    return result;
  }

  /** Report a counted failure and queue its retry. The reconciler covers a lost retry. */
  private async retryLater(job: ScoringJob, target: Target, { row, delayMs }: Settled, details: Record<string, unknown>): Promise<void> {
    const { status, code, failures, crashes, deferrals } = row;
    const dead = status === "dead";
    this.log(dead ? "error" : "warn", dead ? "scoring.series_dead" : "scoring.job_failed", {
      ...describe(job, target), code, ...details, failures, crashes, deferrals, retryInMs: dead ? null : delayMs,
    });
    if (dead || this.stopping) return;
    await this.options.dispatcher.dispatch(job, { attempt: failures + crashes + deferrals, delayMs: delayMs + RETRY_MARGIN_MS }).catch(() => {});
  }

  /** A failure that left no durable trace. */
  private failed(job: ScoringJob, target: Target | null, error: unknown, started: number): ScoringJobError {
    const { category, code } = classifyScoringError(error);
    this.log("warn", "scoring.job_failed", { ...describe(job, target), category, code, cause: errorCategory(error), durationMs: elapsed(started) });
    return new ScoringJobError(code);
  }
}

const elapsed = (started: number) => Math.round(performance.now() - started);

function describe(job: ScoringJob, target: Target | null) {
  return {
    kind: job.kind, ...(job.kind === "score" && { uploadId: job.uploadId }),
    ...(target && { repoId: target.repoId.toHexString(), seriesId: target.seriesId.toString("hex") }),
  };
}
