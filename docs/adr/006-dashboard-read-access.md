# ADR-006: Dashboard read access

**Status:** Accepted (HS-210-R5, [final verification](../reviews/hs-210-r5-verification.md)). All [HS-211 production restrictions](../operations/production-checklist.md) remain in force. HS-211A made the build refuse an API address without HTTPS and changed nothing else in this design.
**Date:** 26 Dec 2026
**Deciders:** RP
**Related:** [spec.md](../spec.md) · [ADR-002](002-ingestion-and-data-model.md) · [ADR-005, reading scores](005-scoring.md#reading-scores) · [Read contract](../reviews/hs-209-r3-verification.md#hs-210-read-service-contract) · [Running the dashboard](../operations/dashboard.md) · [R1 review](../reviews/hs-210-r1-review.md) · [R2 remediation](../reviews/hs-210-r2-remediation.md) · [R3 verification](../reviews/hs-210-r3-verification.md) · [R4 remediation](../reviews/hs-210-r4-remediation.md)

## Decision in brief

1. **Reading needs its own token.** A read token (`hsr_…`) covers one repository and can only read. Upload tokens (`hsc_…`) cannot read, and read tokens cannot upload.
2. **The token decides which repository is read.** The repository in the address only has to agree with it. Any other gives the same 404, whether it exists or not.
3. **One response fills one screen.** Totals come with every page of tests, because `readTestScores` computes both in one read. There is no separate totals endpoint, since its answer could contradict the table next to it.
4. **The browser checks authority too.** A response that gives a label, score or eligibility to a test that is not current is rejected as a whole.
5. **The browser keeps nothing.** Tokens and answers stay in the memory of the tab. An answer is only shown for the exact request it belongs to.
6. **A link that names a workflow and job gets that one or none.** The first in rank order is chosen only when the request names none. In a dashboard address, an empty, bare, malformed or repeated `scope` is not "none": it gets no decision.

## Endpoints

All are `GET`, need `Authorization: Bearer hsr_…` and send `Cache-Control: no-store`.

| Path under `/v1/repositories` | Parameters | Answer |
|---|---|---|
| (none) | none | The repositories this token can read. Today always one |
| `/{repositoryId}/branches` | none | The 500 most recently uploaded branches, and `truncated` if there are more |
| `/{repositoryId}/tests` | `branch`, optional `status`, `classification`, `limit` (1–100, default 50), `after` | Branch totals, the newest upload time and one page of standings |
| `/{repositoryId}/tests/{testId}` | `branch`, optional `scope`, `after` | One standing with its evidence, and one page of the workflows and jobs that run the test |
| `/{repositoryId}/tests/{testId}/history` | `branch`, `scope`, `environment` | The stored executions of one environment (HS-303) |

Every route refuses a parameter it does not list, a repeated one, and a query with more than 16 `&`-separated parts, counting empty ones.

The response schemas are in [contract.ts](../../packages/shared/src/dashboard/contract.ts). The API and the dashboard compile against the same file.

| Status | Code | When |
|---:|---|---|
| 400 | `INVALID_REQUEST` | A parameter is missing, unknown, repeated or out of range. Names it, but never repeats its value |
| 400 | `INVALID_CURSOR` | `after` is not a well-formed position for this query |
| 401 | `UNAUTHORIZED` | No valid read token |
| 404 | `NOT_FOUND` | Another repository, or a test this one never reported |
| 429, 503 | `RATE_LIMITED`, `UNAVAILABLE` | Try again after `Retry-After` |
| 500 | `INTERNAL_ERROR` | Anything else, without details |

## Test detail

A *scope* is one workflow and job on a branch. Its `scopeId` is the one the test list shows. Workflows with the same display name stay apart by their path and reusable call identifier, which the response carries.

| Field | Content |
|---|---|
| `standing` | The requested scope. Without `scope`, the first standing of the returned page. Null if the requested scope has no stored result, or its identifier matches more than one. Nothing is put in its place |
| `scopes` | Up to 50 scopes in rank order: identifier, names, status, label and reason |
| `scopeCount` | All scopes of the test on this branch |
| `next` | Cursor for the following page of `scopes`, or null |

`standing` and `scopes` come from one read, so they agree. `standing` does not depend on the page of `scopes` shown. A test this repository never reported is a 404. A known test with a missing scope is a 200 with `standing: null`.

The dashboard rejects an answer about another scope than it asked for.

## Execution history

Added in HS-303 for the run-by-run view. It returns at most the newest 100 executions of one test in one environment of one workflow and job, oldest first: time, commit SHA, run ID and attempt, outcome and duration. `truncated` says that older ones exist and `pendingUploads` that some are not yet scored. It returns no message, name of a file or token.

Each execution says why the score does not count it, if it does not (`excluded`). The reason comes from the scoring model's own evidence selection, so the view and the score cannot disagree about it. A scope or environment that the test does not have is a 404.

The dashboard counts a flip only between counted executions of the same commit. A change between commits says nothing about flakiness.

## Demo

`?demo` loads answers recorded from this API over synthetic reports ([record-demo.ts](../../apps/api/test/record-demo.ts), `npm run demo:record`). The demo has its own reader in the browser, so it cannot send a request or hold a token, and it says on every page that the data is invented. The recorder refuses to write a file that contains a token or an address. Record it again after a change to a response schema; the answers are checked against the schemas when shown.

## Pagination

- A cursor is 16 hex characters naming the query, a dot, and the reader's position in unpadded base64url. It is below 200 characters whatever the length of branch, workflow or job names, because the position holds a SHA-256 digest of the scope.
- The query part covers repository, branch and filters for the test list, and repository, branch and test for the scope list. `limit` may change between pages.
- A cursor is a position in the order, not a reference to a row. It stays usable when the row it came from moves or expires, and the next page starts after that position.
- The server accepts the canonical encoding of a possible position for this query: a status index from 0 to 4, a score from 0 to 1 or -1 for none (always -1 unless the status is current), and two digests. Suffixes, other encodings, impossible values and another query are `INVALID_CURSOR`.
- A cursor is not signed, so the server cannot tell whether it issued one. A well-formed invented position only changes where the page starts, within data the token can already read.
- Two entries with the same complete position would let a page boundary skip one. This needs a SHA-256 collision; the request fails instead.
- The order is status, then score from high to low, then test key, then scope digest. Equal scores in two scopes of one test therefore have a fixed but arbitrary order.
- Each page is a separate read. For unchanged data every entry appears exactly once. A score that changes between pages can move its entry.

## Upload freshness

`summary.lastUploadAt` is read right after the standings, so it is never older than the uploads they know about. An upload that arrives between the two reads can show its time one refresh before it shows as pending. The branch list only fills the picker.

## Tokens

- 256 random bits. Only the SHA-256 hash is stored, in `repos.readTokens`.
- Issued and revoked by an administrator: `add-read-token`, `revoke-read-token`. At most ten are active per repository.
- Never in an address, a log or browser storage. After a reload the user enters it again.
- Checked by the same bounded lookup as uploads, with separate limits: 1,200 requests in five minutes per repository. A busy dashboard cannot use up the upload allowance.

## Changes outside the new code

| Change | Why |
|---|---|
| `repos.readTokens`, optional, with a unique partial index | Stores the tokens |
| Index `branch_uploads` on `runs` (`repoId`, `branch`, `receivedAt`) | Lists branches from the index alone. Without it, every embedded report would be read |
| `readTestScores` also returns the stored model version and window start with its explanations | The detail page shows them |
| `readTestScores` can return one chosen standing from the same read (`pick`) | Exact scope selection |
| Its cursor holds a digest of the scope and is accepted only in its canonical form | Long names made cursors the API refused. Cursors issued before this change are refused. Decisions, counts and filters are untouched |
| Authentication in the ingestion router moved into a shared function | Same checks in the same order |

## Limits

- **No sorting by column and no search by name.** The read service has one order: status, then score. Sorting or searching one page in the browser would look as if it covered the whole branch. Broken tests usually have a low score, so the dashboard has a filter for them.
- **Environments have no readable names.** The Action sends a digest, so the dashboard shows its first eight characters.
- **Every page reads all scores of the branch** ([measured](../reviews/hs-209-r2-remediation.md#performance): 0.13 s for 1,000 tests in 3 environments, up to 2.9 s for 20,000 in 5). The dashboard waits at least ten times as long as the last answer took before it asks again.
- **Failure messages are not returned** by these endpoints. Since HS-302, the [diagnosis](008-root-cause-hypotheses.md) returns short excerpts, redacted a second time, to holders of a read token.

## Alternatives considered

| Option | Why not |
|---|---|
| Reuse upload tokens | A token pasted into a browser could then submit false evidence |
| No token, because v1.0 repositories are public | A public repository does not make its stored test evidence public. A guest demo with seeded data is a separate feature (F9) |
| User accounts and sessions | Outside v1.0. One token per repository is enough |
| Keep the token in `localStorage` | It would survive on shared computers and be readable by any injected script |
