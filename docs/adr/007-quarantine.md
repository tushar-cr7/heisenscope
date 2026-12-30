# ADR-007: Quarantine

**Status:** Proposed (HS-302). Awaits independent review and the owner's decision on the [deviation from the spec](#deviation-from-the-spec).
**Date:** 28 Dec 2026
**Deciders:** RP
**Related:** [spec.md](../spec.md) · [ADR-005, reading scores](005-scoring.md#reading-scores) · [ADR-006](006-dashboard-read-access.md) · [ADR-008](008-root-cause-hypotheses.md) · [Using the gate](../integrations/github-actions.md#quarantine-gate) · [HS-302 report](../reviews/hs-302-stage-3.md)

## Decision in brief

1. **Only a named operator quarantines.** It takes a third kind of token, `hsm_…`. Upload and read tokens cannot do it, and neither the score nor a language model ever does.
2. **The operator decides on exactly what they saw.** A quarantine names the revision of the evidence shown. If the evidence has changed, it is refused.
3. **A quarantine covers one test in one workflow and job on one branch.** Nothing is inherited by other jobs or branches.
4. **It works only while the test is currently flaky.** This is checked again at every read. A quarantined test that breaks fails the build again, without anyone doing anything.
5. **It hides nothing.** The test keeps running, its failures are uploaded, scored and shown. No score, run or report is changed.
6. **CI is affected only where a workflow opts in**, through a separate Action. In any doubt, the failure stands.

## Who may do what

| Token | Uploads | Reads | Quarantines, asks a language model |
|---|---|---|---|
| `hsc_` upload | yes | no | no |
| `hsr_` read | no | yes | no |
| `hsm_` management | no | no | yes |

- Each covers one repository. Another repository gets the same 404 whether it exists or not.
- A management token carries its operator's name, given by the administrator who issues it. The name in the history comes from the token, never from the request. At most five are active per repository.
- Heisenscope has no user accounts. The name is as reliable as the way the token was handed over.
- The dashboard keeps the token in the memory of the tab. A 401 locks the controls.

## Taking a decision

| Path | Token | Answer |
|---|---|---|
| `GET /v1/repositories/{id}/quarantines?branch` | `hsr_` | Everything quarantined on a branch, with its present effect |
| `GET /v1/repositories/{id}/tests/{testId}/quarantine?branch&scope` | `hsr_` | State and complete history of one test |
| `POST /v1/repositories/{id}/tests/{testId}/quarantine` | `hsm_` | Records a decision and returns the new state |
| `GET /v1/operator` | `hsm_` | Whose token this is |

The body of a decision holds `action`, `branch`, `scope`, `reason` (10 to 500 characters), `revision` and, for a quarantine, `evidenceRevision`.

1. The API reads the standing again through `readTestScores`, the only authority on scores.
2. `NOT_ELIGIBLE` unless it is current and flaky. Pending, incomplete, historical and unavailable evidence, an ambiguous scope, and stable, broken or unknown tests are all refused.
3. `EVIDENCE_CHANGED` if its evidence revision differs from the one shown. The revision is a digest of the label, score and counts of every environment behind it.
4. One conditional write changes the state and appends to the history. It succeeds only if the `revision` is still the one shown (otherwise `QUARANTINE_CHANGED`) and at most ten seconds have passed since step 1.

A release needs only the revision and a reason, so it also works when the evidence has gone.

Each entry in the history holds the time of the database server, operator, token ID, reason and, for a quarantine, the score and counts it rested on. Entries are only appended. The API has no way to change or delete one. Quarantines do not expire and survive a purge of the repository's runs.

## What a quarantine does now

| Effect | When | A failure |
|---|---|---|
| `suppressing` | current and flaky | can pass the gate |
| `pending` | a newer report is not scored yet | fails the job. The gate waits first |
| `broken`, `stable`, `unknown` | the label has changed | fails the job |
| `incomplete`, `historical`, `unavailable` | no current label | fails the job |

The quarantine itself stays until an operator releases it, and works again if the test is flaky again.

## The gate

`actions/quarantine` runs after the tests and the upload, in the same job. The test step has `continue-on-error: true`, and the gate decides whether the job fails. It passes only if all of this holds:

- the test step failed, and the report of this run is complete, without a crashed file or hook, and was stored
- this run is scored
- every failed test is quarantined for this branch, workflow file and job, and suppressing

A missing token, an outage, a timeout, an unexpected answer or a pull request from a fork leaves the failure as it is.

### Deviation from the spec

The spec says that quarantined tests run in a separate job that cannot fail the build. That was not built:

- A separate job is a separate comparison scope. The evidence would split, the original scope would go stale, and the quarantine would end itself.
- Leaving tests out of the main job needs name patterns. Jest and Vitest match those loosely, so a healthy test with a similar name would silently stop running.

With the gate, every test runs once, where it always ran. The effect asked for by F7 is the same: a quarantined test cannot fail the build.

"Fail open" in the brief of HS-302 is read as: when authorization or evidence cannot be established, the ordinary CI result stands.

## Limits

- **No transaction covers the scores and the quarantine.** Evidence that changes between steps 1 and 4 is not noticed by the write. This cannot let a failure through, because the effect is computed again at every read.
- **The limit of 200 active quarantines is approximate.** Simultaneous decisions can exceed it slightly. The limit of 200 decisions per test is exact for quarantines.
- **A refused first quarantine can leave an empty record** in the state "released". It has no history and no effect.
- **A quarantine on `main` does not apply to pull request branches.** Scores are kept per branch, so evidence on `main` says nothing certain about changed code.
- **The gate sees failed tests, not other reasons for a failed step.** If the test command also fails for a coverage threshold and a quarantined test fails in the same run, both are let through. Such checks belong in a step of their own.
- **A flaky label can hide a real regression.** A quarantined test that begins to fail for a new reason stays quarantined until its label changes. That is why the failures stay visible.

## Alternatives considered

| Option | Why not |
|---|---|
| Quarantine automatically above a threshold | Forbidden by the brief. The [evaluation](../../eval/results.md) also shows that detection is not perfect |
| Let read tokens quarantine | Everyone who can look could then turn off a test |
| Store the state on the `tests` document, as [ADR-002](002-ingestion-and-data-model.md#support-for-later-features) suggested | It is per test, not per branch, workflow and job, and it expires |
| End a quarantine when the test stops being flaky | The operator's decision would vanish without a trace. Suspending it has the same effect on CI |
