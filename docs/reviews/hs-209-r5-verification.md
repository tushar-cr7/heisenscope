# HS-209-R5 final read-contract verification

**GO for HS-210 dashboard development.** The three [R3 counterexamples](hs-209-r3-verification.md#confirmed-dashboard-defects) now give conservative or supported decisions. I found no remaining dashboard blocker in the requested scope. I recommend accepting [ADR-003](../adr/003-queue-and-worker.md) as revised in R4, including its production restrictions at lines 139 and 185.

## Independent results

I checked the [R4 remediation](hs-209-r4-remediation.md) against the working tree and ran the schedules below through ingestion, persistence and `readTestScores`. For A and B I used fresh fixtures for the list, explicit key, flaky filter and pagination. The single-test fixtures used two failures followed by two passes on one SHA. The paging fixtures used three keys and a page size of one.

| R3 finding | Verdict | Observed result |
| --- | --- | --- |
| A · First score during a read | Pass | I completed Windows scoring for newer run 102 after the initial revision read and before the pending check. The result moved from pending to current unknown with both variants, zero waiting, zero flaky and zero eligible. The flaky page was empty. Continuous additions also passed the regression that requires pending after bounded retries. |
| B · Expiring pending representative | Pass | I deleted the oldest of two waiting Windows uploads immediately after grouping. The interleaved read counted two, the next counted one and MongoDB retained one marker. Both reads returned pending, unknown and ineligible. The flaky filter returned zero rows. The deletion simulated TTL timing. |
| C · Retired variant at the observation cap | Pass | I scored flaky Linux runs 98–101, then replacement run 102 and later passes from run 100. At 99, 100 and 101 later passes the replacement retained 102, used 100 statistical observations and stayed current stable. Linux remained historical. Both distinct upload keys on attempt 2 and increasing attempt numbers yielded zero flaky and zero eligible. |

Across A–C each three-key traversal returned three distinct keys exactly once. Every page retained the full status and classification totals and zero eligible count. A returned three current unknowns, B three pending and C three current stable. The detail and filtered answers agreed with those decisions. These traversals held the data steady after the controlled interleaving. Separate pages have independent read times.

The reader detects added and removed series across the repository, retries before returning the report and withholds authority under sustained changes. Pending counts and scope now come from one branch-scoped aggregation. The loader uses the highest eligible run ID after conflict resolution and before slicing the statistical history. See [reader](../../apps/api/src/scoring/read.ts#L112), [revision comparison](../../apps/api/src/scoring/read.ts#L157), [ranking and counts](../../apps/api/src/scoring/read.ts#L206), [selection](../../packages/shared/src/scoring/evidence.ts#L179) and [loader](../../apps/api/src/scoring/load.ts#L148).

## Related checks

- **Cohort expiry passed.** I placed run 102 eighty days in the past, followed by 100 recent passes from run 100. Stored `staleAfter` equalled execution time of 102 plus 90 days. With the reader clock set one millisecond before and exactly at that boundary, the result was current stable. One millisecond later it was historical unknown and ineligible. Empty and truncated history regressions also passed. [Snapshot age](../../apps/api/src/scoring/store.ts#L19)
- **Legacy upgrade passed.** I cleared the Windows series ID, request revision and marker in the fixture and invoked the real backfill during the legacy lookup. The subsequent aggregation found one pending upload. The reader withheld the Linux label and eligibility. A legacy row seen before assignment also withholds authority. [Pending lookup](../../apps/api/src/scoring/read.ts#L112) · [Backfill](../../apps/api/src/scoring/context.ts#L34)

## Targeted verification

**52 tests passed** across 40 reader integration tests and 12 selected shared tests. The name filter excluded 38 unrelated shared cases. The independent probes above are additional checks. MongoDB 8.0.4 ran on loopback with disposable databases. Initial connection failures occurred during setup. The successful run used a fresh directory and startup delay. I removed the temporary server data after verification.

```powershell
node node_modules/vitest/vitest.mjs run apps/api/test/scoring-read.integration.test.ts --testTimeout=60000
node node_modules/vitest/vitest.mjs run packages/shared/test/scoring/evidence.test.ts packages/shared/test/scoring/score.test.ts -t 'newest|workflow reruns|cohort'
```

Set `MONGODB_TEST_URI` to a disposable standalone loopback instance for the first command. The probes used the existing scoring fixture and temporary in-memory hooks. The expiry check used a controlled read clock.

## HS-210 integration and HS-211 gates

Use the [R3 read contract](hs-209-r3-verification.md#hs-210-read-service-contract) for lists, detail, filters, counts and badges. Authorize repository access in the API before calling `readTestScores(db, repoId, query)`. Use the item's current decision fields and the report's aggregate counts. Display pending explicitly. Treat historical variants and previous labels as context. Any future quarantine action requires fresh authorization and evidence validation protected against concurrent changes.

Development databases with pre-R4 scores can retain the former cohort until rescoring or refresh. Use freshly scored fixtures for HS-210 acceptance.

**Production remains blocked under HS-211.** Finding D, production infrastructure testing, dependency auditing and trusted live Redis verification remain open. Production purge and reset remain prohibited. ADR acceptance records the design decision and gives no deployment approval. [Production checklist](../operations/production-checklist.md)
