import { Binary, ObjectId } from "mongodb";
import type { Db } from "mongodb";
import type { BaselineResult, SeriesScore, SeriesSnapshot } from "@heisenscope/shared/scoring";
import type { Hypothesis } from "@heisenscope/shared/diagnosis";
import type { QuarantineEvent } from "@heisenscope/shared/quarantine";
import type { Framework, ParsedReport, SuiteError, TestStepOutcome, WarningCode } from "@heisenscope/shared/ingest";

import type { FailureCategory } from "../scoring/errors.js";
import type { Writer } from "./writer.js";

export const RETENTION_DAYS = 90;
export const DAY_MS = 86_400_000;
export const MAX_IDENTITIES = 20_000;
export const STORAGE_LIMIT_BYTES = 400_000_000;
export const DEFAULT_REPO_STORAGE_QUOTA_BYTES = 50 * 1024 * 1024;

/** A repository credential. Only its hash is stored. */
export interface AccessToken {
  id: string;
  hash: Binary;
  createdAt: Date;
  revokedAt?: Date;
}

/** Allows one named person to manage quarantines. It can neither upload nor read. */
export interface ManageToken extends AccessToken {
  operator: string;
}

export interface RepoDocument {
  _id: ObjectId;
  githubRepoId: string;
  owner: string;
  name: string;
  ownerLower: string;
  nameLower: string;
  visibility: "public";
  uploadTokens: AccessToken[];
  /** Read-only dashboard credentials. They cannot upload, and upload tokens cannot read. */
  readTokens?: AccessToken[];
  manageTokens?: ManageToken[];
  /** Which language-model providers may be sent failure excerpts. Without it, nothing leaves. */
  disclosure?: { providers: string[]; operator: string; grantedAt: Date };
  retentionDays: typeof RETENTION_DAYS;
  storageQuotaBytes?: number;
  /** An operator's own pause. Only the resume command removes it. */
  scoringPausedAt?: Date;
  /** A purge or reset in progress. It keeps uploads and scoring away until it is complete. */
  scoringOperation?: ScoringOperation;
  /** Uploads that are being stored right now. Absent if there are none. */
  activeUploads?: UploadAdmission[];
  createdAt: Date;
}

export interface UploadAdmission extends Writer {
  id: ObjectId;
  startedAt: Date;
}

/** Time never ends an operation. Only its own process does, or an operator who recovers it. */
export interface ScoringOperation extends Partial<Writer> {
  id: ObjectId;                // ownership token
  kind: "purge" | "reset";
  seriesId?: Binary;           // only for a reset
  startedAt: Date;
  /** Its process gave up and will write nothing more. The work is unfinished. */
  endedAt?: Date;
  /** Written by releases before HS-211B-R1, together with no process. It means nothing now. */
  leaseUntil?: Date;
  /** Changed by each ownership check so that check is a replicated write. */
  confirmation?: ObjectId;
}

export type AuthenticatedRepo = Pick<RepoDocument, "_id" | "githubRepoId" | "retentionDays" | "storageQuotaBytes">;

export type ReadableRepo = Pick<RepoDocument, "_id" | "githubRepoId" | "owner" | "name">;

export type ManagedRepo = Pick<RepoDocument, "_id" | "githubRepoId"> & { operator: { tokenId: string; name: string } };

export interface UploadIdentity {
  repoId: ObjectId;
  runId: string;
  runAttempt: number;
  uploadKey: string;
}

export interface StoredExecution {
  t: Binary;
  o: 0 | 1 | 2;
  d: number;
  m?: string;
}

export interface RunDocument extends UploadIdentity {
  _id: ObjectId;
  seriesId?: Binary;
  payloadHash: Binary;
  schemaVersion: 1;
  identityVersion: 1;
  sha: string;
  branch: string;
  event: string;
  workflow: string;
  workflowPath?: string;
  workflowCallId?: string;
  job: string;
  variant: string;
  framework: Framework;
  testOutcome?: TestStepOutcome;
  executedAt: Date;
  receivedAt: Date;
  durationMs: number;
  evidence: ParsedReport["evidence"];
  totals: ParsedReport["totals"];
  suiteErrors: SuiteError[];
  warnings: { code: WarningCode; count: number }[];
  fileHashes?: { p: string; h: string }[];
  results: StoredExecution[];
  /** The durable scoring request. Absent once every result has been scored. */
  scoringPendingAt?: Date;
  /** Changes with each new request, so an acknowledgement can only remove the request it read. */
  scoringRevision?: ObjectId;
  expiresAt: Date;
}

export type StoredRunSummary = Pick<RunDocument, "_id" | "payloadHash" | "evidence" | "totals" | "warnings">;

export interface TestDocument {
  _id: Binary;
  repoId: ObjectId;
  file: string;
  suite: string;
  name: string;
  firstSeenAt: Date;
  lastSeenAt: Date;
  expiresAt: Date;
  /** Random, for each creation of this row. The ID is the same after a purge, this is not. */
  incarnation?: ObjectId;
}

export interface ScoreDocument extends Omit<SeriesScore, "window"> {
  _id: Binary;
  repoId: ObjectId;
  t: Binary;
  workflow: string;
  workflowPath?: string;
  workflowCallId?: string;
  job: string;
  variant: string;
  branch: string;
  seriesId: Binary;
  epoch: ObjectId;
  generation: number;
  history: { complete: boolean; scannedReports: number };
  baseline: Omit<BaselineResult, "example">;
  latest: SeriesSnapshot["latest"];
  staleAfter: Date;
  windowFrom: Date | null;
  windowTo: Date | null;
  asOf: Date;
  expiresAt: Date;
}

export interface SeriesState {
  _id: Binary;
  repoId: ObjectId;
  epoch: ObjectId;
  generation: number;
  asOf: Date;
  /** Changed by each final ownership check so that check is a replicated write. */
  confirmation?: ObjectId;
}

export type ScoringKind = "score" | "refresh";

export interface ScoringAttempt {
  token: ObjectId;             // proves ownership; every later change must name it
  /** The first piece of work when the attempt began. If it is still first after the lease, the
   * attempt achieved nothing. */
  unit: string;
  startedAt: Date;
  leaseUntil: Date;
}

/** Attempt and retry state of one kind of work on one series. Exists while an attempt runs or a
 * failure is unresolved. All times come from the database clock. */
export interface ScoringFailure {
  _id: { seriesId: Binary; kind: ScoringKind };
  repoId: ObjectId;
  status: "running" | "retrying" | "dead";   // running: no unresolved failure
  attempt?: ScoringAttempt;
  failures: number;            // counted against the allowance
  crashes: number;             // attempts that ended without a result, with their own allowance
  deferrals: number;           // contention and not-ready retries, never counted
  // Set by the first failure.
  category?: FailureCategory;
  code?: string;
  nextAttemptAt?: Date;
  firstFailedAt?: Date;
  lastFailedAt?: Date;
  expiresAt: Date;
  /** Set when the record is created. A record created again under the same ID has another one. */
  incarnation?: ObjectId;
}

/** Heartbeat of one worker process and the repository it is working on. */
export interface ScoringWorker {
  _id: string;
  heartbeatAt: Date;
  activeRepoId: ObjectId | null;
  // A heartbeat only proves that the process runs. These say whether it achieves anything.
  reconciledAt?: Date;         // the last complete reconciliation
  progressAt?: Date;           // the last scored batch
  stalled?: boolean;           // work is due, yet nothing gets scored
}

type StoredEvidence = NonNullable<QuarantineEvent["evidence"]>;
export interface QuarantineDecision {
  action: QuarantineEvent["action"];
  at: Date;
  operator: string;
  tokenId: string;
  reason: string;
  evidence?: Omit<StoredEvidence, "asOf"> & { asOf: Date };
}

/** An operator's decisions about one test in one comparison scope. No program creates them on its own
 * and nothing deletes them. The state and its last event are always written together. */
export interface QuarantineDocument {
  _id: string;
  repoId: ObjectId;
  t: Binary;
  branch: string;
  scopeId: string;
  scope: { workflow: string; workflowPath?: string; workflowCallId?: string; job: string };
  /** The name at the last quarantine, for when the registry has forgotten the test. */
  identity: { file: string; suite: string; name: string } | null;
  state: "quarantined" | "released";
  /** The number of events. Every change must name the one it has seen. */
  revision: number;
  events: QuarantineDecision[];
}

/** A language model's answer to exactly the observations that `inputRevision` names. */
export interface DiagnosisDocument {
  _id: string;
  repoId: ObjectId;
  inputRevision: string;
  provider: string;
  model: string;
  promptVersion: number;
  valid: boolean;
  hypothesis: Hypothesis;
  latencyMs: number;
  operator: string;
  tokenId: string;
  analysedAt: Date;
  expiresAt: Date;
  incarnation: ObjectId;
}

/** Calls to language models on one day (UTC), for one repository or for all of them. */
export interface DiagnosisUsage {
  _id: string;
  calls: number;
  expiresAt: Date;
}

export function collections(db: Db) {
  return {
    repos: db.collection<RepoDocument>("repos"),
    runs: db.collection<RunDocument>("runs"),
    tests: db.collection<TestDocument>("tests"),
    state: db.collection<SeriesState>("series_state"),
    scores: db.collection<ScoreDocument>("scores"),
    failures: db.collection<ScoringFailure>("scoring_failures"),
    workers: db.collection<ScoringWorker>("scoring_workers"),
    quarantines: db.collection<QuarantineDocument>("quarantines"),
    diagnoses: db.collection<DiagnosisDocument>("diagnoses"),
    usage: db.collection<DiagnosisUsage>("diagnosis_usage"),
  };
}
