import type { Db, MongoClient } from "mongodb";
import { collections, type AuthenticatedRepo } from "../src/db/collections.js";
import { createIndexInitializer } from "../src/db/indexes.js";
import { Repos } from "../src/db/repos.js";
import { IngestService } from "../src/ingest/service.js";
import type { ScoringDispatcher } from "../src/scoring/jobs.js";
import type { SeriesContext } from "../src/scoring/service.js";
import { uniqueTestDatabase } from "./test-db.js";

interface Upload {
  names?: string[];
  failed?: boolean;
  /** What the failure says. */
  message?: string;
  repo?: AuthenticatedRepo;
  meta?: Record<string, unknown>;
}

const context = { branch: "main", variant: "linux", workflow: "CI", job: "unit" };

/** The request of one upload. The same arguments give the same request. */
export function uploadBody(meta: Record<string, unknown>, { names = ["a"], failed = false, message = "oops", id = "123" }: { names?: string[] | undefined; failed?: boolean | undefined; message?: string | undefined; id?: string } = {}) {
  return {
    schemaVersion: 1,
    metadata: {
      repository: "octo/app" + id, repositoryId: id,
      runId: "1", runAttempt: 1, uploadKey: "upload", event: "push", ...context, sha: "a".repeat(40),
      executedAt: "2026-12-19T13:51:51.000Z", durationMs: 10,
      testOutcome: failed ? "failure" : "success", ...meta,
    },
    report: { format: "junit", framework: "jest", xml: "<testsuite>" + names.map(name =>
      `<testcase file="src/${name}.js" classname="A" name="works">${failed ? `<failure>${message.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</failure>` : ""}</testcase>`).join("") + "</testsuite>" },
  };
}

/** One isolated database with a registered repository and an ingestion service. */
export async function scoringFixture(client: MongoClient, dispatcher?: ScoringDispatcher) {
  const db: Db = uniqueTestDatabase(client);
  await createIndexInitializer(db)();
  const c = collections(db);
  const service = new IngestService(db, dispatcher);
  let next = 0;

  async function register(id: string): Promise<AuthenticatedRepo> {
    const { repoId } = await new Repos(c.repos).create({ repositoryId: id, owner: "octo", name: "app" + id, visibility: "public" });
    return { _id: repoId, githubRepoId: id, retentionDays: 90 };
  }
  const repo = await register("123");
  const series: SeriesContext = { repoId: repo._id, ...context };

  /** Store one report, executed about a minute ago, in upload order. */
  function upload({ names, failed, message, repo: auth = repo, meta = {} }: Upload = {}) {
    const i = ++next;
    return service.ingest(auth, uploadBody({ runId: String(i), executedAt: new Date(Date.now() - 60_000 + i).toISOString(), ...meta }, { names, failed, message, id: auth.githubRepoId }));
  }

  const pending = (repoId = repo._id) => c.runs.countDocuments({ repoId, scoringPendingAt: { $exists: true } });
  return { db, c, service, repo, series, register, upload, pending, drop: () => db.dropDatabase() };
}

export type Fixture = Awaited<ReturnType<typeof scoringFixture>>;

export function requireInCi(name: string): string | undefined {
  const value = process.env[name];
  if (!value && process.env.CI && process.env.CI !== "false") throw new Error("CI requires " + name);
  if (!value) console.warn("Integration tests skipped because " + name + " is unset.");
  return value;
}
