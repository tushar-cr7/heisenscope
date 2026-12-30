import { MaxKey, type Binary, type Db, type Filter, type ObjectId } from "mongodb";
import { collections, type RunDocument } from "../db/collections.js";
import { errorCode, log as defaultLog } from "../log.js";
import { held } from "./activity.js";
import { workState, type WorkState } from "./attempts.js";
import { backfillLegacyRuns, durable, eligible, majority, serverClock } from "./context.js";
import type { SweepReport } from "./health.js";
import type { ScoringDispatcher, ScoringJob } from "./jobs.js";

export const RECONCILE_INTERVAL_MS = 30_000;
const MAX_INTERVAL_MS = 5 * 60_000;

export function nextInterval(intervalMs: number, failures: number): number {
  return Math.min(intervalMs * 2 ** Math.min(failures, 20), Math.max(intervalMs, MAX_INTERVAL_MS));
}

/** Series visited per pass while no window has expired. Enough to find orphaned scores in time. */
const SWEEP_SIZE = 20;
/** Orphaned scores deleted per pass. */
const SWEEP_ROWS = 5_000;

interface Position { repoId: ObjectId; seriesId: Binary | null }
interface ScoreGroup { repoId: ObjectId; seriesId: Binary; epoch: ObjectId }
interface Candidate { repoId: ObjectId; seriesId: Binary; job: ScoringJob }

export interface ReconcileReport extends SweepReport {
  scanned: number;             // series visited, pending and stale
  deferred: number; dead: number; paused: number; running: number;   // visited but left alone
  orphans: number;             // scores deleted because their series epoch no longer exists
}

interface ReconcilerOptions {
  db: Db;
  dispatcher: ScoringDispatcher;
  log?: typeof defaultLog;
  /** Runs before each pass, for example to connect and create indexes. */
  prepare?: () => Promise<void>;
  /** Runs after each successful pass. */
  onPass?: (report: ReconcileReport) => void;
  intervalMs?: number;
  /** Series visited per pass and kind. Each costs one index seek. */
  pageSize?: number;
  /** Legacy pages of 250 runs upgraded per pass. */
  backfillPages?: number;
}

/** Re-creates queue jobs from MongoDB: after a failed enqueue, a Redis or process restart, a lost
 * job, or an expired window. Adding a job that is already queued has no effect.
 *
 * Each pass walks one index entry per series and remembers where it stopped. However many uploads
 * a dead or backed-off series has, it costs one seek per cycle and cannot hide the next series. */
export class Reconciler {
  private readonly db: Db;
  private readonly log: typeof defaultLog;
  private pendingAfter: Position | undefined;
  private scoresAfter: ScoreGroup | undefined;
  /** null once every repository has been checked. */
  private backfillAfter: ObjectId | null | undefined;
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private stopped = false;
  private failures = 0;

  constructor(private readonly options: ReconcilerOptions) {
    this.db = options.db;
    this.log = options.log ?? defaultLog;
  }

  start() { this.schedule(0); }

  /** Run the next pass now, for example after the queue comes back. */
  wake() {
    if (!this.timer) return; // Not started, or a pass is running.
    clearTimeout(this.timer);
    this.schedule(0);
  }

  /** Resolves after a pass that is already running. */
  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
  }

  private schedule(delayMs: number) {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.running = this.pass();
    }, delayMs);
  }

  private async pass() {
    const { intervalMs = RECONCILE_INTERVAL_MS } = this.options;
    try {
      const started = performance.now();
      const report = await this.tick();
      if (this.failures) this.log("info", "scoring.reconcile_recovered", { afterFailures: this.failures });
      this.failures = 0;
      this.options.onPass?.(report);
      if (report.dispatched || report.refreshed || report.deferred || report.dead || report.orphans) {
        this.log("info", "scoring.reconciled", { ...report, durationMs: Math.round(performance.now() - started) });
      }
    } catch (error) {
      this.failures++;
      this.log("warn", "scoring.reconcile_failed", { code: errorCode(error), failures: this.failures, retryInMs: nextInterval(intervalMs, this.failures) });
    }
    this.schedule(nextInterval(intervalMs, this.failures));
  }

  async tick(): Promise<ReconcileReport> {
    const report: ReconcileReport = { scanned: 0, dispatched: 0, refreshed: 0, deferred: 0, dead: 0, paused: 0, running: 0, orphans: 0, pendingSwept: false, scoresSwept: false };
    await this.options.prepare?.();
    // Nothing can be delivered while the queue is down, so do not read the database for it.
    await this.options.dispatcher.prepare();
    await this.backfill();
    const now = await serverClock.read(this.db);
    report.dispatched = await this.dispatch(await this.pendingPage(now, report), report, () => { this.pendingAfter = undefined; });
    report.refreshed = await this.dispatch(await this.scorePage(now, report), report, () => { this.scoresAfter = undefined; });
    return report;
  }

  private async backfill() {
    let pages = this.options.backfillPages ?? 4;
    while (pages > 0 && this.backfillAfter !== null) {
      const repo = await collections(this.db).repos.findOne(this.backfillAfter ? { _id: { $gt: this.backfillAfter } } : {},
        { ...majority, projection: { _id: 1 }, sort: { _id: 1 } });
      if (!repo) { this.backfillAfter = null; return; }
      pages = await backfillLegacyRuns(this.db, repo._id, pages);
      if (pages > 0) this.backfillAfter = repo._id;
      pages--; // Empty repositories count too, or many of them would make one long pass.
    }
  }

  private get pageSize() { return this.options.pageSize ?? 100; }

  /** The oldest pending upload of each series, in index order. */
  private async pendingPage(now: Date, report: ReconcileReport): Promise<Candidate[]> {
    // A bound on the leading fields lets the index answer alone. Reports can be large.
    const first = (where: Filter<RunDocument>) => collections(this.db).runs.findOne({ ...where, ...eligible(now) }, {
      ...majority, hint: "series_requests", projection: { repoId: 1, seriesId: 1 },
      sort: { repoId: 1, seriesId: 1, scoringPendingAt: 1, _id: 1 },
    });
    const page: Candidate[] = [];
    for (let i = 0; i < this.pageSize; i++) {
      const after = this.pendingAfter;
      const run = after ? await first({ repoId: after.repoId, seriesId: after.seriesId ? { $gt: after.seriesId } : { $type: "binData" } }) ??
        await first({ repoId: { $gt: after.repoId } }) : await first({ repoId: { $type: "objectId" } });
      this.pendingAfter = run ? { repoId: run.repoId, seriesId: run.seriesId ?? null } : undefined;
      if (!run) { report.pendingSwept = true; break; }
      if (run.seriesId) page.push({ repoId: run.repoId, seriesId: run.seriesId, job: { kind: "score", uploadId: run._id.toHexString() } });
      else await backfillLegacyRuns(this.db, run.repoId, 1); // Written by an old API instance. Found under its key later.
    }
    return page;
  }

  /** Walk one index entry per series and epoch: series with an expired window are refreshed, and
   * scores whose epoch no longer exists are deleted. */
  private async scorePage(now: Date, report: ReconcileReport): Promise<Candidate[]> {
    const { scores, state } = collections(this.db);
    // Usually nothing is due, and one seek proves it.
    const due = await scores.findOne({ staleAfter: { $lt: now }, expiresAt: { $gte: now } }, { ...majority, hint: "stale_scores", projection: { _id: 1 } });
    const size = due ? this.pageSize : Math.min(this.pageSize, SWEEP_SIZE);
    const page: Candidate[] = [], orphans: ScoreGroup[] = [];
    // An epoch is created before its first score and never used twice. So if a score was visible
    // and its epoch is not the current one in a read that is causally later, it is gone for good.
    await this.db.client.withSession({ causalConsistency: true }, async session => {
      const groups: (ScoreGroup & { staleAfter: Date })[] = [];
      while (groups.length < size) {
        const [row] = await scores.find({}, {
          ...majority, session, hint: "series_epoch", projection: { _id: 0, repoId: 1, seriesId: 1, epoch: 1, staleAfter: 1 },
          sort: { repoId: 1, seriesId: 1, epoch: 1, staleAfter: 1 }, limit: 1,
          ...(this.scoresAfter && { min: { ...this.scoresAfter, staleAfter: new MaxKey() } }),
        }).toArray();
        this.scoresAfter = row && { repoId: row.repoId, seriesId: row.seriesId, epoch: row.epoch };
        if (!row) { report.scoresSwept = true; break; }
        groups.push(row);
      }
      if (!groups.length) return;
      const states = await state.find({ _id: { $in: groups.map(row => row.seriesId) } }, { ...majority, session, projection: { epoch: 1 } }).toArray();
      const epochs = new Map(states.map(row => [row._id.toString("hex"), row.epoch]));
      for (const { repoId, seriesId, epoch, staleAfter } of groups) {
        if (!epochs.get(seriesId.toString("hex"))?.equals(epoch)) orphans.push({ repoId, seriesId, epoch });
        else if (staleAfter < now) {
          page.push({ repoId, seriesId, job: { kind: "refresh", repoId: repoId.toHexString(), seriesId: seriesId.toString("hex") } });
        } else report.scanned++;
      }
    });
    report.orphans = await this.sweep(orphans);
    return page;
  }

  /** Bounded, because one purged series can leave thousands of scores. The rest is found again in
   * the next cycle, and readers ignore it meanwhile. */
  private async sweep(orphans: ScoreGroup[]): Promise<number> {
    const { scores } = collections(this.db);
    let deleted = 0;
    for (const group of orphans) {
      if (deleted >= SWEEP_ROWS) break;
      const rows = await scores.find(group, { ...majority, hint: "series_epoch", projection: { _id: 1 }, limit: SWEEP_ROWS - deleted }).toArray();
      // Naming the epoch again protects a row that was replaced in between.
      deleted += (await scores.deleteMany({ _id: { $in: rows.map(row => row._id) }, epoch: group.epoch }, durable)).deletedCount;
    }
    return deleted;
  }

  private async dispatch(page: Candidate[], report: ReconcileReport, restart: () => void): Promise<number> {
    report.scanned += page.length;
    if (!page.length) return 0;
    const { failures, repos } = collections(this.db);
    const [work, paused] = await Promise.all([
      failures.aggregate<{ _id: { seriesId: Binary }; state: WorkState }>([
        { $match: { _id: { $in: page.map(({ seriesId, job }) => ({ seriesId, kind: job.kind })) } } }, { $project: { state: workState } },
      ], majority).toArray(),
      repos.find({ _id: { $in: page.map(row => row.repoId) }, ...held }, { ...majority, projection: { _id: 1 } }).toArray(),
    ]);
    const states = new Map(work.map(row => [row._id.seriesId.toString("hex"), row.state]));
    const pausedRepos = new Set(paused.map(row => row._id.toHexString()));
    let sent = 0;
    try {
      for (const { repoId, seriesId, job } of page) {
        const state = states.get(seriesId.toString("hex")) ?? "due";
        if (pausedRepos.has(repoId.toHexString())) report.paused++;
        else if (state === "due" || state === "expired") { // The job closes the expired attempt.
          await this.options.dispatcher.dispatch(job);
          sent++;
        } else report[state]++;
      }
    } catch (error) {
      restart(); // The undelivered part of this page must not wait for a whole cycle.
      throw error;
    }
    return sent;
  }
}
