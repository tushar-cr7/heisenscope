import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { QUEUE_NAME, QUEUE_PREFIX } from "../src/queue/names.js";

// The live queue tests may only touch what they created. Everything they open or write carries a
// prefix that no other program has, and cleanup selects by that prefix and nothing else.

export function localRedisUrl(url: string): string {
  if (!/^redis:\/\/(?:localhost|127\.0\.0\.1)(?::[0-9]{1,5})?\/?$/.test(url)) {
    throw new Error("REDIS_TEST_URL must identify one loopback Redis server, without credentials or a database number.");
  }
  return url;
}

export const uniquePrefix = () => "hs-test-" + randomUUID();

function assertOwn(prefix: string) {
  if (!/^hs-test-[0-9a-f-]{36}$/.test(prefix)) throw new Error("Not a test prefix: " + prefix);
}

/** An empty server is the only sign of a disposable one. Data of any kind means it is not ours. */
export async function assertDisposable(redis: Redis): Promise<void> {
  if (/^db\d+:/m.test(await redis.info("keyspace"))) {
    throw new Error("REDIS_TEST_URL holds data. The queue tests need a disposable, empty Redis of their own. Nothing was changed.");
  }
}

export async function ownKeys(redis: Redis, prefix: string): Promise<string[]> {
  assertOwn(prefix);
  const found = new Set<string>();
  let cursor = "0";
  do {
    const [next, keys] = await redis.scan(cursor, "MATCH", prefix + ":*", "COUNT", 500);
    for (const key of keys) found.add(key);
    cursor = next;
  } while (cursor !== "0");
  return [...found];
}

/** What a Redis restart without persistence does to one queue. */
export async function loseKeys(redis: Redis, prefix: string): Promise<void> {
  const keys = await ownKeys(redis, prefix);
  if (keys.length) await redis.del(...keys);
}

/** Cut the connections whose name starts with the prefix, one by one. Returns how many. */
export async function cutConnections(redis: Redis, prefix: string): Promise<number> {
  assertOwn(prefix);
  const list = String(await redis.client("LIST"));
  const ids = list.split("\n").flatMap(line => {
    const id = /^id=(\d+) /.exec(line)?.[1], name = / name=(\S*)/.exec(line)?.[1];
    return id && name?.startsWith(prefix + ":") ? [id] : [];
  });
  for (const id of ids) await redis.call("CLIENT", "KILL", "ID", id);
  return ids.length;
}

/** Data and a connection of somebody else, including a queue under the standard prefix that a
 * worker or cleanup with the wrong prefix would consume, reconfigure or delete. */
export async function plantSentinels(url: string) {
  const foreign = "unrelated-" + randomUUID(), queue = `${QUEUE_PREFIX}:${QUEUE_NAME}`;
  const redis = new Redis(url, { connectionName: foreign, retryStrategy: () => null, maxRetriesPerRequest: 0 });
  let closed = false;
  redis.on("error", () => {});
  redis.on("close", () => { closed = true; });
  const keys = [foreign, `${queue}:meta`, `${queue}:wait`, `${queue}:1`];
  await redis.set(foreign, "keep");
  await redis.hset(`${queue}:meta`, "concurrency", "7");
  await redis.rpush(`${queue}:wait`, "1");
  await redis.hset(`${queue}:1`, "name", "score", "data", "{}");
  const read = async () => Promise.all(keys.map(async key => (await redis.dumpBuffer(key))?.toString("hex") ?? null));
  const id = await redis.client("ID"), before = await read();
  return {
    /** What changed. Empty when the connection and every key are as they were. */
    async damage(): Promise<string[]> {
      if (closed || await redis.client("ID") !== id) return ["connection"];
      const now = await read();
      return keys.filter((_, i) => now[i] !== before[i]);
    },
    async remove() {
      if (!closed) await redis.del(...keys);
      redis.disconnect();
    },
  };
}
