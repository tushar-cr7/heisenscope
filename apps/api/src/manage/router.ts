import express, { type Request, type Response } from "express";
import { z } from "zod";
import { githubIdSchema } from "@heisenscope/shared/ingest";
import { testIdSchema } from "@heisenscope/shared/dashboard";
import { analysisRequestSchema, type DiagnosisResponse } from "@heisenscope/shared/diagnosis";
import { quarantineRequestSchema, type OperatorResponse, type QuarantineResponse } from "@heisenscope/shared/quarantine";
import type { ManagedRepo } from "../db/collections.js";
import type { DiagnosisBoundary } from "../diagnosis/service.js";
import { authenticateBounded, hashAuthorization } from "../ingest/auth.js";
import { IngestLimits } from "../ingest/limits.js";
import { log } from "../log.js";
import type { QuarantineBoundary } from "../quarantine/service.js";
import { ManageError } from "./errors.js";

const WAIT_MS = 2_000;
const parseJson = express.json({ limit: "8kb", inflate: false });

function readBody(req: Request, res: Response): Promise<unknown> {
  if (!req.is("application/json")) throw new ManageError("UNSUPPORTED_MEDIA_TYPE");
  return new Promise((resolve, reject) => {
    parseJson(req, res, (error?: unknown) => {
      if (!error) { resolve(req.body); return; }
      const status = typeof error === "object" && "status" in error ? error.status : undefined;
      reject(new ManageError(status === 413 ? "PAYLOAD_TOO_LARGE" : status === 415 ? "UNSUPPORTED_MEDIA_TYPE" : "INVALID_REQUEST"));
    });
  });
}

function parse<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const result = schema.safeParse(value);
  if (!result.success) throw new ManageError("INVALID_REQUEST");
  return result.data;
}

/** What an operator may do. Only a management token opens it: an upload or read token is refused
 * before its request body is read. */
export function createManageRouter({ quarantine, diagnosis }: { quarantine?: QuarantineBoundary | undefined; diagnosis?: DiagnosisBoundary | undefined },
  limits = new IngestLimits(undefined, 60)) {
  const router = express.Router();
  // An analysis can wait for a provider. It must not take the place of a decision.
  const analyses = new IngestLimits();

  function route(method: "get" | "post", path: string, slots: IngestLimits, handle: (repo: ManagedRepo, req: Request, res: Response) => Promise<OperatorResponse | QuarantineResponse | DiagnosisResponse>) {
    router[method](path, async (req, res) => {
      res.set("Cache-Control", "no-store");
      try {
        const repo = await authenticateBounded(hashAuthorization(req.get("authorization"), "hsm_"), limits,
          quarantine && (hash => quarantine.authenticate(hash)), () => res.destroyed, WAIT_MS);
        if (!repo || res.destroyed) return;
        limits.checkUpload(repo._id.toHexString());
        // Another repository looks the same whether it exists or not.
        const requested = req.params.repositoryId;
        if (requested !== undefined && (!githubIdSchema.safeParse(requested).success || requested !== repo.githubRepoId)) throw new ManageError("NOT_FOUND");
        if (Object.keys(req.query).length) throw new ManageError("INVALID_REQUEST");
        const release = await slots.acquireWithin("processing", WAIT_MS, () => res.destroyed);
        if (!release) throw new ManageError("UNAVAILABLE", 1);
        try {
          const body = await handle(repo, req, res);
          if (!res.destroyed) res.json(body);
        } finally { release(); }
      } catch (error) {
        if (res.destroyed || res.headersSent) return;
        const safe = ManageError.from(error);
        if (safe.status === 500) log("error", "manage.failed", { route: path });
        if (!req.readableEnded) {
          req.once("error", () => {});
          req.resume();
        }
        if (safe.retryAfter !== undefined) res.set("Retry-After", String(safe.retryAfter));
        res.status(safe.status).json(safe.response());
      }
    });
  }
  const testOf = (req: Request) => {
    const testId = testIdSchema.safeParse(req.params.testId);
    if (!testId.success) throw new ManageError("NOT_FOUND");
    return testId.data;
  };

  route("get", "/operator", limits, async repo => ({ repositoryId: repo.githubRepoId, operator: repo.operator.name }));
  route("post", "/repositories/:repositoryId/tests/:testId/quarantine", limits, async (repo, req, res) => {
    const testId = testOf(req), request = parse(quarantineRequestSchema, await readBody(req, res));
    const answer = await quarantine!.decide(repo, testId, request);
    log("info", "quarantine.decided", { repoId: repo._id.toHexString(), kind: request.action });
    return answer;
  });
  route("post", "/repositories/:repositoryId/tests/:testId/diagnosis", analyses, async (repo, req, res) => {
    const testId = testOf(req), request = parse(analysisRequestSchema, await readBody(req, res));
    if (!diagnosis) throw new ManageError("UNAVAILABLE", 5);
    return diagnosis.analyse(repo, testId, request);
  });
  return router;
}
