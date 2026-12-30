# ADR-005: Flakiness scoring methodology

**Status:** Accepted (HS-207 technical lead approval, 23 Dec 2026)
**Date:** 23 Dec 2026
**Deciders:** RP
**Ticket:** HS-206 design, HS-207 implementation, [HS-208-R1 contract corrections](../reviews/hs-208-r1-remediation.md), [HS-209-R2 cohort and read policy](../reviews/hs-209-r2-remediation.md), [HS-209-R4 read corrections](../reviews/hs-209-r4-remediation.md)
**Related:** [spec.md](../spec.md) · [ADR-002](002-ingestion-and-data-model.md) · [ADR-004](004-github-actions-upload.md) · [HS-207 plan](../plans/hs-207-scoring.md)

---

## Decision in brief

1. **The score is a probability of flakiness, not a failure rate.** It is the posterior probability that a test is intermittent, given the selected counts in passable cells under model v1. Three explanations compete: *stable*, *broken* and *intermittent*. The intermittent one is a Beta-binomial.
2. **The failure rate and its 95% band are reported separately.** The band describes the failure rate. It is not an error bar on the score.
3. **Only a pass and a failure on the same commit, in the same environment, workflow and job, count as evidence of flakiness.** Differences between commits, environments or jobs never do.
4. **Ambiguous failures stay separate.** Unreproduced failures outside the current streak contribute to the alternative scenario and breakage calculation. Only contradictions in passable cells contribute failures to the headline score. The classification table specifies which scenario applies to each decision.
5. **Flip patterns and run-time variability are shown but do not affect the score.** Flips add nothing beyond the counts under this model, and nothing available justifies a weight for run time.
6. **Parameters were fixed from published figures and product costs.** No zoo label or outcome was used.

Three failures in ten runs scores **0.99998**, so the specification's "above 0.8" holds without adjustment. Two other specification statements do not hold up: see [Specification conflicts](#specification-conflicts).

## Context and requirements

The specification asks for a Bayesian flakiness score with an uncertainty band over a moving window (F4), and a baseline rule computed alongside it (F5). The brief describes the score as "a Beta-binomial estimate of the test's failure rate … combined with run-time variability and its pass/fail flip pattern".

That wording merges three different quantities:

| Quantity | Question | 10 of 10 failed | 3 of 10 failed | 0 of 3 failed |
|---|---|---|---|---|
| Failure rate | How often does it fail? | High | Medium | Low |
| Evidence of flakiness | Does it pass *and* fail on the same code? | None | Very strong | None |
| Uncertainty | How precisely is the rate known? | Fairly | Roughly | Hardly |

A test that always fails has a high failure rate and no evidence of flakiness. A test that fails 5 times in 100 has a low failure rate and near-certain flakiness. One number cannot say both, so the design reports all three.

| # | Requirement |
|---|---|
| S1 | Distinguish stable, broken, flaky and insufficient evidence |
| S2 | Score within [0, 1], with a separate uncertainty interval |
| S3 | A difference between commits, environments or jobs never counts as a contradiction |
| S4 | The result depends on the set of stored executions, not on arrival order or upload retries |
| S5 | Missing evidence leads to `unknown`, never to an assumption |
| S6 | Can be checked by hand, needs no statistics library, and runs inside the shared API process |
| S7 | A single failing upload cannot establish flakiness |

## Alternatives considered

### A. Beta-binomial failure rate, turned into a score

Estimate the failure rate θ with a Beta(1, 1) prior and score the expected outcome variance, E[4θ(1 − θ)], which peaks at a 50% failure rate. This is the natural reading of the brief.

It gives 0.82 for 3 of 10, which passes the headline row. It fails elsewhere:

| Observed | Score under A | Problem |
|---|---:|---|
| Nothing | 0.67 | High score with no data |
| 0 of 3 | 0.53 | The specification requires a low score |
| 1 of 2, and 1 of 3 | 0.80 | Two or three runs look like 3 of 10 |
| 5 of 100 | 0.22 | Flakiness is almost certain, yet it scores low |

It measures *how variable* the outcomes are, not *how sure we are* that the test is intermittent.

### B. Three competing explanations (recommended)

Compute how well "stable", "broken" and "intermittent" each explain the same-commit evidence, and report the posterior probability of "intermittent". It uses the same Beta-binomial arithmetic. The failure rate and its band come from the matching Beta posterior.

### C. Full hierarchical model

Give every commit its own hidden "broken" state with an unknown breakage rate, and integrate over that rate and θ together. This is the most complete treatment, and it can use cross-commit evidence. It needs a two-dimensional numerical integral per test and is much harder to explain or check by hand.

I implemented it in a scratch experiment to test B's shortcuts:

| Evidence | B | C |
|---|---:|---:|
| 3 failed, 7 passed, one commit | 1.000 | 1.000 |
| 0 of 3 | 0.014 | 0.013 |
| 100 commits, one pass each | 0.001 | 0.001 |
| 5 passes, then 5 failures on a new commit, then 5 passes on a third | 0.005 | 0.005 |
| 1 failed, 1 passed, one commit | 0.90 | 0.82 |
| 70 commits passed once, 30 other commits failed once | 0.001 | 0.019 |

The last row matters most. Even the complete model cannot find flakiness in cross-commit alternation, because occasional breakage explains it equally well. B loses little by not trying.

### D. Flip rate, moving averages, or a sequential frequentist test

Flip counts depend on ordering and have no natural zero-evidence state. A sequential test controls error rates but produces a decision, not a 0–1 score. Neither separates broken from flaky without extra rules.

### Comparison

| | A: variance | B: three explanations | C: hierarchical | D: flips |
|---|---|---|---|---|
| Separates rate from evidence | No | Yes | Yes | No |
| Correct with 0–3 runs | No | Yes | Yes | No |
| Separates broken from flaky | Partly | Yes | Yes | No |
| Checkable by hand | Yes | Yes | No | Yes |
| Cost per test | Constant | Constant | ~10⁵ operations per commit | Linear |

**B is recommended.** It gives C's answers on the cases that matter, at A's cost.

## Accepted model v1

### Vocabulary

| Term | Meaning |
|---|---|
| **Execution** | One stored upload, unique on `(repoId, runId, runAttempt, uploadKey)` |
| **Series** | One repository and test in one comparable context `(repoId, testKey, branch, workflow identity, job, variant)`. The unit that is scored |
| **Cell** | The executions of a series on one commit SHA. Code and environment are treated as fixed |
| **Passable cell** | A cell with at least one pass. This code can pass, so a failure here contradicts it |
| **All-fail cell** | A cell with failures and no pass. Its code may simply be broken |

### Counts

From the eligible executions in the window:

| Symbol | Definition |
|---|---|
| F, S | Failures and passes summed over **passable** cells |
| m | Failures in the **current failing streak**: walk back from the newest commit on its branch, adding up all-fail cells, and stop at the first passable cell |
| U | **Unresolved failures**: all-fail cells holding exactly one failure, outside the streak |

All-fail cells with two or more failures, outside the streak, are *reproduced failures*. They are attributed to that commit's code and used in neither F nor U.

"Newest commit" means the cell whose first windowed execution is latest, so re-running an old commit does not make it current. The streak follows that commit's branch, so passes on other branches do not interrupt it.

### Parameters

| Parameter | Value | Why |
|---|---|---|
| ε, unexplained outcome rate | 0.001 | Chance that a stable test fails, or a broken test passes, for reasons outside the test. See below |
| π_F, prior for flaky | 0.05 | Google reported about 1.5% of test *runs* giving a flaky result and almost 16% of *tests* having some flakiness ([Google Testing Blog, 2016](https://testing.googleblog.com/2016/05/flaky-tests-at-google-and-how-we.html)). 0.05 sits between them |
| π_B, prior for broken | 0.05 | Set equal to π_F, so an all-fail history starts with no preference between the two |
| π_S, prior for stable | 0.90 | The remainder |
| Prior on θ | Beta(1, 1) | Uniform. Makes no claim about how often flaky tests fail, and keeps the arithmetic simple |
| τ_F, label as flaky | 0.95 | Quarantining a good test hides real bugs. This treats a wrong flag as 19 times as costly as a missed one |
| τ_B, label as broken | 0.90 | A wrong "broken" label only sends someone to look at a failing test, so the bar is lower |
| τ_S, highest score allowed for stable | 0.05 | Mirrors τ_F |
| θ_max, highest failure rate allowed for stable | 0.10 | "Stable" must rule out a test that fails one run in ten |
| W, window | 100 executions per series, at most 90 days old | At most 0.1 unexplained failures expected per full window. Matches retention and ADR-002's measured read cost |

**Why ε = 0.001.** If stable tests failed spuriously 1% of the time, a 500-test suite would be green only 0.7% of the time (0.99⁵⁰⁰). CI does not behave like that. The specification cites 70.8% main-branch success. Even if spurious failures caused *every* red build of a 500-test suite, ε would be −ln(0.708)/500 ≈ 0.0007. Rounding up gives 0.001. This is an order-of-magnitude argument, not a measurement.

### Formula 1: flakiness score

With B(a, b) = (a−1)!(b−1)!/(a+b−1)! for whole numbers:

```
L_stable = ε^F · (1−ε)^S
L_broken = (1−ε)^F · ε^S
L_flaky  = ∫ θ^F (1−θ)^S dθ = B(F+1, S+1)

score(F, S) = π_F·L_flaky / (π_S·L_stable + π_B·L_broken + π_F·L_flaky)
```

Without any passable cells the score is the prior, 0.05. That means "nothing known", not "5% flaky".

For each integer k from 0 through U, count k unresolved failures as intermittent and attribute the other U−k to commit breakage. All choices of the same size have identical likelihoods. Keep priors, ε, reproduced failures and streak handling fixed. The central score uses k=0. Store `scoreSensitivity = { min, max }` over **all** scores (F+k, S). This scenario range includes the central score. It carries no credible level or calibrated confidence. With (5,1,1) the endpoints decrease from 0.959886 to 0.947270. With (0,1,50) the maximum 0.987955 occurs at k=2. Increasing failures can favor the broken hypothesis. Keep the v1 flaky decision on the central score.

Reject negative, fractional or nonfinite counts and totals F+S+U above 100. Exhaustive enumeration takes O(U+1) time and O(1) extra space, at most 101 scenarios. With U=0 both bounds equal the central score. Checking stability against the maximum preserves the original decisions across the full v1 grid.

### Formula 2: failure rate and band

```
rate  = (F+1) / (F+S+2)
lower =  2.5% quantile of Beta(F+1,   S+1)
upper = 97.5% quantile of Beta(F+U+1, S+1)
```

`failureRate` is the **conditional** posterior mean and equal-tailed 95% credible interval of θ under the intermittent hypothesis with Beta(1,1) prior. A full mixture would also put mass at ε and 1−ε. No interval here describes uncertainty in the flakiness score.

On `passable_code` with U > 0, the lower and upper endpoints span the two conditional intervals, a sensitivity envelope with no single 95% posterior interpretation. The mean still uses F alone. On `failing_code` (broken label or no passable cell), use (m, 0) for both limits and the mean, even when the broken hypothesis is favoured. With no observations, basis `none` returns the uniform prior, 0.5 [0.025, 0.975].

For whole-number arguments the Beta CDF is a finite binomial sum, so no special-function library is needed:

```
P(θ ≤ x) = Σ_{j=a}^{n} C(n, j) x^j (1−x)^(n−j),   n = a+b−1
```

### Formula 3: is the newest code broken?

Either the newest code is broken, or it works and the streak is bad luck. Let F′ = F + U, and let w_F and w_S be the flaky and stable weights at (F′, S), rescaled to sum to 1:

```
chance_if_flaky = B(F′+m+1, S+1) / B(F′+1, S+1)       (m more failures in a row)
broken     = π_B · (1−ε)^m
not_broken = (1−π_B) · ( w_S·ε^m + w_F·chance_if_flaky )

pBroken = broken / (broken + not_broken),   0 if m = 0
```

The history matters. Two failures on new code after ten clean passes give 0.999. Two failures from a test already known to be flaky give 0.29.

### Classification

First match wins:

| # | Condition | Label | Reason |
|---|---|---|---|
| 1 | m ≥ 2 and pBroken ≥ 0.90 | `broken` | `REPRODUCED_FAILURE` |
| 2 | F ≥ 2, S ≥ 1 and score ≥ 0.95 | `flaky` | `SAME_COMMIT_CONTRADICTION` |
| 3 | m ≥ 1 | `unknown` | `CURRENTLY_FAILING` |
| 4 | scoreSensitivity.max ≤ 0.05 and band upper ≤ 0.10 | `stable` | `CONSISTENTLY_PASSING` |
| 5 | F ≥ 1 | `unknown` | `SUSPECTED_FLAKY` |
| 6 | U ≥ 1 | `unknown` | `UNRESOLVED_FAILURES` |
| 7 | Otherwise | `unknown` | `INSUFFICIENT_EVIDENCE` |

`broken` comes before `flaky` because quarantining a test that now fails every time would hide a regression. The score is still reported.

`stable` means no actionable flakiness was found. It does not mean flakiness is impossible.

**Properties, checked for every F + S ≤ 100:**

- `flaky` always needs at least two distinct failures in passable cells and at least one pass. The evidence gate is explicit. The highest score with one failure is 0.898. One failing upload is insufficient (S7). Multiple distinct uploads may come from the same workflow attempt.
- Two failures are enough for 1–16 passes, three for 1–63. With 100 passable-cell observations it takes at least four failures.
- With a single pass, two to five failures give `flaky`, but six or more give `SUSPECTED_FLAKY`: one odd pass among many failures might be the anomaly.
- `stable` needs at least 35 passes with no failures, or 52 passes with one.
- With no earlier passes, `broken` needs nine straight failures. After ten clean passes it needs two.

**Repeated checking on a fixed, growing sequence.** A stable test is re-scored on every upload, which would inflate the error of an ordinary significance test. Here, reaching 0.95 requires the evidence ratio for flaky over stable to exceed 19 × 0.90/0.05 = 342. The chance that this ratio *ever* gets that high for a stable test with failure rate ε is at most 1/342 ≈ 0.3% as evidence accumulates (Ville's inequality). Exact enumeration of the first 100 executions gives 0.02%. The bound assumes independent failures and a growing window. This bound does not apply to sliding windows, outcome-dependent cell selection or maxima across multiple series.

### Outcome transitions

Inside a cell the model treats executions as interchangeable. Every ordering of the same counts then has the same probability under all three explanations, so order cannot change the score. Adding a flip bonus would count the same evidence twice.

Order can hint that something *outside* the code changed. `PPPPPFFFFF` on one commit suggests an external service broke. The engine therefore reports observed flips next to the number expected from random order, 2·f·s/n per cell, as a diagnostic.

### Run-time variability

Not used in the score:

- There is no model for how much a slow run should raise the probability of intermittent *outcomes*.
- Estimating a weight needs labelled data, and the specification cut the logistic combiner that would have used it.
- Durations on shared runners mostly measure the runner. JUnit values are also rounded to whole milliseconds, so fast tests read as 0.

The engine reports the median passing duration and a robust spread, 1.4826 × MAD / median. The spread is `null` below 10 passes or a 10 ms median.

### From series to test

Persist each series independently. Combine them for exactly one repository, test, branch, workflow file and reusable call site (or legacy name), and job: the *comparison scope*. The shared `rollUpTest` requires scoped snapshots and explicit time, and rejects mixed scopes. Applications must call `readTestScores`, which also checks that the snapshots are valid and complete ([Reading scores](#reading-scores)).

**Which environments are current** (HS-209-R2). Two orders exist, and they answer different questions:

| Order | Compares | Decides |
|---|---|---|
| Succession of workflow runs | Numeric run ID only | Which environments the workflow uses now |
| Execution time, then run ID and attempt | When a test ran | Order within one series: its window, commits and failing streak |

The *current cohort* is every environment whose newest run is the newest run of the whole comparison scope. Attempts do not matter here:

- **Partial re-run.** GitHub's "Re-run failed jobs" repeats some legs under the same run ID. Legs that ran only in an earlier attempt stay current.
- **Re-run of an older run.** It never replaces a newer cohort and never brings a retired environment back, however late it executes. Its results still count as evidence within their own series.
- **An environment missing from the newest run** is history. A missing leg has no inferred outcome.

For each series keep the coordinates of its newest run and that run's last execution. Take them from **all** eligible observations in the 90-day horizon, after conflicting cells are removed and *before* the 100-execution cut (HS-209-R4). The cut bounds the statistics, not what the workflow ran: many later re-runs of an old run can push the newest run out of the window without changing which environments are current. With no eligible observations, use the latest observed coordinates, so a new empty environment can yield unknown. A truncated history keeps no coordinates.

**When run IDs are not enough.** GitHub documents run IDs as unique and unchanged by re-runs. That they increase is observed, not promised. The rule trusts them as long as time does not contradict them. Only a re-run should execute after a newer run has. If the *first* attempt of a lower run ID did, either a slow run was overtaken or an ID is wrong. That environment may still be in use, so the test is `unknown` with `RUN_ORDER_CONFLICT` until a later run settles it. `run_number` has a documented order per workflow. The upload does not contain it yet; adding it would make this exception unnecessary.

Example: Linux run 101 was flaky and was replaced by Linux run 102, which passes. Later someone re-runs run 100 on Windows. The cohort is still run 102 and the test stays stable. Linux 101 and Windows 100 are history, and `historicalFlaky` records that an environment was flaky.

Evidence older than 14 days or past its first window expiry cannot authorize a current label. A stale deciding cohort returns `unknown` pending refresh. Incomplete histories also fail closed. If several problems apply, report `HISTORY_TRUNCATED` before `RUN_ORDER_CONFLICT` before `STALE_EVIDENCE`. Historical series counts and prior flaky classifications are exposed as `historicalSeries` and `historicalFlaky` for retained summaries. They cannot supply a current score or quarantine eligibility. A new environment with one pass gives unknown, while 40 clean passes can establish stability in that environment alone.

Among current peers apply broken, flaky, substantive unknown, stable, then insufficient evidence. Break equal priorities by higher score then earlier input index. The maximum current eligible score is a display heuristic. Empty evidence has no ranking score. Only a current flaky decision qualifies. No series counts are pooled.

## Evidence eligibility

### What makes executions comparable

Match repository, test, exact branch, environment fingerprint, workflow identity and job before building SHA cells. The API isolates branches even on the same commit. Keep `variant` opaque and job IDs case-sensitive after trimming and NFC normalization. Use the canonical GitHub workflow path plus optional call ID. Name-only uploads form separate legacy contexts keyed by normalized display name. A display rename leaves path identity intact. A file rename starts a new history. See [ADR-004](004-github-actions-upload.md).

### Rules

| Situation | Rule |
|---|---|
| Passed or failed, step outcome `success` or `failure` | Eligible |
| Skipped | Excluded. Does not use up window space |
| Step outcome `cancelled` or `infrastructure_error` | The whole execution is excluded, passes included. Dropping only the failures would bias results towards stable |
| Step outcome missing (historical runs) | Excluded, as ADR-002 requires |
| `CONTRADICTORY_OUTCOME` (step passed, report shows failures) | Excluded. The report may be stale |
| Partial because of a suite or hook error | Tests in the affected file are excluded. Tests in other files are eligible |
| Partial because of `COUNT_MISMATCH` or `UNEXPLAINED_FAILURE` | Observed results are eligible |
| Test missing from a report | Unknown. Never read as passed, skipped or deleted |
| Empty `variant` | Excluded. The environment is unknown |
| Same upload sent again | Stored once by ADR-002. The engine also removes repeated keys |
| Distinct uploads | Independent executions, including repeats in one job |
| Late or out-of-order arrival | Sorted by `executedAt`, then numeric `runId`, numeric `runAttempt`, code-unit `uploadKey`. Same set, same result |
| Source changed | New SHA, so a new cell. Old and new outcomes are never compared |
| Different file hashes under one SHA | The record contradicts itself. The whole cell is excluded |
| File hash missing | The SHA still defines the cell. The result is marked `commit_only` |
| In-runner retry | Invisible in JUnit. A retried pass looks like a pass, so flakiness is **underestimated**. Documentation should ask users to disable retries |

Excluded executions are counted by reason and returned with the result.

### Window

Deduplicate before filtering by time. Include both boundaries from 90 days before `asOf` through the ingestion clock allowance of 10 minutes after it. Exclude ineligible observations and conflicting cells before taking the most recent 100 eligible executions of the series. The time `asOf` is an explicit input, so a result can be reproduced.

The cut is by execution, not by whole commit. Keeping whole commits could leave a single execution in the window whenever a large older cell did not fit. The cost is that the oldest commit may be cut in half.

Snapshots become stale when the oldest selected observation ages past 90 days, when the observation that gives the cohort coordinates does, or earlier if a source conflict could clear. Refresh due snapshots through `refreshStaleSeries`. Expiry is 90 days after the latest eligible execution, falling back to the latest observation for empty windows and then the scoring horizon if no report is in range. Reads enforce freshness regardless of TTL timing.

### When the answer stays unknown

- No eligible evidence, or too few passes to rule out a 10% failure rate.
- One same-commit contradiction that has not been corroborated.
- The newest commit is failing and has not been shown to be reproducibly broken.
- Earlier commits failed once and were never re-run.

Each has its own reason code, because the useful next step differs. For the last three it is usually "re-run that commit".

### Stopping and selection

Teams re-run failures and stop when they pass. For a fixed θ, the likelihood of what was seen is still θ^F(1−θ)^S up to a constant, because the decision to stop depended only on outcomes already recorded. This argument concerns the observed sequence. It does not establish calibration after selecting passable cells or truncating the history.

What does cause bias is failing commits that are *never* re-run: they leave F, while passing commits stay in S. This pushes the score and `rate` down. U, `scoreSensitivity` and the band's upper limit exist to expose that, and it blocks `stable` when it matters.

## Worked examples

Each cell is (failures, passes). The [appendix](#appendix-reference-calculation) reproduces every row.

**Case 1 by hand: 3 failures, 7 passes.**

```
π_F·L_flaky  = 0.05 × 3!·7!/11!        = 0.05 × 7.5758e-4   = 3.788e-5
π_S·L_stable = 0.90 × 0.001³ × 0.999⁷  = 0.90 × 9.930e-10   = 8.937e-10
π_B·L_broken = 0.05 × 0.999³ × 0.001⁷                       ≈ 5e-23
score = 3.788e-5 / (3.788e-5 + 8.937e-10) = 0.999976
rate  = 4/12 = 0.333,  band = Beta(4, 8) → [0.109, 0.610]
```

| # | Scenario | Score | Rate [95% band] | Label | Supporting evidence |
|---|---|---:|---|---|---|
| 1 | 7 passes, 3 failures | 0.99998 | 0.333 [0.109, 0.610] | **flaky** | F=3, S=7 |
| 2 | 3 passes | 0.0137 | 0.200 [0.006, 0.602] | **unknown**, insufficient | S=3. Low score, wide band |
| 3 | 100 passes | 0.0006 | 0.010 [0.000, 0.036] | **stable** | S=100 |
| 4 | 10 failures | 0.0500 (prior) | 0.917 [0.715, 0.998] | **broken** | m=10, pBroken 0.916 |
| 5 | 1 pass, 1 failure | 0.8978 | 0.500 [0.094, 0.906] | **unknown**, suspected | F=1, S=1. Real contradiction, not corroborated |
| 6a | 1 of 3 failed | 0.8227 | 0.400 [0.068, 0.806] | **unknown**, suspected | F=1, S=2 |
| 6b | 33 of 99 failed | >0.999999 | 0.337 [0.248, 0.431] | **flaky** | Same proportion as 6a, band about a quarter as wide |
| 7 | Node 24: 10 passes | 0.0051 | 0.083 [0.002, 0.285] | **unknown**, insufficient | Separate series |
| | Node 22: 10 failures | 0.0500 | 0.917 [0.715, 0.998] | **broken** | Test level: broken on Node 22, not flaky |
| 8a | 10 passes, then 1 failure on a new commit | 0.0051 | 0.083 [0.002, 0.285] | **unknown**, currently failing | m=1, not reproduced |
| 8b | 10 passes, then 4 failures on a new commit | 0.0051 | 0.833 [0.478, 0.995] | **broken** | m=4, pBroken 0.9999 |
| 9 | Case 1 uploaded twice | 0.99998 | As case 1 | **flaky** | Still 10 executions, not 20 |
| 10a | Commit A 5 passes, B 5 failures, C 5 passes | 0.0051 | 0.083 [0.002, 0.285] | **unknown**, insufficient | B was reproduced, so it belongs to B's code |
| 10b | As 10a, but B failed only once | 0.0051 (upper 0.298) | 0.083 [0.002, 0.385] | **unknown**, unresolved | U=1 |
| 11 | 4 passes and 1 failure, 3 skips, and 3 cancelled executions (2 passed, 1 failed) | 0.6503 | 0.286 [0.043, 0.641] | **unknown**, suspected | Uses 5 executions. Counting the cancelled ones would give 2 of 8 and a wrong `flaky` |
| 12a | Case 1, then 50 passes on later commits | 0.9657 | 0.065 [0.018, 0.137] | **flaky** | F=3, S=57 |
| 12b | Case 1, then 57 passes | 0.9479 | 0.058 [0.016, 0.124] | **unknown**, suspected | First label change |
| 12c | Case 1, then 100 passes | 0.0006 | 0.010 [0.000, 0.036] | **stable** | The old failures have left the window |

Notes:

- **Case 6** is the point of keeping three quantities apart. The failure *rate* is similar, the *band* narrows, and the *evidence* grows.
- **Case 7** merged by commit alone would be 10 of 20 and score above 0.999999. That is the false positive grouping prevents.
- **Case 12**: a rate near ε eventually looks like background noise, so confidence fades before the window clears.

## Sensitivity

| Evidence | ε = 0.0001 | **ε = 0.001** | ε = 0.01 | π_F = 0.01 | π_F = 0.16 |
|---|---:|---:|---:|---:|---:|
| 1 of 2 | 0.989 | **0.898** | 0.470 | 0.628 | 0.970 |
| 1 of 10 | 0.835 | **0.338** | 0.052 | 0.089 | 0.650 |
| 2 of 10 | 1.000 | **0.991** | 0.549 | 0.956 | 0.998 |
| 3 of 10 | 1.000 | **1.000** | 0.978 | 1.000 | 1.000 |
| 3 of 100 | 1.000 | **0.789** | 0.009 | 0.418 | 0.932 |
| 0 of 3 | 0.014 | **0.014** | 0.014 | 0.003 | 0.048 |

*π_F columns use ε = 0.001, with π_S absorbing the change.*

- 3 of 10 stays above 0.8 in every combination tested. The lowest, with both ε = 0.01 and π_F = 0.01, is 0.896.
- One failure is genuinely sensitive to the assumptions. That supports calling it `SUSPECTED_FLAKY` and not deciding.
- ε matters most for tests failing 1–3% of the time.
- Replacing the Beta(1, 1) prior with Beta(½, ½), Beta(1, 4) or Beta(2, 2) moves 1 of 2 only within 0.87–0.91 and leaves 3 of 10 at 1.000.

## What detection can and cannot achieve

These are exact calculations from the model for one test on one commit. **They are not benchmark results.** Each entry is the chance of an "any contradiction" rule firing / the chance of the label `flaky`.

| True failure rate | K = 3 | K = 5 | K = 10 | K = 20 | K = 100 |
|---:|---:|---:|---:|---:|---:|
| 0.1% (background) | 0.003 / 0.000 | 0.005 / 0.000 | 0.010 / 0.000 | 0.020 / 0.000 | 0.095 / 0.000 |
| 1% | 0.03 / 0.00 | 0.05 / 0.00 | 0.10 / 0.00 | 0.18 / 0.00 | 0.63 / 0.02 |
| 5% | 0.14 / 0.01 | 0.23 / 0.02 | 0.40 / 0.09 | 0.64 / 0.08 | 0.99 / 0.74 |
| 10% | 0.27 / 0.03 | 0.41 / 0.08 | 0.65 / 0.26 | 0.88 / 0.32 | 1.00 / 0.99 |
| 30% | 0.63 / 0.19 | 0.83 / 0.47 | 0.97 / 0.85 | 1.00 / 0.96 | 1.00 / 1.00 |
| 50% | 0.75 / 0.38 | 0.94 / 0.78 | 1.00 / 0.98 | 1.00 / 1.00 | 1.00 / 1.00 |

- `flaky` trades recall at small K for far fewer false alarms. Over 100 executions, a contradiction rule fires on about 9.5% of perfectly stable tests at ε = 0.001. That is about 47 in a 500-test suite.
- Nothing is hidden. The missed cases with one contradiction are reported as `SUSPECTED_FLAKY`.
- Flakes below about 3% are mostly invisible within 100 runs.
- **A test run once per commit can never be labelled flaky.** Re-runs supply the evidence. Most teams already re-run failures, but one that never does will see `UNRESOLVED_FAILURES`.

## Baseline detector

> A test fails and later passes on a re-run without relevant source changes.

**B1, the headline baseline.** Within one cell, some eligible execution failed and a later one passed.

- A **re-run** is a different stored execution of the same series on the same SHA, later in the sort order above. It may be a higher `runAttempt` or an independent execution. A repeated upload is not a re-run.
- Different SHAs are never a re-run, **even if the test file's hash matches**. An unchanged test file does not show that the code it tests was unchanged.

| Evidence for the fail → pass pair | Baseline result |
|---|---|
| Same SHA, and both executions have the same test-file hash | `flagged` |
| Same SHA, hash missing on either side | `unverified` |
| Same SHA, different hashes | Cell excluded |
| Executions repeated, but never fail → pass | `not_flagged` |
| No commit was executed twice | `no_reruns` |

A SHA identifies every *tracked* file, so it is real evidence. A missing hash means the working copy was not confirmed. The file may have been modified or generated, or line endings may have changed at checkout, which is common on Windows. If Git could not identify the checkout, the SHA itself is only GitHub's claim. The engine therefore reports `unverified` and does not assume "unchanged".

**B2, a stronger baseline.** Any cell with both a pass and a failure, in either order. It guards against beating a weak opponent.

**Fairness.** Production always preserves the four B1 statuses. The following mappings apply only to future evaluation. Both detectors receive the same eligible executions, window and cells from the same function. The evaluation runs them under two source policies, always paired:

| Policy | Baseline | Scorer |
|---|---|---|
| `commit` (production default) | `unverified` counts as flagged | Uses all eligible executions |
| `verified` | Only `flagged` counts | Uses only executions with a file hash |

In production, a scorer result resting on unconfirmed hashes carries `sourceEvidence: "commit_only"`.

## Evaluation protocol for Stage 3

The evaluation is deferred. HS-207 uses only the sanitized reference reports for regression. Held-out runs remain reserved.

**HS-301 (28 Dec 2026):** carried out as planned here. See the [results](../../eval/results.md), [methodology](../../eval/methodology.md) and [frozen protocol](../../eval/protocol.md). Seeds 3000000–3000399 are now used. A later model version needs new ones.

### Data separation

| Seeds | Use |
|---|---|
| 1052026–1052075 (HS-105 reference) | Not eligible for evaluation. Already inspected |
| 4000000–4000001, 5000000–5000199 | Not eligible. Verification and exploratory |
| 2000000–2000199 | Development: cohorts 0–9, 20 seeds each. For checking the harness |
| 3000000–3000399 | Held out: cohorts 0–19, 20 seeds each. Generated once, after the freeze |

**Freeze first.** Before any held-out seed runs, commit the parameters, model version, harness code, metrics and success criteria. If a held-out result leads to any change, those cohorts become exploratory and new ones are allocated.

**Leakage controls.** The scorer sees only sanitized JUnit and allowlisted metadata, through the shared parser. Labels are joined by a separate step after predictions are written to disk. Seeds, modes, mechanisms, suite names and zoo source never reach the scorer. Fixed placeholder `variant`, `workflow` and `job` values are used.

**Disclosure.** While preparing this ADR I read the zoo's README. It states the class counts and that flaky cases failed 18–56% of the time in the reference run. I did not open the labels, per-test counts, evaluation files or test source. No parameter uses these facts: the prior for flaky is 0.05, although the zoo's share is 30%.

### Measurements

- **Budgets.** Use the first K = 3, 5, 10 and 20 executions of each cohort, so budgets are nested.
- **Two operating points, fixed now.** *Flagged*: label `flaky`. *Flagged or suspected*: also `SUSPECTED_FLAKY`. Compare both with B1 and B2.
- **Confusion matrix.** True stable, broken and flaky against predicted stable, broken, flaky and unknown. Unknown is its own column. For detection it counts as "not flagged".
- **Precision, recall, F1.** Pool counts over tests and cohorts. If nothing was flagged, precision is "undefined", not 0 or 1.
- **PR-AUC.** Average precision over distinct `score` values, with ties grouped, computed per cohort and then averaged. B1 and B2 are yes/no rules, so each is one point on the plot.
- **Unconditional recall.** Flaky tests flagged ÷ all flaky tests.
- **Conditional recall.** Flaky tests flagged ÷ flaky tests that showed both outcomes in their K executions. The first measures usefulness, the second measures the detector. Always publish both.
- **Fragmented history.** Relabel the same executions as 10 commits × 2 runs, and 20 commits × 1 run. The truth does not change, so this shows what realistic history costs each detector.
- **Injected failures.** Freeze ground truth independently of all detectors before generating outcomes. Record the underlying test class, mechanism and injected event separately. For infrastructure noise, turn passes into failures at probability 0, 0.001 or 0.01 with a recorded seed. Keep the underlying test label unchanged. Separate genuine test intermittency experiments with independently assigned causes from these infrastructure faults. Report each arm separately, including false alarms on non-intermittent tests. Known cancelled and infrastructure-error steps remain ineligible.

### Confidence intervals

**The sampling unit is the test, not the execution or the test × cohort pair.** Twenty cohorts of 40 tests are not 800 independent tests.

- Use a two-way bootstrap: resample tests within each true class, and independently resample cohorts. Use 10,000 resamples, percentile 95% intervals and a recorded seed.
- Use the same resamples for every detector, and report the interval of the *difference*.
- When a result is perfect the bootstrap collapses to a point. Report an exact Clopper–Pearson interval over tests instead.

The zoo is small. Detecting 12 of 12 flaky tests gives an exact 95% interval of [0.735, 1]. No false alarms among 28 negatives still allows a false-alarm rate up to 12.3%. At 5% prevalence, precision could then be well below half. **The zoo cannot certify high real-world precision.**

### An expected and unflattering result

On the zoo without injected noise, **no detector can beat B2 at the same precision.** Stable and broken cases are deterministic, so seeing both outcomes *proves* flakiness. A flaky test that has only passed looks exactly like a stable one. The scorer's `flaky` label requires corroboration, so at K = 10 it will probably have **lower** recall than the baseline. The advantage it is designed for appears only when stable tests sometimes fail for unrelated reasons. The injected-noise arm tests that.

### Limits of synthetic data

- Ten of twelve flaky mechanisms are simulated with seeded randomness. Rates are high compared with real flakes.
- One seed drives a whole execution, so tests in one execution are not strictly independent.
- One machine, one commit, no real infrastructure failures, and 30% flaky.
- Report precision re-weighted to 1%, 5% and 16% prevalence, marked as an extrapolation.

### External validation

1. **Pilot repositories.** Three to five real projects, with flagged tests judged by their maintainers. Measures precision only.
2. **Node.js core.** The `.status` files and the [nodejs/reliability](https://github.com/nodejs/reliability) reports. These mostly record failures, so check first whether passes per commit can be recovered. Without passes, the scorer cannot be run on them.
3. **Dedicated re-runs.** Re-run a real project's suite many times on one commit. This gives the cleanest real-world truth.

Report these separately from the zoo. Never pool them.

## Computational complexity

For N executions loaded, T tests in the upload and window W = 100:

- **Time** is O(N·T) to read outcomes, up to O(N log N) per test to sort before the cut and about 60·W steps per band limit. Baseline pair search costs at most O(W²).
- **Memory** is O(T·N) compact results plus run metadata and file proof. The service bounds identity chunks and source bytes and materializes one test at a time.
- **Measured:** 500 scores and 1,000 band limits took 75 ms in an unoptimized script on a laptop. This only shows the order of magnitude.
- **Database transfer (estimate):** 100 runs of 500 tests is about 2.4 MB per re-score, or about 340 MB a week at 20 uploads a day. Atlas Free allows 10 GB per rolling 7 days. Handling all pending uploads of one series together reduces this.

### HS-207 independent checks

For all 5,151 pairs with F + S ≤ 100, multiply the hypothesis weights by a common factor to get integer weights `18·D·999^S`, `D·999^F`, `1000^(F+S)`, with `D = (F+S+1)·choose(F+S,F)`. This follows by cancelling the shared prior factor 0.05 and clearing both likelihood denominators. The priors sum to one. For each additional streak of length m, use the exact predictive product of (F+i)/(F+S+1+i) from i=1 to m. Comparing the compiled library against Python rational arithmetic and SciPy 1.18.1 `betaincinv` gave maximum absolute differences of 1.06×10⁻¹⁴ for scores, 3.75×10⁻¹⁴ for 176,851 breakage probabilities and 5.45×10⁻¹⁵ for interval endpoints. The TypeScript implementation uses log-factorials through 256, log-sum-exp and 60 bisections on the binomial tail. No runtime math dependency is required.

### HS-207 local timing

Node 24.12.0 on Windows x64, Intel Core i5-13420H, 12 logical processors and 15.7 GiB usable RAM. Each single-threaded batch ran selection, scoring, both quantiles, diagnostics and B1/B2 for 500 series with the same prebuilt chronological input. Each ten-execution commit began with one failure followed by nine passes, with matching hashes and durations cycling from 10 to 22 ms. Only the newest 100 eligible executions enter scoring. After five warm-up batches, `performance.now()` measured 30 batches per size. The median averages observations 15 and 16 and p95 uses the 29th sorted observation. Input construction, MongoDB and network time are excluded.

| Input executions per series | Median per 500 | p95 per 500 |
|---:|---:|---:|
| 10 | 14.67 ms | 17.23 ms |
| 100 | 91.74 ms | 102.20 ms |
| 400 | 167.46 ms | 193.20 ms |

## Persistence boundary

[HS-208-R1](../reviews/hs-208-r1-remediation.md) defines the HS-209 worker contract. Claim a durable generation before reads. Use primary majority reads, majority writes, and a monotone selection horizon. Each generation recomputes up to 50 pending uploads from authoritative evidence. Persist every affected identity, recheck the generation, then remove markers only for captured runs covered by those writes. Retry conflicts from a fresh claim. This works on a standalone server.

HS-209 changes three points ([ADR-003](003-queue-and-worker.md)):

- **Scoring time** comes from the MongoDB server. A supplied time more than ten minutes away is rejected before anything is written (`CLOCK_SKEW`). A stored horizon beyond that tolerance fails as `HORIZON_POISONED` and needs `reset-series`.
- **The ownership check** before clearing markers is a majority write, not a read, so a former primary cannot pass it.
- **A score left by a purged epoch** is deleted when it blocks a write, after the current claim is confirmed. Only documents whose epoch differs from the current one are removed.

HS-209-R2 adds two:

- **Clearing a marker** also requires that the run's `scoringRevision` is the one the batch read. A reset gives every retained run a new revision, so an older batch cannot answer a newer request.
- **Obsolete scores that never block a write** are found and deleted by the reconciler. Until then readers skip them.

### Reading scores

`readTestScores` in [read.ts](../../apps/api/src/scoring/read.ts) is the only supported way to list, rank, count or act on scores. A stored classification on its own is not an answer. Each test gets one status per comparison scope:

| Status | Meaning | Label, score, quarantine |
|---|---|---|
| `current` | Every accepted report of this scope has been scored, and the evidence is fresh | As scored |
| `pending` | A report of this scope waits, is being rebuilt, or changed during the read | Withheld |
| `incomplete` | `HISTORY_TRUNCATED` or `RUN_ORDER_CONFLICT` | Withheld |
| `historical` | `STALE_EVIDENCE` | Withheld |
| `unavailable` | No valid score, or a purge is unfinished | Withheld |

"Withheld" means `unknown`, `null` and `false`. The last known label is still returned under `previous`, marked as history. Filters, order, counts and pages are applied after these checks.

A waiting report counts for its whole scope, including environments that have no score yet, because it may start a new cohort. Reports isolated for an implausible future date do not count.

**Consistency.** Read series revisions, then requests, then scores, then revisions again. Any upload acknowledged before the requests were read is contained in the scores read after them. A batch confirms its claim after writing scores and before acknowledging, and a reset removes the series state before its scores, so every relevant change also changes a revision. Both revision sets cover the whole repository and are compared in both directions (HS-209-R4):

- A series that was read and changed marks its scope.
- A series that appeared or vanished has no known scope, so it marks the whole repository. Rows of a series that appeared are skipped by this attempt, so ignoring it would answer from the older environments alone.

If anything is marked, repeat the whole read before counting, filtering or paging. There are at most four attempts. After repeated changes report the affected scopes, or everything, as `pending`.

A waiting report and its scope are read in one operation, so a report that expires meanwhile cannot hide the others. Two snapshots cannot show a series that was both created and removed between them. That needs a purge or reset to finish within one read, and both are [disabled in production](../operations/production-checklist.md).

The answer holds for its `asOf`. Read again immediately before acting on it.

Select up to 64 identities through the test-key multikey index. For more, read the whole series once through `series_recent` and keep the wanted identities in the worker; filtering thousands of keys on the server took 47 times longer in the [HS-209 benchmark](../reviews/hs-209-implementation.md#performance). Both paths select the same reports and give the same result. The cursor fetches 32 filtered or 8 whole reports at a time and projects matching results, identifiers, warnings, file proof and suite-error paths. Failure text stays in MongoDB. Check all eligible hashes across the 90-day horizon, including repeated all-pass cells and observations beyond the latest 100. A registry path of 512 characters cannot establish file proof. Apply the same display limit to suite-error paths.

Bound each scan by 50 MiB of source BSON plus the crossing report and cursor buffering. Split oversized groups to isolate sparse tests. Record `history.complete` and per-test `scannedReports`. On individual overflow, suppress partial evidence, store unknown with `HISTORY_TRUNCATED`, and acknowledge after durable success. ADR-003 describes the queue and timers.

## Limitations

1. **History resets when the environment fingerprint changes.** `variant` includes the OS kernel release and the exact Node version. Hosted runner images update regularly, and each update starts a new, empty series. The scorer stays correct but returns to `unknown` more often. This is the most important practical limitation. See decision 5.
2. **Correlated failures.** One outage affects many tests. One workflow run can include several uploads. The model assumes they are independent.
3. **Low-rate flakes** are often missed, and in-runner retries hide flakes altogether.
4. **Unexplained failures are not a separate class.** "Flaky" includes tests whose environment is unreliable.
5. **Branches have separate current labels.** A newer feature branch cannot hide a broken `main`.
6. **The labels can flicker** near a threshold. v1.0 accepts this and adds no smoothing.
7. **ε is an argued value, not a measured one.** Re-estimate it from pilot data and publish any change as a new model version.
8. **Client clocks order the timeline.** A wrong clock can misplace executions, but cannot create a contradiction.

## Specification conflicts

HS-207 applied the approved corrections below to the spec and ADR-002. The table preserves the original conflicts.

| # | Source text | Problem | Proposed correction |
|---|---|---|---|
| 1 | Brief §7: the score is an estimate of the failure rate | An always-failing test has the highest failure rate and is not flaky | Score = probability of intermittency. Report the rate separately |
| 2 | Spec §5: "1 flip in 3 runs vs 10 flips in 100 runs: similar centre" | The rates are 33% and 10%. The centres are 0.40 and 0.11, so they are **not** similar | "**1 failure in 3 runs vs 33 in 99**: similar failure-rate centre, much wider band for 3 runs." Results: 0.400 [0.068, 0.806] and 0.337 [0.248, 0.431] |
| 3 | Brief §7: combine run-time variability and flip pattern | Neither has a justified weight | Report as diagnostics only |
| 4 | Spec §7: "Beat the baseline rule on F1 at K = 10" | Cannot reasonably be promised on the zoo, for the reason given above | "Report paired differences from B1 and B2 with 95% intervals, at both operating points. With injected noise, produce fewer false alarms than B1." |
| 5 | Spec §7: "Zoo history vs the 50-run ground truth" | The truth is the assigned labels. The 50 runs are observations, already inspected | "Held-out zoo cohorts vs assigned labels" |
| 6 | Spec F4: "score with uncertainty band" | The band belongs to the failure rate | "Flakiness score, plus failure rate with a 95% band" |
| 7 | ADR-002: group by `(sha, variant)` | Two jobs with different setup can share a `variant` | Add `workflow` and `job` |
| 8 | ADR-002: results in partial runs "may be scored" | Cancelled and infrastructure-failed runs are unreliable | Exclude them as set out above |

**Accepted as written:** "3 of 10 above 0.8", "never failed in 3 runs", "fails every run on a commit", "same upload twice" and "failure only after the test file changed". An entirely failing history is never labelled flaky. It is labelled broken once there is enough evidence. On a new failing commit, earlier passable cells may still support flaky until the breakage rule takes precedence.

## Technical lead decisions accepted for HS-207

| # | Decision | Resolution |
|---|---|---|
| 1 | Adopt model B, with score, rate and band as separate values? | Yes |
| 2 | Accept the parameter table? | Yes, frozen as model version 1 |
| 3 | Should one same-commit contradiction be `flaky`, or `unknown` with `SUSPECTED_FLAKY`? | `unknown`. Setting τ_F to 0.80 would flag 1 of 2 and 1 of 3, and would lose S7 |
| 4 | Add `workflow` and `job` to the comparison key? | Yes |
| 5 | Remove the kernel release from the fingerprint, and reduce Node to its major version? | Deferred to a separate ticket. Retain the existing fingerprint in HS-207 |
| 6 | Approve specification corrections 2 and 4? | Yes |
| 7 | Treat a missing file hash as `unverified` in the baseline? | Yes |
| 8 | Reserve held-out cohorts 0–19 and add the injected-noise arm? | Yes |

## Consequences

**Easier:** every result can be explained with a few counts. `unknown` comes with a next step. Scores can always be recomputed from stored runs.

**Harder:** "unknown" will be common at first, and the dashboard must present it as an answer and not as an error. Published zoo results may favour the simple baseline.

**Revisit if:** pilot data gives a measured ε, the fingerprint changes, or labelled real-world data can justify a weight for run time.

## Appendix: reference calculation

Python 3, standard library only. Scores use exact fractions. It reproduces the worked examples and is the source of the HS-207 expected values. I checked the bands against SciPy, and an independent JavaScript version in ordinary floating point agreed with all values to within 1e-13.

```python
from fractions import Fraction as Q
from math import comb, factorial as f
E, PS, PB, PF = Q(1, 1000), Q(90, 100), Q(5, 100), Q(5, 100)
beta = lambda a, b: Q(f(a - 1) * f(b - 1), f(a + b - 1))
fl = lambda F, S: PF * beta(F + 1, S + 1)
st = lambda F, S: PS * E**F * (1 - E)**S
br = lambda F, S: PB * (1 - E)**F * E**S
score = lambda F, S: fl(F, S) / (fl(F, S) + st(F, S) + br(F, S))

def p_broken(F, S, m):
    if m == 0: return Q(0)
    wF = fl(F, S) / (fl(F, S) + st(F, S))
    not_broken = (1 - wF) * E**m + wF * beta(F + m + 1, S + 1) / beta(F + 1, S + 1)
    return PB * (1 - E)**m / (PB * (1 - E)**m + (1 - PB) * not_broken)

def quantile(p, a, b):                       # integer a, b: Beta CDF is a binomial tail
    n, lo, hi = a + b - 1, 0.0, 1.0
    for _ in range(100):
        x = (lo + hi) / 2
        if sum(comb(n, j) * x**j * (1 - x)**(n - j) for j in range(a, n + 1)) < p: lo = x
        else: hi = x
    return (lo + hi) / 2

def series(*cells):                          # (failures, passes) per commit, oldest first, one branch
    m, i = 0, len(cells)
    while i and cells[i - 1][1] == 0: i -= 1; m += cells[i][0]
    F, S = sum(c[0] for c in cells if c[1]), sum(c[1] for c in cells)
    U = sum(c == (1, 0) for c in cells[:i])
    s, up, pb = float(score(F, S)), max(float(score(F+k, S)) for k in range(U+1)), float(p_broken(F + U, S, m))
    hi = quantile(.975, F + U + 1, S + 1)
    if m >= 2 and pb >= .90: k = "broken"
    elif F >= 2 and S >= 1 and s >= .95: k = "flaky"
    elif m: k = "unknown CURRENTLY_FAILING"
    elif up <= .05 and hi <= .10: k = "stable"
    else: k = "unknown " + ("SUSPECTED_FLAKY" if F else "UNRESOLVED_FAILURES" if U else "INSUFFICIENT_EVIDENCE")
    a, b, c = (m, 0, m) if k == "broken" or S == 0 else (F, S, F + U)
    return dict(F=F, S=S, U=U, m=m, score=round(s, 10), sensitivity=(round(min(float(score(F+k, S)) for k in range(U+1)), 10), round(up, 10)), pBroken=round(pb, 10), label=k,
                rate=round((a + 1) / (a + b + 2), 6), band=[round(quantile(p, x + 1, b + 1), 6) for p, x in ((.025, a), (.975, c))])

print(series((3, 7)))                     # case 1
print(series((0, 3)))                     # case 2
print(series((0, 100)))                   # cases 3, 12c
print(series((10, 0)))                    # cases 4, 7 (Node 22)
print(series((1, 1)))                     # case 5
print(series((1, 2)), series((33, 66)))   # case 6
print(series((0, 10)))                    # case 7 (Node 24)
print(series((0, 10), (1, 0)))            # case 8a
print(series((0, 10), (4, 0)))            # case 8b
print(series((0, 5), (5, 0), (0, 5)))     # case 10a
print(series((0, 5), (1, 0), (0, 5)))     # case 10b
print(series((1, 4)))                     # case 11
print(series((3, 7), (0, 50)))            # case 12a
print(series((3, 7), (0, 57)))            # case 12b
```
