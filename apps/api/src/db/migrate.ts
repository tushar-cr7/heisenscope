import { BSON, MongoServerError, ObjectId, type Db, type Document, type Filter, type ObjectId as Id } from "mongodb";
import { liveWorkers, WORKER_STALE_MS } from "../scoring/activity.js";
import { fromNow } from "../scoring/attempts.js";
import { backfillLegacyRuns, durable, majority } from "../scoring/context.js";
import { collections } from "./collections.js";
import { assertDestructiveAllowed } from "./destructive.js";
import { ensureSchema, indexes, validators } from "./indexes.js";

/** Indexes of earlier releases, by their exact definition. Only these are ever dropped. */
const RETIRED: { collection: Managed; name: string; key: Document; partialFilterExpression?: Document }[] = [
  { collection: "runs", name: "series_recent", key: { repoId: 1, variant: 1, workflow: 1, job: 1, executedAt: -1 } },
  { collection: "runs", name: "series_pending", key: { repoId: 1, seriesId: 1, scoringPendingAt: 1 },
    partialFilterExpression: { scoringPendingAt: { $exists: true } } },
  { collection: "scores", name: "repo_test", key: { repoId: 1, t: 1 } },
  { collection: "scores", name: "series_stale", key: { repoId: 1, seriesId: 1, staleAfter: 1 } },
];
/** Uploads and what only an operator can recreate. A migration never deletes any of it. */
const SOURCE = ["repos", "runs", "tests", "quarantines"] as const;
/** Computed from the uploads, or a record of failed attempts. Can be made again. */
const DERIVED = ["scores", "series_state", "scoring_failures", "diagnoses", "diagnosis_usage"] as const;

const PAGE = 1_000;
/** For one index or one scan. The services allow 10 s at startup, which a large collection exceeds. */
const TIME_LIMIT_MS = 10 * 60_000;

type Managed = keyof typeof validators;
type Stored = Document & { key: Document; name: string };

export type Blocker =
  | { kind: "UNKNOWN_INDEX"; collection: Managed; index: string }
  | { kind: "INVALID_SOURCE_ROWS"; collection: Managed; rows: number }
  | Writing;
/** Something of this release writes, or left a change half done. Older releases cannot be seen here. */
type Writing = { kind: "LIVE_WORKERS" | "LIVE_UPLOADS" | "UNFINISHED_OPERATION"; rows: number };

export type Step =
  | { kind: "retire-indexes"; indexes: string[] }
  | { kind: "schema"; collections: string[]; validators: string[]; indexes: string[] }
  | { kind: "identities"; rows: number }
  | { kind: "revisions"; rows: number }
  | { kind: "rebuild"; rows: Partial<Record<typeof DERIVED[number], number>>; needsApproval: true };

export interface MigrationPlan {
  blockers: Blocker[];
  steps: Step[];               // in the order in which they run
  unmanaged: string[];         // indexes of somebody else, which stay
}

export class MigrationError extends Error {
  constructor(readonly code: "BLOCKED" | "APPROVAL_REQUIRED" | "INCOMPLETE", message: string) {
    super(message);
    this.name = "MigrationError";
  }
}

const same = (a: unknown, b: unknown) => BSON.EJSON.stringify(a) === BSON.EJSON.stringify(b);
/** Everything that MongoDB stores about an index, so that an option unknown here counts as a
 * difference. Field order in the key matters, option order does not. */
function definition({ name: _name, key, v = 2, ...options }: Document) {
  delete options.ns; // Written by old servers.
  delete options.collection; // Of `RETIRED`.
  return [key, v, Object.entries(options).filter(([, value]) => value !== false).sort(([a], [b]) => a < b ? -1 : 1)];
}
const isRetired = (collection: Managed, found: Document) =>
  RETIRED.some(old => old.collection === collection && old.name === found.name && same(definition(old), definition(found)));

/** Who could interfere with a migration. */
async function writing(db: Db): Promise<Writing[]> {
  const { repos } = collections(db);
  const found: Writing[] = [
    { kind: "LIVE_WORKERS", rows: (await liveWorkers(db)).length },
    // An older one was left by a process that crashed. A migration takes nothing away from it.
    { kind: "LIVE_UPLOADS", rows: await repos.countDocuments({ $expr: { $anyElementTrue: [{ $map: { input: { $ifNull: ["$activeUploads", []] },
      in: { $gt: ["$$this.startedAt", fromNow(-WORKER_STALE_MS)] } } }] } }, majority) },
    { kind: "UNFINISHED_OPERATION", rows: await repos.countDocuments({ scoringOperation: { $exists: true } }, majority) },
  ];
  return found.filter(({ rows }) => rows);
}
const invalid = (name: Managed): Filter<Document> => ({ $nor: [validators[name]] });
const unidentified = { seriesId: { $exists: false } };
const unrevised = { seriesId: { $exists: true }, scoringPendingAt: { $exists: true }, scoringRevision: { $exists: false } };

/** Find out what this database needs. Reads only. The answer depends on nothing but the database, so
 * a migration that was interrupted is continued by simply running it again. */
export async function inspectSchema(db: Db): Promise<MigrationPlan> {
  const existing = new Map((await db.listCollections({}, { nameOnly: false }).toArray()).map(info => [info.name, info]));
  const read = { ...majority, maxTimeMS: TIME_LIMIT_MS };
  const blockers: Blocker[] = [], unmanaged: string[] = [], retired: string[] = [];
  const schema = { collections: [] as string[], validators: [] as string[], indexes: [] as string[] };

  for (const name of Object.keys(validators) as Managed[]) {
    const info = existing.get(name);
    const present = info ? await db.collection(name).indexes() as Stored[] : [];
    if (!info) schema.collections.push(name);
    else {
      const options = "options" in info ? info.options as Document : {};
      if (!same(options.validator, validators[name]) || options.validationLevel !== "strict" || options.validationAction !== "error") schema.validators.push(name);
    }
    for (const index of indexes[name]) {
      if (!present.some(found => found.name === index.name && same(definition(found), definition(index)))) schema.indexes.push(`${name}.${index.name}`);
    }
    for (const found of present) {
      if (found.name === "_id_" || indexes[name].some(index => index.name === found.name && same(definition(found), definition(index)))) continue;
      const label = `${name}.${found.name}`;
      if (isRetired(name, found)) retired.push(label);
      // A known name or a needed key with another definition. Somebody has to decide about it.
      else if (indexes[name].some(index => index.name === found.name || same(index.key, found.key)) ||
        RETIRED.some(old => old.collection === name && old.name === found.name)) blockers.push({ kind: "UNKNOWN_INDEX", collection: name, index: found.name });
      else unmanaged.push(label);
    }
  }

  const count = (name: Managed, filter: Filter<Document>) => existing.has(name) ? db.collection(name).countDocuments(filter, read) : 0;
  for (const name of SOURCE) {
    const rows = await count(name, invalid(name));
    if (rows) blockers.push({ kind: "INVALID_SOURCE_ROWS", collection: name, rows });
  }
  blockers.push(...await writing(db));

  const steps: Step[] = [];
  if (retired.length) steps.push({ kind: "retire-indexes", indexes: retired.sort() });
  if (schema.collections.length || schema.validators.length || schema.indexes.length) steps.push({ kind: "schema", ...schema });
  const identities = await count("runs", unidentified), revisions = await count("runs", unrevised);
  if (identities) steps.push({ kind: "identities", rows: identities });
  if (revisions) steps.push({ kind: "revisions", rows: revisions });
  const outdated: Partial<Record<typeof DERIVED[number], number>> = {};
  for (const name of DERIVED) {
    const rows = await count(name, invalid(name));
    if (rows) outdated[name] = rows;
  }
  if (Object.keys(outdated).length) steps.push({ kind: "rebuild", rows: outdated, needsApproval: true });
  return { blockers, steps, unmanaged };
}

/** Drop exactly the planned indexes, by name, and only while each is still what the plan saw. */
async function retireIndexes(db: Db, planned: string[]) {
  const targets = RETIRED.filter(({ collection, name }) => planned.includes(`${collection}.${name}`));
  /** False if it is gone, or replaced by the present index of that name. */
  const present = async ({ collection, name }: typeof RETIRED[number]) => {
    const found = (await db.collection(collection).indexes()).find(index => index.name === name);
    if (!found || indexes[collection].some(index => index.name === name && same(definition(index), definition(found)))) return false;
    if (!isRetired(collection, found)) throw new MigrationError("BLOCKED", `The index ${collection}.${name} was replaced after the plan was made. It was kept. Look at a new plan.`);
    return true;
  };
  for (const target of targets) await present(target); // All of them before the first is dropped.
  for (const target of targets) {
    if (!await present(target)) continue;
    try {
      await db.command({ dropIndexes: target.collection, index: target.name, writeConcern: { w: "majority" } });
    } catch (error) {
      if (!(error instanceof MongoServerError && (error.code === 26 || error.code === 27))) throw error; // Already gone.
    }
  }
}

async function identify(db: Db) {
  const { runs } = collections(db);
  // Not through `repos`: an upload can outlive its registration.
  for (let run = await runs.findOne(unidentified, { ...majority, projection: { repoId: 1 } }); run;
    run = await runs.findOne(unidentified, { ...majority, projection: { repoId: 1 } })) {
    await backfillLegacyRuns(db, run.repoId);
  }
}

/** Rows of an older layout cannot be read or updated by this release. Ask for the uploads of their
 * repositories to be scored first, so that an interruption costs extra work and never a score. */
async function requestScores(db: Db) {
  const { runs } = collections(db), repositories = new Map<string, Id>();
  for (const name of ["scores", "series_state"] as const) {
    for (const id of await db.collection(name).distinct("repoId", invalid(name), majority) as unknown[]) {
      if (id instanceof ObjectId) repositories.set(id.toHexString(), id);
    }
  }
  for (const repoId of repositories.values()) {
    await runs.updateMany({ repoId, seriesId: { $exists: true } },
      [{ $set: { scoringPendingAt: { $ifNull: ["$scoringPendingAt", "$receivedAt"] }, scoringRevision: new ObjectId() } }], durable);
  }
}

async function deleteOutdated(db: Db) {
  for (const name of DERIVED) {
    const rows = db.collection(name), outdated = invalid(name);
    for (;;) {
      const page = await rows.find(outdated, { ...majority, projection: { _id: 1 }, limit: PAGE }).toArray();
      if (!page.length) break;
      // The condition is repeated: a row that has been replaced meanwhile is current and stays.
      await rows.deleteMany({ _id: { $in: page.map(row => row._id) }, ...outdated }, durable);
    }
  }
}

interface MigrateOptions {
  /** Allows the deletion of derived rows that this release cannot read. */
  approveRebuild?: boolean;
  onStep?: (step: string) => unknown;
}

/** Bring the database to the schema of this release. Every step checks the state it finds, so it
 * can be interrupted anywhere and repeated. Nothing is changed unless everything is understood. */
export async function migrate(db: Db, { approveRebuild = false, onStep }: MigrateOptions = {}): Promise<MigrationPlan> {
  const plan = await inspectSchema(db);
  if (plan.blockers.length) throw new MigrationError("BLOCKED", "Nothing was changed. Resolve every blocker that the plan lists first.");
  const interrupted = new MigrationError("INCOMPLETE", "Something changed the database meanwhile. Stop every other process and run the migration again.");
  const planned = (kind: Step["kind"]) => plan.steps.some(step => step.kind === kind);
  if (planned("rebuild")) {
    if (!approveRebuild) throw new MigrationError("APPROVAL_REQUIRED", "Nothing was changed. Outdated derived rows must be deleted and computed again, which needs --approve-rebuild.");
    await assertDestructiveAllowed(db);
  }
  const run = async (kind: Step["kind"], ...work: [string, () => Promise<unknown>][]) => {
    if (!planned(kind)) return;
    for (const [step, action] of work) {
      if ((await writing(db)).length) throw interrupted;
      await action();
      await onStep?.(step);
    }
  };
  await run("retire-indexes", ["retire-indexes", () => retireIndexes(db, plan.steps.flatMap(step => step.kind === "retire-indexes" ? step.indexes : []))]);
  await run("schema", ["schema", () => ensureSchema(db, TIME_LIMIT_MS)]);
  await run("identities", ["identities", () => identify(db)]);
  await run("revisions", ["revisions", () => collections(db).runs.updateMany(unrevised, { $set: { scoringRevision: new ObjectId() } }, durable)]);
  await run("rebuild", ["rebuild-request", () => requestScores(db)], ["rebuild", () => deleteOutdated(db)]);

  const rest = await inspectSchema(db);
  if (rest.steps.length || rest.blockers.length) throw interrupted;
  return plan;
}
