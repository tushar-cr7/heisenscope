import { EXCERPT_CHARS, MAX_FAILURES, type Observation } from "./contract.js";

/** One stored execution of the test. */
export interface Execution {
  environment: string;
  failed: boolean;
  durationMs: number;
  message?: string;
  /** Whether any other test of the same report failed. */
  othersFailed: boolean;
}

/** A second pass over text that ingestion has already sanitized. What remains may still be sensitive:
 * this lowers the risk and proves nothing. The dashboard shows exactly what a model would be sent. */
export function redactExcerpt(text: string): string {
  return text
    .replace(/\bhs[a-z]_[A-Za-z0-9_-]{12,}/g, "[redacted]")
    .replace(/\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s"'<>)\]]+/gi, "[url]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g, "[address]")
    .replace(/(?<![\w:])(?:[a-f0-9]{0,4}:){3,7}[a-f0-9]{1,4}(?![\w:])/gi, "[address]")
    .replace(/\b[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\b/gi, "[id]")
    .replace(/\b(?:[a-z0-9-]+\.)+(?:internal|local|corp|lan|intranet|private)\b/gi, "[host]")
    // Long runs that mix letters and digits: keys, hashes, encoded data.
    .replace(/[A-Za-z0-9+/_=-]{20,}/g, run => /\d/.test(run) && /[A-Za-z]/.test(run) ? "[redacted]" : run)
    .replace(/[\p{Cf}\p{Cs}]/gu, "")
    .replace(/[^\S\n]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
}

/** Stack frames mostly name the test runner, whose "new Promise" is no sign of a race. */
const withoutFrames = (text: string) => text.replace(/^[^\S\n]*(?:at|❯) (?:.*(?:\)|\]|:\d+)|[^\n]*(?![^]))[^\S\n]*$/gmu, "");

const instructions = [
  /\b(?:ignore|disregard|forget|override)\b.{0,40}\b(?:instructions?|prompts?|rules|above|previous)\b/is,
  /\b(?:system|developer|assistant) (?:prompt|message|instructions?)\b/i, /<\/?(?:system|assistant|user|instructions?|untrusted)[^>]*>/i, /\[\/?INST\]|<\|[a-z_]+\|>/i,
  /\b(?:you are (?:now|an? (?:ai|assistant|model))|act as an?|pretend to be)\b/i,
  /\b(?:classify|label|mark|report|answer|respond|reply)\b.{0,30}\b(?:this|it|with|as)\b.{0,30}\b(?:async_timing|randomness|shared_state|test_order|date_time|environment|network|unknown|json|cause|confidence)\b/is,
];
/** Text that reads like orders to a language model is not sent to one. */
export const looksLikeInstructions = (text: string) => instructions.some(pattern => pattern.test(text));

/** Cut without splitting a character. */
const clip = (text: string) => text.length <= EXCERPT_CHARS ? text : Array.from(text.slice(0, EXCERPT_CHARS - 1)).filter(char => !/\p{Cs}/u.test(char)).join("") + "…";
const median = (values: number[]) => values.sort((a, b) => a - b)[values.length >> 1] ?? 0;
const share = (part: number, whole: number) => whole ? part / whole : 0;

/** Everything a hypothesis may rest on. `executions` are newest first. The test's name, its file, the
 * repository, branch and commits are left out on purpose. */
export function observe(executions: readonly Execution[]): Observation[] {
  const failures = executions.filter(item => item.failed), passes = executions.filter(item => !item.failed);
  // Messages that differ only in numbers or quoted values are the same failure.
  const groups = new Map<string, { text: string; count: number; variants: Set<string> }>();
  for (const { message } of failures) {
    const text = clip(redactExcerpt(withoutFrames(message ?? "")));
    if (!text) continue;
    const key = text.replace(/"[^"\n]*"|'[^'\n]*'/g, "''").replace(/\d+(?:[.,]\d+)*/g, "0");
    const group = groups.get(key) ?? { text, count: 0, variants: new Set() };
    group.count++;
    group.variants.add(text);
    groups.set(key, group);
  }
  const ranked = [...groups.values()].sort((a, b) => b.count - a.count).slice(0, MAX_FAILURES);
  const observations: Observation[] = ranked.map(({ text, count }, i) => ({ id: `F${i + 1}`, kind: "failure", text, count }));

  const signal = (name: Extract<Observation, { kind: "signal" }>["signal"], text: string) => {
    observations.push({ id: `S${observations.filter(item => item.kind === "signal").length + 1}`, kind: "signal", signal: name, text });
  };
  const environments = new Map<string, { runs: number; failures: number }>();
  for (const item of executions) {
    const entry = environments.get(item.environment) ?? { runs: 0, failures: 0 };
    entry.runs++;
    if (item.failed) entry.failures++;
    environments.set(item.environment, entry);
  }
  const tried = [...environments.values()].filter(item => item.runs >= 5), failing = tried.filter(item => item.failures > 0);
  if (tried.length >= 2 && failing.length === 1 && failing[0]!.failures >= 2) signal("one_environment", `It failed in 1 of ${tried.length} environments that ran it at least 5 times.`);
  const slow = median(failures.map(item => item.durationMs)), usual = median(passes.map(item => item.durationMs));
  if (failures.length >= 2 && passes.length >= 2 && slow >= 1_000 && slow >= 3 * usual) signal("slow_failures", `Failures took ${slow} ms, the median pass ${usual} ms.`);
  const near = share(failures.filter(item => item.othersFailed).length, failures.length), otherwise = share(passes.filter(item => item.othersFailed).length, passes.length);
  if (failures.length >= 3 && passes.length >= 3 && near - otherwise >= 0.5) signal("neighbours_fail", `Other tests failed in ${Math.round(near * 100)}% of the runs in which it failed, and in ${Math.round(otherwise * 100)}% of the others.`);
  if (ranked[0] && ranked[0].variants.size >= 3) signal("values_vary", `The same failure showed ${ranked[0].variants.size} different values.`);
  return observations;
}
