# ADR-008: Root-cause hypotheses

**Status:** Proposed (HS-302). Awaits independent review.
**Date:** 28 Dec 2026
**Deciders:** RP
**Related:** [spec.md](../spec.md) · [ADR-001, language models](001-stack.md) · [ADR-007](007-quarantine.md) · [Evaluation](../../eval/rootcause/results.md) · [HS-302 report](../reviews/hs-302-stage-3.md)

## Decision in brief

1. **A hypothesis is a suggestion to a person.** It changes no score, no label and no quarantine, and no code path leads from it to them.
2. **It works without a language model.** Fixed rules always answer, and mostly say `unknown`.
3. **A language model is asked only on an operator's click**, when a provider is configured, the administrator has cleared the repository for that provider, and the text does not read like instructions.
4. **A model fills in a form.** It picks a cause and steps from fixed lists and must cite observations it was given. Anything else is rejected.
5. **The dashboard always says where an answer comes from:** fixed rules or a language model, with its name.

No provider is configured and no repository is cleared. **The accuracy of a language model on this task has not been measured.**

## Causes

| Cause | Meaning |
|---|---|
| `async_timing` | A race, a missing wait or a time limit |
| `randomness` | Random input that the test does not control |
| `shared_state` | State left behind or shared |
| `test_order` | The result depends on which tests ran before |
| `date_time` | Date, time or time zone |
| `environment` | Differences between systems, or a resource limit |
| `network` | A remote service or the connection to it |
| `unknown` | The observations show no cause |

How these map to the causes in the literature and in the Flaky Zoo is in the [protocol](../../eval/rootcause/protocol.md).

## From evidence to answer

1. **Observations.** From the runs behind the current label: up to five distinct failure excerpts (400 characters each), and up to four patterns, such as "fails in one environment only". Stack frames are removed. A second pass removes URLs, addresses, internal host names, IDs and long mixed strings, on top of the redaction at [ingestion](002-ingestion-and-data-model.md).
2. **Rules.** Keywords and patterns, weighed against each other. A tie, or nothing found, is `unknown`.
3. **Language model**, if asked. It gets the observations and nothing else: no name of a test, file, branch or repository.

| State | Shown |
|---|---|
| `ready` | Observations, rules, and the model's answer if there is one |
| `insufficient` | The test looks flaky, but no failure left a message |
| `not_applicable` | The label is neither flaky nor suspected flaky |
| `withheld` | No current label |

`GET …/tests/{testId}/diagnosis?branch&scope` (`hsr_`) never contacts a provider. `POST` to the same path (`hsm_`) asks one. It names the `inputRevision` it saw and is refused if the observations have changed.

## Safeguards

| Risk | Answer |
|---|---|
| Text leaves without permission | Clearance per repository and provider, given and withdrawn with `allow-disclosure` and `revoke-disclosure`, and checked at every request. Without it, nothing leaves. Public visibility is not clearance |
| Text leaves for an unexpected place | Three fixed HTTPS addresses. No setting changes them, and redirects are refused |
| Sensitive text in a message | Redaction lowers the risk and cannot exclude it. The page shows exactly the text that would be sent, next to the button that sends it |
| Prompt injection | Observations travel as JSON data, apart from the instructions. Text that reads like instructions is not sent. The answer can only choose from lists, plus 600 characters of prose without links, code or markup. The worst result is a wrong suggestion |
| Outage or slow provider | 15 s per call, 30 s in total, then the next provider. A failed provider rests for a minute. The rules stay |
| Unusable answer | Asked once more, then stored as `unknown` for a day |
| Cost and free quotas | At most 50 calls a day, 20 per repository, counted before the call. Answers are kept for 90 days and reused for the same observations. OpenRouter only with a `:free` model |
| Leaked keys | Errors and logs carry a category, never a response, header or key |

**Whether a Gemini or Groq key belongs to a free plan cannot be seen by the program.** Whoever sets it must check. Use an account without billing.

## Differences from ADR-001

- The cache key is the repository, the observations and the version of the prompt, not `(model, promptHash)`. Each repository has its own answers, and a change of model does not ask again.
- "Only public or synthetic test data is sent" is not enough here. Clearance is needed as well.
- The demo (HS-303) shows no model output. The page works without any provider.

## What the evaluation says

On failure messages the rules are weak: 2 of 12 zoo tests right in the frozen run, with seven wrong answers. After a defect was fixed they gave one answer, which was right, and abstained otherwise. On descriptions of fixes, 34% were right against 44% for always answering "timing". [All results](../../eval/rootcause/results.md).

This is why the page calls them hypotheses, shows the observations first and expects `unknown`.

**HS-303:** the page calls the rules an experimental fallback, says that they match keywords and can be wrong, and folds them away when a model has answered. The model study is prepared in [llm-protocol.md](../../eval/rootcause/llm-protocol.md) and has not been run.

## Alternatives considered

| Option | Why not |
|---|---|
| Ask a model automatically for every flaky test | Would send evidence without anyone deciding, and use up free quotas |
| Let the model write free advice | Text planted in a failure message could reach the reader as an instruction |
| Send the source of the test | Better evidence, but Heisenscope does not store it, and it needs its own clearance |
| Tune the rules until the zoo's results improve | Twelve known tests. It would measure memory |
