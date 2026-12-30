/** Work may be offered this long without a single scored batch before the worker counts as stalled.
 * Longer than the largest measured job and a crash with its lease and first retry. */
export const STALL_MS = 5 * 60_000;
/** An upload that waits longer than this needs somebody to look, whatever the reason. */
export const OLD_BACKLOG_MS = 15 * 60_000;

export type SchemaState = "pending" | "ready" | "conflict";

export interface WorkerFacts {
  stopping: boolean;
  consuming: boolean;                  // BullMQ's loop runs
  database: boolean;                   // the last heartbeat was written
  queue: boolean;                      // the Redis connection is usable
  schema: SchemaState;
  lastReconciledMs: number | null;
  reconcileIntervalMs: number;
  stalled: boolean;
}

/** Whether this worker can do its job, and if not, every reason. A heartbeat is only one of them. */
export function assessWorker(facts: WorkerFacts): { ready: boolean; reasons: string[] } {
  const late = Math.max(3 * facts.reconcileIntervalMs, 2 * 60_000);
  const reasons = ([
    ["STOPPING", facts.stopping],
    ["NOT_CONSUMING", !facts.consuming],
    ["DATABASE_DOWN", !facts.database],
    ["QUEUE_DOWN", !facts.queue],
    ["SCHEMA_CONFLICT", facts.schema === "conflict"],
    ["NOT_INITIALIZED", facts.schema === "pending"],
    ["NEVER_RECONCILED", facts.lastReconciledMs === null],
    ["RECONCILIATION_LATE", facts.lastReconciledMs !== null && facts.lastReconciledMs > late],
    ["STALLED", facts.stalled],
  ] as const).filter(([, applies]) => applies).map(([reason]) => reason);
  return { ready: !reasons.length, reasons };
}

/** What a reconciliation pass found out about outstanding work. A sweep takes several passes if there
 * are more series than one pass visits, and its last pass can be empty. */
export interface SweepReport {
  dispatched: number;          // series with waiting uploads that were sent to the queue
  refreshed: number;           // series with expired scores that were sent to the queue
  pendingSwept: boolean;       // this pass reached the end of the waiting uploads
  scoresSwept: boolean;        // this pass reached the end of the scores
}

/** Whether one kind of work is outstanding. Only a whole sweep can show that none is. */
class Demand {
  outstanding = false;
  private found = false;       // in the present sweep

  passed(due: number, swept: boolean) {
    if (due) this.found = this.outstanding = true;
    if (!swept) return;
    this.outstanding = this.found;
    this.found = false;
  }
}

/** Tells an idle worker from one that achieves nothing. Finished jobs do not count: a job that finds
 * its series busy, paused or already scored finishes too. */
export class ProgressTracker {
  private readonly pending = new Demand();
  private readonly refresh = new Demand();
  private dueSince: number | undefined;
  private scoredAt: number | undefined;

  constructor(private readonly now = () => performance.now()) {}

  /** The clock runs from the first pass that sent work until a batch is scored, or until whole sweeps
   * of both kinds have found nothing to send. */
  passed({ dispatched, refreshed, pendingSwept, scoresSwept }: SweepReport) {
    this.pending.passed(dispatched, pendingSwept);
    this.refresh.passed(refreshed, scoresSwept);
    if (dispatched || refreshed) this.dueSince ??= this.now();
    else if (!this.pending.outstanding && !this.refresh.outstanding) this.dueSince = undefined;
  }

  scored() {
    this.scoredAt = this.now();
    this.dueSince = undefined;
  }

  get stalled(): boolean { return this.dueSince !== undefined && this.now() - this.dueSince > STALL_MS; }
  get lastProgressMs(): number | null { return this.scoredAt === undefined ? null : Math.round(this.now() - this.scoredAt); }
}

export interface ScoringWork {
  pendingUploads: number;
  futureDatedUploads: number;
  oldestPendingMs: number | null;
  retryingSeries: number;
  deadSeries: number;
  pausedRepositories: number;
  unfinishedOperations: number;
  liveWorkers: number;
  activeWorkers: number;
  stalledWorkers: number;
  lastReconciledMs: number | null;
  lastProgressMs: number | null;
}

/** Conditions that need an operator, with how many there are. Empty means that work is moving. */
export function attention(work: ScoringWork): Record<string, number> {
  const found: Record<string, number> = {
    NO_LIVE_WORKER: work.liveWorkers ? 0 : 1,
    NEVER_RECONCILED: work.liveWorkers && work.lastReconciledMs === null ? 1 : 0,
    STALLED_WORKERS: work.stalledWorkers,
    DEAD_SERIES: work.deadSeries,
    RETRYING_SERIES: work.retryingSeries,
    UNFINISHED_OPERATIONS: work.unfinishedOperations,
    FUTURE_DATED_UPLOADS: work.futureDatedUploads,
    OLD_BACKLOG: (work.oldestPendingMs ?? 0) > OLD_BACKLOG_MS ? work.pendingUploads : 0,
  };
  return Object.fromEntries(Object.entries(found).filter(([, count]) => count > 0));
}
