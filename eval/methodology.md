# How the detector was evaluated

A short technical report on HS-301. Numbers are in [results.md](results.md), rules in [protocol.md](protocol.md).

## Question

Given K runs of a test suite, which tests does Heisenscope call flaky, how often is it right, and is it better than a rule anyone could write in ten lines?

The two rules are B1, "failed, then passed on the same commit", and B2, "both outcomes on the same commit".

## Design

```
labels ──────────────────────────────────────────┐
                                                 ▼
zoo runs → sanitized JUnit → detector process → predictions → evaluation → results
                             (cannot read labels)  (hashed)
```

| Risk | Control |
|---|---|
| Labels leak into the detector | It runs in a separate process under Node's permission model. It checks at startup that labels, manifests and results are unreadable, and refuses to run otherwise. Test names become hashed keys before scoring |
| Tuning on the test set | Model, parser, harness and protocol were hashed and committed before seeds 3000000–3000399 ran. The collector refuses to run them otherwise, and refuses a second time |
| Unequal comparison | The model and both baselines read one evidence object, with the same exclusions and window |
| Pretending repeated runs are new tests | Intervals resample the 40 tests and the 20 cohorts. 16,000 outcomes never count as 16,000 samples |
| Errors in the harness | A second implementation in Python, with exact fractions and its own XML reading, recomputes all 368 point estimates and counts of the benchmark |

## Three experiments, never pooled

1. **Held-out zoo.** 40 synthetic Jest tests with assigned labels, 400 new executions. Clean: stable tests never fail.
2. **Zoo with noise.** The same outcomes with 0.1% or 1% of passes turned into failures that nothing marks as infrastructure. The label describes the test, so a stable test hit by noise remains stable.
3. **Simulation.** 200 repositories with stable, broken, regressing and intermittent tests, under independent faults and whole-run outages. It adds what the zoo lacks: many non-flaky tests, low failure rates and correlated failures.

A fourth study compares with [published findings on real projects](realworld/results.md).

## Why the clean benchmark cannot favour the model

If stable tests never fail, one contradiction proves flakiness, and B2 is the best possible rule. The model asks for a second contradiction, which can only cost recall there. ADR-005 said so before any measurement, and the results agree. The caution pays only when healthy tests sometimes fail for other reasons. Experiments 2 and 3 measure how much, at noise rates chosen by us.

## Reading `unknown`

`unknown` is an answer: the evidence does not settle it. For detection it counts as "not flagged", so an unknown flaky test is a miss. Coverage is reported next to accuracy so that a high share of right labels cannot hide a low share of labels.

`SUSPECTED_FLAKY` is one contradiction. As its own operating point it behaves almost exactly like B2, with B2's recall and B2's false alarms. That makes it a hint for a person, not grounds for quarantine.

## Intervals

- Percentile bootstrap with 10,000 resamples. The same resamples serve every detector, so differences are paired.
- A perfect score gives a bootstrap interval of zero width, which would be false confidence. There the exact Clopper–Pearson interval over tests is given: 12 of 12 flaky tests found means at least 73.5%, and no false alarm among 28 tests still allows 12.3%.
- A perfect F1 and a difference that is always zero get no interval.
- With 12 flaky tests a percentile bootstrap tends to be somewhat too narrow.
- Intervals in the noise arms cover sampling, not the choice of noise rate.

## What the results support

- Model v1 is a **conservative** detector. For quarantine, where a false alarm hides a real bug, its `flaky` label is the safer signal when CI is noisy.
- For **finding candidates early**, a single contradiction is better. The product already shows it as "suspected".
- It is **not** shown that the model beats a simple rule in general, or that any precision figure holds for real projects.

## Leads for a later model version

Not acted on, because v1 is frozen and these cohorts are now used up for tuning:

- After about 100 runs, tests that fail 1% of the time are often called `stable`. The label's wording should not promise more than "no actionable flakiness".
- False alarms grow with long histories when real noise is above the assumed 0.1%. An ε measured from pilot projects matters more than any other parameter.
- With two runs per commit, a flaky test that happens to end in several failures can be labelled `broken`.

A new version needs new held-out seeds.
