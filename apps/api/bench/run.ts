/** Local resource measurements: npm run bench -w @heisenscope/api -- <scenario> [--heap 256]
 *
 * Runs the built API over HTTP and the built scoring code in processes of their own, against a
 * disposable MongoDB on this computer (MONGODB_TEST_URI). The queue is a stand-in in the worker
 * process, so nothing here measures Redis or BullMQ. Results describe this computer only. */
import { fork, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Binary, ObjectId, type Db } from "mongodb";
import { collections, type RunDocument } from "../src/db/collections.js";
import { createIndexInitializer } from "../src/db/indexes.js";
import { Repos } from "../src/db/repos.js";
import { seriesKey } from "../src/scoring/context.js";
import { scoringStatus } from "../src/scoring/status.js";
import { makeTestClient, uniqueTestDatabase } from "../test/test-db.js";

const { values, positionals } = parseArgs({ options: { heap: { type: "string", default: "256" } }, allowPositionals: true });
const uri = process.env.MONGODB_TEST_URI;
if (!uri) throw new Error("Set MONGODB_TEST_URI to a disposable MongoDB on this computer.");
const client = await makeTestClient(uri).connect();
const db: Db = uniqueTestDatabase(client), c = collections(db);
await createIndexInitializer(db)();
const children: Measured[] = [];
const round = (n: number) => Math.round(n * 10) / 10;
const print = (name: string, value: object) => { console.log(JSON.stringify({ scenario: positionals[0], heapMb: Number(values.heap), name, ...value })); };

function spread(times: number[]) {
  const sorted = [...times].sort((a, b) => a - b), at = (q: number) => round(sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]!);
  // Fewer than 20 values make no distribution.
  return times.length < 20 ? { n: times.length, minMs: round(sorted[0]!), maxMs: round(sorted.at(-1)!) }
    : { n: times.length, p50Ms: at(0.5), p95Ms: at(0.95), ...(times.length >= 100 && { p99Ms: at(0.99) }), maxMs: round(sorted.at(-1)!) };
}

class Measured {
  readonly child: ChildProcess;
  constructor(file: string, env: Record<string, string> = {}) {
    this.child = fork(fileURLToPath(new URL(file, import.meta.url)), {
      execArgv: ["--import", new URL("probe.mjs", import.meta.url).href, ...(values.heap === "0" ? [] : [`--max-old-space-size=${values.heap}`])],
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_ENV: "production", MONGODB_URI: `${uri!.replace(/\/$/, "")}/${db.databaseName}`, ...env },
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    children.push(this);
  }
  ask<T>(key: string, message?: string) {
    return new Promise<T>((resolve, reject) => {
      const answer = (reply: Record<string, unknown>) => {
        if (!(key in reply) && !("failed" in reply)) return;
        this.child.off("message", answer).off("exit", ended);
        if (key in reply) resolve(reply[key] as T);
        else reject(new Error(String(reply.failed)));
      };
      const ended = (code: number | null) => { reject(new Error("The measured process ended with code " + code)); };
      this.child.on("message", answer).once("exit", ended);
      if (message) this.child.send(message);
    });
  }
  async mark() {
    return Object.fromEntries(Object.entries(await this.ask<Record<string, number>>("mark", "mark")).map(([key, n]) => [key, key === "cpuCores" ? Math.round(n * 1000) / 1000 : round(n)]));
  }
  drain() { return this.ask<{ times: number[]; passes: number[] }>("drained", "drain"); }
}

/** Database work since the last call. */
let before: { ops: number; at: number } | undefined;
async function database() {
  const { opcounters, connections } = await client.db("admin").command({ serverStatus: 1 });
  const { insert, query, update, delete: remove, getmore, command } = opcounters;
  const ops = [insert, query, update, remove, getmore, command].reduce((sum: number, n) => sum + Number(n), 0), at = performance.now();
  const result = before && { operations: ops - before.ops, operationsPerSecond: round((ops - before.ops) / (at - before.at) * 1000), connections: connections.current as number };
  before = { ops, at };
  return result!;
}

const port = await new Promise<number>(resolve => {
  const server = createServer().listen(0, "127.0.0.1", () => { const { port } = server.address() as { port: number }; server.close(() => { resolve(port); }); });
});
const url = `http://127.0.0.1:${port}`;
async function api(file = "../dist/server.js") {
  const child = new Measured(file, { HOST: "127.0.0.1", PORT: String(port) });
  for (let i = 0; i < 200; i++) {
    if (await fetch(url + "/ready").then(answer => answer.ok, () => false)) return child;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error("The API did not become ready");
}
async function worker() {
  const child = new Measured("worker.mjs");
  await child.ask("up");
  return child;
}

let repositories = 0;
async function repository() {
  const id = String(1_000 + ++repositories), identity = { repositoryId: id, owner: "octo", name: "app" + id, visibility: "public" as const };
  const repos = new Repos(c.repos), created = await repos.create(identity, 350_000_000), read = await repos.addToken(identity, "readTokens");
  return { _id: created.repoId, id, uploadToken: created.token, readToken: read!.token };
}
type Repository = Awaited<ReturnType<typeof repository>>;

const name = (i: number) => `<testcase file="src/features/area${i % 40}/module${i % 400}.test.ts" classname="Component ${i % 90} behaviour" name="handles the case number ${i} as described" time="0.0${i % 90 + 10}">`;
const report = (tests: number, seed: number) => "<testsuite>" + Array.from({ length: tests }, (_, i) =>
  name(i) + ((i * 7 + seed) % 50 === 0 ? `<failure message="expected true">AssertionError: expected true to be false ${"at Object.test (src/app.ts:10:5) ".repeat(6)}</failure>` : "") + "</testcase>").join("") + "</testsuite>";
let run = 0;
async function upload(repo: Repository, tests: number, job = "unit") {
  const i = ++run;
  const body = JSON.stringify({ schemaVersion: 1, metadata: {
    repository: "octo/app" + repo.id, repositoryId: repo.id, runId: String(i), runAttempt: 1, uploadKey: "upload", event: "push", branch: "main", variant: "linux",
    workflow: "CI", job, sha: createHash("sha1").update(String(i)).digest("hex"), executedAt: new Date(Date.now() - 1_000).toISOString(), durationMs: 10, testOutcome: "failure" },
    report: { format: "junit", framework: "jest", xml: report(tests, i) } });
  const started = performance.now();
  const answer = await fetch(url + "/ingest", { method: "POST", body, headers: { "content-type": "application/json", authorization: "Bearer " + repo.uploadToken } });
  const text = await answer.text();
  return { ms: performance.now() - started, status: answer.status, bytes: body.length, text };
}
async function read(repo: Repository, path: string) {
  const started = performance.now();
  const answer = await fetch(`${url}/v1/repositories/${repo.id}${path}`, { headers: { authorization: "Bearer " + repo.readToken } });
  const body = await answer.text();
  return { ms: performance.now() - started, status: answer.status, bytes: body.length, body };
}
/** Run `total` tasks, `width` at a time. */
async function parallel<T>(total: number, width: number, task: (i: number) => Promise<T>) {
  const results: T[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: width }, async () => { while (next < total) results.push(await task(next++)); }));
  return results;
}
function statuses(answers: { status: number }[]) {
  const counts: Record<number, number> = {};
  for (const { status } of answers) counts[status] = (counts[status] ?? 0) + 1;
  return counts;
}

/** Copy one stored upload into a history, with other commits, times and outcomes. */
async function history(repo: Repository, reports: number, { keep = () => true, pending = false, jobs = 1 }: { keep?: (test: number, report: number) => boolean; pending?: boolean; jobs?: number } = {}) {
  const template = (await c.runs.findOne({ repoId: repo._id, job: "unit" }, { sort: { _id: -1 } }))!;
  const unasked = { ...template };
  delete unasked.scoringPendingAt;
  delete unasked.scoringRevision;
  for (let from = 0; from < reports; from += 50) {
    await c.runs.insertMany(Array.from({ length: Math.min(50, reports - from) }, (_, k): RunDocument => {
      const r = from + k, at = new Date(Date.now() - (reports - r) * 300_000 - 60_000);
      const results = template.results.filter((_, t) => keep(t, r)).map(({ t, d }, i) => ({ t, d, o: (i * 13 + r) % 97 === 0 ? 1 as const : 0 as const }));
      const failed = results.filter(result => result.o === 1).length;
      const row: RunDocument = { ...unasked, _id: new ObjectId(), runId: String(1_000_000 + ++run), job: jobs > 1 ? "job" + r % jobs : "unit", sha: createHash("sha1").update("h" + r).digest("hex"),
        executedAt: at, receivedAt: at, payloadHash: new Binary(createHash("sha256").update(String(run)).digest()), testOutcome: failed ? "failure" : "success", suiteErrors: [],
        results, totals: { tests: results.length, passed: results.length - failed, failed, skipped: 0 }, ...(pending && { scoringPendingAt: at, scoringRevision: new ObjectId() }) };
      return { ...row, seriesId: seriesKey(row) };
    }));
  }
}

const scenarios: Record<string, () => Promise<void>> = {
  /** What each arrangement holds in memory before any work. */
  async idle() {
    const settle = async (...running: Measured[]) => { // Leaves the start itself out of the CPU time.
      await new Promise(resolve => setTimeout(resolve, 3_000));
      for (const child of running) await child.mark();
      await new Promise(resolve => setTimeout(resolve, 10_000));
    };
    const [one, two] = [await api(), await worker()];
    await settle(one, two);
    print("api alone", await one.mark());
    print("worker alone", await two.mark());
    for (const child of children.splice(0)) child.child.kill();
    await new Promise(resolve => setTimeout(resolve, 500));
    const both = await api("combined.mjs");
    await settle(both);
    print("api and worker in one process", await both.mark());
  },

  /** Uploads through HTTP: authentication, parsing, name registry, storage. */
  async ingest() {
    const target = await api();
    for (const [tests, total, width] of [[500, 60, 1], [500, 60, 4], [2_000, 40, 1], [2_000, 40, 4], [10_000, 20, 1], [10_000, 20, 4]] as const) {
      const repo = await repository();
      const first = await upload(repo, tests); // Adds every name. Reported apart from the usual upload.
      await target.mark();
      await database();
      const started = performance.now(), answers = await parallel(total, width, () => upload(repo, tests)), elapsed = performance.now() - started;
      print(`${tests} tests, ${width} at once`, { firstMs: round(first.ms), requestKb: round(answers[0]!.bytes / 1024), ...spread(answers.map(answer => answer.ms)), statuses: statuses(answers),
        perSecond: round(total / elapsed * 1000), api: await target.mark(), mongo: await database() });
    }
  },

  /** One new upload on top of a full history, which is the usual job. */
  async score() {
    await api();
    const scorer = await worker();
    for (const [label, tests, reports, keep] of [
      ["dense", 500, 400, undefined], ["dense", 2_000, 400, undefined], ["dense", 10_000, 100, undefined],
      ["sparse, each test in 1 of 50 reports", 10_000, 1_500, (t: number, r: number) => t % 50 === r % 50],
    ] as const) {
      const repo = await repository();
      const { status, text } = await upload(repo, tests);
      if (status !== 201) throw new Error(text);
      await history(repo, reports, keep && { keep });
      await scorer.mark();
      await database();
      const times: number[] = [];
      const repeats = tests === 10_000 ? 6 : 20;
      for (let i = 0; i < repeats; i++) {
        const newest = (await c.runs.findOne({ repoId: repo._id }, { sort: { executedAt: -1 }, projection: { _id: 1 } }))!;
        await c.runs.updateOne({ _id: newest._id }, { $set: { scoringPendingAt: new Date(), scoringRevision: new ObjectId() } });
        times.push(...(await scorer.drain()).times);
      }
      const mongo = await database();
      print(`${label}: ${tests} tests, ${reports} reports`, { ...spread(times), worker: await scorer.mark(), operationsPerJob: Math.round(mongo.operations / repeats), connections: mongo.connections });
      await Promise.all([c.runs.deleteMany({ repoId: repo._id }), c.tests.deleteMany({ repoId: repo._id })]);
    }
  },

  /** Dashboard pages on a scored repository, one reader and eight. */
  async reads() {
    const target = await api(), scorer = await worker();
    for (const [label, tests, reports, keep] of [["dense", 2_000, 300, undefined], ["sparse", 10_000, 900, (t: number, r: number) => t % 50 === r % 50]] as const) {
      const repos = [await repository(), await repository(), await repository()];
      for (const repo of repos) { await upload(repo, tests); await history(repo, reports, keep && { keep }); }
      await scorer.drain();
      const tested = await Promise.all(repos.map(async repo => (JSON.parse((await read(repo, "/tests?branch=main")).body) as { items: { testId: string }[] }).items[0]!.testId));
      for (const width of [1, 8]) {
        for (const [page, path] of [["branches", () => "/branches"], ["test list", () => "/tests?branch=main"], ["one test", (i: number) => `/tests/${tested[i]!}?branch=main`]] as const) {
          await target.mark();
          await database();
          const answers = await parallel(120, width, i => read(repos[i % repos.length]!, path(i % repos.length))), mongo = await database();
          print(`${label}: ${page}, ${width} at once`, { ...spread(answers.map(answer => answer.ms)), statuses: statuses(answers), responseKb: round(answers[0]!.bytes / 1024),
            api: await target.mark(), operationsPerRead: round(mongo.operations / answers.length), connections: mongo.connections });
        }
      }
    }
  },

  /** Uploads, dashboard reads and scoring at the same time for 40 seconds. */
  async mixed() {
    const target = await api(), scorer = await worker(), repos = await Promise.all(Array.from({ length: 6 }, repository));
    for (const repo of repos.slice(0, 2)) { await upload(repo, 2_000); await history(repo, 300); }
    await scorer.drain();
    for (const child of children) await child.mark();
    await database();
    const until = performance.now() + 40_000, open = () => performance.now() < until;
    const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    const uploads: Awaited<ReturnType<typeof upload>>[] = [], reads: Awaited<ReturnType<typeof read>>[] = [], jobs: number[] = [];
    await Promise.all([
      ...repos.slice(0, 2).map(async repo => { while (open()) { uploads.push(await upload(repo, 2_000)); await pause(700); } }),
      (async () => { while (open()) { uploads.push(await upload(repos[2]!, 10_000)); await pause(4_000); } })(),
      ...repos.slice(0, 2).flatMap(repo => [0, 1].map(async () => { while (open()) { reads.push(await read(repo, "/tests?branch=main")); await pause(400); } })),
      (async () => { while (open()) { jobs.push(...(await scorer.drain()).times); await pause(250); } })(),
    ]);
    const mongo = await database();
    print("api", { uploads: { ...spread(uploads.map(answer => answer.ms)), statuses: statuses(uploads) }, reads: { ...spread(reads.map(answer => answer.ms)), statuses: statuses(reads) }, api: await target.mark() });
    print("worker", { jobs: spread(jobs), worker: await scorer.mark(), mongo });
  },

  /** A long outage: 3,000 unscored uploads of 300 tests in 150 series. */
  async backlog() {
    await api();
    const repo = await repository();
    await upload(repo, 300);
    await history(repo, 3_000, { pending: true, jobs: 150 });
    const status = [];
    for (let i = 0; i < 20; i++) { const started = performance.now(); await scoringStatus(db); status.push(performance.now() - started); }
    print("status command", spread(status));
    const scorer = await worker();
    await scorer.mark();
    await database();
    const started = performance.now(), { times, passes } = await scorer.drain(), elapsed = performance.now() - started, mongo = await database();
    print("drained", { uploads: 3_001, elapsedS: round(elapsed / 1000), uploadsPerSecond: round(3_001 / elapsed * 1000), jobs: spread(times), passes: spread(passes), worker: await scorer.mark(), mongo,
      operationsPerUpload: round(mongo.operations / 3_001), scores: await c.scores.estimatedDocumentCount() });
  },
};

try {
  const scenario = scenarios[positionals[0] ?? ""];
  if (!scenario) throw new Error("Choose one of: " + Object.keys(scenarios).join(", "));
  await scenario();
} finally {
  for (const { child } of children) child.kill();
  await db.dropDatabase();
  await client.close();
}
