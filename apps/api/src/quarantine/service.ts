import { Binary, MongoServerError, type Db } from "mongodb";
import { SCORING_PARAMETERS } from "@heisenscope/shared/scoring";
import type { QuarantineEffect, QuarantineRequest, QuarantineResponse, QuarantinesResponse } from "@heisenscope/shared/quarantine";
import { collections, type ManagedRepo, type QuarantineDecision, type QuarantineDocument } from "../db/collections.js";
import { createIndexInitializer, MAX_DECISIONS } from "../db/indexes.js";
import { Repos } from "../db/repos.js";
import { databaseOperation } from "../ingest/database-operation.js";
import { ManageError } from "../manage/errors.js";
import { durable, majority, serverClock } from "../scoring/context.js";
import { digest, evidenceRevision, scopeIdOf } from "../scoring/evidence.js";
import { readTestScores, type TestStanding } from "../scoring/read.js";

type Repo = Pick<ManagedRepo, "_id" | "githubRepoId">;
interface Target { branch: string; scope: string }

export const MAX_ACTIVE = 200;
/** How long a decision may take after the evidence was read. */
export const DECISION_WINDOW_MS = 10_000;

const hex = (value: Binary) => value.toString("hex");
const keyOf = (repo: Repo, testId: string, scope: string) => digest(["quarantine-v1", repo._id.toHexString(), testId, scope], 32);

/** What the quarantine does now. Only a current flaky label lets a failure pass. */
const effectOf = (item: TestStanding | undefined): QuarantineEffect =>
  !item ? "unavailable" : item.status !== "current" ? item.status : item.quarantineEligible ? "suppressing" :
    item.classification === "flaky" ? "unknown" : item.classification;

/** Records an operator's decisions about flaky tests. It reads scores through `readTestScores`, and
 * writes nothing but `quarantines`: no score, no report and nothing in CI changes here. */
export class QuarantineService {
  private readonly ensureIndexes: () => Promise<void>;
  private readonly repos: Repos;

  constructor(private readonly db: Db) {
    this.ensureIndexes = createIndexInitializer(db);
    this.repos = new Repos(collections(db).repos);
  }

  authenticate(hash: Binary): Promise<ManagedRepo | null> {
    return databaseOperation(async () => {
      await this.db.client.connect();
      await this.ensureIndexes();
      return this.repos.authenticateManager(hash);
    });
  }

  /** One test in one workflow and job, with every decision ever made about it. */
  read(repo: Repo, testId: string, target: Target): Promise<QuarantineResponse> {
    return databaseOperation(async () => {
      const [stored, { asOf, item }] = await Promise.all([this.stored(repo, testId, target.scope, target.branch), this.standing(repo, testId, target)]);
      if (!stored && !item?.scope && !await this.exists(repo, testId)) throw new ManageError("NOT_FOUND");
      return answer(repo, testId, target, asOf, stored, item);
    });
  }

  /** Everything quarantined on a branch. */
  list(repo: Repo, branch: string): Promise<QuarantinesResponse> {
    return databaseOperation(async () => {
      const rows = await collections(this.db).quarantines.find({ repoId: repo._id, state: "quarantined", branch }, { ...majority, hint: "repo_quarantines", sort: { _id: 1 } }).toArray();
      const found = new Map<string, TestStanding | undefined>();
      const tests = [...new Map(rows.map(row => [hex(row.t), row.t])).values()];
      let asOf: Date | undefined;
      for (let i = 0; i < tests.length; i += 200) {
        for (let after: string | null | undefined; after !== null;) {
          const report = await readTestScores(this.db, repo._id, { branch, tests: tests.slice(i, i + 200), limit: 200, ...(after && { after }) });
          if (!report) throw new ManageError("NOT_FOUND");
          asOf ??= report.asOf; // The oldest: no answer here is older than this says.
          for (const item of report.items) {
            const key = item.scope && `${hex(item.t)} ${scopeIdOf(repo._id, branch, item.scope)}`;
            // Moved between pages while they were read, so neither answer counts.
            if (key) found.set(key, found.has(key) ? undefined : item);
            else for (const row of rows) if (row.t.toString("hex") === hex(item.t)) found.set(`${hex(row.t)} ${row.scopeId}`, item);
          }
          after = report.next;
        }
      }
      asOf ??= await serverClock.read(this.db);
      // Scores may have taken several pages. A decision released or replaced during that
      // read cannot authorize suppression based on the earlier list.
      const active = new Map((await collections(this.db).quarantines.find(
        { repoId: repo._id, branch, state: "quarantined" },
        { ...majority, hint: "repo_quarantines", projection: { _id: 1, revision: 1 } },
      ).toArray()).map(row => [row._id, row.revision]));
      return {
        repositoryId: repo.githubRepoId, branch, asOf: asOf.toISOString(),
        items: rows.filter(row => active.get(row._id) === row.revision).map(row => {
          const last = row.events.at(-1)!;
          return { testId: hex(row.t), scopeId: row.scopeId, identity: row.identity, scope: row.scope,
            effect: effectOf(found.get(`${hex(row.t)} ${row.scopeId}`)), since: last.at.toISOString(), operator: last.operator, reason: last.reason };
        }).sort((a, b) => a.since < b.since ? 1 : a.since > b.since ? -1 : 0),
      };
    });
  }

  /** Quarantine or release a test because an authenticated operator asked for it.
   *
   * A quarantine reads the scores again and goes ahead only if they still show what the operator saw.
   * The write then succeeds only if nobody decided in the meantime, and only within a few seconds of
   * that reading. State and history change in the same write. */
  decide(repo: ManagedRepo, testId: string, request: QuarantineRequest): Promise<QuarantineResponse> {
    return databaseOperation(async () => {
      const { quarantines } = collections(this.db);
      const _id = keyOf(repo, testId, request.scope), { asOf, item } = await this.standing(repo, testId, request);
      const decision: Omit<QuarantineDecision, "at"> = { action: request.action, operator: repo.operator.name, tokenId: repo.operator.tokenId, reason: request.reason };
      if (request.action === "quarantine") {
        if (!item?.scope) throw new ManageError(await this.exists(repo, testId) ? "NOT_ELIGIBLE" : "NOT_FOUND");
        const revision = evidenceRevision(repo._id, request.branch, item);
        if (revision === null || item.score === null) throw new ManageError("NOT_ELIGIBLE");
        if (revision !== request.evidenceRevision) throw new ManageError("EVIDENCE_CHANGED");
        if (request.revision >= MAX_DECISIONS ||
          await quarantines.countDocuments({ repoId: repo._id, state: "quarantined" }, { ...majority, limit: MAX_ACTIVE }) >= MAX_ACTIVE) throw new ManageError("QUARANTINE_LIMIT");
        decision.evidence = { revision, asOf, score: item.score, modelVersion: SCORING_PARAMETERS.modelVersion,
          environments: item.series.filter(row => row.current).map(({ variant, evidence, latest }) => ({ variant, eligible: evidence.eligible, passes: evidence.passes,
            failures: evidence.failures, contradictoryCommits: evidence.contradictoryCommits, runId: latest?.runId ?? null })) };
        const t = new Binary(Buffer.from(testId, "hex"));
        const identity = await this.identity(repo, testId);
        if (request.revision === 0) {
          const { workflow, workflowPath, workflowCallId, job } = item.scope;
          // Not quarantined yet: only the conditional update below decides.
          await quarantines.insertOne({ _id, repoId: repo._id, t, branch: request.branch, scopeId: request.scope,
            scope: { workflow, ...(workflowPath && { workflowPath }), ...(workflowCallId && { workflowCallId }), job },
            identity, state: "released", revision: 0, events: [] }, durable).catch((error: unknown) => {
            if (!(error instanceof MongoServerError && error.code === 11000)) throw error;
          });
        }
        const latest = await this.standing(repo, testId, request);
        if (!latest.item || evidenceRevision(repo._id, request.branch, latest.item) !== revision) throw new ManageError("EVIDENCE_CHANGED");
        const stored = await this.write(_id, repo, request, decision, { $lt: ["$$NOW", new Date(+asOf + DECISION_WINDOW_MS)] }, identity);
        if (stored) return answer(repo, testId, request, asOf, stored, item);
      } else {
        const stored = await this.write(_id, repo, request, decision, true);
        if (stored) return answer(repo, testId, request, asOf, stored, item);
      }
      const current = await this.stored(repo, testId, request.scope, request.branch);
      if (!current?.revision && request.action === "release") throw new ManageError("NOT_FOUND");
      const same = current?.revision === request.revision && (current.state === "quarantined") === (request.action === "release");
      throw same ? new ManageError("UNAVAILABLE", 1) : new ManageError("QUARANTINE_CHANGED");
    });
  }

  private write(_id: string, repo: Repo, { action, revision, branch }: QuarantineRequest, decision: Omit<QuarantineDecision, "at">, condition: unknown, identity?: QuarantineDocument["identity"]) {
    // `$literal` keeps names and reasons that begin with "$" from being read as expressions.
    return collections(this.db).quarantines.findOneAndUpdate(
      { _id, repoId: repo._id, branch, revision, state: action === "quarantine" ? "released" : "quarantined", $expr: condition },
      [{ $set: {
        state: { $literal: action === "quarantine" ? "quarantined" : "released" }, revision: { $add: ["$revision", 1] },
        ...(identity !== undefined && { identity: { $literal: identity } }),
        events: { $concatArrays: ["$events", [{ $mergeObjects: [{ $literal: decision }, { at: "$$NOW" }] }]] },
      } }], { ...durable, returnDocument: "after" });
  }

  private stored(repo: Repo, testId: string, scope: string, branch: string) {
    return collections(this.db).quarantines.findOne({ _id: keyOf(repo, testId, scope), repoId: repo._id, branch }, majority);
  }

  private async standing(repo: Repo, testId: string, { branch, scope }: Target) {
    const report = await readTestScores(this.db, repo._id, { branch, tests: [new Binary(Buffer.from(testId, "hex"))], limit: 1,
      pick: item => item.scope !== null && scopeIdOf(repo._id, branch, item.scope) === scope });
    if (!report) throw new ManageError("NOT_FOUND");
    // Without a stored score the test has one standing and no scope. It still says why.
    const item = report.picked ?? (report.items[0]?.scope === null ? report.items[0] : undefined);
    return { asOf: report.asOf, item };
  }

  private async identity(repo: Repo, testId: string): Promise<QuarantineDocument["identity"]> {
    const row = await collections(this.db).tests.findOne({ _id: new Binary(Buffer.from(testId, "hex")), repoId: repo._id }, { ...majority, projection: { _id: 0, file: 1, suite: 1, name: 1 } });
    return row && { file: row.file, suite: row.suite, name: row.name };
  }
  private async exists(repo: Repo, testId: string) { return await this.identity(repo, testId) !== null; }
}

function answer(repo: Repo, testId: string, { branch, scope }: Target, asOf: Date, stored: QuarantineDocument | null, item: TestStanding | undefined): QuarantineResponse {
  const quarantined = stored?.state === "quarantined";
  return {
    repositoryId: repo.githubRepoId, branch, testId, scopeId: scope, asOf: asOf.toISOString(),
    quarantined, effect: quarantined ? effectOf(item) : null, revision: stored?.revision ?? 0,
    history: (stored?.events ?? []).map(({ action, at, operator, tokenId, reason, evidence }, i) => ({
      revision: i + 1, action, at: at.toISOString(), operator, credential: tokenId, reason,
      evidence: evidence ? { ...evidence, asOf: evidence.asOf.toISOString() } : null,
    })).reverse(),
  };
}

export type QuarantineBoundary = Pick<QuarantineService, "authenticate" | "read" | "list" | "decide">;
