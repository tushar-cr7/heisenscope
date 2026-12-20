import { MongoClient } from "mongodb";
import { createApp } from "./app.js";
import { parseEnv } from "./config.js";
import { startHttpServer } from "./http-server.js";
import { checkMongoReadiness } from "./mongo-readiness.js";

async function start() {
  const env = parseEnv(process.env);
  const mongo = env.MONGODB_URI
    ? new MongoClient(env.MONGODB_URI, {
        serverSelectionTimeoutMS: 2_000,
        connectTimeoutMS: 2_000,
        socketTimeoutMS: 3_000,
        waitQueueTimeoutMS: 2_000,
      })
    : undefined;

  const app = createApp({
    corsOrigins: env.CORS_ORIGINS,
    ...(mongo && {
      checkMongo: () => checkMongoReadiness(mongo),
    }),
  });

  const runtime = await startHttpServer(app, {
    host: env.HOST,
    port: env.PORT,
    closeResources: async () => {
      await mongo?.close();
    },
  }).catch(() => {
    console.error("API server failed to listen.");
    process.exitCode = 1;
  });

  if (!runtime) return;
  if (!mongo) console.log("MongoDB is unconfigured; readiness will return 503.");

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

void start().catch(() => {
  console.error("API startup failed. Check the environment configuration.");
  process.exitCode = 1;
});
