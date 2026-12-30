import { MongoClient } from "mongodb";
import { ConfigurationError, explicitDatabaseName, parseEnv } from "./config.js";
import { startHealthServer } from "./health-server.js";
import { startWorker } from "./worker-runtime.js";

async function main() {
  const { MONGODB_URI, REDIS_URL, SCORING_QUEUE_PREFIX, WORKER_HEALTH_PORT, HOST } = parseEnv(process.env);
  if (!MONGODB_URI || !REDIS_URL) {
    console.error("The scoring worker requires " + (MONGODB_URI ? "REDIS_URL." : "MONGODB_URI."));
    process.exitCode = 1;
    return;
  }
  const databaseName = explicitDatabaseName(MONGODB_URI);
  // First of all, because it can fail. Nothing is connected or consumed before it succeeds.
  let read = () => ({ ready: false, reasons: ["NOT_INITIALIZED"] });
  const health = WORKER_HEALTH_PORT === undefined ? undefined : await startHealthServer({
    host: HOST, port: WORKER_HEALTH_PORT, read: () => read(),
  }).catch(() => { throw new ConfigurationError("The address of HOST and WORKER_HEALTH_PORT cannot be used. Another process may have it."); });
  const client = new MongoClient(MONGODB_URI, {
    serverSelectionTimeoutMS: 5_000, connectTimeoutMS: 5_000, waitQueueTimeoutMS: 5_000,
    // Longer than the API's: loading a large series is one long read. Still bounded, so a
    // dead connection cannot hold the only worker.
    socketTimeoutMS: 60_000, maxPoolSize: 5,
  });
  const runtime = startWorker({ client, db: client.db(databaseName), redisUrl: REDIS_URL, prefix: SCORING_QUEUE_PREFIX });
  read = runtime.snapshot;
  const signal = Promise.race((["SIGINT", "SIGTERM"] as const).map(name => new Promise<true>(resolve => { process.once(name, () => { resolve(true); }); })));
  const requested = await Promise.race([signal, runtime.stopped.then(() => false)]);
  const clean = await runtime.shutdown();
  await health?.close();
  // Exit explicitly: after a missed deadline, open work would keep the process alive.
  process.exit(requested && clean ? 0 : 1);
}

void main().catch((error: unknown) => {
  // Exit explicitly, once the message is out. Whatever startup left open must not keep a process alive.
  process.stderr.write("Worker startup failed. " + (error instanceof ConfigurationError ? error.message : "Check the environment configuration.") + "\n", () => process.exit(1));
});
