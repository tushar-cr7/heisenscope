import { MongoClient } from "mongodb";
import { createApp } from "./app.js";
import { ConfigurationError, explicitDatabaseName, parseEnv } from "./config.js";
import { startHttpServer } from "./http-server.js";
import { checkMongoReadiness } from "./mongo-readiness.js";
import { IngestService } from "./ingest/service.js";
import { createIndexInitializer } from "./db/indexes.js";
import { DashboardService } from "./dashboard/service.js";
import { createProvider } from "./diagnosis/providers.js";
import { DiagnosisService } from "./diagnosis/service.js";
import { QuarantineService } from "./quarantine/service.js";
import { QueueDispatcher } from "./queue/dispatcher.js";

async function start() {
  const env = parseEnv(process.env);
  const mongo = env.MONGODB_URI
    ? new MongoClient(env.MONGODB_URI, {
        serverSelectionTimeoutMS: 2_000,
        connectTimeoutMS: 2_000,
        socketTimeoutMS: 10_000,
        waitQueueTimeoutMS: 2_000,
        maxPoolSize: 12,
      })
    : undefined;
  const db = mongo && env.MONGODB_URI ? mongo.db(explicitDatabaseName(env.MONGODB_URI)) : undefined;
  // Optional: without it, or while it is down, uploads wait in MongoDB for the worker to find them.
  const dispatcher = mongo && env.REDIS_URL ? new QueueDispatcher(env.REDIS_URL, { prefix: env.SCORING_QUEUE_PREFIX }) : undefined;
  const app = createApp({
    corsOrigins: env.CORS_ORIGINS,
    ...(mongo && {
      checkMongo: () => checkMongoReadiness(mongo),
      queueState: () => dispatcher ? dispatcher.available ? "up" : "down" : "unconfigured",
    }),
    ...(db && { checkSchema: createIndexInitializer(db) }),
    ...(db && { ingest: new IngestService(db, dispatcher), dashboard: new DashboardService(db), quarantine: new QuarantineService(db),
      diagnosis: new DiagnosisService(db, { providers: env.LLM_PROVIDERS.map(settings => createProvider(settings)), dailyCalls: env.LLM_DAILY_CALLS }) }),
  });

  const runtime = await startHttpServer(app, {
    host: env.HOST,
    port: env.PORT,
    closeResources: async () => {
      await dispatcher?.close();
      await mongo?.close();
    },
  }).catch(() => {
    console.error("API server failed to listen.");
    process.exitCode = 1;
  });

  if (!runtime) return;
  if (!mongo) console.log("MongoDB is unconfigured; readiness will return 503.");
  else if (!dispatcher) console.log("Redis is unconfigured; new uploads are scored when the worker next reconciles.");

  const { server, shutdown } = runtime;

  let shuttingDown = false;

  function onShutdown() {
    if (shuttingDown) return;
    shuttingDown = true;

    const deadline = setTimeout(() => {
      console.error("Graceful shutdown timed out.");
      server.closeAllConnections();
      process.exit(1);
    }, 10_000);
    deadline.unref();

    void shutdown()
      .catch(() => {
        console.error("API shutdown failed.");
        process.exitCode = 1;
      })
      .finally(() => {
        clearTimeout(deadline);
        process.off("SIGINT", onShutdown);
        process.off("SIGTERM", onShutdown);
      });
  }

  server.once("error", () => {
    console.error("API server encountered an error.");
    process.exitCode = 1;
    onShutdown();
  });
  process.once("SIGINT", onShutdown);
  process.once("SIGTERM", onShutdown);
}

void start().catch((error: unknown) => {
  console.error("API startup failed. " + (error instanceof ConfigurationError ? error.message : "Check the environment configuration."));
  process.exitCode = 1;
});
