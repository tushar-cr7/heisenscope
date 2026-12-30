# HS-210-R3 final dashboard remediation verification

**NO-GO for HS-211 handoff.** The original 201-job failure is fixed. A damaged bookmark with an explicitly empty scope still displays the first job's decision and eligibility. This is the remaining decision-integrity blocker. Strict validation also falls short of the proposed contract. **Defer ADR-006 acceptance** pending the focused corrections below.

Reviewed the uncommitted tree against [R1](hs-210-r1-review.md), [R2](hs-210-r2-remediation.md), [ADR-006](../adr/006-dashboard-read-access.md) and the [R5 verification](hs-209-r5-verification.md). I used disposable loopback MongoDB, fresh scoring fixtures, authenticated HTTP requests and React rendered in jsdom. Independent probes ran in memory.

## R1–R6

| Finding | Verdict | Observed result |
| --- | --- | --- |
| R1 · Job selection | Partial, P1 | All 201 valid links passed. The suite opened each job and checked its identity, classification and eligibility against the row, including a flaky first job and an unknown last job. Detail pages held 50/50/50/50/1 entries and kept the last job selected. Deleted, absent and nonempty malformed IDs showed no substitute decision. Empty and repeated fragment parameters remain unsafe below. |
| R2 · Long cursor | Pass | Repeated the 480-character workflow filename stem and 250 copies of U+754C each for call ID and job, with tests a and b, limit 1. The 183-character cursor returned HTTP 200 on page two with a distinct test and no continuation. The escaped-name and long-branch regression also passed. |
| R3 · Upload freshness | Pass | The API test compared the summary with the newest stored upload on main before and after another upload, with a newer upload elsewhere excluded. The web test failed the branch poll with 503 and refreshed the standings. The age changed from 24 hours to just now with one pending upload. The two sequential reads allow an intervening upload to appear in the timestamp one refresh early, as documented. |
| R4 · Broken wording | Pass | Seven earlier passes and three recent failures rendered “3 failed, 7 passed” and “Repeated failures on recent commits.” The UI retained the supplied classification. |
| R5 · Validation | Partial, P3 | The original suffix, metadata, repeated-key and unknown-key cases now return 400. Cross-query, noncanonical and obsolete cursors were rejected. Impossible numeric positions and a repeated parameter beyond the parser's cutoff still returned 200. |
| R6 · Branch truncation | Pass | I uploaded to 501 additional branches. The service returned 500 with truncated true and omitted main. Directly requesting main returned both original standings. UI tests verified the notice, named branch entry, invalid input, no-report state and complete-list behaviour. |

## Remaining findings

### P1 · Explicit empty and ambiguous bookmarks can display an unrelated decision

**Rendered reproduction.** I used the web test fixtures with two distinct scopes and opened a valid repository, main branch and test link. Append `&scope=` and connect. The detail request omitted scope. The page displayed “Current label” and “Eligible” for the first job. With `&scope=0000000000000001&scope=0000000000000009` it sent only the first ID and showed the same decision. With the absent ID alone or `scope=zz` it showed the unavailable notice and withheld eligibility. The API separately rejects empty scope values.

The [fragment parser](../../apps/web/src/route.ts#L20) collapses an empty value to absence and takes only the first occurrence. [Detail](../../apps/web/src/TestDetail.tsx#L15) treats absence as permission to use the default. The [route unit test](../../apps/web/test/units.test.ts#L11) currently expects empty scope to disappear.

Preserve the distinction between an absent scope and an invalid selection. Reject bare, empty and repeated scope fields before defaulting. Exercise cold bookmarks and hash changes from an eligible job with those inputs. Assert no selected job, current decision or eligibility until an unambiguous choice is made. Keep the default for an omitted field.

### P3 · Canonical encoding accepts impossible positions

Using a real main-branch limit-one cursor, keep the query prefix and key, replace the first two tuple elements with 99 and 42, then encode the compact JSON as unpadded base64url. The authenticated list returned **200 with zero items**. Status 0 and score −100 also returned 200. Neither can come from this reader. The [tuple](../../apps/api/src/scoring/read.ts#L99) accepts arbitrary finite numbers. The [envelope](../../apps/api/src/dashboard/service.ts#L105) checks the query prefix and serialization. A well-formed invented key also passed. This changes the starting position within already authorized data.

Validate integer status indices and the score domain, including the null sentinel and non-current constraints. Add HTTP tests for negative, fractional and excessive indices and impossible scores. ADR-006 promises an issued cursor while the implementation checks canonical form and query association. Clarify the contract for valid positions whose source rows move or expire. A cursor should remain usable after the original row disappears.

### P3 · Repeated keys past the query parser cutoff

On the authenticated list, concatenate `?branch=main`, 1,000 ampersands and `branch=other`. I received **200 for main**. A single ampersand returned 400 INVALID_REQUEST. The [router](../../apps/api/src/dashboard/router.ts#L17) validates the parsed query after the parser has discarded the tail. Reject overlong parameter sequences before truncation and test repeated and unknown trailing fields. This probe showed no repository crossover.

## Reader ordering, selection and continuation

I uploaded and scored job200 down to job0 for a single test with identical status and score. I independently sorted the names by the full digest of the normalized comparison scope and compared the entire sequence at page sizes 13 and 100. Both matched exactly, with 201 distinct IDs and unchanged totals. Both ended at job142 and selected job142 on the first detail page. The original job99 position changed with the new order. The implementation suite checked every link and all five detail pages. The ranking uses the test key followed by the full scope digest, independent of display names. Same-name workflows with different paths and call sites passed. [Scope identity](../../apps/api/src/scoring/context.ts#L16) · [Rank and continuation](../../apps/api/src/scoring/read.ts#L97)

I then left a new variant pending for that last job. With explicit test identity, current-only filter, limit one and a selector for that job, the reader returned a pending selection with null score and eligibility false. Counts were 201 total, 200 current and 1 pending, with one waiting upload. A second repository queried with the first repository's test key returned no selected scope, one unavailable placeholder and zero classifications. The selector runs on the rolled-up standing before filters and page trimming. Each retry creates a fresh report. The dashboard supplies one test key for selection. [Read loop](../../apps/api/src/scoring/read.ts#L188) · [Aggregation](../../apps/api/src/scoring/read.ts#L217) · [Detail](../../apps/api/src/dashboard/service.ts#L81)

**Collision handling is implicit.** I observed no collision. By inspection the public scope ID uses 16 hex characters and selection overwrites a previous match. A duplicate public ID within a test would silently select the last match. The rank uses all 64 hex characters. If two complete ranks were equal at a page boundary, the continuation comparison would skip the remaining equal entry. Ordinary score ties passed. This is a design limitation, with no naturally occurring duplicate demonstrated. Add a test double supplying duplicate IDs and require ambiguous selection to fail closed. For duplicate complete ranks, detect ambiguity or supply a deterministic secondary key. [ID generation](../../apps/api/src/dashboard/service.ts#L24) · [Selection and comparison](../../apps/api/src/scoring/read.ts#L222)

**Obsolete links.** A short pre-R2 raw-scope position with the correct query prefix returned 400 INVALID_CURSOR. The original 2,853-character form hit the 2,048-character request bound first and returned 400 INVALID_REQUEST. Neither restarted at the first page. List errors offer a reset. In jsdom an obsolete detail continuation with an explicit scope rendered an error and retry with no decision. The back link is available. A direct reset of the scope page while retaining the requested scope would improve recovery. [List](../../apps/web/src/Branch.tsx#L25) · [Detail](../../apps/web/src/TestDetail.tsx#L26)

## Targeted regression results

**174 distinct tests passed, zero failures.** The API subtotal of 95 includes the 40 reader cases. I also ran those 40 separately to verify the R5 count. Independent probes above are additional observations.

| Selection | Passed |
| --- | ---: |
| HS-209-R5 reader integration | 40 |
| HS-209-R5 shared evidence and scoring selection | 12 |
| Dashboard API boundary and MongoDB integration | 55 |
| Shared dashboard contract | 7 |
| Web workspace including both local HTTP integration cases | 60 |

The R5 filter excluded 38 unrelated shared cases. The reader suite covered first scoring during a read, pending representative expiry, concurrent revisions, exhausted retries, cohort expiry, incomplete evidence, aggregate counts and pagination. Dashboard integration covered cross-repository denial. I found no regression in authoritative classifications, pending detection, totals or repository isolation. [R5 cases](../../apps/api/test/scoring-read.integration.test.ts) · [Dashboard integration](../../apps/api/test/dashboard.integration.test.ts) · [Web detail](../../apps/web/test/TestDetail.test.tsx)

To repeat with a disposable loopback MONGODB_TEST_URI, run Vitest from apps/api for test/scoring-read.integration.test.ts and test/dashboard with two workers and a 90-second test timeout. Run the web workspace with that URI, shared test/dashboard, and the [R5 shared filter](hs-209-r5-verification.md#targeted-verification). The HTTP demo uses an in-process queue.

## Recommendation

**Defer ADR-006 acceptance and hold HS-211 handoff** until explicit invalid scope links cannot show a decision. Close the strict-validation gaps or revise the documented guarantees before accepting the ADR. The [existing production gates](../operations/production-checklist.md) remain separate and unresolved. This verdict rests on the reproduced dashboard behaviour.
