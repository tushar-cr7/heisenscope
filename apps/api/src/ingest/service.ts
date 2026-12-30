import { createHash } from "node:crypto";
import { Binary, BSON } from "mongodb";
import type { Db } from "mongodb";
import { validateIngestRequest, isExecutionTimeAccepted } from "@heisenscope/shared/ingest";
import type { IngestResponse } from "@heisenscope/shared/ingest";
import { parseReport, ReportError } from "@heisenscope/shared/junit";
import type { AuthenticatedRepo, StoredRunSummary, UploadIdentity } from "../db/collections.js";
import { collections } from "../db/collections.js";
import { createIndexInitializer } from "../db/indexes.js";
import { Repos } from "../db/repos.js";
import { admitUpload } from "../db/admission.js";
import { buildRun, IngestStore, isDuplicateKey } from "../db/ingest-store.js";
import { IngestError } from "./errors.js";
import { StorageGuard } from "./limits.js";
import { checkRepositoryQuota } from "../db/storage.js";
import { databaseOperation } from "./database-operation.js";
import { serverClock } from "../scoring/context.js";
import type { ScoringDispatcher } from "../scoring/jobs.js";
import { log, errorCode } from "../log.js";

function response(run: StoredRunSummary, status: IngestResponse["status"]): IngestResponse {
  return { status, uploadId: run._id.toHexString(), evidence: run.evidence, totals: run.totals, warnings: run.warnings };
}

function classify(run: StoredRunSummary, hash: Binary): IngestResponse {
  if (!Buffer.from(run.payloadHash.value()).equals(hash.value())) throw new IngestError("UPLOAD_CONFLICT");
  return response(run, "duplicate");
}

export class IngestService {
  private readonly ensureIndexes: () => Promise<void>;
  private readonly repos: Repos;
  private readonly store: IngestStore;
  private readonly storage: StorageGuard;

  constructor(private readonly db: Db, private readonly dispatcher?: Pick<ScoringDispatcher, "dispatch">) {
    this.ensureIndexes = createIndexInitializer(db);
    this.repos = new Repos(collections(db).repos);
    this.store = new IngestStore(db);
    this.storage = new StorageGuard(db);
  }

  async authenticate(hash: Binary): Promise<AuthenticatedRepo | null> {
    return databaseOperation(async () => {
      // Explicit connect can reopen a topology closed by a failed first connection.
      await this.db.client.connect();
      await this.ensureIndexes();
      return this.repos.authenticate(hash);
    });
  }

  async ingest(repo: AuthenticatedRepo, body: unknown): Promise<IngestResponse> {
    // Validate the stable envelope before looking up a retained upload. The
    // admission-time clock check belongs only to new uploads.
    const validation = validateIngestRequest(body, false);
    if (!validation.success) throw new IngestError(validation.error.code, validation.error.details);
    const input = validation.data;
    if (input.metadata.repositoryId !== repo.githubRepoId) throw new IngestError("REPOSITORY_MISMATCH");
    const key: UploadIdentity = {
      repoId: repo._id, runId: input.metadata.runId, runAttempt: input.metadata.runAttempt, uploadKey: input.metadata.uploadKey,
    };
    const hash = new Binary(createHash("sha256").update(JSON.stringify(input), "utf8").digest());

    const existing = await databaseOperation(async () => {
      await this.db.client.connect();
      await this.ensureIndexes();
      return this.store.findRun(key);
    });
    // A retained run counts as a duplicate only with the names of its tests. Otherwise go on: the
    // report is the same one, so it can supply them.
    if (existing) {
      const duplicate = classify(existing, hash);
      if (await databaseOperation(() => this.store.hasTests(repo, existing))) return duplicate;
    }
    // Everything stored from here on depends on this time: admission, order of scoring and
    // expiry. A wrong clock on this host must not reach any of them.
    const now = await databaseOperation(() => serverClock.read(this.db));
    const requireAcceptedTime = () => {
      if (!isExecutionTimeAccepted(input.metadata.executedAt, +now)) {
        throw new IngestError("INVALID_REQUEST", [{ path: "metadata.executedAt", message: "Timestamp is too far in the future." }]);
      }
    };
    if (!existing) requireAcceptedTime();

    let parsed;
    try {
      parsed = parseReport({
        githubRepoId: repo.githubRepoId, framework: input.report.framework, xml: input.report.xml,
        ...(input.metadata.pathPrefix === undefined ? {} : { pathPrefix: input.metadata.pathPrefix }),
        testOutcome: input.metadata.testOutcome,
      });
    } catch (error) {
      if (error instanceof ReportError) throw new IngestError(error.code, error.details);
      throw error;
    }
    const run = buildRun(repo, input, hash, parsed, now);
    const runBytes = BSON.calculateObjectSize(run);
    const reserve = async (bytes: number) => {
      await checkRepositoryQuota(this.db, repo._id, bytes);
      await this.storage.check(bytes + 512 + parsed.results.length * 256);
    };
    const result = await databaseOperation(() => this.store.withRepositoryWriteLock(repo, () => admitUpload(this.db, repo._id, async () => {
      // While this request was waiting, a concurrent retry may have committed, or a purge may have
      // removed what was found above.
      const retained = await this.store.findRun(key);
      if (retained) {
        const duplicate = classify(retained, hash);
        await this.store.repairTests(repo, parsed, now, reserve);
        return duplicate;
      }
      requireAcceptedTime();
      await this.store.saveTests(repo, parsed, now, (registryBytes) => reserve(runBytes + registryBytes));
      try {
        // A single insert is the commit point for all observed executions and
        // the pending-scoring marker. The unique index settles every race.
        await this.store.insertRun(run);
      } catch (error) {
        if (!isDuplicateKey(error)) throw error;
        const winner = await this.store.findRun(key);
        if (!winner) throw new IngestError("UNAVAILABLE", undefined, 5);
        return classify(winner, hash);
      }
      // Nothing in this release deletes names while the upload is admitted. Something else might, and
      // `stored` promises them. If this fails, the run is kept and the retry repairs it.
      await this.store.repairTests(repo, parsed, now);
      return response(run, "stored");
    })));
    if (result.status === "stored") this.requestScoring(result.uploadId);
    return result;
  }

  /** Never delays or fails the upload. The stored marker is the durable request, and the
   * worker's reconciler finds it if this one is lost. */
  private requestScoring(uploadId: string) {
    this.dispatcher?.dispatch({ kind: "score", uploadId }).catch((error: unknown) => {
      log("warn", "scoring.enqueue_failed", { uploadId, code: errorCode(error) });
    });
  }
}

export type IngestBoundary = Pick<IngestService, "authenticate" | "ingest">;
