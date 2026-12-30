import { createHash, randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { createApp } from "../src/app.js";
import { parseEnv } from "../src/config.js";
import { DashboardService } from "../src/dashboard/service.js";
import type { DiagnosisProvider } from "../src/diagnosis/providers.js";
import { DiagnosisService } from "../src/diagnosis/service.js";
import { QuarantineService } from "../src/quarantine/service.js";
import { collections } from "../src/db/collections.js";
import { createIndexInitializer } from "../src/db/indexes.js";
import { Repos } from "../src/db/repos.js";
import { startHttpServer } from "../src/http-server.js";
import { IngestService } from "../src/ingest/service.js";
import { WorkerActivity } from "../src/scoring/activity.js";
import { ScoringProcessor } from "../src/scoring/processor.js";
import { MemoryQueue } from "./memory-queue.js";
import { makeTestClient, uniqueTestDatabase } from "./test-db.js";

/** An isolated API with synthetic data, for demonstrations and for the dashboard's end-to-end test.
 *
 * Reports go through POST /ingest over HTTP and are scored by the real processor. Only the queue is a
 * stand-in, kept in this process, and it delivers when told to. So this shows ingestion, scoring and
 * reading together. It says nothing about Redis, BullMQ or the worker process.
 *
 * Needs MONGODB_TEST_URI, one standalone server on this computer. Never reads .env. The database is
 * new for each start and is dropped at the end. */

const { values } = parseArgs({ options: { port: { type: "string", default: "3000" }, json: { type: "boolean", default: false }, empty: { type: "boolean", default: false },
  "no-model": { type: "boolean", default: false } } });
const uri = process.env.MONGODB_TEST_URI;
if (!uri) throw new Error("Set MONGODB_TEST_URI to a standalone MongoDB on this computer, for example mongodb://127.0.0.1:27017");
const client = makeTestClient(uri);
await client.connect();
const db = uniqueTestDatabase(client);
await createIndexInitializer(db)();

const queue = new MemoryQueue();
const processor = new ScoringProcessor({ db, activity: new WorkerActivity(db), dispatcher: queue, log: () => {} });
/** Stands in for a language model, so that the panel can be shown. It always says the same and sends nothing anywhere. */
const canned: DiagnosisProvider = { name: "demo", model: "canned answer, not a language model", complete: async () => JSON.stringify({
  cause: "async_timing", confidence: "low", evidence: ["F1"], explanation: "This sample text shows where an answer appears. No language model wrote it.", steps: ["await_condition", "fake_timers"],
}) };
const app = createApp({
  corsOrigins: parseEnv({}).CORS_ORIGINS, ingest: new IngestService(db, queue), dashboard: new DashboardService(db),
  quarantine: new QuarantineService(db), diagnosis: new DiagnosisService(db, { providers: values["no-model"] ? [] : [canned] }),
});
const log = console.log;
if (values.json) console.log = () => {}; // stdout carries one JSON object per line and nothing else
const { server, shutdown } = await startHttpServer(app, {
  host: "127.0.0.1", port: Number(values.port),
  closeResources: async () => { await db.dropDatabase(); await client.close(); },
});
const address = server.address();
const url = `http://127.0.0.1:${typeof address === "object" && address ? address.port : values.port}`;

// What the Action sends for an environment: a digest, not a readable name.
const environment = (name: string) => "env-v1/" + createHash("sha256").update(name).digest("hex").slice(0, 32);
const LINUX = environment("linux node24"), WINDOWS = environment("windows node24"), MACOS = environment("macos node24");
const HOUR = 3_600_000, DAY = 24 * HOUR;
const sha = (commit: string) => createHash("sha1").update(commit).digest("hex");
const escape = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

interface Test { file: string; suite: string; name: string; ms?: number; failure?: (run: number) => string }
interface Report {
  tests: Test[]; failed?: Test[]; skipped?: Test[];
  commit: string; run: number; key?: string; attempt?: number; ago: number;
  variant?: string; branch?: string; workflow?: string; path?: string; job?: string;
}
interface Repository { repositoryId: string; owner: string; name: string; uploadToken: string; readToken: string; manageToken: string }

async function register(repositoryId: string, name: string): Promise<Repository> {
  const repository = { repositoryId, owner: "octo-demo", name, visibility: "public" as const };
  const repos = new Repos(collections(db).repos);
  const { token: uploadToken } = await repos.create(repository);
  const reader = await repos.addToken(repository, "readTokens");
  const manager = await repos.addToken(repository, "manageTokens", "Demo Operator");
  return { repositoryId, owner: repository.owner, name, uploadToken, readToken: reader!.token, manageToken: manager!.token };
}

async function upload(repo: Repository, r: Report) {
  const { failed = [], skipped = [] } = r;
  const cases = r.tests.map(test => `<testcase file="${escape(test.file)}" classname="${escape(test.file)}" name="${escape(`${test.suite} > ${test.name}`)}" time="${((test.ms ?? 40) + r.run % 7) / 1000}">${
    failed.includes(test) ? `<failure>${escape(test.failure?.(r.run) ?? "AssertionError: synthetic failure")}</failure>` : skipped.includes(test) ? "<skipped/>" : ""}</testcase>`);
  const response = await fetch(`${url}/ingest`, {
    method: "POST", headers: { authorization: `Bearer ${repo.uploadToken}`, "content-type": "application/json" },
    body: JSON.stringify({
      schemaVersion: 1,
      metadata: {
        repository: `${repo.owner}/${repo.name}`, repositoryId: repo.repositoryId, runId: String(r.run), runAttempt: r.attempt ?? 1,
        uploadKey: r.key ?? randomUUID(), event: "push", branch: r.branch ?? "main", variant: r.variant ?? LINUX, sha: sha(r.commit),
        workflow: r.workflow ?? "CI", workflowPath: r.path ?? ".github/workflows/ci.yml", job: r.job ?? "unit",
        executedAt: new Date(Date.now() - r.ago).toISOString(), durationMs: 60_000, testOutcome: failed.length ? "failure" : "success",
      },
      report: { format: "junit", framework: "vitest", xml: `<testsuites><testsuite>${cases.join("")}</testsuite></testsuites>` },
    }),
  });
  if (response.status !== 201) throw new Error(`Upload failed with ${response.status}: ${await response.text()}`);
}

const define = (file: string, suite: string, names: string[], ms?: number): Test[] => names.map(name => ({ file, suite, name, ...(ms && { ms }) }));
const cart = define("src/cart/total.test.ts", "Cart total", ["adds line items", "applies a percentage discount", "rounds to whole cents", "ignores removed items"]);
const session = define("src/auth/session.test.ts", "Session", ["renews before expiry", "rejects a revoked session", "keeps the return URL"], 90);
const retry = define("src/checkout/payment-retry.test.ts", "Payment retry", ["backs off between attempts", "stops after three attempts"], 420);
const socket = define("src/live/socket.test.ts", "Live updates", ["reconnects after a dropped connection", "delivers messages in order"], 260);
const tax = define("src/checkout/tax.test.ts", "Tax", ["uses the shipping address", "falls back to the store region"]);
const search = define("src/search/index.test.ts", "Search index", ["ranks exact matches first", "handles an empty query", "highlights matches"], 130);
const wallet = define("src/checkout/wallet.test.ts", "Wallet", ["shows saved cards", "hides expired cards"]);
const nightly = define("e2e/checkout.spec.ts", "Checkout flow", ["completes a guest order", "keeps the cart after sign-in"], 4200);
const visual = define("e2e/theme.spec.ts", "Theme", ["matches the dark palette"], 1800);
retry[0]!.failure = run => `Error: Test timed out in 5000ms.\nIf this is a long-running test, pass a timeout value as the last argument.\n    at Timeout._onTimeout (src/checkout/payment-retry.test.ts:${run % 90}:7)`;
socket[0]!.failure = run => `Error: connect ECONNREFUSED 127.0.0.1:${40_000 + run}`;
const unit = [...cart, ...session, ...retry, ...socket, ...tax, ...search];

async function seed(web: Repository, payments: Repository) {
  const reports: [Repository, Report][] = [];
  // Fourteen commits, three executions each, on two environments. Newest last.
  for (let commit = 1; commit <= 14; commit++) for (let execution = 0; execution < 3; execution++) for (const variant of [LINUX, WINDOWS]) {
    const failed: Test[] = [];
    if (execution === 0 && commit % 3 === 0) failed.push(retry[0]!);                               // both environments
    if (variant === WINDOWS && execution < 2 && commit % 2 === 0) failed.push(socket[0]!);        // one environment
    if (variant === LINUX && execution === 1 && commit === 11) failed.push(search[2]!);           // a single contradiction
    if (commit >= 13) failed.push(tax[0]!);                                                       // reproducibly broken
    reports.push([web, {
      tests: commit >= 13 ? [...unit, ...wallet] : unit, failed, skipped: [session[2]!], variant, commit: `web-${commit}`,
      run: 9000 + commit * 10 + execution, ago: (15 - commit) * 5 * HOUR - execution * 20 * 60_000,
    }]);
  }
  // Last ran three weeks ago: history.
  for (let i = 0; i < 12; i++) reports.push([web, {
    tests: nightly, failed: i % 4 === 0 ? [nightly[1]!] : [], commit: `nightly-${i >> 1}`, run: 5000 + i, ago: 22 * DAY - i * HOUR,
    workflow: "Nightly", path: ".github/workflows/nightly.yml", job: "e2e",
  }]);
  // The first attempt of an older run finished after a newer run: which environment is current cannot be told.
  reports.push([web, { tests: visual, commit: "visual", run: 7002, ago: 9 * HOUR, variant: LINUX, workflow: "Visual", path: ".github/workflows/visual.yml", job: "snapshots" }]);
  reports.push([web, { tests: visual, commit: "visual", run: 7001, ago: 8 * HOUR, variant: MACOS, workflow: "Visual", path: ".github/workflows/visual.yml", job: "snapshots" }]);
  for (let i = 0; i < 4; i++) reports.push([web, { tests: [...cart, ...tax], branch: "feature/cart-v2", commit: "cart-v2", run: 9600 + i, ago: 3 * HOUR - i * 10 * 60_000 }]);

  const ledger = define("test/ledger.test.ts", "Ledger", ["balances every transfer", "rejects a negative amount", "locks the account row"]);
  for (let i = 0; i < 40; i++) reports.push([payments, { tests: ledger, failed: i % 8 === 1 ? [ledger[2]!] : [], commit: `ledger-${i >> 2}`, run: 300 + i, ago: (50 - i) * HOUR }]);

  // The API processes four uploads at a time and turns others away.
  for (let i = 0; i < reports.length; i += 4) await Promise.all(reports.slice(i, i + 4).map(([repo, report]) => upload(repo, report)));
}

async function score() {
  const results = await queue.drain(job => processor.process(job));
  const failed = results.filter(result => result instanceof Error).length;
  if (failed) throw new Error(`${failed} scoring jobs failed`);
  return { jobs: results.length };
}

const web = await register("410001", "storefront"), payments = await register("410002", "payments");
let run = 9900;
const commands: Record<string, { help: string; run: () => Promise<object> }> = {
  report: {
    help: "ingest a newer report from a new environment, and leave it waiting",
    run: async () => { await upload(web, { tests: unit, skipped: [session[2]!], variant: MACOS, commit: "web-15", run: ++run, ago: 60_000 }); return {}; },
  },
  passing: {
    help: "ingest the next workflow run on the usual two environments, and leave it waiting",
    run: async () => {
      run++;
      for (const variant of [LINUX, WINDOWS]) await upload(web, { tests: [...unit, ...wallet], skipped: [session[2]!], variant, commit: `web-${run}`, run, ago: 30_000 });
      return {};
    },
  },
  score: { help: "deliver the waiting jobs to the scoring processor", run: score },
};

if (!values.empty) {
  try {
    if (!values["no-model"]) await new Repos(collections(db).repos).setDisclosure(web.repositoryId, { providers: [canned.name], operator: "Demo Operator" });
    await seed(web, payments);
    await score();
  } catch (error) {
    await shutdown();
    throw error;
  }
}

const readers = [web, payments].map(({ repositoryId, owner, name, readToken, manageToken }) => ({ repositoryId, repository: `${owner}/${name}`, readToken, manageToken }));
if (values.json) log(JSON.stringify({ event: "ready", url, repositories: readers }));
else {
  log(`\nSynthetic data at ${url}. These tokens end with this process:\n`);
  for (const { repository, readToken, manageToken } of readers) log(`  ${repository}  read ${readToken}  manage ${manageToken}`);
  log(`\nCommands:\n${Object.entries(commands).map(([name, { help }]) => `  ${name.padEnd(8)} ${help}`).join("\n")}\n  quit     stop, and delete the data\n`);
}

const input = createInterface({ input: process.stdin });
process.once("SIGINT", () => input.close());
for await (const line of input) {
  const name = line.trim();
  if (name === "quit") break;
  if (!name) continue;
  try {
    const command = commands[name];
    if (!command) throw new Error("Unknown command");
    const result = await command.run();
    log(values.json ? JSON.stringify({ event: name, ok: true, ...result }) : `${name}: done`);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed";
    log(values.json ? JSON.stringify({ event: name, ok: false, message }) : `${name}: ${message}`);
  }
}
input.close();
server.closeAllConnections();
await shutdown();
