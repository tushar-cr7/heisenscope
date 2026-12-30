import cors from "cors";
import express from "express";
import type { ErrorRequestHandler } from "express";
import type { HealthResponse, ReadinessResponse } from "@heisenscope/shared";
import { createIngestRouter } from "./ingest/router.js";
import type { IngestBoundary } from "./ingest/service.js";
import type { IngestLimits } from "./ingest/limits.js";
import { createDashboardRouter } from "./dashboard/router.js";
import type { DashboardBoundary } from "./dashboard/service.js";
import type { DiagnosisBoundary } from "./diagnosis/service.js";
import { createManageRouter } from "./manage/router.js";
import type { QuarantineBoundary } from "./quarantine/service.js";
import { isSchemaConflict } from "./db/indexes.js";

interface AppOptions {
  corsOrigins: string[];
  checkMongo?: () => Promise<void>;
  /** Rejects until collections and indexes are as this release needs them. */
  checkSchema?: () => Promise<void>;
  queueState?: () => "up" | "down" | "unconfigured";
  ingest?: IngestBoundary;
  ingestLimits?: IngestLimits;
  dashboard?: DashboardBoundary;
  dashboardLimits?: IngestLimits;
  quarantine?: QuarantineBoundary;
  diagnosis?: DiagnosisBoundary;
  manageLimits?: IngestLimits;
}

export function createApp({ corsOrigins, checkMongo, checkSchema, queueState, ingest, ingestLimits, dashboard, dashboardLimits, quarantine, diagnosis, manageLimits }: AppOptions) {
  const app = express();
  app.disable("x-powered-by");
  app.use(cors({ origin: corsOrigins, exposedHeaders: ["Retry-After"] }));
  // Authenticate ingestion before reading or inflating a potentially large body.
  app.use("/ingest", createIngestRouter(ingest, ingestLimits));
  app.use("/v1", createDashboardRouter(dashboard, dashboardLimits, { quarantine, diagnosis }));
  app.use("/v1", createManageRouter({ quarantine, diagnosis }, manageLimits));
  app.use(express.json({ limit: "100kb" }));

  // This handler is placed immediately after the body parser, so only parser
  // errors can supply a client-error status.
  const handleParsingError: ErrorRequestHandler = (error: unknown, _req, res, next) => {
    if (res.headersSent) {
      next(error);
      return;
    }

    if (typeof error !== "object" || error === null) {
      next(error);
      return;
    }

    const status = "status" in error ? error.status : "statusCode" in error ? error.statusCode : undefined;
    if (typeof status !== "number" || !Number.isInteger(status) || status < 400 || status >= 500) {
      next(error);
      return;
    }

    let message = "Invalid request";
    if ("type" in error && error.type === "entity.parse.failed") {
      message = "Invalid JSON";
    } else if (status === 413) {
      message = "Request body too large";
    } else if (status === 415) {
      message = "Unsupported request encoding or charset";
    }
    res.status(status).json({ error: message });
  };
  app.use(handleParsingError);

  app.get("/health", (_req, res) => {
    const body: HealthResponse = { status: "ok", service: "heisenscope-api" };
    res.set("Cache-Control", "no-store");
    res.json(body);
  });

  app.get("/ready", async (_req, res) => {
    res.set("Cache-Control", "no-store");
    const dependencies: ReadinessResponse["dependencies"] = { mongodb: "unconfigured", ...(queueState && { queue: queueState() }) };
    if (checkMongo) {
      dependencies.mongodb = await checkMongo().then(() => "up" as const, () => "down" as const);
      // A database that answers can still refuse every upload, for example because of an old index.
      if (checkSchema && dependencies.mongodb === "up") {
        dependencies.schema = await checkSchema().then(() => "ready" as const, (error: unknown) => isSchemaConflict(error) ? "conflict" as const : "not_ready" as const);
      }
    }
    const ready = dependencies.mongodb === "up" && (dependencies.schema ?? "ready") === "ready";
    const body: ReadinessResponse = { status: ready ? "ready" : "not_ready", dependencies };

    res.status(body.status === "ready" ? 200 : 503).json(body);
  });

  app.use((_req, res) => {
    res.status(404).json({ error: "Not found" });
  });

  const handleError: ErrorRequestHandler = (error: unknown, _req, res, next) => {
    if (res.headersSent) {
      next(error);
      return;
    }

    res.status(500).json({ error: "Internal server error" });
  };

  app.use(handleError);
  return app;
}
