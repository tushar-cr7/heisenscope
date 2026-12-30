import { z } from "zod";
import { branchSchema, githubIdSchema } from "../ingest/contract.js";

/** Why a flaky test might be flaky. A hypothesis for a person to check. It never reaches the score,
 * the label or a quarantine. */
export const causeSchema = z.enum([
  "async_timing", "randomness", "shared_state", "test_order", "date_time", "environment", "network", "unknown",
]);
export type Cause = z.infer<typeof causeSchema>;

/** Every investigation step that can be suggested. A model picks from this list and cannot write its
 * own, so text planted in a failure message cannot turn into an instruction for the reader. */
export const STEPS = {
  await_condition: "Wait for the condition the test needs instead of a fixed time, and await every promise.",
  fake_timers: "Run the test with fake timers and see whether the failure disappears.",
  slow_down: "Repeat the test on a loaded machine or with a CPU limit to provoke the race.",
  fix_seed: "Fix the random seed, print it on failure and repeat with the failing one.",
  loosen_bounds: "Check whether the assertion holds for every value the generator can produce.",
  run_alone: "Run the test alone, then together with the rest of its file, and compare.",
  shuffle: "Run the file in a random order several times and note which order fails.",
  reset_state: "Reset modules, mocks, globals, files and database rows before each test.",
  unique_resources: "Give each test its own port, directory and record names.",
  fix_clock: "Fix the clock and the time zone, then try midnight, month ends and daylight-saving changes.",
  compare_environments: "Compare versions, limits and file systems of the environment that fails with one that passes.",
  stub_network: "Replace the remote service with a local stub. If the failure stops, the service or the network causes it.",
  inspect_service: "Check the service's logs and status for the time of the failure.",
  capture_more: "Log the inputs and the state right before the failing assertion, then collect more failures.",
} as const;
export const stepSchema = z.enum(Object.keys(STEPS) as [keyof typeof STEPS, ...(keyof typeof STEPS)[]]);
export type Step = z.infer<typeof stepSchema>;

export const MAX_FAILURES = 5;
export const EXCERPT_CHARS = 400;
export const signalSchema = z.enum(["one_environment", "slow_failures", "neighbours_fail", "values_vary"]);
/** What a hypothesis may rest on: an excerpt of a failure message, or a pattern across the runs. */
export const observationSchema = z.discriminatedUnion("kind", [
  z.strictObject({ id: z.string().regex(/^F[1-5]$/), kind: z.literal("failure"), text: z.string().min(1).max(EXCERPT_CHARS), count: z.number().int().positive() }),
  z.strictObject({ id: z.string().regex(/^S[1-4]$/), kind: z.literal("signal"), signal: signalSchema, text: z.string().min(1).max(200) }),
]);
export type Observation = z.infer<typeof observationSchema>;

/** Nothing that a reader could click, run or mistake for markup. */
const proseSchema = z.string().trim().min(1).max(600)
  .refine(text => !/[\p{Cc}\p{Cf}\p{Cs}`<>{}]|:\/\/|\bwww\.|\$\(|\]\(/u.test(text), "Expected plain prose");

const hypothesisFields = {
  cause: causeSchema,
  /** The author's own estimate. It is not a measured probability. */
  confidence: z.enum(["low", "medium", "high"]),
  /** The observations it rests on, by ID. */
  evidence: z.array(z.string().regex(/^[FS][1-5]$/)).max(MAX_FAILURES + signalSchema.options.length),
  explanation: proseSchema,
  steps: z.array(stepSchema).max(4),
};
export const hypothesisSchema = z.strictObject(hypothesisFields)
  .refine(value => value.cause === "unknown" || value.evidence.length > 0, "A cause needs evidence")
  .refine(value => new Set(value.evidence).size === value.evidence.length && new Set(value.steps).size === value.steps.length, "Repeated entries");
export type Hypothesis = z.infer<typeof hypothesisSchema>;

/** Accept a model's answer only if it is well formed and cites nothing that it was not given. */
export function readHypothesis(value: unknown, observations: readonly Observation[]): Hypothesis | null {
  const result = hypothesisSchema.safeParse(value);
  const known = new Set(observations.map(item => item.id));
  return result.success && result.data.evidence.every(id => known.has(id)) ? result.data : null;
}

const scope = z.string().regex(/^[a-f0-9]{16}$/);
export const inputRevisionSchema = z.string().regex(/^[a-f0-9]{32}$/);
export const diagnosisQuerySchema = z.strictObject({ branch: branchSchema, scope });
export const analysisRequestSchema = z.strictObject({ branch: branchSchema, scope, inputRevision: inputRevisionSchema });

export const diagnosisResponseSchema = z.object({
  repositoryId: githubIdSchema, branch: z.string(), testId: z.string().regex(/^[a-f0-9]{32}$/), scopeId: scope, asOf: z.iso.datetime(),
  /** - ready: there is something to reason about.
   * - insufficient: the test looks flaky, but no failure left a message.
   * - not_applicable: the current label is not flaky or suspected flaky.
   * - withheld: the evidence is being updated, too old or missing. */
  state: z.enum(["ready", "insufficient", "not_applicable", "withheld"]),
  /** Names exactly the observations below. Null unless ready. */
  inputRevision: inputRevisionSchema.nullable(),
  observations: z.array(observationSchema),
  /** Fixed keyword rules. No AI is involved. */
  rules: hypothesisSchema.nullable(),
  /** The stored answer of a language model to exactly these observations. */
  model: z.object({
    provider: z.string(), model: z.string(), analysedAt: z.iso.datetime(),
    /** False if the model twice gave an unusable answer, which is recorded as unknown. */
    valid: z.boolean(), hypothesis: hypothesisSchema,
  }).nullable(),
  /** Whether a language model could be asked now. Nothing is ever sent without `available` and an operator's request. */
  external: z.enum(["unconfigured", "not_cleared", "content_withheld", "available"]),
  /** The services a request could send the observations to, in order. Empty unless available. */
  providers: z.array(z.string()),
  /** What came of the request, in the answer to one. */
  outcome: z.enum(["analysed", "cached", "limit_reached", "outage", "not_sent"]).nullable(),
}).refine(value => (value.state === "ready") === (value.inputRevision !== null) && (value.state === "ready" || (!value.rules && !value.model)), "Only a ready answer may carry a hypothesis");
export type DiagnosisResponse = z.infer<typeof diagnosisResponseSchema>;
