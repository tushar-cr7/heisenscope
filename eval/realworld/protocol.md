# Real-world check: protocol

**Fixed before any test outcome in the dataset was opened.** At this point I had read the archive's file list, its README and its published summary tables. This is a separate study. It is never pooled with the zoo or the injected arms.

## Why not Node.js

The planned source was Node.js core. It cannot be scored, because its public record has no passes. The probes are listed in [nodejs-history.md](nodejs-history.md).

## Source

JS-TOD, *Detecting and evaluating order-dependent flaky tests in JavaScript*: [Zenodo 13852085](https://zenodo.org/records/13852085), CC BY 4.0. The authors took open-source Jest projects at fixed versions, shuffled the tests inside each file into up to 10 orders and ran every order 10 times. The archive holds Jest's JSON for each run, including passes.

- **Included:** the test-reordering level (`Data/ReorderingTests`), every project listed in `testLevelResults.md` that has raw results.
- **Labels:** the number of order-dependent flaky tests per project in that file, column "#OD flaky tests". Written by the dataset's authors.

## Limits known in advance

1. The labels are counts per project, not names of tests. So the unit of comparison is the **project**, not the test.
2. The authors derived the labels from the same runs. They are independent of Heisenscope, not of the observations. This measures **agreement with published findings**, not accuracy against separate truth.
3. The authors looked for order dependence. A test that is flaky for another reason is labelled 0 there although flagging it would be right. Such flags are listed one by one, not silently counted as errors.
4. The runs come from one machine and forced reordering. They are not ordinary CI history.

## Building histories

- **Test identity:** project, original test file and full test name. A name that occurs more than once in one report is ambiguous and dropped, as the production parser rejects it.
- **One history per test, on one commit.** Outcomes are `passed` and `failed`. Any other status, or a missing test, is not an execution.
- **Sequence:** runs are taken round-robin over the orders: every order once, then every order a second time, and so on. This resembles a CI that randomizes the order on each run. Taking ten identical orders in a row would not.
- **Budgets:** the first K = 3, 5, 10 and 20 executions, and 100. Tests with fewer than K executions are left out at that K and counted.
- **Reports** that are empty or do not parse are counted and skipped. A report whose file failed to start has no test results and adds nothing.

## Measures

- **Project level, main result at K = 20 and all K reported:** a project is positive if the authors report at least one order-dependent test, and predicted positive if a detector flags at least one test. Precision, recall and exact Clopper–Pearson intervals over projects.
- **Test level, descriptive only:** number of tests flagged per project next to the published count.

Model v1 and both baselines are used unchanged.

## Clarification

Added on 28 December 2026 after reading file names, before reading any outcome: 75 reports carry no order number in their name, 65 of them named `DefaultOrder`. They do not fit the round-robin sequence, so they are left out and counted.

Added the same day after counting which fields the entries have, before scoring anything: 4,039 of 417,117 entries, from five projects with an old Jest version, have a `title` and no `fullName`. Their title is used as the name. A title that occurs twice in a report is dropped by the rule above.
