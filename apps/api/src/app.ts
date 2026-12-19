import cors from "cors";
import express from "express";
import type { ErrorRequestHandler } from "express";
import type { HealthResponse, ReadinessResponse } from "@heisenscope/shared";

interface AppOptions {
  corsOrigins: string[];
  checkMongo?: () => Promise<void>;
}

export function createApp({ corsOrigins, checkMongo }: AppOptions) {
  const app = express();
  app.disable("x-powered-by");
  app.use(cors({ origin: corsOrigins }));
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
    let body: ReadinessResponse = {
      status: "not_ready",
      dependencies: { mongodb: "unconfigured" },
    };

    if (checkMongo) {
      try {
        await checkMongo();
        body = { status: "ready", dependencies: { mongodb: "up" } };
      } catch {
        body = { status: "not_ready", dependencies: { mongodb: "down" } };
      }
    }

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
