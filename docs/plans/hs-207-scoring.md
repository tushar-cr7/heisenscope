# HS-207 Scoring Engine Implementation Plan

> **Historical plan.** [HS-208-R1](../reviews/hs-208-r1-remediation.md) supersedes the original sensitivity field, branch and workflow grouping, roll-up, timestamp guard, report cap, expiry and queue contract below. Use [ADR-005](../adr/005-scoring.md) for the current model and persistence rules.

> **For agentic workers:** implement task by task, test first. If the superpowers skills are available, use superpowers:subagent-driven-development or superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the flakiness scorer and baseline rule from ADR-005 as a pure library, plus a persistence service that a queue worker can call later.

**Architecture:** `@heisenscope/shared/scoring` turns a list of executions into a classification, with no database, clock, network or Node-only APIs. `apps/api/src/scoring` loads a window from MongoDB, calls the library and stores one score document per series. No queue code is added.

**Tech stack:** TypeScript (strict), Vitest, MongoDB driver 7. No new dependencies.

**Design:** [ADR-005](../adr/005-scoring.md) holds the formulas, rules and reasons. If this plan and the ADR disagree, stop and ask.

**Do not start** until ADR-005 is accepted. Decisions 1–4 and 7 affect this code. If any changes, update the expected values here first.

## Global constraints

- No `any` and no lint suppressions. Pass `npm run lint`, `npm run typecheck`, `npm run test` and `npm run build`.
- Existing tests keep passing. Extend an existing test only where Task 5 says so.
- Never connect to Atlas, read `.env` files or deploy. Integration tests use the loopback `MONGODB_TEST_URI` through `apps/api/test/test-db.ts`.
- Do not change the ingestion contract, parser, Action or `/ingest` behaviour.
- Do not read the zoo's `labels.json`, `observed.json`, `evaluation.json` or test source. **Do not score the 50 zoo XML fixtures in a test**: asserting labels on them would tune the scorer to known data.
- Do not add BullMQ, Redis, a sweep, HTTP routes, dashboard code or LLM calls.
- Parameters live only in `parameters.ts`. Changing any of them requires a new `modelVersion`.
- Commit only when the technical lead has authorized commits. Suggested messages are given per task.

## Review focus

Inputs most likely to cause trouble. Each has a named test.

1. The newest upload is a re-run of an old commit: it must not become "the newest code" (Task 2, `rerun of an old commit is not the newest code`).
2. Two score jobs overlap and the older one writes last: the newer score must survive (Task 5, `an older asOf never replaces a newer score`).
3. A test crashed out of its file, so it is absent from a report: absence must not count as a pass (Task 5, `a missing test adds no evidence`).
4. Run IDs of different lengths tie on time: they must sort as numbers, not text (Task 2, `run IDs sort numerically`).
5. Runs stored before `testOutcome` existed: they must be excluded and must still leave the pending state (Task 5, `historical runs are excluded and cleared`).

## Files

| File | Responsibility |
|---|---|
| `packages/shared/src/scoring/parameters.ts` | Frozen model version 1 constants |
| `packages/shared/src/scoring/model.ts` | Formulas 1–3 and the Beta quantile. Numbers in, numbers out |
| `packages/shared/src/scoring/evidence.ts` | Eligibility, de-duplication, ordering, window, cells, counts |
| `packages/shared/src/scoring/score.ts` | Classification, diagnostics, `scoreSeries`, `rollUpTest` |
| `packages/shared/src/scoring/baseline.ts` | B1 and B2 |
| `packages/shared/src/scoring/index.ts` | Public exports |
| `packages/shared/package.json` | Add the `./scoring` export, same shape as `./junit`. Leave the root export alone |
| `packages/shared/test/scoring/*.test.ts` | One test file per module |
| `apps/api/src/scoring/load.ts` | Read a series window from `runs` |
| `apps/api/src/scoring/store.ts` | Write score documents and clear pending markers |
| `apps/api/src/scoring/service.ts` | `scorePendingSeries`, the entry point for the future worker |
| `apps/api/src/db/collections.ts`, `indexes.ts`, `storage.ts` | `scores` collection, validator, indexes, purge |
| `apps/api/test/scoring.integration.test.ts` | Persistence tests |

## Numerical tolerances

| Value | Tolerance | Vitest |
|---|---|---|
| `score`, `scoreUpper`, `pBroken` | 1e-9 absolute | `Math.abs(a - b) < 1e-9` |
| Rate, band limits | 1e-6 absolute | `Math.abs(a - b) < 1e-6` |
| Labels, counts, reasons | Exact | `toBe` |

Compare thresholds directly, with no rounding or epsilon. Over all counts up to 100, the closest any score comes to 0.95 is 1.4e-4, `pBroken` to 0.90 is 1.7e-6, and the band limit to 0.10 is 3.2e-5. Ordinary floating point (error near 1e-13) cannot change a label.

---

### Task 1: Parameters and formulas

**Files:** create `parameters.ts`, `model.ts`, `index.ts` and `packages/shared/test/scoring/model.test.ts`; modify `packages/shared/package.json`.

**Produces:**

```ts
export const SCORING_PARAMETERS = {
  modelVersion: 1,
  epsilon: 0.001,
  priorStable: 0.9, priorBroken: 0.05, priorFlaky: 0.05,
  flakyThreshold: 0.95, brokenThreshold: 0.9, stableThreshold: 0.05,
  maxStableFailureRate: 0.1,
  minBrokenStreak: 2,
  windowExecutions: 100, windowDays: 90,
} as const;

export function flakinessScore(failures: number, passes: number): number;               // Formula 1
export function brokenProbability(failures: number, passes: number, streak: number): number; // Formula 3
export function betaQuantile(p: number, a: number, b: number): number;                   // integer a, b ≥ 1
```

**Method:** work in logarithms and combine with log-sum-exp, since ε³⁰ and similar terms are tiny. Use a table of log-factorials up to 256, filled by addition, and `Math.log1p(-epsilon)`. For `betaQuantile`, run exactly 60 bisection steps on the binomial sum in the ADR. Throw `RangeError` for negative, non-integer or non-finite counts, or when a sum exceeds the table.

- [ ] **Step 1: Write failing tests**

```ts
// flakinessScore(F, S), within 1e-9
[[0, 0, 0.05], [0, 3, 0.0137392426], [0, 10, 0.0050753979], [0, 35, 0.0015956564],
 [0, 100, 0.0006075659], [1, 1, 0.8977579393], [1, 2, 0.8226524229], [1, 4, 0.6502613370],
 [1, 9, 0.3375811035], [1, 99, 0.0060366108], [2, 1, 0.9879550535], [2, 16, 0.9510268406],
 [2, 17, 0.9429320455], [3, 7, 0.9999764064], [3, 57, 0.9657256718], [3, 63, 0.9507371486],
 [3, 64, 0.9478683432], [3, 97, 0.7894019094], [4, 96, 0.9935657324], [5, 1, 0.9598859629],
 [6, 1, 0.9472703487], [9, 1, 0.9017019121]]

// brokenProbability(F, S, m), within 1e-9
[[0, 0, 0, 0], [0, 0, 1, 0.6585365854], [0, 0, 3, 0.7995193158], [0, 0, 8, 0.8992773299],
 [0, 0, 9, 0.9083439889], [0, 0, 10, 0.9158992026], [0, 10, 1, 0.9737415207],
 [0, 10, 2, 0.9987438473], [0, 10, 4, 0.9999290752], [3, 7, 2, 0.2906369311],
 [3, 7, 6, 0.8851651477], [3, 7, 7, 0.9327089130], [20, 60, 2, 0.4362378020]]

// betaQuantile(0.025, a, b) and (0.975, a, b), within 1e-6
[[4, 8, 0.109263, 0.609743], [1, 4, 0.006309, 0.602365], [1, 101, 0.000251, 0.035865],
 [11, 1, 0.715086, 0.997701], [2, 2, 0.094299, 0.905701], [2, 3, 0.067586, 0.805880],
 [34, 67, 0.248224, 0.431173]]
```

Property tests over every F + S ≤ 100:
  - the score is finite and within [0, 1];
  - `score >= 0.95` implies F ≥ 2 and S ≥ 1;
  - for F ≥ 1 and S ≥ 1, one more pass never raises the score **when F = 1**.

  Do not test that the score always falls as passes increase. It does not: 6 failures with 1 pass scores 0.947, and with 2 passes it scores higher.

- [ ] **Step 2:** Run `npx vitest run test/scoring/model.test.ts` in `packages/shared`. Expect failure: module not found.
- [ ] **Step 3:** Implement. Export from `index.ts` and add the package export.
- [ ] **Step 4:** Run again. Expect all to pass.
- [ ] **Step 5:** Suggested commit: `feat(shared): add flakiness model formulas`

---

### Task 2: Evidence selection

**Files:** create `evidence.ts` and `packages/shared/test/scoring/evidence.test.ts`.

**Consumes:** `SCORING_PARAMETERS`.

**Produces:**

```ts
/** One test in one stored run. All observations passed together belong to one series. */
export interface Observation {
  executionId: string;              // runs._id as hex; used for citations
  runId: string; runAttempt: number; uploadKey: string;
  sha: string; branch: string;
  variant: string;                  // "" means the environment is unknown
  executedAt: number;               // epoch milliseconds
  outcome: "passed" | "failed" | "skipped";
  durationMs: number;
  testOutcome?: "success" | "failure" | "cancelled" | "infrastructure_error";
  contradictoryOutcome: boolean;    // run has the CONTRADICTORY_OUTCOME warning
  fileHadSuiteError: boolean;       // a suite or hook error in this test's file
  testFileHash?: string;
}

export type ExclusionReason =
  | "SKIPPED" | "MISSING_TEST_OUTCOME" | "CANCELLED" | "INFRASTRUCTURE_ERROR"
  | "CONTRADICTORY_OUTCOME" | "FILE_SUITE_ERROR" | "UNKNOWN_ENVIRONMENT"
  | "SOURCE_CONFLICT" | "SOURCE_UNVERIFIED";

export type SourcePolicy = "commit" | "verified";

export interface Cell { sha: string; observations: Observation[]; failures: number; passes: number }

export interface SelectedEvidence {
  cells: Cell[];                    // by first windowed observation, oldest first
  observations: Observation[];      // eligible and windowed, oldest first
  F: number; S: number; U: number; m: number;    // as defined in ADR-005
  streakSha: string | null;         // newest commit when m > 0
  excluded: Partial<Record<ExclusionReason, number>>;
}

export class ScoringInputError extends Error {}

export function selectEvidence(
  observations: readonly Observation[],
  options: { asOf: number; sourcePolicy?: SourcePolicy },   // default "commit"
): SelectedEvidence;
```

**Order of operations.** This order is part of the contract:

1. De-duplicate on `(runId, runAttempt, uploadKey)`. Identical repeats collapse. Repeats that differ throw `ScoringInputError`. Different `variant` values in one call also throw.
2. Drop observations with `executedAt` outside `[asOf − 90 days, asOf + 10 minutes]`. The upper limit matches ingestion's clock allowance. These are not counted as exclusions.
3. Apply exclusions, counting each observation once under the first reason that applies, in this order: `UNKNOWN_ENVIRONMENT`, `MISSING_TEST_OUTCOME`, `CANCELLED`, `INFRASTRUCTURE_ERROR`, `CONTRADICTORY_OUTCOME`, `FILE_SUITE_ERROR`, `SKIPPED`, `SOURCE_UNVERIFIED` (only under `verified`, when the hash is missing), `SOURCE_CONFLICT`.
4. Sort by `executedAt`, `runId` as a number, `runAttempt`, then `uploadKey` by code unit (not `localeCompare`). Run IDs have up to 20 digits, so compare by length and then text, or use `BigInt`.
5. Keep the newest 100.
6. Group by `sha` and count. The newest commit is the last cell. Its branch is the branch of its first observation. The streak walks back over cells with any observation on that branch.

- [ ] **Step 1: Write failing tests.** Use a small builder, for example `cells([[3, 7], [0, 5]])`, that creates one SHA per pair, on branch `main`, one minute apart.

| Test | Input | Expected |
|---|---|---|
| `counts passable cells` | `[3,7]` | F=3 S=7 U=0 m=0 |
| `never compares commits` | `[0,5] [5,0] [0,5]` | F=0 S=10 U=0 m=0 |
| `records an unresolved failure` | `[0,5] [1,0] [0,5]` | F=0 S=10 U=1 m=0 |
| `counts the current streak` | `[0,10] [2,0] [2,0]` | F=0 S=10 U=0 m=4 |
| `a streak failure is not also unresolved` | `[0,10] [1,0]` | U=0 m=1 |
| `passes on another branch do not end the streak` | main `[0,10] [1,0]`, feature `[0,1]`, main `[1,0]` | S=11 m=2 |
| `rerun of an old commit is not the newest code` | A `[1,0]`, B `[0,3]`, then A fails again, latest of all | m=0, U=0 (A has two failures) |
| `run IDs sort numerically` | Same time, run IDs `"9"` and `"10"` | 9 comes first |
| `arrival order does not matter` | Any set, shuffled with a fixed seed, 50 times | Deep-equal results |
| `identical uploads count once` | `[3,7]` with every observation repeated | F=3 S=7 |
| `conflicting duplicate throws` | Same key, different outcome | `ScoringInputError` |
| `excludes and counts each reason` | One observation per reason | Each count is 1 |
| `excludes passes from cancelled runs too` | `[1,4]`, 3 skipped, 3 cancelled (2 passed, 1 failed) | F=1 S=4, `SKIPPED` 3, `CANCELLED` 3 |
| `conflicting hashes exclude the cell` | One SHA with hashes a and b | No cells, `SOURCE_CONFLICT` 2 |
| `verified policy needs hashes` | One hashed, one not | `SOURCE_UNVERIFIED` 1 |
| `keeps the newest 100` | `[3,7]` then 100 passes on later commits | F=0 S=100 |
| `skips use no window space` | 100 passes with 50 skips between | S=100 |
| `drops old evidence` | One observation 90 days + 1 ms old, one exactly 90 days | Only the second is kept |

- [ ] **Step 2:** Run and see them fail.
- [ ] **Step 3:** Implement `selectEvidence`. Do not mutate the input.
- [ ] **Step 4:** Run and see them pass.
- [ ] **Step 5:** Suggested commit: `feat(shared): select comparable scoring evidence`

---

### Task 3: Classification and test roll-up

**Files:** create `score.ts` and `packages/shared/test/scoring/score.test.ts`.

**Consumes:** `selectEvidence`, `flakinessScore`, `brokenProbability`, `betaQuantile`.

**Produces:**

```ts
export type Classification = "stable" | "broken" | "flaky" | "unknown";
export type ScoreReason =
  | "REPRODUCED_FAILURE" | "SAME_COMMIT_CONTRADICTION" | "CONSISTENTLY_PASSING"
  | "CURRENTLY_FAILING" | "SUSPECTED_FLAKY" | "UNRESOLVED_FAILURES" | "INSUFFICIENT_EVIDENCE";

export interface SeriesScore {
  modelVersion: 1;
  classification: Classification;
  reason: ScoreReason;
  score: number;                    // evidence of flakiness; 0.05 means no evidence
  scoreUpper: number;
  pBroken: number;
  failureRate: { mean: number; lower: number; upper: number; basis: "passable_code" | "failing_code" | "none" };
  evidence: {
    failures: number; passes: number; unresolved: number; streak: number;   // F, S, U, m
    commits: number; contradictoryCommits: number;
    streakSha: string | null;
    excluded: SelectedEvidence["excluded"];
  };
  sourceEvidence: "verified" | "commit_only" | null;
  window: { from: number; to: number } | null;       // executedAt of the oldest and newest used
  diagnostics: {
    flips: number; expectedFlips: number;
    medianPassMs: number | null; passSpread: number | null;
  };
}

export function scoreSelected(evidence: SelectedEvidence): SeriesScore;
export function scoreSeries(observations: readonly Observation[],
  options: { asOf: number; sourcePolicy?: SourcePolicy }): SeriesScore;

export interface TestScore {
  classification: Classification; reason: ScoreReason; score: number;
  quarantineEligible: boolean;
  series: number; decidingSeries: number;            // count, and index into the input
}
export function rollUpTest(series: readonly SeriesScore[]): TestScore;   // throws RangeError if empty
```

**Rules not fixed by the types:**

- `scoreUpper = flakinessScore(F + U, S)` and `pBroken = brokenProbability(F + U, S, m)`.
- `basis` is `none` with no eligible executions (rate 0.5, band 0.025–0.975). It is `failing_code`, with counts (m, 0), when the label is `broken` or S = 0. Otherwise it is `passable_code`, with the upper limit using F + U. Test `stable` against the F + U limit.
- `sourceEvidence` looks only at cells with both outcomes. It is `verified` when every observation in them has a hash, `commit_only` when any lacks one, and `null` when there are no such cells.
- `flips` and `expectedFlips` (2·f·s/n) are summed per cell. Never count a change between cells.
- `medianPassMs` uses passes only and is `null` with none. `passSpread` is 1.4826 × MAD / median, and `null` below 10 passes or a median under 10 ms. For even counts, average the middle two.
- `rollUpTest` picks the label in the ADR's order. `decidingSeries` is the highest-scoring series that has that label (lowest index on ties), and supplies the reason. `score` is the highest over all series. `quarantineEligible` is true only for `flaky`.

- [ ] **Step 1: Write failing tests**

Check `classification`, `reason`, `score`, `scoreUpper`, `pBroken`, rate and band for each row. `scoreUpper` equals `score` unless shown.

| ADR case | Cells (failures, passes) | Label / reason | score | pBroken | mean [lower, upper] |
|---|---|---|---:|---:|---|
| 1 | `[3,7]` | flaky / SAME_COMMIT_CONTRADICTION | 0.9999764064 | 0 | 0.333333 [0.109263, 0.609743] |
| 2 | `[0,3]` | unknown / INSUFFICIENT_EVIDENCE | 0.0137392426 | 0 | 0.200000 [0.006309, 0.602365] |
| 3 | `[0,100]` | stable / CONSISTENTLY_PASSING | 0.0006075659 | 0 | 0.009804 [0.000251, 0.035865] |
| 4 | `[10,0]` | broken / REPRODUCED_FAILURE | 0.05 | 0.9158992026 | 0.916667 [0.715086, 0.997701] |
| 5 | `[1,1]` | unknown / SUSPECTED_FLAKY | 0.8977579393 | 0 | 0.500000 [0.094299, 0.905701] |
| 6a | `[1,2]` | unknown / SUSPECTED_FLAKY | 0.8226524229 | 0 | 0.400000 [0.067586, 0.805880] |
| 6b | `[33,66]` | flaky / SAME_COMMIT_CONTRADICTION | 1.0000000000 | 0 | 0.336634 [0.248224, 0.431173] |
| 7, Node 24 | `[0,10]` | unknown / INSUFFICIENT_EVIDENCE | 0.0050753979 | 0 | 0.083333 [0.002299, 0.284914] |
| 8a | `[0,10] [1,0]` | unknown / CURRENTLY_FAILING | 0.0050753979 | 0.9737415207 | 0.083333 [0.002299, 0.284914] |
| 8b | `[0,10] [4,0]` | broken / REPRODUCED_FAILURE | 0.0050753979 | 0.9999290752 | 0.833333 [0.478176, 0.994949] |
| 10a | `[0,5] [5,0] [0,5]` | unknown / INSUFFICIENT_EVIDENCE | 0.0050753979 | 0 | 0.083333 [0.002299, 0.284914] |
| 10b | `[0,5] [1,0] [0,5]` | unknown / UNRESOLVED_FAILURES | 0.0050753979 (upper 0.2982985081) | 0 | 0.083333 [0.002299, 0.384796] |
| 11 | `[1,4]` + 3 skipped + 3 cancelled | unknown / SUSPECTED_FLAKY | 0.6502613370 | 0 | 0.285714 [0.043272, 0.641235] |
| 12a | `[3,7] [0,50]` | flaky / SAME_COMMIT_CONTRADICTION | 0.9657256718 | 0 | 0.064516 [0.018154, 0.137069] |
| 12b | `[3,7] [0,57]` | unknown / SUSPECTED_FLAKY | 0.9478683432 | 0 | 0.057971 [0.016258, 0.123563] |
| 12c | `[3,7] [0,100]` | stable / CONSISTENTLY_PASSING | 0.0006075659 | 0 | 0.009804 [0.000251, 0.035865] |

Boundaries:

| Cells | Label / reason |
|---|---|
| No observations | unknown / INSUFFICIENT_EVIDENCE, score 0.05, basis `none`, window `null` |
| `[0,34]` → `[0,35]` | unknown → stable |
| `[1,51]` → `[1,52]` | unknown / SUSPECTED_FLAKY → stable |
| `[2,16]` → `[2,17]` | flaky → unknown / SUSPECTED_FLAKY |
| `[3,7] [0,56]` | flaky |
| `[8,0]` → `[9,0]` | unknown / CURRENTLY_FAILING → broken |
| `[0,50] [1,0] [0,49]` | stable, scoreUpper 0.0060366108, upper 0.053932 |
| `[0,50] [1,0] [1,0] [0,48]` | unknown / UNRESOLVED_FAILURES, scoreUpper 0.1091867063 |
| `[3,7] [6,0]` → `[3,7] [7,0]` | flaky → broken |
| 20 × (`[0,1] [0,1] [1,0] [0,1]`), then `[1,0] [1,0]` | unknown / CURRENTLY_FAILING, pBroken 0.4362378020 |

Relations:
  - Case 9: case 1 with every upload repeated deep-equals case 1.
  - Case 6: `upper − lower` for 6b is under 0.3 × that of 6a, and the means differ by less than 0.07.
  - Diagnostics: `FFFFFPPPPP` and `FPFPFPFPFP` on one commit give the same score and label, with flips 1 and 9 and expected flips 5 for both.
  - Multiplying every duration by 100 changes only `diagnostics`.

Roll-up:
  - Case 7: Node 24 and Node 22 series give `broken`, not quarantine-eligible.
  - `stable` + insufficient gives `stable`; `stable` + SUSPECTED_FLAKY gives `unknown`; `flaky` + `stable` gives `flaky` and eligible; `flaky` + `broken` gives `broken`, not eligible, with the flaky series' score.

- [ ] **Step 2:** Run and see them fail.
- [ ] **Step 3:** Implement. `scoreSeries` is `scoreSelected(selectEvidence(…))`.
- [ ] **Step 4:** Run and see them pass.
- [ ] **Step 5:** Suggested commit: `feat(shared): classify test series`

---

### Task 4: Baseline

**Files:** create `baseline.ts` and `packages/shared/test/scoring/baseline.test.ts`.

**Consumes:** `SelectedEvidence`. The baseline must not select its own evidence. Sharing it is what makes the comparison fair.

**Produces:**

```ts
export interface BaselineResult {
  rerun: "flagged" | "unverified" | "not_flagged" | "no_reruns";   // B1
  anyContradiction: boolean;                                       // B2
  example: { sha: string; failedExecutionId: string; passedExecutionId: string } | null;
}
export function baseline(evidence: SelectedEvidence): BaselineResult;
```

`flagged` takes precedence over `unverified`. `example` is the earliest pair supporting the status, found by scanning cells, then failures, then the first later pass that qualifies.

- [ ] **Step 1: Write failing tests**

| Sequence (one commit unless stated) | `rerun` | `anyContradiction` |
|---|---|---|
| F P, equal hashes | flagged | true |
| F P, one hash missing | unverified | true |
| F P without hashes, then F P with equal hashes on another commit | flagged | true |
| P F | not_flagged | true |
| P F P, equal hashes | flagged | true |
| F F, and P P | not_flagged | false |
| F on commit A, P on commit B, equal test-file hashes | no_reruns | false |
| F P, but P came from a cancelled run | no_reruns | false |
| F P, different hashes (cell excluded) | no_reruns | false |
| The same failing upload twice | no_reruns | false |
| Nothing | no_reruns | false |

- [ ] **Step 2:** Run and see them fail.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm run test -w @heisenscope/shared` and `npm run build`. Expect all to pass, and `apps/web/dist` to contain no scoring code.
- [ ] **Step 5:** Suggested commit: `feat(shared): add re-run baseline detector`

---

### Task 5: Persistence and the worker boundary

**Files:** create `load.ts`, `store.ts`, `service.ts` and `apps/api/test/scoring.integration.test.ts`; modify `collections.ts`, `indexes.ts`, `storage.ts`, `admin/repo.ts` and the existing storage tests.

**Produces:**

```ts
export interface SeriesContext { repoId: ObjectId; workflow: string; job: string; variant: string }

/** Scores every test in the pending runs of one context. Safe to repeat. */
export function scorePendingSeries(db: Db, context: SeriesContext, now?: Date):
  Promise<{ runs: number; tests: number }>;

/** Resolves an upload to its context, for jobs keyed by upload ID. Null if the run has gone. */
export function contextOfRun(db: Db, runObjectId: ObjectId): Promise<SeriesContext | null>;

export interface ScoreDocument {
  _id: Binary;                 // first 16 bytes of SHA-256(JSON.stringify(["score-v1", testKeyHex, workflow, job, variant]))
  repoId: ObjectId;
  t: Binary;                   // tests._id
  workflow: string; job: string; variant: string;
  modelVersion: 1;
  classification: Classification; reason: ScoreReason;
  score: number; scoreUpper: number; pBroken: number;
  failureRate: SeriesScore["failureRate"];
  evidence: SeriesScore["evidence"];
  sourceEvidence: "verified" | "commit_only" | null;
  baseline: { rerun: BaselineResult["rerun"]; anyContradiction: boolean };
  diagnostics: SeriesScore["diagnostics"];
  windowFrom: Date | null; windowTo: Date | null;
  asOf: Date;                  // taken before reading; orders concurrent writers
  expiresAt: Date;             // asOf + 90 days
}
```

`testKey` already includes the repository, so `_id` cannot collide between repositories.

**Schema:**
- Add `scores` to `validators` in the existing strict style. Store numeric fields as doubles by wrapping them in `new Double(…)`, because the driver otherwise writes whole numbers as ints. Add `scores` to the collection list in `createIndexInitializer`.
- Indexes on `scores`: `{ repoId: 1, score: -1 }` as `repo_score`; `{ repoId: 1, t: 1 }` as `repo_test`; TTL on `expiresAt` as `ttl_scores`.
- Index on `runs`: `{ repoId: 1, variant: 1, workflow: 1, job: 1, executedAt: -1 }` as `series_recent`.
- `inspectRepositoryStorage` reports scores. Purge deletes them after runs and before tests. Upload admission still counts only runs and tests, so scoring cannot cause an upload to be refused.

**Load:**
1. Set `asOf = now` before any read. Use majority read concern throughout.
2. Find the context's runs with `scoringPendingAt`, at most 50, oldest first. If none, return zeros. Take the union of their test keys.
3. Stream runs through `series_recent`, newest first, from `asOf − 90 days`, at most **400 documents**. Project only the fields `Observation` needs, plus `results.t`, `results.o`, `results.d`, `suiteErrors.file` and `warnings.code`. Never load `results.m`. Keep only observations for the wanted keys.
4. Look up `tests.file` only when a loaded run has suite errors. Registry paths are cut to 512 characters, so cut the suite-error path the same way before comparing.
5. In a second query, load `fileHashes` only for runs in cells that hold both outcomes, and attach each test's own file hash.

The 400-document cap covers four shards of a full window. Beyond that, a test sees fewer than 100 executions, which can only make the result less certain.

**Store:**
1. Bulk-write in batches of 500, unordered, majority write concern. Each is a `replaceOne` with `{ _id, asOf: { $lt: asOf } }` and `upsert: true`. If a newer document exists, the upsert fails with duplicate key 11000. Treat exactly that as success.
2. **Only after** all scores are saved, `$unset` `scoringPendingAt` for the runs from load step 2. Never clear by context, because a run may have arrived in between.

- [ ] **Step 1: Write failing integration tests**

| Test | Expected |
|---|---|
| `scores a stored upload end to end` | Ten ingested uploads of one test (3 failed) under one SHA give one `flaky` document, score 0.9999764064, and no pending runs |
| `duplicate upload leaves the score unchanged` | Resend one, score again: same document except `asOf` and `expiresAt` |
| `rescoring is idempotent` | A second call returns `{ runs: 0, tests: 0 }` and writes nothing |
| `keeps environments and jobs apart` | Always passes under variant A, always fails under B: two documents, neither `flaky`. The same with two jobs under one variant |
| `isolates repositories` | Scoring repository A never reads or writes B's documents |
| `out-of-order uploads give the same score` | Forward and reverse insertion agree, ignoring `asOf` and `expiresAt` |
| `an older asOf never replaces a newer score` | Write at 12:00, then at 11:00: the 12:00 document stays and no error is thrown |
| `a failed write leaves runs pending` | Force the score write to fail: `scoringPendingAt` remains, and a retry succeeds |
| `a run arriving during scoring stays pending` | Insert after load step 2: it is still pending afterwards |
| `a missing test adds no evidence` | A report without the test does not change its S |
| `suite errors exclude only their file` | Tests in the crashed file gain no evidence. Others do |
| `historical runs are excluded and cleared` | No `testOutcome`: no evidence, count in `excluded`, pending cleared |
| `purge removes scores` | Execute deletes them. Dry-run does not |

- [ ] **Step 2:** Run against local MongoDB and see them fail.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm run lint`, `npm run typecheck`, `npm run test` and `npm run build`. Expect all to pass.
- [ ] **Step 5:** Suggested commit: `feat(api): persist test scores`

---

## Boundary for the future BullMQ worker (ADR-003)

HS-207 delivers functions only. Nothing calls `scorePendingSeries` in production until the queue ticket.

| Topic | Contract |
|---|---|
| Job payload | The upload ID only. The worker calls `contextOfRun`, then `scorePendingSeries`. No outcomes go through Redis |
| Vanished run | `contextOfRun` returns `null`. Complete the job; do not retry |
| More than one delivery | Safe. Scores are recomputed, never incremented |
| Bursts | One call handles up to 50 pending uploads of a context. Later jobs for it find nothing to do |
| More than 50 pending | The worker calls again until `runs` is 0 |
| Concurrency | Start with 1, since the worker shares the API's memory. The `asOf` guard keeps overlap correct |
| Errors | Database errors propagate so the queue can retry. `ScoringInputError` means stored data is inconsistent: log the repository and run IDs, and do not retry |
| Logging | Counts and IDs only. Never test names, messages or paths |

## Out of scope

Queue and sweep, score API and dashboard, quarantine changes, root-cause tagging, the evaluation harness and bootstrap, the `env-v2` fingerprint, and linking renamed tests.

## Done when

- Every test above passes, along with all existing tests.
- Changes stay within the files listed.
- `spec.md` corrections approved in ADR-005 are applied in the same change, and only those.
- ADR-005 is marked Accepted by the technical lead, not by the implementer.
