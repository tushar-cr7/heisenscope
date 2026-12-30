import type { Cause, Hypothesis, Observation, Step } from "./contract.js";

type Known = Exclude<Cause, "unknown">;
type Signal = Extract<Observation, { kind: "signal" }>["signal"];

/** Words that point to a cause. 3: names the mechanism. 2: often goes with it. */
const patterns: Record<Known, readonly (readonly [weight: 2 | 3, pattern: RegExp])[]> = {
  network: [
    [3, /\b(?:ECONNREFUSED|ECONNRESET|ECONNABORTED|ENOTFOUND|EAI_AGAIN|EPIPE|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|ERR_NETWORK|UND_ERR_[A-Z_]+)\b/i],
    [3, /\bsocket hang ?up\b|\bfetch failed\b|\bgetaddrinfo\b|\bbad gateway\b|\bservice unavailable\b|\bgateway time-?out\b/i],
    [3, /\bnetwork (?:error|failure|request failed|timeout)\b|\bconnection (?:refused|reset|closed|lost|timed out|aborted)\b/i],
    [2, /\b(?:network|dns|http|https|tls|socket|proxy)\b/i],
  ],
  async_timing: [
    [3, /\bexceeded timeout of [\d,]+ ?ms\b|\btest timed out in [\d,]+ ?ms\b|\btimed out (?:waiting|after|in)\b|\btimeout of [\d,]+ ?ms exceeded\b/i],
    [3, /\brac(?:e|y|es)\b|\bdeadlock\b|\bnot wrapped in act\b|\bafter (?:the )?(?:tests are done|jest environment has been torn down)\b/i],
    [3, /\bdid not (?:resolve|settle|finish|complete|exit) (?:in|within|before)\b|\bstill (?:pending|loading|running)\b|\bopen handles?\b/i],
    [2, /\b(?:time(?:d )?-?outs?|timing|timers?|setTimeout|setImmediate|nextTick|async|await|promises?|sleep|debounced?|delay(?:ed)?|concurren(?:t|cy)|elapsed)\b/i],
  ],
  randomness: [
    [3, /\bmath\.random\b|\brandom(?:ly|ness|ized|ised)?\b|\bseed(?:ed|s)?\b|\bfaker\b|\bnon-?deterministic(?:ally)?\b|\bprobabilit(?:y|ies)\b/i],
    [2, /\b(?:uuid|nonce|entropy|sampled?|shuffled?|jitter)\b/i],
  ],
  date_time: [
    [3, /\btime ?-?zones?\b|\bdaylight[- ]saving\b|\bDST\b|\bleap (?:year|day|second)\b|\bDate\.now\b|\bmidnight\b|\btoLocale(?:Date|Time)String\b|\bGMT[+-]\d/i],
    [2, /\b\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2})?\b|\b(?:UTC|today|tomorrow|yesterday|weekday|calendar)\b/i],
  ],
  shared_state: [
    [3, /\bEADDRINUSE\b|\bEEXIST\b|\bE11000\b|\bduplicate key\b|\bunique constraint\b/i],
    [3, /\balready (?:exists?|registered|defined|initiali[sz]ed|connected|in use|mounted|open|running|been declared)\b/i],
    [3, /\b(?:global|shared|leaked|leftover|stale) (?:state|mock|module|variable|cache|fixture)\b|\bnot (?:been )?(?:reset|cleaned up|cleared|restored)\b/i],
    [2, /\b(?:leak(?:s|ed|ing)?|singleton|clean-?up|teardown|number of calls)\b/i],
  ],
  test_order: [
    [3, /\btest order\b|\border[- ]dependen(?:t|cy|cies)\b|\bprevious tests?\b|\bearlier tests?\b|\bother tests?\b|\b(?:in isolation|run alone)\b/i],
  ],
  environment: [
    [3, /\b(?:EACCES|EPERM|ENOSPC|EMFILE|ENFILE|ENOMEM|EBUSY|SIGKILL|SIGSEGV|SIGABRT)\b|\bout of memory\b|\bheap limit\b|\bcommand not found\b|\bno space left\b/i],
    [2, /\b(?:windows|win32|linux|ubuntu|macos|mac ?os ?x|osx|darwin|aix|smartos|solaris|freebsd|alpine|docker|arm|arm64|armv\d|aarch64|ppc|s390x?|x64|raspberry|platform|openssl|glibc)\b/i],
    [2, /\b(?:chrome|chromium|firefox|safari|webkit|headless|gpu|ENOENT|permission denied|slow (?:machine|hardware|device|ci)s?)\b/i],
  ],
};

const signals: Record<Signal, readonly [cause: Known, weight: number]> = {
  slow_failures: ["async_timing", 2], one_environment: ["environment", 2], neighbours_fail: ["shared_state", 1], values_vary: ["randomness", 1],
};

const meaning: Record<Known, string> = {
  network: "a remote service or the connection to it", async_timing: "timing: a race, or something that was not waited for",
  randomness: "random input that the test does not control", date_time: "the current date, time or time zone",
  shared_state: "state that is shared with something else and not reset", test_order: "the order in which tests run",
  environment: "a difference between environments or a resource limit",
};
const steps: Record<Cause, Step[]> = {
  network: ["stub_network", "inspect_service"], async_timing: ["await_condition", "fake_timers", "slow_down"], randomness: ["fix_seed", "loosen_bounds"],
  date_time: ["fix_clock"], shared_state: ["reset_state", "run_alone", "unique_resources"], test_order: ["shuffle", "run_alone", "reset_state"],
  environment: ["compare_environments", "capture_more"], unknown: ["capture_more", "run_alone"],
};

const plain = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Cs}`<>{}]/gu, "").slice(0, 40);

/** The simple baseline, and the answer when no language model may be asked. Deterministic: looks for
 * known words and patterns, and abstains unless one cause clearly leads. */
export function classifyByRules(observations: readonly Observation[]): Hypothesis {
  const found = new Map<Known, { score: number; ids: Set<string>; words: Set<string> }>();
  const add = (cause: Known, score: number, id: string, word?: string) => {
    const entry = found.get(cause) ?? { score: 0, ids: new Set(), words: new Set() };
    entry.score += score;
    entry.ids.add(id);
    if (word) entry.words.add(word);
    found.set(cause, entry);
  };
  for (const cause of Object.keys(patterns) as Known[]) {
    for (const [weight, pattern] of patterns[cause]) {
      // A pattern counts once, however often its word is repeated.
      const matches = observations.flatMap(item => {
        const word = item.kind === "failure" ? pattern.exec(item.text)?.[0] : undefined;
        return word ? [{ id: item.id, word }] : [];
      });
      matches.forEach(({ id, word }, i) => add(cause, i ? 0 : weight, id, plain(word)));
    }
  }
  for (const item of observations) if (item.kind === "signal") add(signals[item.signal][0], signals[item.signal][1], item.id);

  const [first, second] = [...found].sort((a, b) => b[1].score - a[1].score);
  if (!first || first[1].score < 2 || first[1].score === second?.[1].score) {
    return { cause: "unknown", confidence: "low", evidence: [], steps: steps.unknown,
      explanation: first && first[1].score >= 2 ? "The failures contain signs of several causes and none clearly leads." : "The failures contain no known sign of a cause." };
  }
  const [cause, { score, ids, words }] = first;
  const said = words.size ? `The failure text contains ${[...words].slice(0, 3).map(word => `“${word}”`).join(", ")}` : "The pattern across runs";
  return { cause, confidence: score >= 5 ? "medium" : "low", evidence: [...ids].sort(), steps: steps[cause],
    explanation: `${said}${words.size ? ", which often points to" : " often points to"} ${meaning[cause]}.` };
}
