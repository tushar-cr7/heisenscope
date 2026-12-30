import { createHash } from "node:crypto";
import type { Binary, Db, ObjectId } from "mongodb";
import { z } from "zod";
import { rollUpTest, type Classification, type ScoreReason } from "@heisenscope/shared/scoring";
import { collections, type ScoreDocument } from "../db/collections.js";
import { comparisonScope, eligible, majority, serverClock, type SeriesContext } from "./context.js";

/** How far an answer can be trusted. Only a current one may rank a test, be counted under its label
 * or support a quarantine.
 * - current: every accepted report has been scored and the evidence is fresh.
 * - pending: a report in this comparison scope still waits to be scored, or is being rebuilt.
 * - incomplete: the stored evidence cannot establish an answer.
 * - historical: the evidence has aged out.
 * - unavailable: nothing valid is stored, or the repository is being purged. */
export type ScoreStatus = "current" | "pending" | "incomplete" | "historical" | "unavailable";
const statuses = ["current", "pending", "incomplete", "historical", "unavailable"] as const satisfies ScoreStatus[];

export interface ScoreQuery {
  branch: string;
  /** Up to 200 test keys. Each is answered, even without a stored score, and explained in detail. */
  tests?: Binary[];
  status?: ScoreStatus;
  /** Only tests whose current label is this one. */
  classification?: Classification;
  /** Up to 200, by default 50. */
  limit?: number;
  /** `next` of the previous page. */
  after?: string;
  /** Also return the standing this accepts, whatever the filters and the page. None if it accepts several. */
  pick?: (standing: TestStanding) => boolean;
}

const explanationFields = ["modelVersion", "windowFrom", "failureRate", "scoreSensitivity", "pBroken", "baseline", "sourceEvidence", "diagnostics", "history"] as const;

/** One environment of a test. Its label describes this series alone. */
export interface SeriesStanding extends Pick<ScoreDocument,
  "seriesId" | "variant" | "classification" | "reason" | "score" | "evidence" | "latest" | "windowTo" | "asOf"> {
  /** Part of the newest workflow run, and fresh. Otherwise it is history. */
  current: boolean;
  deciding: boolean;
  explanation?: Pick<ScoreDocument, typeof explanationFields[number]>;
}

export interface TestStanding {
  t: Binary;
  /** Null if the test has no valid score on this branch. */
  scope: Pick<SeriesContext, "workflow" | "workflowPath" | "workflowCallId" | "job"> | null;
  status: ScoreStatus;
  /** Always "unknown", null and false unless the status is current. */
  classification: Classification;
  /** Why there is no answer, for an incomplete or historical one. Null while pending or unavailable. */
  reason: ScoreReason | null;
  score: number | null;
  quarantineEligible: boolean;
  /** What the stored scores said when their evidence was new. History, never a decision. */
  previous: { classification: Classification; reason: ScoreReason; score: number | null; asOf: Date } | null;
  historicalFlaky: boolean;
  pendingUploads: number;
  pendingSince: Date | null;
  series: SeriesStanding[];
}

export interface ScoreReport {
  asOf: Date;
  /** Accepted uploads on this branch that still wait to be scored. */
  pendingUploads: number;
  /** For the whole branch or the requested tests, whatever the filters and the page. */
  counts: Record<ScoreStatus | "total", number>;
  /** Labels of current answers. */
  classifications: Record<Classification, number>;
  quarantineEligible: number;
  items: TestStanding[];
  next: string | null;
  /** The only standing that `pick` accepted, from the same read. */
  picked?: TestStanding;
}

type Row = Omit<ScoreDocument, typeof explanationFields[number]> & Partial<Pick<ScoreDocument, typeof explanationFields[number]>>;

/** The label of these rows alone, without any check that they are valid or complete.
 * Everything outside this module and its tests must use `readTestScores`. */
export function rollUpStored(rows: readonly Row[], now: Date) {
  return rollUpTest(rows.map(row => ({
    ...row, scope: JSON.stringify([...comparisonScope(row), row.t.toString("hex")]),
    windowTo: row.windowTo?.getTime() ?? null, staleAfter: +row.staleAfter,
  })), +now);
}

const rowProjection = {
  t: 1, seriesId: 1, epoch: 1, repoId: 1, branch: 1, variant: 1, workflow: 1, workflowPath: 1, workflowCallId: 1, job: 1,
  classification: 1, reason: 1, score: 1, evidence: 1, latest: 1, windowTo: 1, staleAfter: 1, asOf: 1,
};
const explanationProjection = Object.fromEntries(explanationFields.map(field => [field, 1]));

const hex = (id: Binary) => id.toString("hex");
const scopeOf = (context: SeriesContext) => JSON.stringify(comparisonScope(context));
/** Position in the list: status, then score from high to low, then a stable key. */
type Rank = [status: number, score: number, key: string];
/** A score of -1 stands for none. Only a current answer, the first status, can have one. */
const rankSchema = z.tuple([
  z.number().int().min(0).max(statuses.length - 1), z.union([z.literal(-1), z.number().min(0).max(1)]), z.string().regex(/^[a-f0-9]{32} [a-f0-9]{64}$/),
]).refine(([status, score]) => status === 0 || score === -1);
/** Scope names are long, so the key holds their digest and a cursor stays short. */
const rankKey = (t: Binary, scope: string) => `${hex(t)} ${createHash("sha256").update(scope).digest("hex")}`;
const encodeCursor = (rank: Rank) => Buffer.from(JSON.stringify(rank)).toString("base64url");
function compareRanks(a: Rank, b: Rank) {
  return a[0] - b[0] || b[1] - a[1] || (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0);
}
/** Accepts only what `encodeCursor` writes. Decoding alone would skip characters it does not know.
 * Throws a RangeError. Exported so that a caller can reject a malformed cursor before it reads. */
export function parseCursor(value: string): Rank {
  try {
    const rank = rankSchema.parse(JSON.parse(Buffer.from(value, "base64url").toString("utf8")));
    if (encodeCursor(rank) !== value) throw new Error();
    return rank;
  } catch {
    throw new RangeError("Invalid page cursor");
  }
}

interface Waiting { uploads: number; since: Date }
/** Work that is not reflected in the scores, by comparison scope. */
interface Pending { scopes: Map<string, Waiting>; uploads: number; everything: boolean }

type ScopeFields = Pick<SeriesContext, "workflow" | "workflowPath" | "workflowCallId" | "job">;

async function readPending(db: Db, repoId: ObjectId, branch: string, now: Date): Promise<Pending> {
  const { runs } = collections(db);
  // Stored by an old release. Until the worker has assigned it, its series is unknown. Asked first:
  // one that is assigned after this is then found among the requests below.
  const legacy = await runs.findOne({ repoId, seriesId: { $exists: false } }, { ...majority, hint: "test_history", projection: { _id: 1 } });
  // Counting a report and learning its scope must be one operation. A report looked up again
  // afterwards may have expired, and would hide the others that still wait. This fetches the
  // waiting reports of the repository, which the storage quota bounds.
  const groups = await runs.aggregate<{ _id: ScopeFields; uploads: number; since: Date }>([
    { $match: { repoId, branch, ...eligible(now) } },
    { $group: {
      _id: { workflow: "$workflow", workflowPath: "$workflowPath", workflowCallId: "$workflowCallId", job: "$job" },
      uploads: { $sum: 1 }, since: { $min: "$scoringPendingAt" },
    } },
  ], { ...majority, hint: "series_requests" }).toArray();
  const scopes = new Map<string, Waiting>();
  let total = 0;
  for (const { _id, uploads, since } of groups) {
    // Names that differ only before normalization share a scope.
    const scope = scopeOf({ ..._id, repoId, branch, variant: "" }), other = scopes.get(scope);
    scopes.set(scope, { uploads: uploads + (other?.uploads ?? 0), since: other && other.since < since ? other.since : since });
    total += uploads;
  }
  return { scopes, uploads: total, everything: legacy !== null };
}

/** What must stay the same while scores are read. A batch confirms its claim after writing scores and
 * before acknowledging uploads, and a reset removes the state before it removes scores. */
async function readRevisions(db: Db, repoId: ObjectId) {
  const { repos, state } = collections(db);
  const [repo, states] = await Promise.all([
    repos.findOne({ _id: repoId }, { ...majority, projection: { scoringOperation: 1 } }),
    state.find({ repoId }, { ...majority, projection: { epoch: 1, generation: 1, confirmation: 1 } }).toArray(),
  ]);
  return repo && {
    purging: repo.scoringOperation?.kind === "purge",
    series: new Map(states.map(row => [hex(row._id), {
      epoch: row.epoch.toHexString(), revision: `${row.epoch.toHexString()}:${row.generation}:${row.confirmation?.toHexString()}`,
    }])),
  };
}
type Revisions = NonNullable<Awaited<ReturnType<typeof readRevisions>>>;

/** Scopes read across a change. "*" if a series appeared or vanished, because its scope is then
 * unknown: the rows of a new one are skipped, and those of a removed one may be missing. */
function changedScopes(before: Revisions, after: Revisions, read: Map<string, string>): Set<string> {
  const changed = new Set<string>();
  for (const [id, { epoch }] of before.series) if (after.series.get(id)?.epoch !== epoch) changed.add("*");
  for (const id of after.series.keys()) if (!before.series.has(id)) changed.add("*");
  for (const [id, scope] of read) if (after.series.get(id)?.revision !== before.series.get(id)?.revision) changed.add(scope);
  return changed;
}

const MAX_READS = 4;

/** Scores of one branch, safe to rank, count and act on.
 *
 * Reads the requests before the scores. Then every upload acknowledged by that moment is part of the
 * scores that follow, and any other upload shows up as pending. If a series appeared, vanished or
 * changed in between, the read is repeated, and what keeps changing is reported as pending. Null for
 * an unknown repository.
 *
 * An answer holds for `asOf`. Whoever acts on it must read again immediately before acting. */
export async function readTestScores(db: Db, repoId: ObjectId, query: ScoreQuery): Promise<ScoreReport | null> {
  const { limit = 50, tests } = query;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new RangeError("Invalid page size");
  if (tests && tests.length > 200) throw new RangeError("Too many tests");
  const after = query.after === undefined ? undefined : parseCursor(query.after);
  const doubtful = new Set<string>();
  for (let attempt = 1; ; attempt++) {
    const result = await readOnce(db, repoId, query, { limit, after, doubtful });
    if (!result) return null;
    if (!result.changed.size) return result.report;
    // One repetition usually suffices. After that give up authority instead of time.
    if (attempt >= 2) for (const scope of result.changed) doubtful.add(scope);
    if (attempt >= MAX_READS - 1) doubtful.add("*");
  }
}

async function readOnce(db: Db, repoId: ObjectId, { branch, tests, status, classification, pick }: ScoreQuery,
  { limit, after, doubtful }: { limit: number; after: Rank | undefined; doubtful: Set<string> }) {
  const { scores } = collections(db);
  const before = await readRevisions(db, repoId);
  if (!before) return null;
  const now = await serverClock.read(db);
  const pending = await readPending(db, repoId, branch, now);
  const everything = pending.everything || doubtful.has("*");

  const report: ScoreReport = {
    asOf: now, pendingUploads: pending.uploads, counts: { total: 0, current: 0, pending: 0, incomplete: 0, historical: 0, unavailable: 0 },
    classifications: { broken: 0, flaky: 0, stable: 0, unknown: 0 }, quarantineEligible: 0, items: [], next: null,
  };
  // Only one page is kept, so memory does not grow with the number of tests.
  const page: { rank: Rank; item: TestStanding }[] = [];
  let picks = 0;
  function add(item: TestStanding, scope: string) {
    report.counts.total++;
    report.counts[item.status]++;
    if (item.status === "current") report.classifications[item.classification]++;
    if (item.quarantineEligible) report.quarantineEligible++;
    if (pick?.(item)) {
      if (++picks === 1) report.picked = item;
      else delete report.picked;
    }
    if ((status && item.status !== status) || (classification && (item.status !== "current" || item.classification !== classification))) return;
    const rank: Rank = [statuses.indexOf(item.status), item.score ?? -1, rankKey(item.t, scope)];
    if (after && compareRanks(rank, after) <= 0) return;
    let at = page.length;
    while (at > 0 && compareRanks(rank, page[at - 1]!.rank) < 0) at--;
    // A cursor between two equal keys would skip the second one.
    if (at > 0 && compareRanks(rank, page[at - 1]!.rank) === 0) throw new Error("Ambiguous ranking");
    if (at > limit) return;
    page.splice(at, 0, { rank, item });
    if (page.length > limit + 1) page.pop();
  }

  const scopes = new Map<string, string>(); // by series, for every valid row
  const answered = new Set<string>();
  let test = "", group = new Map<string, Row[]>(); // the rows of one test, by scope
  function finish() {
    for (const [scope, rows] of group) {
      const doubt = everything || doubtful.has(scope);
      add(standing(rows, now, before!.purging ? "unavailable" : pending.scopes.get(scope) ?? (doubt ? "doubtful" : null)), scope);
    }
    group = new Map();
  }
  const cursor = scores.find<Row>({ repoId, branch, ...(tests && { t: { $in: tests } }) }, {
    ...majority, hint: "branch_test", sort: { t: 1 }, projection: { ...rowProjection, ...(tests && explanationProjection) }, batchSize: 1000,
  });
  for await (const row of cursor) {
    const id = hex(row.seriesId);
    // Left behind by a purged or reset series.
    if (before.series.get(id)?.epoch !== row.epoch.toHexString()) continue;
    const scope = scopes.get(id) ?? scopeOf(row), t = hex(row.t);
    scopes.set(id, scope);
    if (t !== test) finish();
    test = t;
    answered.add(t);
    const rows = group.get(scope);
    if (rows) rows.push(row);
    else group.set(scope, [row]);
  }
  finish();
  for (const t of tests ?? []) {
    if (answered.has(hex(t))) continue;
    // The registry does not say which reports contain the test, so any waiting one might.
    const waiting = !before.purging && (pending.uploads > 0 || everything);
    add({ t, scope: null, status: waiting ? "pending" : "unavailable", ...noAnswer, reason: null, previous: null, historicalFlaky: false,
      pendingUploads: 0, pendingSince: null, series: [] }, "");
    answered.add(hex(t));
  }

  const then = await readRevisions(db, repoId);
  if (!then) return null;
  const changed = changedScopes(before, then, scopes);
  if (then.purging !== before.purging) changed.add("*");
  // What is already reported as pending claims nothing that a change could falsify.
  if (everything) changed.clear();
  else for (const scope of changed) if (pending.scopes.has(scope) || doubtful.has(scope)) changed.delete(scope);

  report.items = page.slice(0, limit).map(entry => entry.item);
  if (page.length > limit) report.next = encodeCursor(page[limit - 1]!.rank);
  return { report, changed };
}

const noAnswer = { classification: "unknown", score: null, quarantineEligible: false } as const;

function standing(rows: Row[], now: Date, waiting: Waiting | "doubtful" | "unavailable" | null): TestStanding {
  const first = rows[0]!;
  const result = rollUpStored(rows, now);
  const status: ScoreStatus = waiting === "unavailable" ? "unavailable" : waiting ? "pending" :
    result.reason === "STALE_EVIDENCE" ? "historical" :
    result.reason === "HISTORY_TRUNCATED" || result.reason === "RUN_ORDER_CONFLICT" ? "incomplete" : "current";
  const { workflow, workflowPath, workflowCallId, job } = first;
  const current = new Set(result.currentSeries);
  return {
    t: first.t, scope: { workflow, ...(workflowPath && { workflowPath }), ...(workflowCallId && { workflowCallId }), job }, status,
    ...(status === "current" ? { classification: result.classification, score: result.score, quarantineEligible: result.quarantineEligible } : noAnswer),
    reason: status === "pending" || status === "unavailable" ? null : result.reason,
    previous: status === "current" || status === "unavailable" ? null : previously(rows, now),
    historicalFlaky: result.historicalFlaky,
    ...(waiting && typeof waiting === "object" ? { pendingUploads: waiting.uploads, pendingSince: waiting.since } : { pendingUploads: 0, pendingSince: null }),
    series: rows.map((row, i) => ({
      seriesId: row.seriesId, variant: row.variant, classification: row.classification, reason: row.reason, score: row.score,
      evidence: row.evidence, latest: row.latest, windowTo: row.windowTo, asOf: row.asOf,
      current: status !== "unavailable" && current.has(i), deciding: status === "current" && result.decidingSeries === i,
      ...(row.history && { explanation: explain(row) }),
    })),
  };
}

/** Ask the same rows at the time of their newest evidence, when nothing had aged yet. */
function previously(rows: Row[], now: Date): TestStanding["previous"] {
  const newest = Math.max(...rows.map(row => row.windowTo ? +row.windowTo : -Infinity));
  if (!Number.isFinite(newest)) return null;
  const asOf = new Date(Math.min(newest, +now));
  const { classification, reason, score } = rollUpStored(rows, asOf);
  return { classification, reason, score, asOf };
}

function explain(row: Row): NonNullable<SeriesStanding["explanation"]> {
  const { modelVersion, windowFrom, failureRate, scoreSensitivity, pBroken, baseline, sourceEvidence, diagnostics, history } = row as ScoreDocument;
  return { modelVersion, windowFrom, failureRate, scoreSensitivity, pBroken, baseline, sourceEvidence, diagnostics, history };
}
