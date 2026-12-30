import { seriesKey } from "../scoring/context.js";
import { BSON, Binary, MongoBulkWriteError, MongoServerError, ObjectId } from "mongodb";
import type { Db } from "mongodb";
import type { IngestRequest, ParsedReport } from "@heisenscope/shared/ingest";
import { LIMITS, normalizeFileHashes } from "@heisenscope/shared/ingest";
import { collections, DAY_MS, MAX_IDENTITIES } from "./collections.js";
import type { AuthenticatedRepo, RunDocument, StoredRunSummary, TestDocument, UploadIdentity } from "./collections.js";
import { IngestError } from "../ingest/errors.js";

const majorityWrite = { writeConcern: { w: "majority" as const } };
const majorityRead = { readConcern: { level: "majority" as const } };
const storedOutcomes = { passed: 0, failed: 1, skipped: 2 } as const;
const repositoryLocks = new Map<string, Promise<void>>();

export function buildRun(repo: AuthenticatedRepo, request: IngestRequest, payloadHash: Binary, report: ParsedReport, now: Date): RunDocument {
  const m = request.metadata;
  const run: RunDocument = {
    _id: new ObjectId(), repoId: repo._id, runId: m.runId, runAttempt: m.runAttempt, uploadKey: m.uploadKey,
    payloadHash, schemaVersion: 1, identityVersion: report.identityVersion,
    sha: m.sha, branch: m.branch, event: m.event, workflow: m.workflow, job: m.job, variant: m.variant,
    ...(m.workflowPath && { workflowPath: m.workflowPath }), ...(m.workflowCallId && { workflowCallId: m.workflowCallId }),
    framework: request.report.framework, testOutcome: m.testOutcome, executedAt: new Date(m.executedAt), receivedAt: now,
    durationMs: m.durationMs, evidence: report.evidence, totals: report.totals, suiteErrors: report.suiteErrors,
    warnings: report.warnings, ...(m.fileHashes ? { fileHashes: normalizeFileHashes(m.fileHashes).map((hash) => ({ p: hash.path, h: hash.blobSha })) } : {}),
    results: report.results.map((result) => ({
      t: new Binary(result.testKey), o: storedOutcomes[result.outcome], d: result.durationMs,
      ...(result.failureMessage ? { m: result.failureMessage } : {}),
    })),
    scoringPendingAt: now, scoringRevision: new ObjectId(), expiresAt: new Date(now.getTime() + repo.retentionDays * DAY_MS),
  };
  run.seriesId = seriesKey(run);
  if (BSON.calculateObjectSize(run) >= 16 * 1024 * 1024) throw new IngestError("REPORT_LIMIT_EXCEEDED");
  return run;
}

function binaryKey(id: Binary) {
  return Buffer.from(id.value()).toString("hex");
}

function display(value: string): string {
  return Array.from(value).slice(0, LIMITS.displayChars).join("");
}

/** Extra seven days of TTL, so a name cannot expire before a run that referenced it within a day. */
const expiry = (repo: AuthenticatedRepo, now: Date) => new Date(now.getTime() + (repo.retentionDays + 7) * DAY_MS);

export class IngestStore {
  private readonly collections;
  constructor(private readonly db: Db) {
    this.collections = collections(db);
  }

  async findRun(key: UploadIdentity): Promise<StoredRunSummary | null> {
    return this.collections.runs.findOne<StoredRunSummary>(key, {
      ...majorityRead, projection: { _id: 1, payloadHash: 1, evidence: 1, totals: 1, warnings: 1 },
    });
  }

  async insertRun(run: RunDocument) {
    await this.collections.runs.insertOne(run, majorityWrite);
  }

  /** Whether every test of a stored run has its name. */
  async hasTests(repo: AuthenticatedRepo, { _id }: Pick<RunDocument, "_id">): Promise<boolean> {
    const run = await this.collections.runs.findOne({ _id }, { ...majorityRead, projection: { "results.t": 1 } });
    return run !== null && await this.countTests(repo, run.results.map((result) => result.t)) === run.results.length;
  }

  /** Add the names that a stored run lacks. An upload is not acknowledged before all are there. */
  async repairTests(repo: AuthenticatedRepo, report: ParsedReport, now: Date, beforeWrite?: (registryBytes: number) => Promise<void>) {
    if (!report.results.length) return;
    await this.insertMissing(repo, report, now, beforeWrite);
    await this.requireTests(repo, report);
  }

  private countTests(repo: AuthenticatedRepo, keys: Binary[]) {
    return this.collections.tests.countDocuments({ repoId: repo._id, _id: { $in: keys } }, majorityRead);
  }

  private async requireTests(repo: AuthenticatedRepo, report: ParsedReport) {
    if (await this.countTests(repo, report.results.map((test) => new Binary(test.testKey))) !== report.results.length) {
      throw new IngestError("UNAVAILABLE", undefined, 5);
    }
  }

  // Serialize quota admission and writes for the same repository in the single API process.
  async withRepositoryWriteLock<T>(repo: AuthenticatedRepo, operation: () => Promise<T>): Promise<T> {
    const lockKey = this.db.databaseName + "/" + repo._id.toHexString();
    const previous = repositoryLocks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const queued = previous.then(() => current);
    repositoryLocks.set(lockKey, queued);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (repositoryLocks.get(lockKey) === queued) repositoryLocks.delete(lockKey);
    }
  }

  async saveTests(repo: AuthenticatedRepo, report: ParsedReport, now: Date, beforeWrite: (registryBytes: number) => Promise<void>) {
    if (!report.results.length) { await beforeWrite(0); return; }
    const expiresAt = expiry(repo, now);
    const filter = await this.insertMissing(repo, report, now, beforeWrite);
    // Throttle display-registry refreshes.
    await this.collections.tests.updateMany({
      ...filter, lastSeenAt: { $lt: new Date(now.getTime() - DAY_MS) },
    }, { $max: { lastSeenAt: now, expiresAt } }, majorityWrite);
    await this.requireTests(repo, report);
  }

  private async insertMissing(repo: AuthenticatedRepo, report: ParsedReport, now: Date, beforeWrite?: (registryBytes: number) => Promise<void>) {
    const keys = report.results.map((test) => new Binary(test.testKey));
    const filter = { repoId: repo._id, _id: { $in: keys } };
    const existing = await this.collections.tests.find(filter, { projection: { _id: 1 }, ...majorityRead }).toArray();
    const existingKeys = new Set(existing.map((test) => binaryKey(test._id)));
    const missing = report.results.filter((test) => !existingKeys.has(Buffer.from(test.testKey).toString("hex")));
    const documents: TestDocument[] = missing.map((test) => ({
      _id: new Binary(test.testKey), repoId: repo._id,
      file: display(test.file), suite: display(test.suite), name: display(test.name),
      firstSeenAt: now, lastSeenAt: now, expiresAt: expiry(repo, now), incarnation: new ObjectId(),
    }));
    if (missing.length) {
      const count = await this.collections.tests.countDocuments({ repoId: repo._id }, majorityRead);
      if (count + missing.length > MAX_IDENTITIES) throw new IngestError("REPORT_LIMIT_EXCEEDED");
    }
    await beforeWrite?.(documents.reduce((bytes, document) => bytes + BSON.calculateObjectSize(document), 0));
    if (documents.length) {
      try {
        await this.collections.tests.insertMany(documents, { ordered: false, ...majorityWrite });
      } catch (error) {
        if (!(error instanceof MongoBulkWriteError && error.result.getWriteErrors().length > 0 &&
          error.result.getWriteErrors().every((writeError) => writeError.code === 11000) &&
          !error.result.getWriteConcernError())) throw error;
        // Verify duplicates belong to this repository before allowing a run to commit.
        if (await this.collections.tests.countDocuments(filter, majorityRead) !== keys.length) throw error;
      }
    }
    return filter;
  }
}

export function isDuplicateKey(error: unknown): boolean {
  return error instanceof MongoServerError && error.code === 11000;
}
