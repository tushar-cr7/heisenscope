# Root-cause evaluation: results

Rules of the study: [protocol.md](protocol.md). Numbers: [rootcause-frozen.json](../results/rootcause-frozen.json) and [rootcause.json](../results/rootcause.json).

**The deterministic rules do not find root causes from ordinary failure messages. No language model was measured**, because no provider is configured and no evidence is cleared for one. Its accuracy, latency and cost are unknown. The study that would measure one is prepared in [llm-protocol.md](llm-protocol.md) and has not been run.

## Frozen result

Rules and protocol were committed in `a98f8d0`, before any text was read.

| | Correct | Answered | Correct when answering | Macro-F1 |
|---|---|---|---|---|
| **Failure messages** (Flaky Zoo, 12 tests) | 2/12, 17% [2–48] | 9/12, 75% [43–95] | 2/9, 22% [3–60] | 0.17 [0.00–0.27] |
| Always `async_timing` | 3/12, 25% [5–57] | all | 25% | 0.08 |
| **Descriptions of fixes** (Hashemi et al., 313 commits) | 107/313, 34% [29–40] | 165/313, 53% [47–58] | 107/165, 65% [57–72] | 0.26 [0.21–0.31] |
| Always `async_timing` | 139/313, 44% [39–50] | all | 44% | 0.10 |

Abstentions count as wrong in "Correct", so the constant answer wins on accuracy in both cohorts. The rules win only on macro-F1, and on the descriptions when they answer.

Per cause, descriptions of fixes:

| Cause | Precision | Recall |
|---|---|---|
| async_timing | 57/75 | 57/139 |
| network | 21/43 | 21/42 |
| environment | 28/36 | 28/116 |
| date_time | 1/1 | 1/12 |
| state_or_order | 0/6 | 0/3 |
| randomness | 0/4 | 0/1 |

| Published cause ↓, answer → | async_timing | network | environment | date_time | state_or_order | randomness | unknown |
|---|---|---|---|---|---|---|---|
| async_timing | 57 | 11 | 6 | 0 | 1 | 1 | 63 |
| network | 3 | 21 | 1 | 0 | 1 | 1 | 15 |
| environment | 12 | 11 | 28 | 0 | 4 | 2 | 59 |
| date_time | 3 | 0 | 0 | 1 | 0 | 0 | 8 |
| state_or_order | 0 | 0 | 1 | 0 | 0 | 0 | 2 |
| randomness | 0 | 0 | 0 | 0 | 0 | 0 | 1 |

Where the authors found no cause themselves ("hard"), the rules abstained in 70 of 94 cases, 74% [64–83]. 74 commits were excluded as the protocol says. About 50 µs per classification, no external cost.

## The defect this found

Eight of the nine answers on failure messages were `async_timing`, and seven of those were wrong. Jest puts its own stack frames into every message, among them `at new Promise (<anonymous>)`, and the rules took "Promise" for a sign of a race. The eighth was right by accident.

Stack frames are now removed before anything is classified or shown. No word pattern was added or changed.

## After the fix (exploratory)

Same runs, so this is **not** an independent result.

| | Correct | Answered | Wrong answers |
|---|---|---|---|
| Failure messages | 1/12 | 1/12 | 0, was 7 |
| Descriptions of fixes | 107/313 | 165/313 | 58, unchanged |

The one answer is a test whose message says "connection reset". The other eleven messages are assertions such as `Expected: "new"`, `Received: "old"`, which do not name a cause. Abstaining is the right answer there for a classifier that sees nothing else.

## What follows

- The product calls these hypotheses "rule-based", shows the evidence behind them and expects `unknown` to be the usual answer.
- A language model would get the same short messages. Whether it does better is an open question, to be measured before anything is claimed.
- Cohort A is another kind of text than the product sees, and cohort B has 12 tests that the project's owner wrote. Neither supports a claim about accuracy in real projects.

## Reproduce

```sh
npm run build -w @heisenscope/shared
python -I eval/rootcause/fetch.py <replicationPackage.zip from Zenodo 7111773>   # public commit messages, not committed
node eval/src/rootcause.ts score --check
```

For the frozen result, check out the commit "eval: record the frozen root-cause results" first. `node eval/src/rootcause.ts zoo <clone>` runs the seeds again.
