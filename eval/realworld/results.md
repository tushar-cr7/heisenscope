# Real Jest projects: agreement with published findings

**On 63 open-source Jest projects with 20 runs per test, the model flagged tests in 7 projects, and the authors of the dataset report order-dependent tests in all 7.** They report two more, which no detector found. The fail-then-pass rule B1 found the same 7 and also flagged 3 projects where the authors report none.

This is agreement with somebody else's findings from the same runs. It is **not** an independent measurement of accuracy. Rules, fixed beforehand: [protocol.md](protocol.md).

## Agreement by number of runs

Brackets are exact 95% intervals over projects. With nine positive projects they are wide.

| K | Projects | Tests | Detector | Projects flagged that the authors also report | Reported projects found | Unreported projects flagged |
|---:|---:|---:|---|---:|---:|---:|
| 3 | 64 | 4,736 | Model: flagged | 4/4 = 100% [40, 100] | 4/9 = 44% [14, 79] | 0/55 = 0% [0, 6] |
| 3 | 64 | 4,736 | Model: flagged or suspected | 6/6 = 100% [54, 100] | 6/9 = 67% [30, 93] | 0/55 = 0% [0, 6] |
| 3 | 64 | 4,736 | B1 | 6/6 = 100% [54, 100] | 6/9 = 67% [30, 93] | 0/55 = 0% [0, 6] |
| 3 | 64 | 4,736 | B2 | 6/6 = 100% [54, 100] | 6/9 = 67% [30, 93] | 0/55 = 0% [0, 6] |
| 5 | 64 | 4,736 | Model: flagged | 6/6 = 100% [54, 100] | 6/9 = 67% [30, 93] | 0/55 = 0% [0, 6] |
| 5 | 64 | 4,736 | Model: flagged or suspected | 7/7 = 100% [59, 100] | 7/9 = 78% [40, 97] | 0/55 = 0% [0, 6] |
| 5 | 64 | 4,736 | B1 | 7/7 = 100% [59, 100] | 7/9 = 78% [40, 97] | 0/55 = 0% [0, 6] |
| 5 | 64 | 4,736 | B2 | 7/7 = 100% [59, 100] | 7/9 = 78% [40, 97] | 0/55 = 0% [0, 6] |
| 10 | 64 | 4,735 | Model: flagged | 7/7 = 100% [59, 100] | 7/9 = 78% [40, 97] | 0/55 = 0% [0, 6] |
| 10 | 64 | 4,735 | Model: flagged or suspected | 7/9 = 78% [40, 97] | 7/9 = 78% [40, 97] | 2/55 = 4% [0, 13] |
| 10 | 64 | 4,735 | B1 | 7/8 = 88% [47, 100] | 7/9 = 78% [40, 97] | 1/55 = 2% [0, 10] |
| 10 | 64 | 4,735 | B2 | 7/9 = 78% [40, 97] | 7/9 = 78% [40, 97] | 2/55 = 4% [0, 13] |
| 20 | 63 | 3,833 | Model: flagged | 7/7 = 100% [59, 100] | 7/9 = 78% [40, 97] | 0/54 = 0% [0, 7] |
| 20 | 63 | 3,833 | Model: flagged or suspected | 7/10 = 70% [35, 93] | 7/9 = 78% [40, 97] | 3/54 = 6% [1, 15] |
| 20 | 63 | 3,833 | B1 | 7/10 = 70% [35, 93] | 7/9 = 78% [40, 97] | 3/54 = 6% [1, 15] |
| 20 | 63 | 3,833 | B2 | 7/10 = 70% [35, 93] | 7/9 = 78% [40, 97] | 3/54 = 6% [1, 15] |
| 100 | 40 | 2,965 | Model: flagged | 4/4 = 100% [40, 100] | 4/7 = 57% [18, 90] | 0/33 = 0% [0, 11] |
| 100 | 40 | 2,965 | Model: flagged or suspected | 4/5 = 80% [28, 99] | 4/7 = 57% [18, 90] | 1/33 = 3% [0, 16] |
| 100 | 40 | 2,965 | B1 | 4/6 = 67% [22, 96] | 4/7 = 57% [18, 90] | 2/33 = 6% [1, 20] |
| 100 | 40 | 2,965 | B2 | 4/6 = 67% [22, 96] | 4/7 = 57% [18, 90] | 2/33 = 6% [1, 20] |

"Projects flagged that the authors also report" is precision and "reported projects found" is recall, both per project. At K = 100 only 40 projects have enough runs, so that row covers other projects than the rest.

## Projects with a finding, at 20 runs

"With both outcomes" counts tests that passed and failed at least once.

| Project | Published order-dependent tests | Tests scored | With both outcomes | Model: flagged | Flagged or suspected | B1 | B2 |
|---|---:|---:|---:|---:|---:|---:|---:|
| KaTeX | 2 | 643 | 2 | 2 | 2 | 2 | 2 |
| commander.js | 0 | 950 | 1 | 0 | 1 | 1 | 1 |
| gulp-jest | 0 | 5 | 4 | 0 | 4 | 4 | 4 |
| jest-image-snapshot | 2 | 99 | 2 | 2 | 2 | 2 | 2 |
| jest-junit | 1 | 49 | 1 | 1 | 1 | 1 | 1 |
| jest-mock-now | 1 | 5 | 1 | 1 | 1 | 1 | 1 |
| jest-webextension-mock | 35 | 35 | 0 | 0 | 0 | 0 | 0 |
| jest-webpack | 0 | 13 | 1 | 0 | 1 | 1 | 1 |
| native-testing-library | 2 | 107 | 4 | 4 | 4 | 4 | 4 |
| react-testing-library | 1 | 43 | 1 | 1 | 1 | 1 | 1 |
| serverless-jest-plugin | 5 | 2 | 0 | 0 | 0 | 0 | 0 |
| vue-testing-with-jest-conf17 | 1 | 11 | 1 | 1 | 1 | 1 | 1 |

## What this shows

- **The model asks for more evidence before it accuses a test, and here that mattered.** `commander.js`, `gulp-jest` and `jest-webpack` have six tests that failed once in 20 runs. B1 and B2 flag all six. The model calls them suspected, not flaky.
- **Those six are not proven false alarms.** The authors looked for order dependence only. A test that fails once for another reason can still be flaky.
- **With 3 or 5 runs the model finds less** than the baselines: 4 and 6 of the nine projects against 6 and 7.
- **The two missed projects could not be found by any detector used here.** None of the scored tests of `jest-webextension-mock` and `serverless-jest-plugin` has both a pass and a failure in the runs used.

## Limits

- The published labels are counts per project, so nothing can be said about precision or recall per test.
- The runs were made on one machine with the order of tests shuffled on purpose. Ordinary CI history looks different.
- The authors derived their labels from these runs. The labels are independent of Heisenscope, but not of the data.
- 75 reports without an order number, 70 reports without any test result and names that occur twice within a report were left out.
- Entries from old Jest versions carry a title only, which is used as the name. That is 1% of all entries, from five projects.

Source: *Detecting and evaluating order-dependent flaky tests in JavaScript* (JS-TOD), [Zenodo 13852085](https://zenodo.org/records/13852085), CC BY 4.0. The outcome histories in `eval/data/realworld` are derived from it: reduced to passes and failures and put in a new sequence.
