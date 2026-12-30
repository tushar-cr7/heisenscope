import { Redis } from "ioredis";
import { MAX_DISPATCH_WAIT_MS, QUEUE_NAME, QUEUE_PREFIX } from "./names.js";

export interface QueueInspection {
  wait: number;
  active: number;
  delayed: number;
  /** Null when the setting is missing. A running worker restores it on its next pass. */
  globalConcurrency: number | null;
}

/** Look at the queue without joining it. Opening a BullMQ queue writes its settings, so this reads
 * the keys directly. Four plain read commands also work for a Redis account that may only read. */
export async function inspectQueue(url: string, prefix = QUEUE_PREFIX): Promise<QueueInspection | "unreachable" | "denied"> {
  const redis = new Redis(url, {
    connectionName: `${prefix}:status`, connectTimeout: MAX_DISPATCH_WAIT_MS, commandTimeout: MAX_DISPATCH_WAIT_MS,
    lazyConnect: true, enableReadyCheck: false, maxRetriesPerRequest: 0, retryStrategy: () => null,
  });
  // ioredis emits the AUTH rejection before connect() rejects with a generic close.
  // Keep just the classification for this one connection, never the raw error.
  const denied = (error: unknown) => error instanceof Error && /^(?:NOPERM|NOAUTH|WRONGPASS)\b/.test(error.message);
  let accessDenied = false;
  redis.on("error", (error: unknown) => { accessDenied ||= denied(error); });
  const key = (name: string) => `${prefix}:${QUEUE_NAME}:${name}`;
  try {
    await redis.connect();
    const [wait, active, delayed, concurrency] = await Promise.all([
      redis.llen(key("wait")), redis.llen(key("active")), redis.zcard(key("delayed")), redis.hget(key("meta"), "concurrency"),
    ]);
    return { wait, active, delayed, globalConcurrency: concurrency === null ? null : Number(concurrency) };
  } catch (error) {
    return accessDenied || denied(error) ? "denied" : "unreachable";
  } finally {
    redis.disconnect();
  }
}
