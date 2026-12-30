# Implementation plan: HS-202 and HS-203

**For:** Codex
**Design:** [ADR-002](../adr/002-ingestion-and-data-model.md). It holds the contract, limits, error codes, schemas and rules. If this plan and the ADR disagree, stop and ask.
**Do not start** HS-202 until decision D3 is agreed, or HS-203 until D1 and D2 are agreed.

**HS-202 approval update (21 Dec 2026):** D1–D6 were agreed with the conditions recorded in ADR-002. The HS-202 brief requires a maintained parser, so `@federicocarboni/saxe` replaces the archived `saxes` candidate. The two approved architecture documents are updated as part of HS-202. The HS-203 plan still requires decisions about reference and demo retention and the related admin options.

**HS-203 correction (22 Dec 2026):** Ambiguous duplicate test identities are rejected before storage. Ordinary CI retention is fixed at 90 days; no-expiry reference administration remains subject to the outstanding architecture decision.

**HS-204-R1 hardening:** The ingestion API requires a test-step outcome, separates authentication, body and processing capacity, reconnects the shared MongoDB client explicitly, and enforces a 50 MiB default configurable per-repository logical storage quota.

## Rules for both tickets

- Write the listed acceptance tests first and see them fail for the right reason.
- Keep TypeScript strictness as configured. No `any`, no lint suppressions.
- Pass `npm run lint`, `npm run typecheck`, `npm run test` and `npm run build`. Keep all existing tests passing unchanged.
- Never connect to Atlas, read `.env` files or `atlas-credentials.env`, deploy, or change hosted services.
- Never put a real token, username, hostname or absolute home path in a fixture, log or snapshot.
- Do not add scoring, queue, Redis, Action, dashboard or quarantine code.
- Do not read the zoo's `labels.json`, or use its seeds and modes.

---

## HS-202: JUnit parser and validation

**Outcome:** a pure library that turns an upload envelope into validated, normalized results. It has no database, network, Express or filesystem access.

### Files

| File | Responsibility |
|---|---|
| `packages/shared/src/ingest/contract.ts` | Zod request schema, response types, error codes, limits |
| `packages/shared/src/junit/xml.ts` | Safe streaming read of JUnit into raw suites and cases. The only file that imports the XML parser |
| `packages/shared/src/junit/normalize.ts` | Framework mapping, suite-error detection, duplicate rejection |
| `packages/shared/src/junit/identity.ts` | Path normalization and `testKey` |
| `packages/shared/src/junit/redact.ts` | Failure-text sanitizing |
| `packages/shared/src/junit/index.ts` | Public entry: `parseReport` |
| `packages/shared/test/ingest/`, `packages/shared/test/junit/` | Tests and fixtures |

Expose these as subpath exports `@heisenscope/shared/ingest` and `@heisenscope/shared/junit`. **Leave the root export as it is**, so the web bundle does not pull in the parser. Add `zod` (same range as the API) and `@federicocarboni/saxe` `^0.8.0` to the shared package, plus Node types for `node:crypto`.

### Interface

```ts
export const LIMITS: {
  bodyBytes: 5_000_000; testCases: 10_000; xmlDepth: 16;
  failureChars: 2_048; failureCharsPerRun: 262_144; displayChars: 512;
};

export const ingestRequestSchema: z.ZodType<IngestRequest>;   // strict objects throughout

export function parseReport(input: {
  githubRepoId: string;
  framework: "jest" | "vitest";
  xml: string;
  pathPrefix?: string;
  // Standalone parsing without an outcome yields partial evidence.
  testOutcome?: "success" | "failure" | "cancelled" | "infrastructure_error";
}): ParsedReport;               // throws ReportError only

export class ReportError extends Error {
  readonly code: ReportErrorCode;                   // the report-related codes in the ADR
  readonly details: { path: string; message: string }[];
}

export interface ParsedReport {
  identityVersion: 1;
  evidence: "complete" | "partial";
  totals: { tests: number; passed: number; failed: number; skipped: number };
  results: {
    testKey: Uint8Array;        // 16 bytes
    file: string; suite: string; name: string;      // full normalized values
    outcome: "passed" | "failed" | "skipped";
    durationMs: number;
    failureMessage?: string;
  }[];                          // report order
  suiteErrors: { scope: "file" | "hook"; file: string; name?: string; message: string }[];
  warnings: { code: WarningCode; count: number }[];
}
```

### Implementation order

1. Contract schemas and limits.
2. Path normalization and identity, including fixed expected hashes.
3. XML reader: reject DOCTYPE; stop as soon as a depth or case limit is passed; ignore console output and properties; collect text only inside `failure` and `error`, capped while streaming at 16 KB per case.
4. Framework mapping and suite-error rules.
5. Duplicate rejection, totals, warnings, evidence status.
6. Redaction, then truncation.

### Fixtures

- **Zoo:** copy the 50 JUnit files from `reference/hs105/detector-inputs.zip` in the public zoo repository (385 KB). They are already sanitized. Copy only `runs/*/junit.xml`, not metadata or evaluation files.
- **Edge cases:** generate with real Jest 30 + `jest-junit` 17 and Vitest 4 in a temporary directory, then replace hostnames and absolute paths by hand. Do not add Jest to this repository. Cover: nested `describe`; the same name in two suites; duplicate names with one passing and one failing; `test.each` with and without a placeholder; `skip`; `todo`; a timeout; a top-level test; a file that fails to import; failing `beforeAll` and `afterAll`, including one inside a nested `describe`. For Jest, capture both default and recommended settings.
- **Hostile XML:** build inside the tests, not as files.

### Acceptance tests

**Zoo**
- [ ] All 50 reports parse to 40 distinct keys, 2,000 results, 1,570 passed and 430 failed, with no warnings, each `complete`.

**Identity**
- [ ] One known input gives a hard-coded hash, so an accidental rule change fails the build.
- [ ] `tests\a.test.js`, `./tests/a.test.js` and `tests/x/../a.test.js` give the same key.
- [ ] `pathPrefix` changes the key; the same file in two packages stays distinct.
- [ ] `../b/x.test.ts` under prefix `packages/a` becomes `packages/b/x.test.ts`; escaping the repository fails with `INVALID_TEST_PATH`.
- [ ] `/a.js`, `C:\a.js` and `\\server\a.js` fail with `INVALID_TEST_PATH`, and the error does not repeat the path.
- [ ] Different repository, file, suite or name each changes the key. Moving a character between suite and name changes it.
- [ ] Composed and decomposed Unicode give the same key; different letter case gives different keys.
- [ ] Two names that differ only after 512 characters stay distinct.
- [ ] Equivalent Jest (recommended settings) and Vitest fixtures give the same set of keys.

**Outcomes**
- [ ] Passed, failed, errored and skipped cases map as in the ADR.
- [ ] Default Jest output fails with `MISSING_TEST_FILE`, and the message names the setting to change.
- [ ] A Jest report with files but default templates is accepted with `SUITE_NOT_SEPARATED`.
- [ ] Jest's doubled "Test suite failed to run" becomes one file error, no result, and `partial`.
- [ ] A Vitest import failure becomes one file error and no result.
- [ ] Vitest `beforeAll` and `afterAll` failures, top-level and nested, become hook errors and no result.
- [ ] A normal failing Vitest test is not mistaken for a hook error, including when it is the only test in its file.
- [ ] Ambiguous duplicates reject the report regardless of ordering or outcome; repeated independent reports use distinct upload keys.
- [ ] A header count mismatch marks the report partial and warns; observed cases remain available.
- [ ] `testOutcome: "failure"` with no failure gives `partial` and `UNEXPLAINED_FAILURE`; `cancelled` gives `partial`.
- [ ] No tests and no suite errors fails with `EMPTY_REPORT`; only suite errors is accepted.
- [ ] Negative, non-numeric or infinite durations fail with `INVALID_REPORT`; sub-millisecond ones round.

**Hostile input**
- [ ] DOCTYPE, external entity, entity expansion, undefined entity, two roots, truncated XML, control characters and an empty string each fail with `MALFORMED_XML`.
- [ ] 10,001 cases and depth 17 fail with `REPORT_LIMIT_EXCEEDED`; 10,000 cases pass.
- [ ] Suites or tests named `__proto__` and `constructor` behave as ordinary names.
- [ ] Text in `system-out`, `system-err`, `properties` and `hostname` appears nowhere in the output.

**Redaction**
- [ ] Fake GitHub, AWS, Google, OpenAI-style and bearer tokens, credentials in URLs, MongoDB URIs, private-key headers and email addresses are replaced.
- [ ] A fake token crossing the 2 KB cut leaves no fragment.
- [ ] Suite-error messages go through the same redaction and limits as test failures.
- [ ] Windows and POSIX home paths are shortened; `expected`/`received` text and relative locations survive.
- [ ] ANSI codes are removed, including Vitest's leftover `[31m` form with the escape byte missing.
- [ ] The per-run total is respected, and later failures keep their outcome even with no text.
- [ ] A 5 MB adversarial message finishes promptly (no catastrophic regular expressions).

**Contract**
- [ ] The ADR's example request is valid.
- [ ] Each field's boundary values are covered; unknown keys such as `seed` or `mode` are rejected at every level.
- [ ] An object such as `{ "$ne": null }` is rejected in every string field.

### Done when

All tests pass, changes are confined to the shared package, lockfile and HS-202 architecture/plan documentation, and the web production bundle contains neither XML parser code nor `zod`.

### Not in this ticket

Routes, tokens, MongoDB, `payloadHash`, rate limits.

---

## HS-203: Persistence and ingestion API

**Outcome:** a working `POST /ingest` that is authenticated, idempotent and safe to retry.
**Depends on:** HS-202 merged.

### Files

| File | Responsibility |
|---|---|
| `apps/api/src/db/collections.ts` | Document types and typed collection access |
| `apps/api/src/db/indexes.ts` | Index definitions; `ensureIndexes`, shared by concurrent callers and retried after failure |
| `apps/api/src/db/repos.ts` | Find by token hash; create repository; add and revoke tokens |
| `apps/api/src/db/ingest-store.ts` | Find by upload key; save tests and run; classify duplicates |
| `apps/api/src/ingest/router.ts` | HTTP only: check order, status codes, response shape |
| `apps/api/src/ingest/service.ts` | The ADR's write sequence, independent of Express |
| `apps/api/src/ingest/auth.ts` | Token parsing and hashing |
| `apps/api/src/ingest/limits.ts` | Rate limit, bounded authentication and request-stage gates, global storage guard |
| `apps/api/src/ingest/body.ts` | Deadline, wire-byte and decompression bounds, UTF-8 JSON |
| `apps/api/src/db/storage.ts` | Per-repository BSON quota, inspection and scoped purge |
| `apps/api/src/ingest/database-operation.ts` | Safe transient/permanent database error classification |
| `apps/api/src/admin/repo.ts` | Repository token, quota and storage administration |
| `apps/api/src/app.ts`, `server.ts` | Mount the router and pass dependencies |

### Implementation order

1. Collections, indexes and the test-database helper.
2. Tokens, repository lookup and the admin command.
3. `ingest-store` and `service`, tested directly against MongoDB.
4. Router, error mapping and mounting.
5. Limits.
6. CI service container.

### Points that are easy to get wrong

- **Mount `/ingest` before the global `express.json({ limit: "100kb" })`** and give it its own 5 MB parser after authentication. The 100 KB limit must still apply everywhere else.
- A non-JSON content type makes Express skip parsing silently. Check it explicitly and return 415.
- The duplicate-key fallback is what guarantees correctness. The early lookup is only a shortcut.
- When inserting tests, ignore only code 11000. Rethrow anything else.
- Filter `tests` operations by both `_id` and `repoId`.
- Read the winning run with majority read concern. If it is not visible yet, return 503 so the client retries.
- Readiness and ingestion share a client with an explicit application database name, explicit recoverable connection calls, a 10-second socket timeout and a bounded readiness ping.
- Compute `expiresAt` from `receivedAt` plus 90 days. Indefinite reference retention requires a separate decision.
- Set `scoringPendingAt` in the same insert as the run. Keep a single code path after the commit so the later queue ticket has one place to enqueue from. Add no queue code or stub interface.
- Authentication work has eight slots, paced lookup starts and a bounded negative digest cache. A failed anonymous lookup never uses the authenticated repository's rate quota.
- Read at most 5 MB on the wire and after gzip expansion with a 30-second body deadline. Eight body readers and four ingestion processors have independent slots; release a slot after its stage finishes or is cancelled.
- Structurally validate the envelope before duplicate lookup; admit new timestamps only after that lookup. Under the repository write lock, recheck duplicate keys and enforce the logical repository quota before registry or run writes.

### Admin command

```
npm run --silent admin:repo -w @heisenscope/api -- create --repository owner/name --repository-id 123 [--retention-days 90] [--quota-bytes 52428800]
npm run --silent admin:repo -w @heisenscope/api -- add-token --repository-id 123
npm run --silent admin:repo -w @heisenscope/api -- revoke-token --repository-id 123 --token-id <id>
npm run --silent admin:repo -w @heisenscope/api -- inspect-storage --repository-id 123
npm run --silent admin:repo -w @heisenscope/api -- set-quota --repository-id 123 --quota-bytes 52428800
npm run --silent admin:repo -w @heisenscope/api -- purge-storage --repository-id 123 --dry-run
```

A new token is printed once, to standard output only. At most two are active. Print the database host (never the credentials) and require `--yes` when it is not local. Build the shared workspace first and supply the intended database URI through the environment. Issuance and rotation verify the public repository against GitHub.

The URI must include a database path, for example `mongodb://127.0.0.1:27031/heisenscope`. Storage inspection reports retained BSON document bytes and counts, as opposed to Atlas physical storage. A destructive purge requires stopping ingestion, reviewing the dry-run counts, and passing `--execute --yes --confirm-repository-id 123` with the matching repository selector. It removes runs and the test registry for that repository, preserving token and repository administration records. Review and retry if a partial deletion occurs; there is no automatic purge.

### Test database

Use a real MongoDB 8.0 for persistence tests. Read `MONGODB_TEST_URI`. **Refuse to run unless the host is `localhost` or `127.0.0.1`,** so tests can never reach Atlas. Use a fresh randomly named database per integration test and drop only that database. If the variable is unset, skip locally with a visible message and fail in CI. CI uses a `mongo:8.0` service container. The design uses no transactions, so a standalone server is enough.

For local verification, start a MongoDB Community 8.0 standalone on an unused loopback port with a new disposable data directory. For example, on PowerShell:

```powershell
$env:MONGODB_TEST_URI = 'mongodb://127.0.0.1:27031'
npm run test
```

The HTTP boundary tests use injected services and GitHub responses; the persistence suite checks real MongoDB writes, indexes, authorization and replay data. Failure injection explicitly tests recovery over the real database.

### Acceptance tests

**Storage and idempotency**
- [ ] A valid upload returns 201. The run, results, totals and tests match the parsed report.
- [ ] The same request again returns 200 `duplicate` with the same `uploadId`, and adds no documents.
- [ ] The same content with different JSON key order or whitespace is a duplicate. Gzipped and plain forms are equal.
- [ ] A changed payload under the same key returns 409, and the stored run is byte-for-byte unchanged.
- [ ] 25 concurrent identical requests give one 201, 24 of 200, one run and no duplicate tests. Allow for the concurrency gate by calling the service directly.
- [ ] Concurrent different payloads under one key give one winner and 409 for the rest.
- [ ] The same run with a different `uploadKey`, attempt or repository is stored separately.
- [ ] All 50 zoo reports under one run and attempt give 50 runs, 40 tests, 2,000 results and 430 failures. Sending them again changes nothing.

**Recovery**
- [ ] A failure injected after the tests insert leaves no run; a retry returns 201 and the final state equals a clean upload.
- [ ] A failure injected after the run insert but before the response: a retry returns 200.
- [ ] If index creation fails, uploads get 503 and nothing is stored; the next upload retries and succeeds.
- [ ] An unavailable database gives 503 with `Retry-After` and no driver text.

**Model**
- [ ] All ADR indexes exist with the stated options; creating them twice is harmless.
- [ ] The scoring-window query uses `repo_recent` with no in-memory sort. The pending query uses `scoring_pending`.
- [ ] Every new run has `scoringPendingAt`.
- [ ] `expiresAt` follows the approved 90-day ordinary retention. A test's expiry is later than its newest run's.
- [ ] `lastSeenAt` is not rewritten twice within a day.
- [ ] A 10,000-test report stores in under 1 MB excluding failure text.

**Security**
- [ ] Missing, malformed, unknown and revoked tokens give identical 401 responses.
- [ ] An unauthenticated 5 MB request is refused without its body being parsed.
- [ ] A token for A with B's `repositoryId` gives 403, and nothing is written for either.
- [ ] Identical reports for A and B share no test documents.
- [ ] Only the token hash is stored. Both tokens work during rotation; a revoked one stops immediately.
- [ ] A 300 MB decompression bomb gives 413.
- [ ] With a fake secret in the token, XML, branch name and failure text, captured logs and error responses contain none of them.
- [ ] Every status and `code` in the ADR table has a test, and `details` never repeats input.

**Limits**
- [ ] Upload 301 in five minutes gives 429 with `Retry-After`; another repository is unaffected.
- [ ] A fifth concurrent processing operation gives 503 without occupying a body or authentication slot. Body slots release after timeout, cancellation and parsing rejection; processing slots release after success and database failure.
- [ ] Three hundred invalid anonymous tokens leave the next valid authenticated request eligible for ingestion.
- [ ] A closed initial database connection recovers through the same API client when the isolated MongoDB server becomes reachable again.
- [ ] Repository quota checks serialize concurrent writes; over-quota repositories can acknowledge identical retained retries. Explicit dry-run and confirmed purge are scoped to one repository.
- [ ] Exceeding 20,000 identities gives 413 `REPORT_LIMIT_EXCEEDED` and stores nothing.
- [ ] Above the storage threshold gives 507. Its reading is cached, so it does not run on every request.

**Existing behaviour**
- [ ] `/health`, `/ready`, CORS, 404 and the 100 KB limit on other routes are unchanged.

### Done when

All tests pass locally and in CI against MongoDB 8.0. Report the test count and actual output. Do not deploy, create production tokens or create Atlas indexes. RP does those, then sends one zoo report twice as a smoke test.

### Not in this ticket

Queue, sweep, scoring, read endpoints, quarantine, the GitHub Action, load tests.

---

## Sequence

1. RP settles D1, D2 and D3, and updates `spec.md` to match.
2. HS-202, reviewed and merged.
3. HS-203, reviewed and merged.
4. RP fixes durable Atlas network access. Without it, a deployed `/ingest` returns 503 whenever Railway's address changes.
5. Deploy and smoke test.
6. The upload Action, scorer and ADR-003 queue can then proceed. The scorer only needs the data model, so it can start after HS-203 merges. HS-205 documents compatible reporter configuration in the test step and the post-test upload in [the integration guide](../integrations/github-actions.md).

### HS-205 GitHub Action requirement

The Action must send `metadata.testOutcome` on every upload, using the actual test-step outcome before any continue-on-error adjustment. Send `success` or `failure` for completed test steps, `cancelled` for cancelled steps, and `infrastructure_error` when infrastructure prevents reliable completion. Missing or unknown outcomes are invalid. If no report was produced, follow ADR-002's no-report behavior. Keep the metadata (including its timestamp and outcome) and upload key stable across transport retries, and send UTF-8 JSON (optionally gzipped). File-hash paths are repository-root-relative, independent of the JUnit path prefix.
