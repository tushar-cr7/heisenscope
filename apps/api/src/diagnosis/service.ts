import { Binary, MongoServerError, ObjectId, type Db } from "mongodb";
import { classifyByRules, looksLikeInstructions, observe, readHypothesis, type DiagnosisResponse, type Execution, type Hypothesis, type Observation } from "@heisenscope/shared/diagnosis";
import { collections, DAY_MS, RETENTION_DAYS, type DiagnosisDocument, type ManagedRepo } from "../db/collections.js";
import { databaseOperation } from "../ingest/database-operation.js";
import { log } from "../log.js";
import { ManageError } from "../manage/errors.js";
import { durable, majority, serverClock } from "../scoring/context.js";
import { digest, scopeIdOf } from "../scoring/evidence.js";
import { readTestScores, type TestStanding } from "../scoring/read.js";
import { buildPrompt, PROMPT_VERSION } from "./prompt.js";
import { ProviderError, type DiagnosisProvider } from "./providers.js";

type Repo = Pick<ManagedRepo, "_id" | "githubRepoId">;
interface Target { branch: string; scope: string }

const RUNS_PER_SERIES = 100, MAX_SERIES = 20;
const CALL_TIMEOUT_MS = 15_000, TOTAL_TIMEOUT_MS = 30_000, COOLDOWN_MS = 60_000;

export interface DiagnosisOptions {
  providers?: readonly DiagnosisProvider[];
  /** Calls per day (UTC), for everything and for one repository. */
  dailyCalls?: number;
  dailyCallsPerRepository?: number;
}

/** Suggests why a test is flaky. It reads scores and failure messages, and writes nothing but
 * `diagnoses` and `diagnosis_usage`. No score, label or quarantine depends on what it says. */
export class DiagnosisService {
  private readonly providers: readonly DiagnosisProvider[];
  private readonly limits: { all: number; repository: number };
  private readonly coolingUntil = new Map<DiagnosisProvider, number>();

  constructor(private readonly db: Db, { providers = [], dailyCalls = 50, dailyCallsPerRepository = 20 }: DiagnosisOptions = {}) {
    this.providers = providers;
    this.limits = { all: dailyCalls, repository: dailyCallsPerRepository };
  }

  /** Never contacts a provider. */
  read(repo: Repo, testId: string, target: Target): Promise<DiagnosisResponse> {
    return databaseOperation(async () => (await this.view(repo, testId, target)).response);
  }

  /** Ask a language model because an authenticated operator asked for it. Every reason not to is
   * checked here again: stale input, no clearance, suspicious text, an existing answer, a used-up limit. */
  async analyse(repo: ManagedRepo, testId: string, { inputRevision, ...target }: Target & { inputRevision: string }): Promise<DiagnosisResponse> {
    const { response, usable } = await databaseOperation(() => this.view(repo, testId, target));
    const done = (outcome: DiagnosisResponse["outcome"], model = response.model): DiagnosisResponse => ({ ...response, model, outcome });
    if (response.state !== "ready") return done("not_sent");
    if (response.inputRevision !== inputRevision) throw new ManageError("EVIDENCE_CHANGED");
    if (response.model) return done("cached");
    if (response.external !== "available") return done("not_sent");

    const prompt = buildPrompt(response.observations), deadline = performance.now() + TOTAL_TIMEOUT_MS;
    for (const provider of usable) {
      if ((this.coolingUntil.get(provider) ?? 0) > performance.now()) continue;
      let hypothesis: Hypothesis | null = null;
      const started = performance.now();
      try {
        for (let attempt = 0; attempt < 2 && !hypothesis; attempt++) {
          if (performance.now() >= deadline) throw new ProviderError("timeout");
          if (!await databaseOperation(() => this.reserve(repo))) return done("limit_reached");
          // A retry or fallback may follow a long provider call. Clearance can be revoked meanwhile.
          const authorized = await databaseOperation(() => collections(this.db).repos.findOne({
            _id: repo._id, visibility: "public", "disclosure.providers": provider.name,
            manageTokens: { $elemMatch: { id: repo.operator.tokenId, revokedAt: { $exists: false } } },
          }, { ...majority, projection: { _id: 1 } }));
          if (!authorized) return done("not_sent");
          const left = Math.floor(deadline - performance.now());
          if (left <= 0) throw new ProviderError("timeout");
          hypothesis = readHypothesis(parseAnswer(await provider.complete(prompt, AbortSignal.timeout(Math.min(CALL_TIMEOUT_MS, left)))), response.observations);
        }
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error;
        this.coolingUntil.set(provider, performance.now() + COOLDOWN_MS);
        log("warn", "diagnosis.provider_failed", { kind: error.kind, category: provider.name });
        continue;
      }
      const latencyMs = Math.round(performance.now() - started);
      return done("analysed", model(await databaseOperation(() => this.store(repo, inputRevision, provider, hypothesis, latencyMs))));
    }
    return done("outage");
  }

  private async view(repo: Repo, testId: string, { branch, scope }: Target): Promise<{ response: DiagnosisResponse; usable: DiagnosisProvider[] }> {
    const t = new Binary(Buffer.from(testId, "hex"));
    const [report, known, registration] = await Promise.all([
      readTestScores(this.db, repo._id, { branch, tests: [t], limit: 1, pick: item => item.scope !== null && scopeIdOf(repo._id, branch, item.scope) === scope }),
      collections(this.db).tests.findOne({ _id: t, repoId: repo._id }, { ...majority, projection: { _id: 1 } }),
      collections(this.db).repos.findOne({ _id: repo._id }, { ...majority, projection: { disclosure: 1 } }),
    ]);
    const item = report?.picked;
    if (!report || (!known && !item)) throw new ManageError("NOT_FOUND");
    const applicable = item?.status === "current" && (item.classification === "flaky" || item.reason === "SUSPECTED_FLAKY");
    const observations = applicable ? observe(await this.executions(repo, t, item)) : [];
    const state = item?.status !== "current" ? "withheld" : !applicable ? "not_applicable" : observations.some(entry => entry.kind === "failure") ? "ready" : "insufficient";
    const ready = state === "ready", inputRevision = ready ? digest([PROMPT_VERSION, observations], 32) : null;
    const stored = inputRevision && await collections(this.db).diagnoses.findOne({ _id: keyOf(repo, inputRevision), repoId: repo._id, expiresAt: { $gt: report.asOf } }, majority);
    const usable = this.providers.filter(provider => registration?.disclosure?.providers.includes(provider.name));
    const external = !this.providers.length ? "unconfigured" : !usable.length ? "not_cleared" : suspicious(observations) ? "content_withheld" : "available";
    return { usable, response: {
      repositoryId: repo.githubRepoId, branch, testId, scopeId: scope, asOf: report.asOf.toISOString(), state, inputRevision,
      observations: ready ? observations : [], rules: ready ? classifyByRules(observations) : null, model: stored ? model(stored) : null,
      external, providers: external === "available" ? usable.map(provider => provider.name) : [], outcome: null,
    } };
  }

  /** The runs behind the current label, newest first, with what the test printed when it failed. */
  private async executions(repo: Repo, t: Binary, item: TestStanding): Promise<Execution[]> {
    const { runs } = collections(this.db);
    const series = item.series.filter(row => row.current && row.windowTo && row.explanation?.windowFrom).slice(0, MAX_SERIES);
    const found = await Promise.all(series.map(({ seriesId, windowTo, explanation }) => runs.aggregate<{ executedAt: Date; variant: string; failed: number; own: { o: number; d: number; m?: string } }>([
      { $match: { repoId: repo._id, seriesId, "results.t": t, executedAt: { $gte: explanation!.windowFrom!, $lte: windowTo! } } },
      { $sort: { executedAt: -1, _id: -1 } },
      // A cancelled run, or one of unknown outcome, is no evidence for the label either.
      { $match: { testOutcome: { $in: ["success", "failure"] } } },
      { $limit: RUNS_PER_SERIES },
      { $project: { _id: 0, executedAt: 1, variant: 1, failed: "$totals.failed", own: { $first: { $filter: { input: "$results", cond: { $eq: ["$$this.t", t] } } } } } },
    ], { ...majority, hint: "test_history", maxTimeMS: 10_000 }).toArray()));
    return found.flat().filter(run => run.own.o !== 2).sort((a, b) => +b.executedAt - +a.executedAt).map(({ variant, failed, own }) => ({
      environment: variant, failed: own.o === 1, durationMs: own.d, othersFailed: failed > (own.o === 1 ? 1 : 0), ...(own.o === 1 && own.m !== undefined && { message: own.m }),
    }));
  }

  /** Count a call before it is made. A crash can waste one, and none is ever made uncounted. */
  private async reserve(repo: Repo): Promise<boolean> {
    const now = await serverClock.read(this.db), day = now.toISOString().slice(0, 10);
    for (const [scope, limit] of [[repo._id.toHexString(), this.limits.repository], ["all", this.limits.all]] as const) {
      if (limit < 1) return false;
      try {
        await collections(this.db).usage.updateOne({ _id: `${day}:${scope}`, calls: { $lt: limit } },
          { $inc: { calls: 1 }, $setOnInsert: { expiresAt: new Date(+now + 7 * DAY_MS) } }, { ...durable, upsert: true });
      } catch (error) {
        // The counter exists and is full, so the upsert tried to create it a second time.
        if (error instanceof MongoServerError && error.code === 11000) return false;
        throw error;
      }
    }
    return true;
  }

  private async store(repo: ManagedRepo, inputRevision: string, provider: DiagnosisProvider, hypothesis: Hypothesis | null, latencyMs: number): Promise<DiagnosisDocument> {
    const { diagnoses } = collections(this.db), now = await serverClock.read(this.db);
    const document: DiagnosisDocument = {
      _id: keyOf(repo, inputRevision), repoId: repo._id, inputRevision, provider: provider.name, model: provider.model, promptVersion: PROMPT_VERSION,
      valid: hypothesis !== null, hypothesis: hypothesis ?? unusable, latencyMs, operator: repo.operator.name, tokenId: repo.operator.tokenId, analysedAt: now,
      // An unusable answer is kept for a day, so that repeating the question does not use up the limit.
      expiresAt: new Date(+now + (hypothesis ? RETENTION_DAYS : 1) * DAY_MS), incarnation: new ObjectId(),
    };
    try {
      await diagnoses.insertOne(document, durable);
      return document;
    } catch (error) {
      if (!(error instanceof MongoServerError && error.code === 11000)) throw error;
      // Somebody asked the same at the same time. Everyone sees the first answer.
      return await diagnoses.findOne({ _id: document._id, repoId: repo._id }, majority) ?? document;
    }
  }
}

const keyOf = (repo: Repo, inputRevision: string) => digest(["diagnosis-v1", repo._id.toHexString(), inputRevision], 32);
const suspicious = (observations: readonly Observation[]) => observations.some(item => item.kind === "failure" && looksLikeInstructions(item.text));
const unusable: Hypothesis = { cause: "unknown", confidence: "low", evidence: [], steps: ["capture_more"], explanation: "The language model gave no usable answer." };
const model = ({ provider, model: name, analysedAt, valid, hypothesis }: DiagnosisDocument): NonNullable<DiagnosisResponse["model"]> =>
  ({ provider, model: name, analysedAt: analysedAt.toISOString(), valid, hypothesis });

function parseAnswer(text: string): unknown {
  // Some models wrap the object in a code fence although they are told not to.
  try { return JSON.parse(text.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, "")); } catch { return null; }
}

export type DiagnosisBoundary = Pick<DiagnosisService, "read" | "analyse">;
