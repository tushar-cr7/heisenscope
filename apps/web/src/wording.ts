import type { Cause, Hypothesis } from "@heisenscope/shared/diagnosis";
import type { ManageErrorCode, QuarantineEffect } from "@heisenscope/shared/quarantine";
import type { Environment, EnvironmentDetail, Standing } from "@heisenscope/shared/dashboard";

type Reason = Environment["reason"];
type Classification = Environment["classification"];

export const labels: Record<Classification, string> = { broken: "Broken", flaky: "Flaky", stable: "Stable", unknown: "Unknown" };
export const statuses: Record<Standing["status"], string> = {
  current: "Current", pending: "Pending", incomplete: "Incomplete", historical: "Historical", unavailable: "Unavailable",
};

/** One line on why the evidence gives this answer. */
export const reasons: Record<Reason, string> = {
  REPRODUCED_FAILURE: "Every execution of the newest failing commits failed. That points to a broken test or a real bug, not to flakiness.",
  SAME_COMMIT_CONTRADICTION: "It passed and failed on the same commit, in the same environment, more than once.",
  CONSISTENTLY_PASSING: "Enough recent passes to make a failure rate above 10% unlikely.",
  CURRENTLY_FAILING: "The newest commit is failing, but not often enough yet to tell a broken test from a flaky one. Re-run that commit.",
  SUSPECTED_FLAKY: "A failure contradicts a pass on the same commit. The evidence is too thin to call the test flaky.",
  UNRESOLVED_FAILURES: "An earlier commit failed once and was never re-run, so that failure is unexplained.",
  INSUFFICIENT_EVIDENCE: "Too few eligible executions to decide. This does not mean stable.",
  STALE_EVIDENCE: "The newest evidence is more than 14 days old, or part of it has expired.",
  HISTORY_TRUNCATED: "The history was too large to read completely.",
  RUN_ORDER_CONFLICT: "An older workflow run executed after a newer one, so it is unclear which environment is current. The next run settles this.",
};
export const reasonNames: Record<Reason, string> = {
  REPRODUCED_FAILURE: "Reproduced failure", SAME_COMMIT_CONTRADICTION: "Same-commit contradiction", CONSISTENTLY_PASSING: "Consistently passing",
  CURRENTLY_FAILING: "Currently failing", SUSPECTED_FLAKY: "Suspected flaky", UNRESOLVED_FAILURES: "Unresolved failures",
  INSUFFICIENT_EVIDENCE: "Too little evidence", STALE_EVIDENCE: "Evidence too old", HISTORY_TRUNCATED: "History cut short", RUN_ORDER_CONFLICT: "Run order unclear",
};

export const exclusions: Record<string, string> = {
  SKIPPED: "skipped", MISSING_TEST_OUTCOME: "no test-step outcome", CANCELLED: "job cancelled", INFRASTRUCTURE_ERROR: "infrastructure error",
  CONTRADICTORY_OUTCOME: "report contradicts the test step", FILE_SUITE_ERROR: "suite error in the same file",
  UNKNOWN_ENVIRONMENT: "unknown environment", SOURCE_CONFLICT: "conflicting file hashes", SOURCE_UNVERIFIED: "source not verified",
};
export const reruns: Record<EnvironmentDetail["baseline"]["rerun"], string> = {
  flagged: "Would flag it: failed, then passed on a re-run of the same code",
  unverified: "Failed, then passed on the same commit. The test file was not verified as unchanged",
  not_flagged: "Would not flag it", no_reruns: "No commit was run twice, so it cannot say",
};

/** What a quarantine does at the moment. It only ever lets a failure pass while the test is currently flaky. */
export const effects: Record<QuarantineEffect, readonly [short: string, long: string]> = {
  suppressing: ["In effect", "A failure of this test does not fail a job that uses the quarantine gate. The failure is still recorded and scored."],
  pending: ["Paused", "A newer report is waiting to be scored. Until then, failures count as usual."],
  broken: ["Not in effect", "The test now fails reproducibly, so its failures count as usual. Look for a real defect."],
  stable: ["Not in effect", "The test now passes consistently, so there is nothing to suppress. Consider releasing it."],
  unknown: ["Not in effect", "The current evidence no longer shows a flaky test, so failures count as usual."],
  incomplete: ["Not in effect", "The evidence cannot settle what this test is, so failures count as usual."],
  historical: ["Not in effect", "The evidence is too old to act on, so failures count as usual."],
  unavailable: ["Not in effect", "Nothing valid is stored for this test, so failures count as usual."],
};
export const manageFailures: Record<ManageErrorCode | "INCOMPATIBLE" | "NO_ANSWER", string> = {
  INVALID_REQUEST: "The server did not accept this request.",
  UNAUTHORIZED: "The management token is no longer accepted. Controls are locked again.",
  NOT_FOUND: "This does not exist, or the management token does not cover it.",
  NOT_ELIGIBLE: "Nothing was changed. The test is not currently flaky, or a newer report is waiting to be scored.",
  EVIDENCE_CHANGED: "Nothing was changed. The evidence is newer than what you saw. Look at it again, then decide.",
  QUARANTINE_CHANGED: "Nothing was changed. Somebody decided about this test in the meantime. The history below is up to date.",
  QUARANTINE_LIMIT: "Nothing was changed. The repository has too many quarantined tests, or this one has too many decisions.",
  PAYLOAD_TOO_LARGE: "The request is too large.", UNSUPPORTED_MEDIA_TYPE: "The server did not accept this request.",
  RATE_LIMITED: "Too many requests. Wait a few minutes.",
  INTERNAL_ERROR: "The server failed. Check the history below before you repeat this.",
  UNAVAILABLE: "Nothing was changed. The server is temporarily unavailable.",
  INCOMPATIBLE: "The server sent an answer this dashboard cannot use. Reload the page and check the history.",
  NO_ANSWER: "No answer arrived, so this may or may not have been recorded. Check the history below before you repeat it.",
};
export const causes: Record<Cause, string> = {
  async_timing: "Timing or a race", randomness: "Uncontrolled randomness", shared_state: "Shared state that is not reset", test_order: "Dependence on test order",
  date_time: "Date, time or time zone", environment: "Difference between environments", network: "Network or a remote service", unknown: "No cause found",
};
export const confidences: Record<Hypothesis["confidence"], string> = { low: "Weak indication", medium: "Some indication", high: "Strong indication" };

export const plural = (count: number, one: string, many = one + "s") => `${number(count)} ${count === 1 ? one : many}`;
export const number = (value: number) => value.toLocaleString("en");
/** Never rounds to certainty in either direction. */
export function score(value: number) {
  return value > 0.9995 ? ">0.999" : value < 0.0005 ? "<0.001" : value.toFixed(3);
}
export function percent(value: number) {
  return value > 0 && value < 0.001 ? "<0.1%" : value < 1 && value > 0.999 ? ">99.9%" : `${(value * 100).toFixed(1)}%`;
}

const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const full = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
export const timeOfDay = (iso: string) => clock.format(new Date(iso));
export const dateTime = (iso: string) => full.format(new Date(iso));
/** Measured against the server's time of reading, so a wrong clock on this device does not matter. */
export function ago(iso: string, asOf: string) {
  const minutes = Math.round((Date.parse(asOf) - Date.parse(iso)) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h ago`;
  return `${Math.round(minutes / 1440)} days ago`;
}

/** The Action sends a digest of the environment, not a readable name. */
export function environmentName(variant: string) {
  if (!variant) return "Not reported";
  const digest = /^env-v\d+\/([a-f0-9]{8})[a-f0-9]*$/.exec(variant)?.[1];
  return digest ? `env ${digest}` : variant;
}
export function scopeName(scope: NonNullable<Standing["scope"]>) {
  return `${scope.workflow} / ${scope.job}`;
}
/** Tells apart workflows and jobs that have the same name. */
export function scopeSource({ workflowPath, workflowCallId }: NonNullable<Standing["scope"]>) {
  return [workflowPath, workflowCallId].filter(Boolean).join(" · ");
}
/** All eligible executions. Every eligible one either passed or failed. */
export const executions = ({ eligible, passes }: Environment["evidence"]) => ({ passed: passes, failed: eligible - passes });
