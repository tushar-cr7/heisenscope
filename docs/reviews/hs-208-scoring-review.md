# HS-208: independent review of the scoring engine (HS-207)

Date: 23 Dec 2026. Scope: committed HEAD `382900f` plus the uncommitted HS-205/HS-207 work. Review only. No production code, dependencies, commits or deployments. This file is the only addition to the repository.

## Verdicts

| Area | Verdict |
|---|---|
| Mathematics | **Model v1 is correctly implemented.** The `scoreUpper` output contract is wrong (F5). |
| Evidence integrity | **Not sound as integrated.** The per-series rules are right on complete input, but the loader can feed them incomplete input (F1), and two workflow files can share a series (F6). |
| Persistence and concurrency | **Fail.** Pending markers can be cleared for runs the stored score never saw (F2). |
| HS-209 (BullMQ) readiness | **Not ready.** Fix F1, F2 and F3 first, and F5 before any score is persisted for real. F4 and F6 must be fixed before quarantine or production. |

No P0 found. Runs remain authoritative, so every defect below is in derived data.

| ID | Sev | Finding | Status |
|---|---|---|---|
| F1 | P1 | 400-report cap produces false stable, flaky and broken | Reproduced |
| F2 | P1 | `asOf` guard loses updates and clears pending markers | Reproduced |
| F4 | P1 | Scores never go stale; old environments keep their labels | Reproduced |
| F5 | P1 | `scoreUpper` is not an upper bound, and endpoints miss the maximum | Reproduced |
| F6 | P1 | Same-named workflows share a series | Confirmed by code |
| F3 | P2 | A workflow name that grows under NFC blocks its series forever | Reproduced |
| F7 | P2 | A series with no evidence outranks a well-evidenced stable one | Reproduced |
| F8 | P2 | Resource cost: full-context scans, event-loop stalls, unquoted score storage | Measured |
| F9 | P2 | An in-flight job recreates scores after a purge | Reproduced |
| F10 | P2 | One workflow run can supply both "independent" failures | Design risk |
| F11 | P3 | `failureRate` does not say it is conditional; empty data reads as 50% | Design risk |

## Findings

### F1 (P1): history truncation changes labels

**Where:** `apps/api/src/scoring/load.ts:96-103`; the test at `apps/api/test/scoring.integration.test.ts:189-199` asserts the eviction as correct.

**Why:** the model's window is 100 eligible executions per test. The loader takes the 400 newest *reports* per context, before eligibility and regardless of which tests they contain. Shards share a context (`actions/upload/src/identity.ts:40` strips shard keys from `variant`), so with 10 shards a test gets about 40 executions. Nothing records that history was cut.

**Reproduced** (test A in 1 of every 10 reports; cells are commits):

| Case | Full 100-execution window | Stored |
|---|---|---|
| 3 failures and 17 passes on one commit, then 40 passes | flaky, F=3 S=57 | **stable**, F=0 S=40 |
| 60 passes, then 3 failures and 37 passes | unknown, F=3 S=97 | **flaky**, F=3 S=37 |
| Known flake, then 2 failures on new code | flaky, F=3 S=47 m=2 | **broken**, F=0 S=38 m=2 |

Also reproduced:

- 400 `cancelled` reports replace a `flaky` score (F=3 S=7) with `unknown`, 0 eligible.
- A still-pending run older than the newest 400 is marked scored, and its test is stored with 0 eligible.

**Fix:** bound the load by work done, per test, and state completeness.

1. Read the context newest-first in pages, by keyset on `(executedAt, _id)`, with no `$toDecimal` sort over the whole context. Load all ties at a page boundary and apply the numeric tie-break in memory.
2. Project only the wanted test keys (`$filter` on `results`). Score pending tests in chunks (for example 500) to bound memory.
3. Per test, keep at most 100 eligible executions. Ineligible runs must not use up slots. Stop when every test has 100 or the 90-day start is reached.
4. Check `fileHashes` for the windowed SHAs across the whole 90 days, so older source conflicts are still found.
5. Set a hard budget in bytes or result entries, at or above the 50 MiB repository quota, so defaults never truncate.
6. Store `history: { complete, scannedReports }`. If incomplete, the label is `unknown` with a new reason `HISTORY_TRUNCATED`, never stable, flaky or broken. Then clear the markers, to avoid an endless loop.

**Tests:** the three table rows and both bullets above, each asserting equality with `scoreSeries` over the full rows. Add: budget exhausted gives `HISTORY_TRUNCATED`; a hash conflict older than the 100th execution still excludes the cell.

### F2 (P1): concurrent persistence loses evidence

**Where:** `apps/api/src/scoring/store.ts:36-53` (guard and "harmless" duplicate), `store.ts:66-67` (clear), `service.ts:8` (caller clock). ADR-005 "Start with one worker" does not cover this.

**Why:** `asOf` is a wall-clock time, not an order of snapshots. A rejected write is treated as success and the job then clears its markers.

**Reproduced,** each ending with `pending=0` and the new failure missing from the score:

1. W2 loads; run X arrives; W1, with an earlier `asOf`, loads and sees X. W2 writes. W1 is rejected and clears X.
2. Two jobs with the same millisecond `asOf`; the one without X writes first.
3. No concurrency at all: the next job's clock is 1 s behind the last one. `scoring.integration.test.ts:125-132` does this and never checks `pending`.

BullMQ stalled-job redelivery and overlapping instances during a deploy both create these conditions even at concurrency 1.

**Fix:** per-context generation fencing. Works on standalone MongoDB, no transaction needed.

1. `series_state {_id: hash(repoId, workflow, job, variant), repoId, generation}`, no TTL.
2. Claim `generation = g` with `$inc` (upsert, majority) **before the first read**.
3. Load.
4. Replace each score with filter `{_id, repoId, generation: {$lt: g}}`; store `g` in the score.
5. If any write is rejected, clear nothing and retry.
6. Re-read `series_state`. If the generation is no longer `g`, clear nothing and retry.
7. Otherwise clear the loaded run IDs.

**Invariants:** a marker is cleared only if the stored scores were computed from a snapshot containing that run; a stored generation never decreases; a job's generation predates its reads.

Why step 6 is needed: a lower generation can load *later* than a higher one and write first. Without the re-read it would clear a run that the higher generation then overwrites away.

**Also for the queue:** a `jobId` per context must not drop an upload that arrives while that job is active; add a periodic sweep over `scoring_pending`, since insert and enqueue are not atomic; give failing contexts backoff and a dead-letter state.

**Tests** (deterministic, using the `loadPending`/`storeScores` split): the three interleavings above; lower generation loads late and writes first; job dies between two bulk batches; redelivered job after success; two concurrent first-time upserts. Each asserts that the final score contains X or X is still pending.

### F3 (P2): NFC expansion poisons a series

**Where:** `apps/api/src/db/indexes.ts:32` (`string(256)`), `load.ts:12-14`, `load.ts:84-86` (oldest pending first).

**Reproduced:** ingest accepts a workflow of 200 × U+0958. NFC turns it into 400 code points, the score validator rejects it with code 121, and the run stays pending. Every retry fails the same way. The same applies to `job`.

**Fix:** allow 768 in the score validator for `workflow` and `job` (NFC expands at most threefold), and dead-letter any context that fails repeatedly.

**Test:** 256 × U+0958 is ingested, scored and cleared.

### F4 (P1 before quarantine): stale labels persist

**Where:** `store.ts:19` (`expiresAt = asOf + 90 days`), `packages/shared/src/scoring/score.ts:114-126`.

**Why:** a series is rescored only when it gets a new upload. A score computed from 89-day-old evidence lives another 90 days. A runner image or Node update creates a new `variant`, leaving the old series frozen. A quarantined job with a different job ID does the same.

**Reproduced:** 10 failures under `linux`, then 40 passes on fixed code under `linux-new`. Stored labels are `broken` and `stable`; `rollUpTest` returns **broken**. A frozen `flaky` series stays quarantine-eligible the same way.

ADR-005 accepts "no timer refresh" but does not analyse this effect.

**Fix:** set `expiresAt = windowTo + 90 days`; store `staleAfter = windowFrom + 90 days` and sweep it; exclude superseded or old series from the roll-up and from quarantine. The age limit is a product decision (suggested: no evidence for 14 days means not quarantine-eligible).

**Tests:** the reproduction rolls up as stable; evidence aged past 90 days changes the label without an upload.

### F5 (P1): the sensitivity contract

**Where:** `score.ts:15-16` and `score.ts:76`; persisted at `store.ts:21`.

**Why the score can fall:** each unresolved failure is either intermittent (add it to F) or commit breakage (leave it out). More failures against few passes also raise the likelihood of *broken*, so the *intermittent* posterior rises and then falls.

**Exhaustive scan** of all F+S+U ≤ 100 with U ≥ 1 (171,700 cases):

| Observation | Cases |
|---|---:|
| `scoreUpper < score` | 36,772 |
| An intermediate scenario exceeds **both** endpoints | 2,935 |
| An intermediate scenario falls below both endpoints | 0 |
| Old `stable` condition holds but some scenario exceeds 0.05 | 0 |
| Labelled `flaky` while some scenario is below 0.95 | 2,708 |

**Counterexamples** (min and max over k = 0..U of `score(F+k, S)`):

| F, S, U | `score` | `scoreUpper` | true min | true max |
|---|---:|---:|---:|---:|
| 5, 1, 1 | 0.959886 | 0.947270 | 0.947270 | 0.959886 |
| 2, 1, 10 | 0.987955 | 0.847581 | 0.847581 | 0.987955 |
| 0, 1, 50 | 0.027052 | 0.283881 | 0.027052 | 0.987955 (k=2) |
| 0, 1, 99 | 0.027052 | 0.098546 | 0.027052 | 0.987955 (k=2) |
| 0, 2, 98 | 0.018218 | 0.688110 | 0.018218 | 0.999939 (k=3) |

**So endpoints are not enough** for the score maximum. They are enough for the failure-rate band (Beta quantiles are monotone in the first parameter). `pBroken` never rose with U on the grid scanned (F ≤ 30, S ≤ 60, U ≤ 20), so using F+U there remains the conservative choice against `broken`.

**Contract:** replace `scoreUpper` with

```ts
/** Range of the model score over k = 0..U, where k unresolved failures are counted as
 *  intermittent and U-k as commit breakage. Not a credible or confidence interval.
 *  Does not vary priors, epsilon, or the treatment of reproduced-failure cells. */
scoreSensitivity: { min: number; max: number };
```

Compute it by evaluating every k (at most 101 constant-time calls); do not rely on the shape of the curve. Use `max` in the `stable` rule. That is label-neutral for v1 (fourth row of the scan), so no model version bump. Update the validator, `ScoreDocument`, ADR-005 and spec line 16.

**Flaky:** keep v1 labels. Requiring `min ≥ 0.95` would be more conservative but changes labels, so it is a model v2 decision.

**Tests:** all five rows; for every F+S+U ≤ 100, `min ≤ score ≤ max` and every scenario lies inside; U=0 gives `min = max = score`; v1 labels unchanged on the full grid.

### F6 (P1 before production): workflow-name collisions

**Where:** `actions/upload/src/prepare.ts:79`, `load.ts:25-38`.

**Counterexample:** `a.yml` and `b.yml` are both `name: CI` with job `test` on the same runner; `b.yml` sets a flag under which a test always fails. One SHA with 1 pass from `a` and 2 failures from `b` gives F=2 S=1, score 0.988, **flaky**, so a real regression would be quarantined. Reusable workflows with a same-named job can collide too (from GitHub semantics, not run live).

**Recommendation:** yes, add an identifier before production. The Action already reads `GITHUB_WORKFLOW_REF`; send its path part (no repository, no `@ref`) as optional `workflowPath`, plus the reusable-workflow call ID, and include both in the context. The ingest schema is strict, so deploy the API before the Action. A renamed file resets history. Keep the environment fingerprint as is.

**Test:** the counterexample yields two series and no contradiction; runs without `workflowPath` still score.

### F7 (P2): empty series dominate the test score

**Where:** `score.ts:122`. **Reproduced:** 100 passes (0.0006) plus one new series with only a cancelled run (prior 0.05, 0 eligible) gives test score 0.05. Every environment change adds such a series.

**Fix:** take the maximum only over series with eligible evidence; return `null` when there are none. **Test:** the reproduction returns 0.0006.

### F8 (P2): resource cost

**Where:** `load.ts:98-112`, `store.ts:56-66`, `apps/api/src/db/storage.ts:18-22`.

- The "latest 400" query fetched **3,001 documents to return 400**: every job reads all retained runs of its context. The context-name aggregation is covered but also linear.
- At 2,000 tests × 400 reports (39 MB): load 1.26 s, store 1.64 s, **380 ms longest event-loop stall**, about 60 MB retained heap. One run, one laptop, with a small query script running alongside. ADR-005 puts this inside the API process.
- Score documents average 720 bytes and are outside the repository quota. Extrapolated: 20,000 tests × 10 environment fingerprints is about 144 MB of the 400 MB global limit. The global guard only blocks ingestion, so scoring can keep writing past it.

**Fix:** F1's paging and key projection; yield between chunks (for example every 50 tests); cap or account for series per repository. **Tests:** explain-plan assertion that documents examined stay near documents returned; a ceiling on series per repository.

### F9 (P2): purge race

**Where:** `storage.ts:58-71`. **Reproduced:** load, purge, store leaves 0 runs, 0 tests and **1 score**. The documented instruction to pause scoring has no mechanism behind it.

**Fix:** a repository pause flag the worker checks; purge `series_state`; if the state is gone after writing, delete what was written. **Test:** the reproduction ends with 0 scores.

### F10 (P2, design risk): independence of executions

Distinct upload keys count as independent even within one run attempt. Matrix legs that differ only in stripped keys (`shard`, `seed`, `iteration`) share a series, and so does one report uploaded by two steps. Two failures and one pass from a single run give `flaky`. ADR-005 allows this for evidence loops, so S7 ("one bad CI run cannot label a test flaky") overstates the guarantee.

**Recommendation:** correct the wording, or require failures from two `(runId, runAttempt)` pairs in model v2. **Test:** pin whichever behaviour is chosen.

### F11 (P3, design risk): presentation

`failureRate` is conditional on the intermittent hypothesis, and only the ADR says so. With no data it returns 0.5 [0.025, 0.975] (`score.ts:87-91`), which a dashboard could show as a 50% failure rate.

**Fix:** name it `conditionalFailureRate` and return `null` for basis `none`. Never label `score` "confidence" or "accuracy": it is a posterior under fixed, uncalibrated priors that assumes independent executions, and it can print as exactly 1.0. Spec §1's "how sure it is" needs the same care.

### Noted for the quarantine ticket

Accepted v1 behaviour, not defects: a test with F=3 S=7 that then fails 6 times in a row on new code is still `flaky` (quarantine would hide the regression); `REPRODUCED_FAILURE` can rest on two different commits failing once each.

## What was checked and held up

- Scores for all 5,151 (F, S) pairs match exact rational arithmetic (max error 1.1e-14); 903 `pBroken` samples match (1.1e-14); 20 quantile endpoints invert correctly (4.6e-15).
- Priors sum to 1; counts outside the table and invalid probabilities are rejected.
- Queries and score upserts are repository-scoped. Score documents hold no failure text.
- Cells are separated by SHA, variant, workflow and job; conflicting hashes exclude the cell; cancelled and infrastructure-error runs are excluded.
- A run arriving during a single job stays pending; a failed write leaves runs pending.
- All 404 existing tests pass: shared 210, API 101, upload 79, web 14.

## Remediation plan for Codex

Write each test first and watch it fail. One change per step.

| Step | Change | Files | Done when |
|---|---|---|---|
| 1 | F5 `scoreSensitivity` | `shared/src/scoring/score.ts`, `indexes.ts`, `collections.ts`, `store.ts`, ADR-005 | F5 tests pass; v1 labels unchanged |
| 2 | F2 generation fencing | `scoring/store.ts`, `service.ts`, `load.ts`, `collections.ts`, `indexes.ts` | Every F2 interleaving keeps X scored or pending |
| 3 | F1 bounded complete loading, F8 paging and yielding | `scoring/load.ts`, `store.ts`, shared types for `HISTORY_TRUNCATED` | F1 tests pass; plan assertion passes |
| 4 | F3 validator and dead-letter state; F9 purge fence | `indexes.ts`, `storage.ts` | F3 and F9 reproductions pass |
| 5 | **Start HS-209**, with the sweep, backoff and job-ID rules in F2 | worker | |
| 6 | F4 staleness, F7 roll-up, F11 naming | `store.ts`, `score.ts` | Before dashboard and quarantine |
| 7 | F6 `workflowPath` (API first), F10 wording | ingest contract, Action, ADR-002/005 | Before production |

## Limitations of this review

- Local MongoDB 8.0.4 standalone on Windows (official archive, SHA-256 checked). No replica set, failover, Atlas or Linux run.
- No BullMQ code exists, so queue behaviour is analysed, not tested. Fencing and paging designs are proposals that have not been implemented or run.
- GitHub context values were not exercised on real runners.
- No held-out seeds or labels were opened; no parameter was tuned. Calibration and detection accuracy remain unmeasured.
- The **online `npm audit` is still outstanding** (blocked by an approval decision; not attempted).
- Diagnostic scripts are in the session scratchpad and are not durable; the counterexamples above are enough to rebuild them as tests.
