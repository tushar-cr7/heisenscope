import { setTimeout as sleep } from "node:timers/promises";
import { Worker } from "bullmq";
import type { Db, MongoClient } from "mongodb";
import { createIndexInitializer, isSchemaConflict } from "./db/indexes.js";
import { errorCode, log as defaultLog } from "./log.js";
import { QueueDispatcher } from "./queue/dispatcher.js";
import { QUEUE_NAME, QUEUE_PREFIX } from "./queue/names.js";
import { HEARTBEAT_MS, WorkerActivity } from "./scoring/activity.js";
import { assessWorker, ProgressTracker, type SchemaState } from "./scoring/health.js";
import type { ScoringJob } from "./scoring/jobs.js";
import { ScoringJobError, ScoringProcessor } from "./scoring/processor.js";
import { RECONCILE_INTERVAL_MS, Reconciler } from "./scoring/reconcile.js";
import { scoringStatus } from "./scoring/status.js";

export const SHUTDOWN_DEADLINE_MS = 45_000;
const STATUS_INTERVAL_MS = 60_000;

interface WorkerRuntimeOptions {
  client: MongoClient;
  db: Db;
  redisUrl: string;
  prefix?: string;
  log?: typeof defaultLog;
  reconcileIntervalMs?: number;
  /** A job whose worker disappears is delivered again after this long. */
  lockDurationMs?: number;
}

export interface WorkerSnapshot {
  /** Every condition of `assessWorker` holds. A running process alone is not ready. */
  ready: boolean;
  reasons: string[];           // why not
  queue: boolean;
  database: boolean;
  schema: SchemaState;
  completed: number;           // finished jobs, including those that found nothing to do
  failed: number;
  scored: number;              // jobs that scored at least one batch
  stalled: boolean;
  lastReconciledMs: number | null;
  lastProgressMs: number | null;
}

export interface WorkerRuntime {
  snapshot(): WorkerSnapshot;
  /** Resolves if BullMQ stops taking jobs without being asked to. The process must be restarted. */
  stopped: Promise<void>;
  /** False when the deadline passed first. The caller must then exit the process. */
  shutdown(deadlineMs?: number): Promise<boolean>;
}

/** Consumes the queue, reconciles it with MongoDB, and schedules refreshes. Starts even when a
 * dependency is down, and works once it is back. Owns `client` from here on. */
export function startWorker({ client, db, redisUrl, prefix = QUEUE_PREFIX, log = defaultLog, reconcileIntervalMs = RECONCILE_INTERVAL_MS, lockDurationMs = 60_000 }: WorkerRuntimeOptions): WorkerRuntime {
  const activity = new WorkerActivity(db);
  const ensureIndexes = createIndexInitializer(db);
  const prepareDatabase = async () => {
    await client.connect(); // Reopens a topology closed by a failed first connection.
    try {
      await ensureIndexes();
      schema = "ready";
    } catch (error) {
      if (isSchemaConflict(error)) schema = "conflict";
      throw error;
    }
  };
  let schema: SchemaState = "pending";
  let stopping = false, database = false, completed = 0, failed = 0, scored = 0, lastReconciledAt: number | undefined;
  const progress = new ProgressTracker();
  let active: Promise<unknown> = Promise.resolve();

  const dispatcher = new QueueDispatcher(redisUrl, {
    prefix, log,
    // Redis may have come back empty.
    onReady: () => { reconciler.wake(); },
  });
  const processor = new ScoringProcessor({ db, activity, dispatcher, log });
  const reconciler: Reconciler = new Reconciler({
    db, dispatcher, log, prepare: prepareDatabase, intervalMs: reconcileIntervalMs,
    onPass: report => {
      lastReconciledAt = performance.now();
      progress.passed(report);
    },
  });

  async function run(data: ScoringJob) {
    try {
      await prepareDatabase();
      const { batches } = await processor.process(data);
      completed++;
      if (batches) {
        scored++;
        progress.scored();
      }
    } catch (error) {
      failed++;
      // BullMQ stores and prints this error, so driver messages must not reach it.
      throw error instanceof ScoringJobError ? error : new ScoringJobError(errorCode(error));
    }
  }
  const worker = new Worker<ScoringJob, void>(QUEUE_NAME, job => {
    const work = run(job.data);
    active = work.catch(() => {});
    return work;
  }, {
    connection: { url: redisUrl, connectionName: `${prefix}:worker`, connectTimeout: 2_000, retryStrategy: attempts => Math.min(250 * 2 ** Math.min(attempts, 10), 10_000) },
    prefix, autorun: false, concurrency: 1, lockDuration: lockDurationMs, stalledInterval: Math.min(30_000, lockDurationMs), maxStalledCount: 3,
  });
  worker.on("error", error => {
    // The dispatcher already reports connection loss, once per outage.
    if (dispatcher.available) log("warn", "worker.queue_error", { code: errorCode(error) });
  });
  worker.on("stalled", jobId => { log("warn", "worker.job_stalled", { jobId }); });
  const stopped = worker.run().catch((error: unknown) => { log("error", "worker.run_failed", { code: errorCode(error) }); })
    .then(() => stopping ? new Promise<void>(() => {}) : undefined);

  const sinceReconciled = () => lastReconciledAt === undefined ? null : Math.round(performance.now() - lastReconciledAt);
  async function heartbeat() {
    try {
      const lastReconciledMs = sinceReconciled();
      await activity.heartbeat(lastReconciledMs === null ? undefined : { lastReconciledMs, lastProgressMs: progress.lastProgressMs, stalled: progress.stalled });
      database = true;
    } catch (error) {
      if (database) log("warn", "worker.heartbeat_failed", { code: errorCode(error) });
      database = false;
    }
  }
  let beating = heartbeat();
  const heartbeats = setInterval(() => { beating = heartbeat(); }, HEARTBEAT_MS);

  const snapshot = (): WorkerSnapshot => {
    const queue = dispatcher.available, lastReconciledMs = sinceReconciled(), { stalled, lastProgressMs } = progress;
    return {
      ...assessWorker({ stopping, consuming: worker.isRunning(), database, queue, schema, lastReconciledMs, reconcileIntervalMs, stalled }),
      queue, database, schema, completed, failed, scored, stalled, lastReconciledMs, lastProgressMs,
    };
  };
  async function report() {
    const [work, jobs] = await Promise.all([scoringStatus(db).catch(() => undefined), dispatcher.counts().catch(() => undefined)]);
    if (stopping) return;
    const { reasons, ...own } = snapshot(), open = { ...work?.attention, ...Object.fromEntries(reasons.map(reason => [reason, 1])) };
    // This worker's own ages replace those of all workers. A warning here is what an alert should watch.
    log(Object.keys(open).length ? "warn" : "info", "worker.status", { ...work, ...own, attention: open, ...(jobs && { jobs }) });
  }
  const reports = setInterval(() => { void report(); }, STATUS_INTERVAL_MS);

  reconciler.start();
  log("info", "worker.started", { workerId: activity.id });

  async function drain() {
    const steps: [string, () => Promise<unknown>][] = [
      ["pause", () => worker.pause(true)], // Take no new job. Do not wait for the current one yet.
      ["reconciler", () => reconciler.stop()],
      ["job", () => active],
      // Without a connection BullMQ would wait for a reconnection. The job is done, so just drop it.
      ["worker", () => worker.close(!dispatcher.available)],
      ["queue", () => dispatcher.close()],
      ["heartbeat", async () => { await beating; if (database) await activity.close(); }],
      ["database", () => client.close()],
    ];
    for (const [step, close] of steps) {
      try {
        await close();
      } catch (error) {
        log("warn", "worker.shutdown_step_failed", { step, code: errorCode(error) });
      }
    }
    return true;
  }
  let shutdown: Promise<boolean> | undefined;

  return {
    snapshot, stopped,
    shutdown(deadlineMs = SHUTDOWN_DEADLINE_MS) {
      shutdown ??= (async () => {
        stopping = true;
        log("info", "worker.stopping");
        clearInterval(heartbeats);
        clearInterval(reports);
        processor.stop();
        const timer = new AbortController();
        const deadline = sleep(deadlineMs, false, { signal: timer.signal }).catch(() => false);
        const clean = await Promise.race([drain(), deadline]);
        timer.abort();
        // Unfinished work keeps its markers, and its claim is fenced by the next one.
        log(clean ? "info" : "error", clean ? "worker.stopped" : "worker.shutdown_timed_out", { completed, failed });
        return clean;
      })();
      return shutdown;
    },
  };
}
