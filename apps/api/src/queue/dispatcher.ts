import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { errorCode, log as defaultLog } from "../log.js";
import { MAX_DISPATCH_WAIT_MS, QUEUE_NAME, QUEUE_PREFIX } from "./names.js";
import { jobId, type ScoringDispatcher, type ScoringJob } from "../scoring/jobs.js";

export class QueueUnavailableError extends Error {
  readonly code = "QUEUE_UNAVAILABLE";
  constructor() { super("The scoring queue is unreachable."); }
}

export interface QueueOptions {
  prefix?: string;
  log?: typeof defaultLog;
  /** Called each time the connection becomes usable. */
  onReady?: () => void;
}

/** Puts jobs on the BullMQ queue. Redis is only a doorbell: MongoDB holds the work, so nothing is
 * buffered here and a caller never waits for a reconnection. */
export class QueueDispatcher implements ScoringDispatcher {
  private readonly redis: Redis;
  private readonly log: typeof defaultLog;
  private queue: Promise<Queue> | undefined;
  private closing: Promise<void> | undefined;
  private lastError: string | undefined;
  private reachable: boolean | undefined;

  constructor(url: string, private readonly options: QueueOptions = {}) {
    this.log = options.log ?? defaultLog;
    this.redis = new Redis(url, {
      connectionName: `${options.prefix ?? QUEUE_PREFIX}:dispatcher`,
      connectTimeout: MAX_DISPATCH_WAIT_MS, commandTimeout: MAX_DISPATCH_WAIT_MS,
      maxRetriesPerRequest: 1, enableOfflineQueue: false,
      retryStrategy: attempts => Math.min(250 * 2 ** Math.min(attempts, 10), 10_000),
    });
    this.redis.on("error", (error: unknown) => { this.lastError = errorCode(error); });
    this.redis.on("ready", () => {
      this.reachable = true;
      this.log("info", "queue.connected");
      this.options.onReady?.();
    });
    this.redis.on("close", () => {
      if (this.reachable !== false && !this.closing) this.log("warn", "queue.unavailable", { code: this.lastError });
      this.reachable = false;
    });
  }

  get available(): boolean {
    return this.redis.status === "ready" && !this.closing;
  }

  async prepare(): Promise<void> {
    await this.waitUntilReachable();
    const queue = await this.open();
    // Kept in Redis, so a flush loses it. One scoring job at a time across all worker processes.
    await queue.setGlobalConcurrency(1);
  }

  async dispatch(job: ScoringJob, retry?: { attempt: number; delayMs: number }): Promise<void> {
    const queue = await this.open();
    await queue.add(job.kind, job, {
      jobId: jobId(job, retry?.attempt), ...(retry && { delay: retry.delayMs }),
      // MongoDB decides about retries. A kept job would block its ID from being used again.
      attempts: 1, removeOnComplete: true, removeOnFail: true,
    });
  }

  async counts(): Promise<Record<string, number>> {
    return (await this.open()).getJobCounts("wait", "active", "delayed");
  }

  close(): Promise<void> {
    this.closing ??= (async () => {
      const usable = this.redis.status === "ready";
      if (this.queue) await this.queue.then(queue => queue.close()).catch(() => {});
      if (usable) await this.redis.quit().catch(() => {});
      this.redis.disconnect();
    })();
    return this.closing;
  }

  private open(): Promise<Queue> {
    if (!this.available) return Promise.reject(new QueueUnavailableError());
    this.queue ??= this.create();
    return this.queue;
  }

  private async create(): Promise<Queue> {
    const queue = new Queue(QUEUE_NAME, { connection: this.redis, prefix: this.options.prefix ?? QUEUE_PREFIX });
    queue.on("error", () => {}); // Reported through the connection above and through each call.
    try {
      await queue.waitUntilReady();
      return queue;
    } catch (error) {
      // A queue whose first handshake failed never recovers. The next call makes a new one.
      this.queue = undefined;
      void queue.close().catch(() => {});
      throw error;
    }
  }

  private async waitUntilReachable(): Promise<void> {
    if (this.available || this.closing) return;
    await new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timer);
        this.redis.off("ready", done);
        resolve();
      };
      const timer = setTimeout(done, MAX_DISPATCH_WAIT_MS);
      this.redis.on("ready", done);
    });
  }
}
