/** Records the answers the dashboard's demo shows: npm run demo:record -w @heisenscope/api
 *
 * Starts dashboard-server.ts, which sends invented reports through ingestion and the scoring
 * processor, lets an operator quarantine through the API, then saves what the read API answers.
 * So the data is synthetic, and every score, label and count in it was computed by the real code.
 * No language model takes part. Needs MONGODB_TEST_URI, like the server. */
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import process from "node:process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { branchesResponseSchema, testResponseSchema, testsResponseSchema, type StandingDetail } from "@heisenscope/shared/dashboard";

const output = fileURLToPath(new URL("../../web/src/demo/recording.json", import.meta.url));
const server = spawn(process.execPath, ["--import", "tsx", "test/dashboard-server.ts", "--port", "0", "--json", "--no-model"],
  { cwd: fileURLToPath(new URL("..", import.meta.url)), stdio: ["pipe", "pipe", "inherit"] });
const lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
const first = await lines.next();
if (first.done) throw new Error("The demo server did not start");
const ready = JSON.parse(first.value) as { url: string; repositories: { repositoryId: string; repository: string; readToken: string; manageToken: string }[] };

try {
  const { repositoryId, repository, readToken, manageToken } = ready.repositories[0]!;
  const base = `/v1/repositories/${repositoryId}`;
  const answers: Record<string, unknown> = {};

  async function call(address: string, token: string, body?: object): Promise<unknown> {
    const response = await fetch(ready.url + address, {
      headers: { authorization: `Bearer ${token}`, ...(body && { "content-type": "application/json" }) },
      ...(body && { method: "POST", body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error(`${address} answered ${response.status}: ${await response.text()}`);
    return response.json();
  }
  const record = async (address: string) => answers[address] = await call(address, readToken);
  const testOf = async (testId: string, query: Record<string, string>) =>
    testResponseSchema.parse(await call(`${base}/tests/${testId}?${new URLSearchParams(query)}`, readToken));

  /** Decide as the demo's operator would, so that the pages have a history to show. */
  async function decide(name: string, action: "quarantine" | "release", reason: string) {
    const item = testsResponseSchema.parse(await call(`${base}/tests?branch=main&limit=100`, readToken)).items.find(entry => entry.identity?.name === name);
    if (!item?.scopeId) throw new Error("No such test: " + name);
    const query = { branch: "main", scope: item.scopeId };
    const { standing } = await testOf(item.testId, query);
    const state = await call(`${base}/tests/${item.testId}/quarantine?${new URLSearchParams(query)}`, readToken) as { revision: number };
    await call(`${base}/tests/${item.testId}/quarantine`, manageToken,
      { ...query, action, reason, revision: state.revision, ...(action === "quarantine" && { evidenceRevision: standing!.evidenceRevision }) });
  }
  const socket = "reconnects after a dropped connection", retry = "backs off between attempts";
  await decide(socket, "quarantine", "Fails only on Windows while the socket fix is in review.");
  await decide(socket, "release", "The reconnect fix was merged. Watching it without quarantine.");
  await decide(retry, "quarantine", "Times out under load and blocks unrelated pull requests. Tracked in the payments backlog.");

  await record("/v1/repositories");
  const { branches } = branchesResponseSchema.parse(await record(`${base}/branches`));
  for (const { name: branch } of branches) {
    const query = new URLSearchParams({ branch });
    await record(`${base}/quarantines?${query}`);
    // The demo filters this one page itself, so it has to hold every standing.
    const list = testsResponseSchema.parse(await record(`${base}/tests?${query}`));
    if (list.next) throw new Error("More standings than one page");
    for (const testId of new Set(list.items.map(item => item.testId))) {
      await record(`${base}/tests/${testId}?${query}`);
      for (const { scopeId, testId: of } of list.items) {
        if (of !== testId || !scopeId) continue;
        const scoped = new URLSearchParams({ branch, scope: scopeId });
        const { standing } = testResponseSchema.parse(await record(`${base}/tests/${testId}?${scoped}`));
        await record(`${base}/tests/${testId}/quarantine?${scoped}`);
        await record(`${base}/tests/${testId}/diagnosis?${scoped}`);
        for (const environment of (standing as StandingDetail).environments) {
          await record(`${base}/tests/${testId}/history?${new URLSearchParams({ branch, scope: scopeId, environment: environment.id })}`);
        }
      }
    }
  }
  const [owner, name] = repository.split("/");
  const entries = Object.entries(answers).map(([address, answer]) => `${JSON.stringify(address)}:${JSON.stringify(answer)}`);
  const text = `{"recordedAt":${JSON.stringify(new Date().toISOString())},"repository":${JSON.stringify({ repositoryId, owner, name })},"answers":{\n${entries.join(",\n")}\n}}\n`;
  if (/hs[crm]_[A-Za-z0-9_-]{20,}/.test(text) || text.includes(ready.url)) throw new Error("The recording holds a token or an address");
  writeFileSync(output, text);
  console.log(`Recorded ${entries.length} answers, ${Math.round(text.length / 1024)} KiB`);
} finally {
  server.stdin.end("quit\n");
}
