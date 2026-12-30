import { Binary, type Db } from "mongodb";
import type { z } from "zod";
import { SCORING_PARAMETERS, selectEvidence, type Observation } from "@heisenscope/shared/scoring";
import {
  HISTORY_LIMIT, SCOPE_PAGE_SIZE, type BranchesResponse, type Environment, type EnvironmentDetail, type HistoryResponse, type Identity, type ScopeEntry,
  type StandingDetail, type TestExecution, type TestResponse, type TestsResponse, type historyQuerySchema, type testQuerySchema, type testsQuerySchema,
} from "@heisenscope/shared/dashboard";
import { collections, DAY_MS, type ReadableRepo, type RunDocument } from "../db/collections.js";
import { createIndexInitializer } from "../db/indexes.js";
import { Repos } from "../db/repos.js";
import { databaseOperation } from "../ingest/database-operation.js";
import { majority } from "../scoring/context.js";
import { digest, evidenceRevision, scopeIdOf } from "../scoring/evidence.js";
import { sourceOf } from "../scoring/load.js";
import { parseCursor, readTestScores, type ScoreQuery, type SeriesStanding, type TestStanding } from "../scoring/read.js";
import { ReadError } from "./errors.js";

export type TestsQuery = z.output<typeof testsQuerySchema>;
export type TestQuery = z.output<typeof testQuerySchema>;
export type HistoryQuery = z.output<typeof historyQuerySchema>;

const MAX_BRANCHES = 500;
/** Reports read for one timeline. Those beyond the ones shown only witness conflicting file hashes. */
const HISTORY_SCAN = 1_000;

const hex = (value: Binary) => value.toString("hex");
const iso = (value: Date | null) => value && value.toISOString();

/** Answers dashboard requests for a repository whose credential has already been checked.
 * Every decision, count and order comes from `readTestScores`. This class adds names and changes
 * the format. It never reads `scores` itself. */
export class DashboardService {
  private readonly ensureIndexes: () => Promise<void>;
  private readonly repos: Repos;

  constructor(private readonly db: Db) {
    this.ensureIndexes = createIndexInitializer(db);
    this.repos = new Repos(collections(db).repos);
  }

  authenticate(hash: Binary): Promise<ReadableRepo | null> {
    return databaseOperation(async () => {
      await this.db.client.connect();
      await this.ensureIndexes();
      return this.repos.authenticateReader(hash);
    });
  }

  async branches(repo: ReadableRepo): Promise<BranchesResponse> {
    const rows = await databaseOperation(() => collections(this.db).runs.aggregate<{ _id: string; lastUploadAt: Date }>([
      { $match: { repoId: repo._id } },
      { $sort: { repoId: 1, branch: 1, receivedAt: -1 } },
      { $group: { _id: "$branch", lastUploadAt: { $first: "$receivedAt" } } },
      { $sort: { lastUploadAt: -1, _id: 1 } },
      { $limit: MAX_BRANCHES + 1 },
    ], { ...majority, hint: "branch_uploads" }).toArray());
    return {
      repositoryId: repo.githubRepoId, truncated: rows.length > MAX_BRANCHES,
      branches: rows.slice(0, MAX_BRANCHES).map(row => ({ name: row._id, lastUploadAt: row.lastUploadAt.toISOString() })),
    };
  }

  async tests(repo: ReadableRepo, { branch, status, classification, limit, after }: TestsQuery): Promise<TestsResponse> {
    // A cursor is only meaningful for the query that produced it.
    const query = digest([repo.githubRepoId, branch, status ?? null, classification ?? null]);
    const report = await this.read(repo, {
      branch, limit, ...(status && { status }), ...(classification && { classification }),
      ...(after !== undefined && { after: openCursor(after, query) }),
    });
    const names = await this.identities(repo, report.items.map(item => item.t));
    // Asked after the standings, so it is never older than the uploads they know about.
    const newest = await databaseOperation(() => collections(this.db).runs.findOne(
      { repoId: repo._id, branch }, { ...majority, sort: { receivedAt: -1 }, hint: "branch_uploads", projection: { _id: 0, receivedAt: 1 } }));
    const { asOf, pendingUploads, counts, classifications, quarantineEligible, next } = report;
    return {
      repositoryId: repo.githubRepoId, branch,
      summary: { asOf: asOf.toISOString(), lastUploadAt: iso(newest?.receivedAt ?? null), modelVersion: SCORING_PARAMETERS.modelVersion, pendingUploads, counts, classifications, quarantineEligible },
      items: report.items.map(item => ({
        testId: hex(item.t), identity: names.get(hex(item.t)) ?? null, ...decision(repo, branch, item), environments: item.series.map(environment),
      })),
      next: next && `${query}.${next}`,
    };
  }

  /** One requested workflow and job, never another in its place, and one page of the list of them. */
  async test(repo: ReadableRepo, testId: string, { branch, scope, after }: TestQuery): Promise<TestResponse> {
    const t = new Binary(Buffer.from(testId, "hex"));
    const query = digest([repo.githubRepoId, branch, testId]);
    const names = await this.identities(repo, [t]);
    const report = await this.read(repo, {
      branch, tests: [t], limit: SCOPE_PAGE_SIZE, ...(after !== undefined && { after: openCursor(after, query) }),
      ...(scope && { pick: item => decision(repo, branch, item).scopeId === scope }),
    });
    const identity = names.get(testId) ?? null;
    // The reader answers for any key. One that this repository never reported does not exist.
    if (!identity && !report.picked && !report.items.some(item => item.scope)) throw new ReadError("NOT_FOUND");
    const selected = scope ? report.picked : report.items[0];
    return {
      repositoryId: repo.githubRepoId, branch, asOf: report.asOf.toISOString(), pendingUploads: report.pendingUploads, testId, identity,
      standing: selected ? { ...decision(repo, branch, selected), environments: selected.series.map(environmentDetail),
        evidenceRevision: evidenceRevision(repo._id, branch, selected) } : null,
      scopes: report.items.map(item => scopeEntry(repo, branch, item)),
      scopeCount: report.counts.total,
      next: report.next && `${query}.${report.next}`,
    };
  }

  /** The stored executions behind one environment, and which of them the score counts. */
  async history(repo: ReadableRepo, testId: string, { branch, scope, environment }: HistoryQuery): Promise<HistoryResponse> {
    const t = new Binary(Buffer.from(testId, "hex"));
    const report = await this.read(repo, { branch, tests: [t], limit: 1, pick: item => decision(repo, branch, item).scopeId === scope });
    // Only a series that the reader attributes to this repository, branch, test and scope is looked up.
    const series = report.picked?.series.find(row => hex(row.seriesId) === environment);
    if (!report.picked || !series) throw new ReadError("NOT_FOUND");
    const file = (await this.identities(repo, [t])).get(testId)?.file;
    const asOf = +report.asOf;
    const found = await databaseOperation(() => collections(this.db).runs.aggregate<StoredReport>([
      { $match: { repoId: repo._id, seriesId: series.seriesId, "results.t": t,
        executedAt: { $gte: new Date(asOf - SCORING_PARAMETERS.windowDays * DAY_MS), $lte: new Date(asOf + SCORING_PARAMETERS.futureAllowanceMs) } } },
      { $sort: { executedAt: -1, _id: -1 } },
      { $limit: HISTORY_SCAN },
      { $project: {
        runId: 1, runAttempt: 1, uploadKey: 1, sha: 1, executedAt: 1, testOutcome: 1, "warnings.code": 1, "suiteErrors.file": 1,
        // $literal: a file path that starts with "$" is a name, not a field.
        fileHashes: { $filter: { input: { $ifNull: ["$fileHashes", []] }, cond: { $eq: ["$$this.p", { $literal: file ?? "" }] } } },
        own: { $first: { $filter: { input: "$results", cond: { $eq: ["$$this.t", t] } } } },
      } },
    ], { ...majority, hint: "test_history", maxTimeMS: 10_000 }).toArray());
    const rows = found.map(doc => observation(doc, file, branch, series.variant));
    // The scoring library decides what counts. A report it rejects on its own says why. One that only
    // fails among the others has a file hash that another report of the same commit contradicts.
    const counted = new Set(selectEvidence(rows, { asOf }).observations.map(row => row.executionId));
    const excluded = (row: Observation): TestExecution["excluded"] => counted.has(row.executionId) ? null :
      Object.keys(selectEvidence([row], { asOf }).excluded)[0] as TestExecution["excluded"] | undefined ?? "SOURCE_CONFLICT";
    return {
      repositoryId: repo.githubRepoId, branch, testId, scopeId: scope, environmentId: environment, variant: series.variant, asOf: report.asOf.toISOString(),
      executions: rows.slice(0, HISTORY_LIMIT).reverse().map(row => ({
        executedAt: new Date(row.executedAt).toISOString(), sha: row.sha, runId: row.runId, runAttempt: row.runAttempt,
        outcome: row.outcome, durationMs: row.durationMs, excluded: excluded(row),
      })),
      truncated: rows.length > HISTORY_LIMIT, pendingUploads: report.picked.pendingUploads,
    };
  }

  private async read(repo: ReadableRepo, query: ScoreQuery) {
    const report = await databaseOperation(() => readTestScores(this.db, repo._id, query));
    if (!report) throw new ReadError("NOT_FOUND");
    return report;
  }

  private async identities(repo: ReadableRepo, tests: Binary[]): Promise<Map<string, Identity>> {
    const rows = await databaseOperation(() => collections(this.db).tests.find(
      { _id: { $in: tests }, repoId: repo._id }, { projection: { file: 1, suite: 1, name: 1 } }).toArray());
    return new Map(rows.map(({ _id, file, suite, name }) => [hex(_id), { file, suite, name }]));
  }
}

type StoredReport = Pick<RunDocument, "_id" | "runId" | "runAttempt" | "uploadKey" | "sha" | "executedAt" | "testOutcome" | "warnings" | "suiteErrors" | "fileHashes"> &
  { own: RunDocument["results"][number] };

const outcomes = ["passed", "failed", "skipped"] as const;

function observation(doc: StoredReport, file: string | undefined, branch: string, variant: string): Observation {
  const { hash, error } = sourceOf(doc)(file);
  return {
    executionId: doc._id.toHexString(), runId: doc.runId, runAttempt: doc.runAttempt, uploadKey: doc.uploadKey, sha: doc.sha, branch, variant,
    executedAt: +doc.executedAt, outcome: outcomes[doc.own.o], durationMs: doc.own.d, ...(doc.testOutcome && { testOutcome: doc.testOutcome }),
    contradictoryOutcome: doc.warnings.some(warning => warning.code === "CONTRADICTORY_OUTCOME"), fileHadSuiteError: error,
    ...(hash && { testFileHash: hash }),
  };
}

/** Exactly the digest of the query and the reader's cursor. */
function openCursor(value: string, query: string): string {
  const [, owner, cursor] = /^([a-f0-9]{16})\.([A-Za-z0-9_-]+)$/.exec(value) ?? [];
  try {
    if (owner !== query || !cursor) throw new RangeError();
    parseCursor(cursor);
    return cursor;
  } catch {
    throw new ReadError("INVALID_CURSOR", ["after"]);
  }
}

function decision(repo: ReadableRepo, branch: string, item: TestStanding): Omit<StandingDetail, "environments" | "evidenceRevision"> {
  const { scope, status, classification, reason, score, quarantineEligible, previous, historicalFlaky, pendingUploads, pendingSince } = item;
  return {
    scopeId: scope && scopeIdOf(repo._id, branch, scope), scope,
    status, classification, reason, score, quarantineEligible,
    previous: previous && { ...previous, asOf: previous.asOf.toISOString() },
    historicalFlaky, pendingUploads, pendingSince: iso(pendingSince),
  };
}

function scopeEntry(repo: ReadableRepo, branch: string, item: TestStanding): ScopeEntry {
  const { scopeId, scope, status, classification, reason } = decision(repo, branch, item);
  return { scopeId, scope, status, classification, reason };
}

function environment(row: SeriesStanding): Environment {
  const { variant, deciding, classification, reason, score, evidence, latest } = row;
  return {
    id: hex(row.seriesId), variant, inNewestRun: row.current, deciding, classification, reason, score, evidence,
    latest: latest && { ...latest, executedAt: new Date(latest.executedAt).toISOString() },
    evidenceTo: iso(row.windowTo), scoredAt: row.asOf.toISOString(),
  };
}

function environmentDetail(row: SeriesStanding): EnvironmentDetail {
  if (!row.explanation) throw new Error("Expected an explained series");
  const { windowFrom, ...explanation } = row.explanation;
  return { ...environment(row), ...explanation, evidenceFrom: iso(windowFrom) };
}

export type DashboardBoundary = Pick<DashboardService, "authenticate" | "branches" | "tests" | "test" | "history">;
