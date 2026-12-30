# HS-301: scientific evaluation of scoring model v1

**Date:** 28 Dec 2026 · **Status:** complete. The real-project part measures agreement, not independent accuracy · **Full results:** [eval/results.md](../../eval/results.md) · **Method:** [methodology.md](../../eval/methodology.md) · **Rules fixed beforehand:** [protocol.md](../../eval/protocol.md)

## Outcome

- **On clean data the simple rule is better.** After 10 runs the model flags 90.4% of the flaky histories and the fail-then-pass rule B1 flags 97.9%. Nobody raises a false alarm.
- **With 1% unmarked CI noise the model is better.** Its precision stays at 99.1% while B1's falls to 85.0%. The model gives up 7 points of recall for it.
- **On 63 real Jest projects** every project that the model flags after 20 runs (7 of 7) is one for which the dataset's authors report order-dependent tests. They report 9. B1 flags 3 more projects.
- All seven criteria written down before the held-out run are supported.

The model was not changed. The held-out seeds 3000000–3000399 were executed once, after the freeze was committed.

## Held-out results

20 cohorts × 40 tests, of which 12 are flaky and 28 are not.

| After K runs | Model: recall | B1: recall | False alarms, model and B1 |
|---:|---:|---:|---:|
| 3 | 23.3% | 42.9% | 0 |
| 5 | 55.0% | 72.9% | 0 |
| 10 | 90.4% | 97.9% | 0 |
| 20 | 97.1% | 100% | 0 |

At K = 10 the difference in recall is −7.5 points, 95% interval −14.2 to −2.1. Zero false alarms among 28 tests still allows a true rate of up to 12.3%. The model's PR-AUC is 0.788, 0.907, 0.991 and 1.0.

**Injected noise, reported separately.** 1% of passes turned into failures, K = 10:

| | Precision | Recall | False-positive rate |
|---|---:|---:|---:|
| Model | 99.1% | 91.1% | 0.35% |
| B1 | 85.0% | 98.1% | 7.4% |

At K = 20 the precision is 99.8% against 74.4%.

**Rare flakes, simulated.** Of tests that fail 5% of the time, the model finds 8% within 20 runs and B1 finds 52%.

## Real-world validation

| Source | Result |
|---|---|
| Node.js core | **Not scoreable.** The public record lists failures only, and the CI logs that would hold the passes answer 403. [Probes](../../eval/realworld/nodejs-history.md) |
| JS-TOD, 63 projects, 3,833 tests at K = 20 | Model 7 of 7 flagged projects agree (exact 95% interval 59–100%), 7 of 9 reported projects found (40–97%). [Results](../../eval/realworld/results.md) |

## Reproducibility

- Recomputing the held-out results gives identical files. 60 development executions regenerated in a fresh clone gave identical outcomes.
- A second implementation in Python, which shares no code, agrees on 368 of 368 values.
- The detector process cannot read the labels: Node's permission model denies it, and a test checks that.
- Commands: [eval/README.md](../../eval/README.md#reproduce).

## Limits

- The benchmark is synthetic, with 12 flaky tests that fail more often than most real flakes do.
- The noise rate of 1% was chosen, not measured.
- The labels of the real projects come from the same runs and count tests per project. They cannot give accuracy per test.
- Nothing was measured on the deployed service, because there is none.
