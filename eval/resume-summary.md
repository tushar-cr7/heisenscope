# What can be claimed

Every number is measured and comes from [results.md](results.md). Keep the conditions with the numbers: without them several statements become false.

## Resume bullets

- **Built and evaluated a Bayesian flaky-test detector (TypeScript, Node.js)** on a pre-registered synthetic benchmark. It flagged 90% of flaky test histories after 10 CI runs with no false alarms (12 flaky and 28 non-flaky tests, 20 held-out cohorts).
- **Cut false alarms from 7.4% to 0.3%** compared with a fail-then-pass rule when 1% of passing results were turned into unmarked infrastructure failures (10 runs per test), at a cost of 7 points of recall.
- **Designed an evaluation harness with enforced label isolation**: hash-frozen protocol, detector sandboxed from the labels, paired two-way bootstrap intervals, and a second implementation in Python that reproduces all 368 benchmark counts and rates.

- **Compared the detector with published findings on 63 open-source Jest projects**: every project it flagged after 20 runs (7 of 7) also has order-dependent tests according to the dataset's authors, who report 9. The simple rule flagged 3 further projects.

Shorter, one line:

> Built a Bayesian flaky-test detector and a pre-registered benchmark for it. With 1% injected CI noise it reached 99% precision and 91% recall after 10 runs, against 85% and 98% for a fail-then-pass baseline.

## Say this when asked

- On clean data the simple rule is **better**: 98% recall against 90% at 10 runs, with equal precision. The model's advantage appears only with noise.
- The tests are synthetic, and there are 12 flaky ones. The exact 95% limits for a perfect score are 73.5% for recall and 12.3% for false alarms.
- The 1% noise rate was chosen, not measured in real CI. At 0.1% the gap in precision after 10 runs is 1.8 points.
- Rare flakes are hard. In the simulation the model finds 8% of tests that fail 5% of the time within 20 runs, and the baseline finds 52%.

## Do not claim

- "100% precision" without adding that the clean benchmark cannot produce a false alarm.
- "Outperforms existing tools". Only two simple rules were compared.
- "Tested on 16,000 tests". It is 40 tests with 400 executions.
- "Accuracy on real projects". The comparison is per project, with labels that the authors derived from the same runs. Say "agreement".
- Any accuracy on Node.js core. Its public history has no passes and could not be scored.
- Any accuracy in production. The service is not deployed.
