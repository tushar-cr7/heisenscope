# HS-301 evaluation protocol

**Frozen before any held-out seed was executed.** The hashes of this file, the model, the parser and the harness are in [freeze.json](data/manifests/freeze.json), and `collect-zoo.ts` refuses to run the held-out seeds unless they match the committed versions. This protocol carries out the Stage 3 plan in [ADR-005](../docs/adr/005-scoring.md#evaluation-protocol-for-stage-3). Points the ADR left open are marked **(set here)**.

## What is tested

Scoring model v1 exactly as in release candidate `9735a996c2d36fe4ac89f650ec2482f765a1aa83`: ε = 0.001, priors 0.90 stable, 0.05 broken, 0.05 flaky, thresholds 0.95 flaky, 0.90 broken, 0.05 stable, at least two contradictions, a window of 100 executions. Nothing is tuned here, whatever the result.

| Name in the results | Rule |
|---|---|
| Model: flagged | Label `flaky` |
| Model: flagged or suspected | Label `flaky`, or reason `SUSPECTED_FLAKY` |
| B1 | A failure followed by a pass on the same commit |
| B2 | A pass and a failure on the same commit, in either order |

All four read the same evidence object from `selectEvidence`: same executions, same exclusions, same window. B1 counts `unverified` pairs under the `commit` source policy and not under `verified`. Both policies are run.

## Data

| Seeds | Status |
|---|---|
| 1052026–1052075 | Original reference. Inspected, never used here |
| 4000000–4000001, 5000000–5000199 | Verification and exploration. Never used here |
| 2000000–2000199 | Development, 10 cohorts of 20. Used to check this harness. Results are published as development only |
| **3000000–3000399** | **Held out, 20 cohorts of 20. Generated once, after the freeze** |

- **Source.** Flaky Zoo at public commit `b4d61ad11afec60207f88475387ee3fd9cc36c87`, dataset 1.0.0, labels SHA-256 `0ab1ce34…02bd`: 24 stable, 4 broken and 12 flaky tests. Executed in a separate clean clone. The published repository is not touched.
- **Invalid executions** are not replaced or repeated. If any occurs, collection stops and the cohort is reported as incomplete. **(set here)**
- **Independence.** There are 40 test identities. 400 executions give 16,000 outcomes, not 16,000 tests.

## Keeping labels away from the detector

1. Detector input holds an opaque cohort ID, position, commit, step outcome, test-file blob IDs and sanitized JUnit. It holds no seed, mode, experiment ID or label.
2. The shared parser turns names into hashed test keys. The scorer receives keys and outcomes only.
3. Detection runs in its own process under Node's permission model. It can read the code and one input file. It checks at startup that labels, results and manifests are unreadable, and stops otherwise.
4. Predictions are written and hashed before the evaluation step opens the labels.

Executions get a logical clock of one per hour, so a result cannot depend on when it was produced. **(set here)**

## Budgets and histories

K = 3, 5, 10 and 20: the first K executions of each cohort, all on one commit. Budgets are nested.

Secondary views, on the same executions:

- **Fragmented history** at K = 20: 10 commits × 2 runs and 20 commits × 1 run.
- **Long history**, K = 100: five consecutive cohorts joined, giving four histories. The model needs at least 35 passes to say `stable`, so at K ≤ 20 it never can. **(set here)**

## Measures

- **Detection.** Flaky is positive. Stable and broken are negative. Counts are pooled over tests and cohorts.
- **`unknown` is never a flag.** An unknown flaky test is a miss. An unknown stable test is a true negative for detection, and it also counts against coverage.
- **`SUSPECTED_FLAKY`** has its own operating point and is never merged into the headline one.
- **Precision** without any flag is undefined, not 0 or 1.
- **Unconditional recall** divides by all flaky tests. **Conditional recall** divides by those that showed both outcomes within K executions. Both are always given.
- **PR-AUC** is average precision over distinct score values with ties grouped, computed per cohort and then averaged. B1 and B2 are yes/no rules and have no curve.
- **Confusion matrix.** True stable, broken, flaky against predicted stable, broken, flaky, unknown.
- **Coverage** is the share of histories with any label other than `unknown`, with the accuracy of those labels.
- **Precision at 1%, 5% and 16% prevalence** is extrapolated and marked so.

## Intervals

The sampling unit is the test.

- **Zoo.** Two-way bootstrap: tests resampled within each true class, cohorts resampled independently. 10,000 resamples, percentile 95%, seed `HS-301/bootstrap/v1`. Every detector uses the same resamples, and differences are paired.
- **Perfect results.** The bootstrap collapses to a point, so an exact Clopper–Pearson interval is given instead. Its units are tests: 12 for recall, 28 for false alarms, distinct flagged tests for precision, distinct mixed flaky tests for conditional recall.
- **No interval** is printed where none is justified, such as a perfect F1 or a difference that is always zero.
- **Undefined resamples** are dropped and counted.

## Injected failures: separate experiments, never pooled with the benchmark

**Arm A, zoo with noise.** Passes in the recorded held-out outcomes are turned into unmarked failures with probability 0.001 or 0.01. Each rate has 50 noise replicates. The files with the original evidence are only read. The assigned label stays: a stable test hit by noise is still stable. Replicates are averaged inside a test × cohort cell and do not add sample size.

**Arm B, simulation (set here).** The zoo has only 28 negatives, so a second population has 200 repositories of 40 tests. Classes are assigned and written before any outcome is drawn, then shuffled so an ID says nothing.

| Cause | Per repository | Truth |
|---|---:|---|
| Stable | 30 | Never fails by itself |
| Broken | 2 | Always fails |
| Regression | 3 | Passes, then always fails from commit 2, 3 or 4. Counted as stable until that commit is inside the budget |
| Intermittent | 5 | Fails independently with probability 0.01, 0.05, 0.10, 0.30 or 0.50, one test each |

There are 5 executions per commit, up to 100. The same genuine outcomes run under five regimes:

| Regime | Fault |
|---|---|
| `none` | None |
| `iid-0.001`, `iid-0.01` | Each pass fails independently with that probability |
| `outage-unmarked` | 2% of a repository's executions have an outage, in which each passing test fails with probability 0.5. The report looks like ordinary failures |
| `outage-marked` | The same outages, with the step reported as `infrastructure_error` |

Seeds: `HS-301/injection/evaluation/v1`. Whole repositories are resampled for intervals, because an outage hits many tests at once.

## Criteria

"Supported" means the whole 95% interval of the paired difference in false-positive rate, model flagged minus B1, lies below zero.

| ID | Claim |
|---|---|
| **C1, primary** | Arm A, 1% noise, K = 10: fewer false alarms than B1 |
| C2a–c | Arm A: 1% noise at K = 20; 0.1% noise at K = 10 and K = 20 |
| C3a–c | Arm B, K = 20: `iid-0.001`, `iid-0.01`, `outage-unmarked` |

The secondary claims carry no multiplicity correction. On the clean zoo there is **no** claim to test: ADR-005 already shows that nothing can beat B2 there at equal precision, and that the model will probably have lower recall. The paired differences are reported either way.

## What was known at the freeze

- The full pipeline ran on the development seeds first. All seven criteria held there, and the model had lower recall than B1 and B2 at K = 3, 5 and 10. The held-out run is therefore a confirmation on new seeds, not a surprise.
- I read the zoo's documentation, labels and harness while building this. The model was committed before that, and its files are checked against the release candidate.
- Zoo outcomes are a function of the seed and public source, so "held out" means not executed or looked at, not unknowable.
- Arm B's intermittent tests follow the same kind of process the model assumes. That favours the model. Outages and 1% noise break its assumptions.
- After the freeze only presentation may change: `report.ts`, the charts and prose. Any change to a frozen file makes these cohorts exploratory.
