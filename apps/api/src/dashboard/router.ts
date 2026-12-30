import express, { type Request } from "express";
import type { z } from "zod";
import { githubIdSchema } from "@heisenscope/shared/ingest";
import {
  emptyQuerySchema, historyQuerySchema, testIdSchema, testQuerySchema, testsQuerySchema, type BranchesResponse, type HistoryResponse, type RepositoriesResponse,
  type TestResponse, type TestsResponse,
} from "@heisenscope/shared/dashboard";
import { diagnosisQuerySchema, type DiagnosisResponse } from "@heisenscope/shared/diagnosis";
import { quarantineQuerySchema, quarantinesQuerySchema, type QuarantineResponse, type QuarantinesResponse } from "@heisenscope/shared/quarantine";
import type { ReadableRepo } from "../db/collections.js";
import type { DiagnosisBoundary } from "../diagnosis/service.js";
import { authenticateBounded, hashAuthorization } from "../ingest/auth.js";
import { IngestLimits } from "../ingest/limits.js";
import { log } from "../log.js";
import type { QuarantineBoundary } from "../quarantine/service.js";
import { ReadError } from "./errors.js";
import type { DashboardBoundary } from "./service.js";

type Handler = (service: DashboardBoundary, repo: ReadableRepo, req: Request) =>
  Promise<RepositoriesResponse | BranchesResponse | TestsResponse | TestResponse | HistoryResponse | QuarantineResponse | QuarantinesResponse | DiagnosisResponse>;

function parse<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  // Unknown names are the caller's text, so report only that there was one.
  const names = result.error.issues.map(issue => issue.code === "unrecognized_keys" ? "(unknown)" : issue.path.join("."));
  throw new ReadError("INVALID_REQUEST", [...new Set(names)]);
}

/** Quick navigation leaves abandoned requests behind. Let the next one wait for them to finish. */
const WAIT_MS = 2_000;
/** More than any route takes. The query parser drops what follows its own, much higher, limit,
 * which would hide a repeated or unknown parameter from validation. */
const MAX_PARAMETERS = 16;

/** The read-only API. It has its own limits, so a busy dashboard cannot hold up uploads. */
export function createDashboardRouter(service?: DashboardBoundary, limits = new IngestLimits(undefined, 1200),
  { quarantine, diagnosis }: { quarantine?: QuarantineBoundary | undefined; diagnosis?: DiagnosisBoundary | undefined } = {}) {
  const router = express.Router();

  function get(path: string, handle: Handler) {
    router.get(path, async (req, res) => {
      res.set("Cache-Control", "no-store");
      try {
        const repo = await authenticateBounded(hashAuthorization(req.get("authorization"), "hsr_"), limits,
          service && (hash => service.authenticate(hash)), () => res.destroyed, WAIT_MS);
        if (!repo || !service || res.destroyed) return;
        limits.checkUpload(repo._id.toHexString());
        // The credential decides which repository is read. The one in the address only has to agree,
        // and any other looks the same whether it exists or not.
        const requested = req.params.repositoryId;
        if (requested !== undefined && (!githubIdSchema.safeParse(requested).success || requested !== repo.githubRepoId)) {
          throw new ReadError("NOT_FOUND");
        }
        const query = req.originalUrl.slice(req.originalUrl.indexOf("?") + 1);
        if (req.originalUrl.includes("?") && query.split("&", MAX_PARAMETERS + 1).length > MAX_PARAMETERS) {
          throw new ReadError("INVALID_REQUEST", ["(unknown)"]);
        }
        const release = await limits.acquireWithin("processing", WAIT_MS, () => res.destroyed);
        if (!release) throw new ReadError("UNAVAILABLE", undefined, 1);
        try {
          const body = await handle(service, repo, req);
          if (!res.destroyed) res.json(body);
        } finally { release(); }
      } catch (error) {
        if (res.destroyed || res.headersSent) return;
        const safe = ReadError.from(error);
        if (safe.status === 500) log("error", "dashboard.read_failed", { route: path });
        if (safe.retryAfter !== undefined) res.set("Retry-After", String(safe.retryAfter));
        res.status(safe.status).json(safe.response());
      }
    });
  }

  get("/repositories", async (_service, { githubRepoId, owner, name }, req) => {
    parse(emptyQuerySchema, req.query);
    return { repositories: [{ repositoryId: githubRepoId, owner, name }] };
  });
  get("/repositories/:repositoryId/branches", async (dashboard, repo, req) => {
    parse(emptyQuerySchema, req.query);
    return dashboard.branches(repo);
  });
  // Totals come with every page: one read answers both, so they cannot contradict each other.
  get("/repositories/:repositoryId/tests", (dashboard, repo, req) => dashboard.tests(repo, parse(testsQuerySchema, req.query)));
  const testOf = (req: Request) => {
    const testId = testIdSchema.safeParse(req.params.testId);
    if (!testId.success) throw new ReadError("NOT_FOUND");
    return testId.data;
  };
  get("/repositories/:repositoryId/tests/:testId", async (dashboard, repo, req) => dashboard.test(repo, testOf(req), parse(testQuerySchema, req.query)));
  get("/repositories/:repositoryId/tests/:testId/history", async (dashboard, repo, req) => dashboard.history(repo, testOf(req), parse(historyQuerySchema, req.query)));
  // Everybody who can read sees who decided what, and why. Deciding needs another credential.
  get("/repositories/:repositoryId/quarantines", async (_dashboard, repo, req) => {
    if (!quarantine) throw new ReadError("UNAVAILABLE", undefined, 5);
    return quarantine.list(repo, parse(quarantinesQuerySchema, req.query).branch);
  });
  get("/repositories/:repositoryId/tests/:testId/quarantine", async (_dashboard, repo, req) => {
    if (!quarantine) throw new ReadError("UNAVAILABLE", undefined, 5);
    return quarantine.read(repo, testOf(req), parse(quarantineQuerySchema, req.query));
  });
  get("/repositories/:repositoryId/tests/:testId/diagnosis", async (_dashboard, repo, req) => {
    if (!diagnosis) throw new ReadError("UNAVAILABLE", undefined, 5);
    return diagnosis.read(repo, testOf(req), parse(diagnosisQuerySchema, req.query));
  });
  return router;
}
