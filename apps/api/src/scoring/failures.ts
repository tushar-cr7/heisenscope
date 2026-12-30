import type { ScoringFailure } from "../db/collections.js";
import type { ClassifiedFailure, FailureCategory } from "./errors.js";

type Counter = "failures" | "crashes" | "deferrals";

interface Policy {
  counter: Counter;
  baseMs: number;
  capMs: number;
  /** Count at which the series is dead-lettered. Absent means it never is. */
  allowance?: number;
}

const minute = 60_000;
/** No plan waits longer, so a stored deadline further ahead must come from a wrong clock. */
export const MAX_RETRY_DELAY_MS = 60 * minute;
const policies: Record<FailureCategory, Policy> = {
  contention: { counter: "deferrals", baseMs: 1_000, capMs: minute },
  not_ready: { counter: "deferrals", baseMs: 30_000, capMs: MAX_RETRY_DELAY_MS },
  database: { counter: "failures", baseMs: 5_000, capMs: 15 * minute, allowance: 10 },
  unexpected: { counter: "failures", baseMs: 5_000, capMs: 15 * minute, allowance: 5 },
  validation: { counter: "failures", baseMs: 0, capMs: 0, allowance: 1 },
  corrupt: { counter: "failures", baseMs: 0, capMs: 0, allowance: 1 },
  // Each one takes the only worker down with it, so back off sooner than for a failed query.
  crash: { counter: "crashes", baseMs: 30_000, capMs: 15 * minute, allowance: 5 },
};

export type RetryCounts = Pick<ScoringFailure, Counter>;

/** What to store after a failure. The delay is relative: only the database turns it into a time. */
export function planRetry(previous: RetryCounts, { category, code }: ClassifiedFailure, random = Math.random) {
  const { counter, baseMs, capMs, allowance } = policies[category];
  const { failures, crashes, deferrals } = previous;
  const counts = { failures, crashes, deferrals };
  const count = ++counts[counter];
  const delay = baseMs * 2 ** Math.min(count - 1, 20) * (0.8 + 0.4 * random());
  return {
    fields: { category, code, ...counts, status: allowance !== undefined && count >= allowance ? "dead" as const : "retrying" as const },
    delayMs: Math.round(Math.min(delay, capMs)),
  };
}
