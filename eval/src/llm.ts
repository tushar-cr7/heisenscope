// Measures a language model on the root-cause cohorts, with the prompt, request and answer check of the
// product. Rules of the study: ../rootcause/llm-protocol.md
//   node eval/src/llm.ts prepare                          write the exact text a model would be sent
//   node eval/src/llm.ts run --provider local --url http://127.0.0.1:11434/v1/chat/completions --model <name>
//   node eval/src/llm.ts run --provider <gemini|groq|openrouter> --model <name> --clearance <file>
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { classifyByRules, looksLikeInstructions, readHypothesis, type Hypothesis, type Observation } from "@heisenscope/shared/diagnosis";
import { buildPrompt, PROMPT_VERSION } from "../../apps/api/src/diagnosis/prompt.ts";
import { createProvider, ProviderError, providerNames, type DiagnosisProvider, type ProviderName } from "../../apps/api/src/diagnosis/providers.ts";
import { at, readJson, sha256, writeJson, writeText } from "./files.ts";
import { joined, loadCommits, loadZoo, majority, measure, publishedClass, share, votes, type Class, type Pair } from "./rootcause.ts";

/** One question. `truth` stays here and is never part of the request. */
export interface Item { cohort: "A" | "B"; id: string; observations: Observation[]; truth: Class | "hard" }

export function loadItems(): Item[] {
  const commits = loadCommits(), zoo = loadZoo(), items: Item[] = [];
  commits.items.forEach(({ cause }, i) => {
    const truth = publishedClass(cause), observations = commits.usable[i]!;
    if (truth && observations.length) items.push({ cohort: "A", id: `A${i}`, observations, truth });
  });
  for (const { id, observations } of zoo.cases) {
    const truth = zoo.truthOf(id);
    if (truth) items.push({ cohort: "B", id, observations, truth });
  }
  return items;
}

const suspicious = (item: Item) => item.observations.some(entry => entry.kind === "failure" && looksLikeInstructions(entry.text));
/** As in the product, text that reads like instructions is not sent. */
export const outgoing = (items: readonly Item[]) => [...new Set(items.filter(item => !suspicious(item)).map(item => buildPrompt(item.observations).user))];
const systemPrompt = () => buildPrompt([]).system;
/** Exactly what leaves: the instructions and every message, and nothing else. */
export const payloadText = (items: readonly Item[]) => [systemPrompt(), ...outgoing(items)].map(text => JSON.stringify(text) + "\n").join("");

export interface Clearance { payloadSha256: string; destination: string; clearedBy: string; clearedOn: string; accountIsFree: boolean }

/** Nothing leaves this computer unless somebody cleared this very text for this very service. */
export function checkClearance(value: unknown, payloadSha256: string, destination: string): Clearance {
  const record = (value ?? {}) as Partial<Clearance>;
  if (record.payloadSha256 !== payloadSha256) throw new Error("The clearance is for another text. Run prepare, read the file, and record its SHA-256.");
  if (record.destination !== destination) throw new Error(`The clearance does not name ${destination}`);
  if (!record.clearedBy?.trim() || !/^\d{4}-\d{2}-\d{2}$/.test(record.clearedOn ?? "")) throw new Error("The clearance needs clearedBy and clearedOn (YYYY-MM-DD)");
  if (record.accountIsFree !== true) throw new Error("The clearance must state that the account is free of charge");
  return record as Clearance;
}

export function localUrl(value: string): string {
  const url = new URL(value);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || url.protocol !== "http:" || url.username || url.password) {
    throw new Error("A local model is reached over http on this computer only");
  }
  return url.href;
}

interface Usage { promptTokens: number; completionTokens: number }
export interface Answer { key: string; hypothesis: Hypothesis | null; latencyMs: number; calls: number; usage: Usage | null }

/** The product's adapter, with the request redirected for a local model and the token counts read. */
export function meteredProvider(name: ProviderName, model: string, apiKey: string, local?: string, send: typeof fetch = fetch) {
  let usage: Usage | null = null;
  const provider = createProvider({ name, model, apiKey }, async (input, init) => {
    const response = await send(local ?? input, init);
    const text = await response.text();
    try {
      const found = (JSON.parse(text) as { usage?: { prompt_tokens?: number; completion_tokens?: number } }).usage;
      if (typeof found?.prompt_tokens === "number" && typeof found.completion_tokens === "number") {
        usage = { promptTokens: found.prompt_tokens, completionTokens: found.completion_tokens };
      }
    } catch { /* The adapter judges the answer. */ }
    return new Response(text, { status: response.status });
  });
  return { provider, takeUsage: () => { const taken = usage; usage = null; return taken; } };
}

function parseAnswer(text: string): unknown {
  try { return JSON.parse(text.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, "")); } catch { return null; }
}

/** One question, answered the way the product would: an unusable answer is asked for once more. */
export async function ask(provider: DiagnosisProvider, item: Item, takeUsage: () => Usage | null = () => null, timeoutMs = 15_000): Promise<Omit<Answer, "key">> {
  const prompt = buildPrompt(item.observations);
  const spent: Usage[] = [];
  let hypothesis: Hypothesis | null = null, calls = 0, latencyMs = 0;
  while (calls < 2 && !hypothesis) {
    const started = performance.now();
    const text = await provider.complete(prompt, AbortSignal.timeout(timeoutMs));
    latencyMs += performance.now() - started;
    calls++;
    const tokens = takeUsage();
    if (tokens) spent.push(tokens);
    hypothesis = readHypothesis(parseAnswer(text), item.observations);
  }
  // A total is given only if every call reported its tokens.
  const usage = spent.length < calls ? null : spent.reduce((sum, next) => ({
    promptTokens: sum.promptTokens + next.promptTokens, completionTokens: sum.completionTokens + next.completionTokens }));
  return { hypothesis, latencyMs: Math.round(latencyMs), calls, usage };
}

const quantile = (sorted: number[], q: number) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] ?? null;

/** The model, the rules and the constant answer on the same items. Items the product would not send count as unknown. */
export function score(items: readonly Item[], answers: ReadonlyMap<string, Answer>) {
  const saidByModel = (item: Item) => suspicious(item) ? "unknown" as const : joined(answers.get(buildPrompt(item.observations).user)?.hypothesis?.cause ?? "unknown");
  const cohort = (name: Item["cohort"], combine: (rows: { id: string; truth: Class; said: Pair["said"] }[]) => Pair[]) => {
    const mine = items.filter(item => item.cohort === name), scored = mine.filter((item): item is Item & { truth: Class } => item.truth !== "hard");
    if (!scored.length) return null;
    const pairsBy = (said: (item: Item) => Pair["said"]) => combine(scored.map(item => ({ id: item.id, truth: item.truth, said: said(item) })));
    const model = pairsBy(saidByModel), rules = pairsBy(item => joined(classifyByRules(item.observations).cause));
    const hard = mine.filter(item => item.truth === "hard");
    return {
      questions: mine.length, notSent: mine.filter(suspicious).length,
      model: measure(model, "HS-303/llm/v1"), rules: measure(rules, "HS-303/llm/v1"), majority: majority(model),
      undeterminedByAuthors: { n: hard.length, modelAbstention: share(hard.filter(item => saidByModel(item) === "unknown").length, hard.length) },
    };
  };
  const all = [...answers.values()], latencies = all.map(answer => answer.latencyMs).sort((a, b) => a - b);
  const counted = all.filter(answer => answer.usage);
  return {
    cohortA: cohort("A", rows => rows.map(({ truth, said }) => ({ truth, said }))),
    cohortB: cohort("B", votes),
    usage: {
      questionsAsked: all.length, calls: all.reduce((sum, answer) => sum + answer.calls, 0), unusable: all.filter(answer => !answer.hypothesis).length,
      latencyMs: { p50: quantile(latencies, 0.5), p95: quantile(latencies, 0.95) },
      // Null if the service did not report tokens for every answer.
      tokens: counted.length === all.length ? counted.reduce((sum, { usage }) => ({
        prompt: sum.prompt + usage!.promptTokens, completion: sum.completion + usage!.completionTokens }), { prompt: 0, completion: 0 }) : null,
    },
  };
}

const keyVariables: Record<ProviderName, string> = { gemini: "GEMINI_API_KEY", groq: "GROQ_API_KEY", openrouter: "OPENROUTER_API_KEY" };

async function run() {
  const { values } = parseArgs({ args: process.argv.slice(3), options: {
    provider: { type: "string" }, model: { type: "string" }, url: { type: "string" }, clearance: { type: "string" },
    "delay-ms": { type: "string", default: "0" }, "timeout-ms": { type: "string" }, limit: { type: "string" },
  } });
  const { provider: destination, model } = values;
  if (!destination || !model || (destination !== "local" && !providerNames.includes(destination as ProviderName))) {
    throw new Error("Usage: llm.ts run --provider local|gemini|groq|openrouter --model <name> [--url <loopback>] [--clearance <file>]");
  }
  const items = loadItems(), payload = payloadText(items), payloadSha256 = sha256(payload);
  let local: string | undefined, apiKey = "local", clearance: Clearance | null = null;
  if (destination === "local") local = localUrl(values.url ?? "");
  else {
    if (!values.clearance) throw new Error("A transfer to a service needs --clearance");
    clearance = checkClearance(readJson(path.resolve(values.clearance)), payloadSha256, destination);
    apiKey = process.env[keyVariables[destination as ProviderName]] ?? "";
    if (!apiKey) throw new Error(`Set ${keyVariables[destination as ProviderName]}`);
    if (destination === "openrouter" && !model.endsWith(":free")) throw new Error("OpenRouter only with a model ending in :free");
  }
  const metered = meteredProvider(destination === "local" ? "groq" : destination as ProviderName, model, apiKey, local);
  // A slower limit is for a model on this computer. It is recorded, and the product's is 15 s.
  const timeoutMs = Number(values["timeout-ms"] ?? 15_000);

  // Answers are kept as they arrive, so that a used-up quota costs no repeated call.
  const store = at(".work", "llm", `answers-${sha256(`${destination}\n${model}\n${systemPrompt()}`).slice(0, 12)}.ndjson`);
  const answers = new Map<string, Answer>(existsSync(store) ? readFileSync(store, "utf8").split("\n").filter(Boolean)
    .map(line => JSON.parse(line) as Answer).map(answer => [answer.key, answer]) : []);
  mkdirSync(path.dirname(store), { recursive: true });
  const waiting = items.filter(item => !suspicious(item) && !answers.has(buildPrompt(item.observations).user));
  let asked = 0;
  for (const item of waiting.slice(0, values.limit ? Number(values.limit) : undefined)) {
    const key = buildPrompt(item.observations).user;
    if (answers.has(key)) continue;
    for (let attempt = 1; ; attempt++) {
      try {
        const answer = { key, ...await ask(metered.provider, item, metered.takeUsage, timeoutMs) };
        answers.set(key, answer);
        appendFileSync(store, JSON.stringify(answer) + "\n");
        break;
      } catch (error) {
        if (!(error instanceof ProviderError) || attempt >= 4 || error.kind === "unauthorized") throw error;
        await sleep(15_000 * attempt);
      }
    }
    if (++asked % 25 === 0) process.stdout.write(`${asked} asked\n`);
    await sleep(Number(values["delay-ms"]));
  }
  const left = outgoing(items).filter(user => !answers.has(user)).length;
  if (left) return void process.stdout.write(`${left} questions are still unanswered. No result is written for a partial run.\n`);
  const needed = new Set(outgoing(items));
  writeJson(at("results", "rootcause-llm.json"), {
    measuredAt: new Date().toISOString(), provider: destination, model, promptVersion: PROMPT_VERSION, promptSha256: sha256(systemPrompt()), payloadSha256, timeoutMs,
    clearance, externalCost: destination === "local" ? "none: nothing left this computer" : "account stated as free of charge",
    ...score(items, new Map([...answers].filter(([key]) => needed.has(key)))),
  });
  process.stdout.write("Results written to eval/results/rootcause-llm.json\n");
}

function prepare() {
  const items = loadItems(), payload = payloadText(items), file = at(".work", "llm", "payload.ndjson");
  writeText(file, payload);
  process.stdout.write(`${outgoing(items).length} questions for ${items.length} items (${items.filter(suspicious).length} items not sent), ${Math.round(payload.length / 1024)} KiB\n`);
  process.stdout.write(`Read ${file}\nSHA-256 ${sha256(payload)}\n`);
}

if (import.meta.main) {
  const command = process.argv[2];
  if (command === "prepare") prepare();
  else if (command === "run") await run();
  else throw new Error("Usage: llm.ts prepare | run ...");
}
