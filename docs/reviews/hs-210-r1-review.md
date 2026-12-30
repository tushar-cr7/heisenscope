# HS-210-R1 independent dashboard and read API review

**NO-GO for HS-211 handoff.** I reproduced a list link that selects a different job in detail. Resolve R1 and verify list-to-detail identity before accepting HS-210. HS-211 infrastructure preparation can proceed independently. Production remains blocked by the checklist below.

**ADR-006** — Retain the proposed design. Defer acceptance until the implementation honours the requested scope and the pagination contract, or the ADR explicitly specifies a bounded, navigable detail response. The current promise of every standing is false. [ADR-006](../adr/006-dashboard-read-access.md#endpoints)

Reviewed the uncommitted dashboard tree on the requested branch at checkpoint `5198d15`, including the new files. I used the [implementation report](hs-210-implementation.md), [R5 verification](hs-209-r5-verification.md), [operator guide](../operations/dashboard.md) and [production checklist](../operations/production-checklist.md). This review covers the dashboard boundary and its shared ingestion changes.

## Findings

No P0 or confirmed security defect. R1 is the handoff blocker. R2–R4 are correctness fixes. R5–R6 are lower-priority contract and usability issues.

### R1 · P1 · Opening a test can show another job's decision

The detail service reads one page of 200 scopes and drops the reader's continuation. The browser falls back to the first standing even when the URL explicitly names a different scope. It highlights that replacement and displays its label and quarantine eligibility. This also affects an old bookmark after its scope disappears. Workflow name and job alone can look identical across distinct paths or call sites. [Service](../../apps/api/src/dashboard/service.ts#L81) · [Reader](../../apps/api/src/scoring/read.ts#L266) · [Selection](../../apps/web/src/TestDetail.tsx#L23) · [Scope caption](../../apps/web/src/wording.ts#L70)

**Reproduced on fresh MongoDB.** Use [scoringFixture](../../apps/api/test/scoring-fixture.ts) and for each i from 0 through 200 upload the default test with job `job` + i, then call `scorePendingSeries` with that job. Follow the main list at limit 100. Total 201, detail length 200, last list job `job99`, first detail job `job0`. The last row's scope ID was absent from detail. Applying the selection at line 23 selects job0. The database probe used the real service. I traced the final selection in React. A smaller UI reproduction is to open a multi-job test with an absent but well-formed 16-hex scope in the fragment.

**Regression required.** Test 201 scopes and a removed scope. Give the selected and first jobs different decisions. Every row must open its own evidence or explicitly state that the requested scope is unavailable. Default only when the link omits the scope. Support bounded detail continuation or explicit scope selection and distinguish same-name workflows by path and call site.

### R2 · P2 · The API issues cursors it refuses to consume

The reader encodes the full comparison key in the rank. The API adds a query prefix and the shared query schema caps the result at 2,048 characters. [Rank](../../apps/api/src/scoring/read.ts#L213) · [Encoding](../../apps/api/src/scoring/read.ts#L267) · [Envelope](../../apps/api/src/dashboard/service.ts#L74) · [Input](../../packages/shared/src/dashboard/contract.ts#L30)

**Reproduced.** Upload names a and b together using the same fixture. Set workflowPath to `.github/workflows/` plus 480 ASCII x characters and `.yml`. Use 250 copies of U+754C for both workflowCallId and job. Score that series and request main with limit 1. The returned next value measured **2,853 characters**. The shared request validator rejected it as after, so the router returns 400 before reading page two. The ordinary page traversal tests use short keys.

**Regression required.** Round-trip every emitted cursor through HTTP with long UTF-8 and escaped identifiers. Use a bounded rank encoding or align the input and transport limits with the largest valid encoded key. Assert both tests appear exactly once and totals stay fixed.

### R3 · P2 · The overview can report an old upload time after refresh

The branch list supplies the last upload time on a 60-second cycle. Refresh only reloads the standings. The overview computes the age of the older timestamp against the new read time. [Resources](../../apps/web/src/resources.ts#L9) · [Workspace](../../apps/web/src/App.tsx#L58) · [Overview](../../apps/web/src/Branch.tsx#L56)

**Code-path reproduction.** Load a branch last uploaded yesterday, submit a new report, then immediately refresh the table before the branch poll. The new pending count appears alongside yesterday's last upload. A failed branch poll can prolong this discrepancy. Test with independent branch and standings responses and a failed branch refresh. Return upload freshness with the summary or refresh and mark the metadata separately.

### R4 · P2 · Broken is described as failing every time

The Broken tile makes an absolute claim about the entire record. The classifier checks the newest failing streak and probability threshold and permits earlier passes. Detail already qualifies the explanation. [Overview](../../apps/web/src/Branch.tsx#L41) · [Decision rule](../../packages/shared/src/scoring/score.ts#L75) · [Detail wording](../../apps/web/src/wording.ts#L13)

**Reproduction and test.** Render a current broken standing with earlier passes and a reproduced failing streak on the newest commit. The tile says “fails every time” while the evidence contains passes. Use “repeated failures on recent commits” and assert the wording with this fixture. Keep the server's decision.

### R5 · P3 · Malformed cursor suffixes and unused parameters are accepted

**Reproduced.** Request two scored tests with status current and limit 1. Append `.junk` to next and resubmit with the same filters. The service returned one row because split discards the suffix. The two metadata routes also ignore arbitrary query strings, including repeated keys, despite ADR-006's 400 rule. [Cursor](../../apps/api/src/dashboard/service.ts#L105) · [Routes](../../apps/api/src/dashboard/router.ts) · [Decoder](../../apps/api/src/scoring/read.ts#L99)

Require exactly two canonical components and validate empty queries on both metadata routes. Test trailing components, invalid base64url characters, repeated keys and unknown names. The suffix did not bypass repository authorization or change the filter.

### R6 · P3 · The branch selector silently omits older branches

Upload to 501 branches and open the picker. The service returns the newest 500 and sets truncated. The picker maps only the returned names and offers no indication or entry for the omitted branch. An explicit branch link still works. Test a truncated response with an older branch and provide a notice and direct branch entry. [Service](../../apps/api/src/dashboard/service.ts#L54) · [Picker](../../apps/web/src/App.tsx#L79)

## Authentication, authorization and ingestion

**Pass within the reviewed scope.** The integration suite rejected both cross-purpose token uses, returned identical 404 bodies for foreign and nonexistent repositories, isolated a foreign test and branch, and rejected a revoked token on the next request. The repository comes from credential lookup. Path parameters only check agreement. Test names are projected with repository ownership. A known test with no evidence on the selected branch can show repository identity and an unavailable standing. Its scores stay branch-scoped. [Boundary tests](../../apps/api/test/dashboard.integration.test.ts#L45) · [Router](../../apps/api/src/dashboard/router.ts)

Issuance uses 32 random bytes and SHA-256 over the full prefixed credential. Separate indexed arrays, active-element matching and majority revocation keep the purposes apart. Atomic capacity checks allow two active upload tokens or ten readers, permitting overlap during rotation. The test admitted ten concurrent read issuances after revocation. The CLI verifies public visibility at issuance and intentionally prints the secret once to administrator stdout. Keep that output out of captured logs. I exercised storage directly, without a hosted GitHub lookup. [Authentication](../../apps/api/src/ingest/auth.ts) · [Storage](../../apps/api/src/db/repos.ts) · [CLI](../../apps/api/src/admin/repo.ts)

The password form passes the credential to an in-memory reader. Fetch uses Authorization, omitted cookies, no referrer and no-store. Matched reads and handled errors set no-store. Errors use fixed messages and route templates. I found no credential propagation into generated URLs, repository responses, static source configuration or application request logs. The demonstration deliberately supplies temporary credentials to its operator. A revoked reader loses the workspace on an observed 401. Previously delivered data can remain visible until revalidation. [Client](../../apps/web/src/api-client.ts) · [Connect](../../apps/web/src/Connect.tsx)

**Ingestion regression verdict — pass.** Authentication still precedes body parsing. The upload router retains immediate admission, paced authentication, bounded negative caching and its 300-per-five-minute repository window. All four reads charge the authenticated internal repository ID before path comparison, with a separate 1,200-request window, concurrency slots and bounded waits. Rotating credentials does not reset that repository counter. The boundary suite exercised 200/200/429 with a two-request budget and 503 under saturation. No read path consumes upload slots. Both share the Node process and Mongo pool. Limits are per process and reserved database capacity under load remains unverified. [Upload router](../../apps/api/src/ingest/router.ts) · [Limits](../../apps/api/src/ingest/limits.ts) · [Server](../../apps/api/src/server.ts)

## API and frontend correctness

Lists and detail delegate to readTestScores. Branch times and names come from runs and test identities. The API maps stored explanations, dates and model versions. Classification filters select current standings and totals cover the whole branch before filtering. The tests compared ordering, scores, reasons, eligibility and counts against the reader, including empty branches, multi-job identities, late reports, historical, incomplete and unavailable evidence. A standing counts once per test and comparison scope. Pages can move between reads. [API integration](../../apps/api/test/dashboard.integration.test.ts#L110) · [Contract](../../packages/shared/src/dashboard/contract.ts)

Reader identity and address guard the rendered data. Aborted requests discard late answers. Tests covered rapid repository and branch switches, filter focus, paging, empty data, timeout, loss of connectivity, recovery and revocation. The prior same-branch summary can remain muted while filters load. Retryable failures retain a timestamped warning. A non-current standing cannot supply a current score, deciding environment, eligibility or actionable label through the shared schema. Past evidence is identified separately. Labels come from the service. The UI formats counts and quantities. It separates conditional failure rate and its 95% credible interval from the flakiness score and sensitivity scenarios. [Request state](../../apps/web/src/use-resource.ts) · [Evidence](../../apps/web/src/TestDetail.tsx#L148)

## Visual and usability review

I inspected all eight supplied captures, including [overview](hs-210/02-overview.png), [pending](hs-210/05-pending-detail.png), [historical](hs-210/08-historical.png), [mobile](hs-210/10-mobile.png) and [outage](hs-210/12-outage.png). The restrained dark layout, linked totals, aligned numeric columns and adjacent evidence make this a credible developer observability dashboard. Text and glyphs distinguish states even when colours fade. Mobile rows stack with field labels. The outage banner places retry above muted results. Detail separates the current decision from older environments. Small secondary captions are dense. Increasing their contrast and spacing is optional.

The local page ran in jsdom. Keyboard tests covered arrow navigation, links and focus restoration. Loading and retry paths passed. I did not independently measure physical-device overflow, contrast ratios or screen-reader output. Correct scope selection is essential. Name search and column sorting remain backlog items.

## Independent verification

Fresh loopback MongoDB 8.0.4 with disposable databases, Node 24.12.0 and two test workers. The final workspace runs passed **150 targeted tests** with zero failures or skips.

| Selection | Passed |
| --- | ---: |
| API dashboard and ingestion boundary and integration suites, from apps/api | 95 |
| Shared dashboard contract | 6 |
| Web workspace including both HTTP integration cases | 49 |

Initial root-level attempts missed the web jsdom configuration and resolved the API admin subprocess from the wrong directory. Running from the respective workspaces resolved both. The two custom cursor checks and the 201-job probe above are separate from these counts. I did not rerun the reported 718-test suite.

The [vertical slice](../../apps/web/test/integration.test.tsx#L48) spawned the demo server with fresh repositories and read tokens. HTTP uploads, MongoDB, scoring, authenticated reads and React rendering ran together with an in-process queue. The first screen showed 1 broken, 2 flaky, 4 unknown, 11 stable, 1 incomplete and 2 historical. A new environment withdrew 18 labels and the selected test lost eligibility. Scoring produced 18 unknown. Two further uploads and scoring yielded 12 stable, 2 flaky, 4 unknown and zero broken. The second case selected the other repository during rapid switching and excluded the first repository's test. This provides no live Redis or separate-worker verification.

## Production prerequisites

Track these independently of the HS-210 findings. [Production checklist](../operations/production-checklist.md) · [HS-209-R5](hs-209-r5-verification.md#hs-210-integration-and-hs-211-gates)

- Resolve finding D with destructive-write fencing, takeover regression and independent verification. Keep production purge and reset prohibited.
- Run all 14 live tests on trusted Redis with BullMQ, real ACLs, isolated connections, stalled work, restart and backlog recovery, and loss under load. Supervise the separate worker with shutdown allowance above 45 seconds.
- Complete R10 log fields, R11 failure listings beyond 200, R12 concurrent API and worker CPU and memory measurements, R13 existing-data migration rehearsal including read credentials and the branch index, and R14 readiness for stalled progress.
- Measure read latency and ingestion contention at intended scale including concurrent dashboard reads. Configure exact dashboard CORS origins and HTTPS. Verify deployment log redaction and cache behaviour.
- Alert on dead series, unfinished operations, oldest pending age and future-dated uploads. Complete the authorized dependency audit and hosted GitHub Action verification.
