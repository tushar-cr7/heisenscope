# Project description

Every number comes from [eval/results.md](../../eval/results.md). The conditions belong to the numbers: see [what can be claimed](../../eval/resume-summary.md), including the list of things not to claim.

## One paragraph

**Heisenscope** is a flaky-test detector for Jest and Vitest suites on GitHub Actions, written in TypeScript. A GitHub Action uploads JUnit reports to an Express API backed by MongoDB, a BullMQ worker scores each test with a Bayesian model, and a React dashboard shows the evidence behind every label. A named operator can quarantine a flaky test, which keeps running and being recorded. On a pre-registered synthetic benchmark with 1% injected CI noise, the model reached 99% precision and 91% recall after 10 runs, against 85% and 98% for a fail-then-pass rule.

## Resume bullets

- Built a flaky-test detection service in TypeScript (Express, MongoDB, BullMQ, React) with two GitHub Actions, per-repository tokens and an operator-controlled quarantine that leaves a failure standing whenever evidence or authorization is uncertain.
- Designed a Bayesian score that separates flaky from broken and stable tests. With 1% unmarked noise it cut false alarms from 7.4% to 0.3% against a fail-then-pass rule after 10 runs, at a cost of 7 points of recall.
- Evaluated it under a protocol frozen before the held-out run, with the detector unable to read the labels and a second implementation in Python reproducing the benchmark's counts and rates.

## Have ready in an interview

- On clean data the simple rule finds more flaky tests (98% against 90% at 10 runs). The model's advantage appears only with noise.
- The benchmark has 40 synthetic tests, 12 of them flaky.
- The service is not deployed, and no language model has been measured.
- How you used AI tools, what you decided yourself and what you checked. The README states this in [Development Approach](../../README.md#development-approach); be ready to give examples.
