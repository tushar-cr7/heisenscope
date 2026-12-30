# Real Jest projects: agreement with published findings

**On 63 open-source Jest projects with 20 runs per test, the model flagged tests in 7 projects, and the authors of the dataset report order-dependent tests in all 7.** They report two more, which no detector found. The fail-then-pass rule B1 found the same 7 and also flagged 3 projects where the authors report none.

This is agreement with somebody else's findings from the same runs. It is **not** an independent measurement of accuracy. Rules, fixed beforehand: [protocol.md](protocol.md).

## Agreement by number of runs

Brackets are exact 95% intervals over projects. With nine positive projects they are wide.

<!-- agreement -->

"Projects flagged that the authors also report" is precision and "reported projects found" is recall, both per project. At K = 100 only 40 projects have enough runs, so that row covers other projects than the rest.

## Projects with a finding, at 20 runs

"With both outcomes" counts tests that passed and failed at least once.

<!-- projects -->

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
