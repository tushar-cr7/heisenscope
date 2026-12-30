# HS-302: Quarantine and root causes, Stage 3 report

**Date:** 28 Dec 2026 · **Branch:** `hs-302-quarantine-root-cause`, local, not pushed · **Status:** implemented, awaits independent review

**Operators can quarantine flaky tests, with a full history, and CI can honour it through an optional Action. Every flaky test gets a hypothesis about its cause, but the built-in rules rarely find it, and no language model has been measured.** Scoring model v1 and the HS-301 results are unchanged.

Three things need the owner:

1. **Accept or reject a deviation from the spec.** Quarantined tests stay in their job, and a gate after the upload decides whether the job fails. The spec wanted a separate job. [Reasons](../adr/007-quarantine.md#deviation-from-the-spec).
2. **Confirm the reading of "fail open".** When authorization or evidence cannot be established, the ordinary failure stands.
3. **Decide whether a language model is worth measuring.** It needs a free account, a cleared repository and a run of the prepared evaluation.

## 1. Quarantine

- A management token (`hsm_…`), issued per operator, is the only way to quarantine or release. Upload and read tokens are refused before the request is read.
- A quarantine covers one test in one workflow and job on one branch. It needs a current flaky label, a reason, and the revision of the evidence the operator saw.
- State and history change in one conditional write. A second operator, changed evidence, or more than ten seconds between check and write means refusal.
- The effect is worked out at every read. If the test breaks, becomes stable, or has unscored or old evidence, the quarantine has no effect until that changes.
- The history holds operator, token ID, time, reason and the counts behind each decision. It cannot be edited through the API and survives a purge.
- The Action `actions/quarantine` is opt-in. It passes a job only if every failed test of a complete, stored and scored report is quarantined and still flaky.

Design: [ADR-007](../adr/007-quarantine.md). Use: [GitHub Actions guide](../integrations/github-actions.md#quarantine-gate).

## 2. Root causes

- **Causes:** timing, randomness, shared state, test order, date and time, environment, network, unknown.
- **Input:** up to five redacted failure excerpts and four patterns across the runs, from the evidence behind the current label.
- **Fixed rules** always answer and need no service.
- **A language model** (Gemini, Groq or OpenRouter `:free`, one interface) is asked only when it is configured, the repository is cleared for it, and an operator clicks. Its answer must fit a strict form and cite observations it was given.
- No hypothesis reaches the score, the label or a quarantine.

No provider is configured and nothing was sent to one. Tests and the demo use stand-ins, and the page labels them.

Design: [ADR-008](../adr/008-root-cause-hypotheses.md).

## 3. Dashboard

| Page | New |
|---|---|
| Test | Quarantine panel with state, controls and history. Root-cause panel with observations, rules, model and next steps |
| Branch | List of quarantined tests with their present effect, and a tag in the table |
| Header | Whose controls are unlocked, and **Lock** |

Every source is named: "Statistical detection", "Operator decision", "Hypotheses", and within those "From fixed rules, no AI" and "From a language model, AI-generated". Loading, unavailable, insufficient, withheld and not-cleared states each have their own text.

Not built: the flip timeline, guest mode (F9) and cached demo mode (F10).

## 4. Security and privacy

| Threat | Protection | Tested |
|---|---|---|
| Wrong token or repository | Three kinds of token with separate stores, 404 for any other repository | yes |
| Outdated page | Evidence revision and decision revision, both conditional | yes |
| Two operators at once | One wins, the other is told | yes |
| Forged operator name | The name comes from the token | yes |
| Quarantine that outlives its reason | Effect computed at every read | yes |
| Failure text leaves without permission | Clearance per repository and provider, off by default | yes |
| Prompt injection | Suspicious text is not sent. Answers are limited to fixed lists and plain prose | yes |
| Provider outage, slow or broken answers | Time limits, next provider, cooldown, rules remain | with stand-ins |
| Cost | Daily limits counted before each call, answers reused | with stand-ins |
| Secrets in logs or errors | Fixed categories only | yes |

Redaction is best effort. That is why clearance exists, and why the page shows the exact text before it can be sent.

## 5. Evaluation

### Root causes

Rules and protocol were frozen in `a98f8d0` before any text was read. 95% intervals in brackets.

| | Correct | Correct when answering | Macro-F1 | Always "timing": correct, macro-F1 |
|---|---|---|---|---|
| Failure messages, 12 zoo tests | 2/12, 17% [2–48] | 2/9 | 0.17 | 3/12, 0.08 |
| Descriptions of fixes, 313 commits | 107/313, 34% [29–40] | 107/165, 65% [57–72] | 0.26 [0.21–0.31] | 139/313 (44%), 0.10 |
| Language model | **not measured** | | | |

The rules lose to a constant answer on accuracy. The run also exposed a defect: Jest's own stack frames were taken for signs of a race. After the fix the rules gave one answer on the zoo messages, which was right, and seven wrong answers disappeared. That second run is exploratory, because it uses the same data. [Details](../../eval/rootcause/results.md).

The 12 zoo tests are a demonstration, not a sample, and not blind: I knew this zoo before I wrote the rules. The hand-labelled Node.js split that the spec asks for does not exist yet, so nothing was measured on it.

### Detection (HS-301, unchanged)

Held-out cohort, 10 executions per test: the model finds 90.4% of flaky tests, the re-run baseline B1 97.9%. With 1% infrastructure noise, B1 falsely flags 7.4% of healthy tests and the model 0.35%. [HS-301 report](hs-301-evaluation.md).

The effect of quarantine on the share of green `main` builds was not measured.

## 6. Tests

| Suite | Passed | Before HS-302 |
|---|---:|---:|
| Shared | 285 | 243 |
| API, with MongoDB 8.0.4 | 638 | 556 |
| Dashboard, including three end-to-end tests | 105 | 75 |
| Actions (upload and gate) | 124 | 84 |
| **Product** | **1,152** | **958** |
| Evaluation | 44 | 43 |

- **16 tests were skipped**, as before: the live queue and Redis tests, because no trusted Redis build is available here.
- Lint, types and production builds pass. Both Action bundles are identical after a rebuild.
- The model freeze holds for all 25 files. All recorded evaluation results were reproduced, and 368 of 368 held-out values agree with the independent Python check.

**These totals are from runs with few parallel workers.** With default parallelism, up to 22 API tests, 4 dashboard tests and 1 evaluation test failed on this computer, nearly all by timeout, some of them in tests without a database. Every one passed with less load, and no time limit was changed. The API was run in two halves. HS-302 adds about 0.3 s to a migration, for its new indexes.

## 7. Screenshots

Taken from the real page and API with synthetic data. The language model shown is a labelled stand-in.

| | |
|---|---|
| [Test page, locked](hs-302/01-detail-locked.png) | What a reader sees |
| [Quarantined, model asked](hs-302/02-detail-quarantined.png) | Decision, history and both hypotheses |
| [The same on a phone](hs-302/03-mobile-quarantined.png) | 390 px wide |
| [Branch](hs-302/04-branch.png) | List of quarantined tests and the tag in the table |
| [Paused](hs-302/05-paused.png) | A newer report waits to be scored |

## 8. Before production

Production remains blocked by the [checklist](../operations/production-checklist.md). HS-302 adds:

- independent review, and the owner's answers to the three points above
- the migration, before the new API starts
- backups of `quarantines`, which cannot be computed again
- a run of the gate on GitHub. It has only met simulated environments and a local API
- the live Redis tests, still not run on this computer

Known limits: a quarantine on `main` does not cover pull request branches. The gate cannot see that a test step also failed for another reason, such as coverage. The limit of 200 active quarantines is approximate. [All limits](../adr/007-quarantine.md#limits).

## 9. Recommendation

**Accept Stage 3 as feature-complete for quarantine and rule-based hypotheses, subject to independent review. Do not call root-cause analysis accurate, and do not claim any result for a language model.**

F7 is met in effect but not in the form the spec describes. F6 is built but not validated with a real provider. F8 lacks the flip timeline, and F9 and F10 are open. If those count towards Stage 3, it is not complete.
