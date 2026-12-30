import express from "express";
import { authenticateBounded, hashAuthorization } from "./auth.js";
import { IngestError } from "./errors.js";
import { IngestLimits } from "./limits.js";
import type { IngestBoundary } from "./service.js";
import { bodyEncoding, parseBody } from "./body.js";

export function createIngestRouter(service?: IngestBoundary, limits = new IngestLimits()) {
  const router = express.Router();
  router.post("/", async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const repo = await authenticateBounded(hashAuthorization(req.get("authorization")), limits,
        service && (hash => service.authenticate(hash)), () => req.destroyed || res.destroyed);
      if (!repo || !service || req.destroyed || res.destroyed) return;
      limits.checkUpload(repo._id.toHexString());
      const encoding = bodyEncoding(req);
      const releaseBody = limits.acquire("body");
      if (!releaseBody) throw new IngestError("UNAVAILABLE", undefined, 5);
      let body: unknown;
      try {
        body = await parseBody(req, encoding, limits.bodyTimeoutMs);
      } finally { releaseBody(); }
      // A fully consumed IncomingMessage can be destroyed normally. The
      // response socket, not req.destroyed, determines whether to continue.
      if (req.aborted || res.destroyed) return;
      const releaseProcessing = limits.acquire("processing");
      if (!releaseProcessing) throw new IngestError("UNAVAILABLE", undefined, 5);
      try {
        const result = await service.ingest(repo, body);
        if (!res.destroyed) res.status(result.status === "stored" ? 201 : 200).json(result);
      } finally { releaseProcessing(); }
    } catch (error) {
      if (res.destroyed || res.writableEnded) return;
      const safe = error instanceof IngestError ? error : new IngestError("INTERNAL_ERROR");
      if (!req.readableEnded) {
        // Keep rejection cheap; unread bytes are discarded without buffering.
        req.once("error", () => {});
        req.resume();
      }
      if (safe.status === 408) res.set("Connection", "close");
      if (safe.retryAfter !== undefined) res.set("Retry-After", String(safe.retryAfter));
      res.status(safe.status).json(safe.response());
    }
  });
  return router;
}
