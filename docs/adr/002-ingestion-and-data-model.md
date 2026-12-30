# ADR-002: Ingestion and data model

**Status:** Accepted (HS-202 technical lead approval, 21 Dec 2026)
**Date:** 21 Dec 2026
**Deciders:** RP
**Ticket:** HS-201
**Related:** [spec.md](../spec.md) · [ADR-001](001-stack.md) · [HS-202/HS-203 plan](../plans/hs-202-203-ingestion.md) · Brief sections 6, 7 and 16

---

## Decision in brief

1. `POST /ingest` takes one JUnit report per request, as a JSON envelope, authenticated by a repository-scoped token.
2. Each upload becomes **one MongoDB document** in `runs`, with its test results embedded. That single insert is the commit point, so a run is either fully stored or not stored.
3. An upload is unique on **`(repoId, runId, runAttempt, uploadKey)`**, not on `(runId, attempt)`. A payload hash separates a harmless retry from a conflicting reuse of the key.
4. A test's identity is a versioned hash of GitHub repository ID, normalized file path, suite and test name. Reports that do not say which file a test is in are rejected.
5. The stored run carries its own "needs scoring" marker, so a failed queue submission cannot lose it.

6. Ordinary CI runs expire after 90 days. Preserve versioned reference evidence separately and keep the seeded demo dataset bounded.
7. v1.0 accepts public repositories. An administrator issues high-entropy, repository-scoped, revocable tokens.
8. [ADR-005](005-scoring.md) groups outcomes by repository, test, commit, environment fingerprint, branch, workflow identity and job. Public repository visibility does not authorize external disclosure of potentially sensitive failure text.

The technical lead explicitly approved these decisions in HS-202. See [Conflicts with the specification](#conflicts-with-the-specification) for the remaining questions.

HS-203's mandatory correction rejects ambiguous duplicate identities in one report, including identical outcomes. Independent executions are represented by distinct upload keys.

HS-204-R1 hardens connection recovery, authentication admission, per-repository storage allocation, request stages, execution outcome integrity and administrative storage operations. The approved embedded-run and retention architecture remains in effect.

The run-level TTL and sensitive-text restrictions supersede the corresponding earlier batch-execution and public-data wording in ADR-001.

## Context

The spec needs uploads that are validated (F2), stored once (F3) and later scored, diagnosed and quarantined. The forces that shape the design:

- **Atlas Free:** 512 MB, 100 operations a second, a 32 MB in-memory sort limit, and 10 GB of transfer each way per rolling 7 days ([Atlas limits](https://www.mongodb.com/docs/atlas/reference/free-shared-limitations/), checked 21 Dec 2026).
- **One small process:** the API has about 0.5 GB RAM, uses about 230 MB at rest, and will also host the BullMQ worker.
- **Unreliable delivery:** the API sleeps, so clients will retry, including after uploads that in fact succeeded.
- **Untrusted input:** JUnit files contain whatever a test printed, including paths, hostnames and possibly secrets.
- **Precision is the product.** An ingestion shortcut that manufactures a false "passed and failed on the same code" damages the one number Heisenscope exists to report.

### What real reports look like

I generated reports with `jest` 30 + `jest-junit` 17 and `vitest` 4.1 on Windows, covering edge cases, and read the 50 sanitized zoo runs. These findings drive the parser rules:

| Finding | Consequence |
|---|---|
| The zoo runs up to 200 executions inside one workflow run | `(runId, attempt)` would keep one and drop the rest |
| `jest-junit` defaults have no `file`, and set `classname` and `name` to the same joined string | Tests cannot be identified; two files can collide |
| `jest-junit` hides a suite that crashed on load unless `reportTestSuiteErrors` is on | A report can look complete when it is not |
| With that option on, the crash appears as two test cases (`Test suite failed to run`) that the header counts omit | Strict count checks would reject valid reports |
| Vitest has no `file` by default; `testsuite@name` is the file and `testcase@name` is `A > B > title` | Each framework needs its own mapping |
| Vitest reports a failed `beforeAll`/`afterAll` as an extra test case named after the innermost `describe` | It would become a "test" that only ever fails |
| Vitest reports a file that failed to load as a test case named after the file | Same problem |
| Jest reports `test.todo` as a pass; Vitest reports it as skipped | Known limitation: invisible in Jest's XML |
| Neither reporter reveals that a test passed only after an in-runner retry | Known limitation: `retry` hides flakiness from Heisenscope |
| Paths use `\` on Windows, and Vitest writes the machine's hostname | Normalize paths; never store the hostname |

## Requirements

| # | Requirement |
|---|---|
| R1 | Same upload sent twice, sequentially or concurrently, is stored once |
| R2 | Two different reports are never merged or dropped, including matrix jobs, repeated executions and run attempts |
| R3 | A crash at any point leaves nothing that affects scores, and a plain retry repairs it |
| R4 | The same test has the same identity on Windows and Linux, and across runs, branches and environments |
| R5 | One repository's token cannot read, write or influence another repository's data |
| R6 | Hostile or oversized input is refused with bounded CPU and memory |
| R7 | A stored run is always eventually scored, even if Redis was down |
| R8 | Fits in 512 MB with room for scores, labels and the LLM cache |
| R9 | Supports scoring by commit, per-test timelines, diagnosis from failure text, and quarantine |

## Options considered

### Option A: one document per execution (the brief's model)

`runs`, `tests` and `executions` collections. Each result is an `executions` document, unique on `(runId, testKey)`. A transaction, or a status flag plus cleanup, makes the write atomic.

### Option B: results embedded in the run (recommended)

`runs` holds the metadata and a compact `results` array. `tests` holds identities. There is no `executions` collection.

### Option C: store raw XML, parse later

`/ingest` saves the compressed XML and acknowledges; a worker parses it.

### Comparison

A and B were measured on a local MongoDB 8.0.4 replica set: 200 runs of 500 tests (100,000 executions), 1% failing with 600-byte messages, index sizes read after a forced checkpoint. Local timings only compare the options; they do not predict Atlas latency.

| | A: row per execution | B: embedded | C: raw XML first |
|---|---|---|---|
| Bytes per execution, data + indexes | **362** | **56** | Not measured; XML is kept in addition to parsed rows |
| 500 tests × 20 uploads/day × 90 days | ~326 MB | ~50 MB | Above A or B |
| Insert per 500-test run | 7.6 ms | 2.0 ms | n/a |
| Atomic without a transaction | No | Yes | Only for the raw file |
| Read all results for a 100-run window | 50,000 documents | 100 documents (26 ms) | As A or B |
| One test's 100-run timeline | Index lookup | `$filter` over 100 documents (19 ms) | As A or B |
| Invalid upload gets an immediate 400 | Yes | Yes | **No**, breaks F2 |
| Matches the brief's wording | Yes | No | No |

### Trade-off analysis

**Why B.** Re-scoring after an upload needs recent history for *every* test in that run. B reads that as one document per run. A gathers it from as many documents as there are executions. B also removes a class of bugs: with one insert there is no half-written run to detect or clean up.

**What B costs.**
- One test's timeline reads whole runs and filters on the server. That is fine for windows of about 100 runs. If it becomes slow, the scorer can keep a short recent-outcomes array per test.
- A document is capped at 16 MB. The 10,000-test limit gives about 0.5 MB, plus at most 256 KB of failure text.
- Ad-hoc queries over single executions need `$unwind`.
- Run metadata expires with its results. The brief only expires executions.

**Why not A.** It works, and transactions are available on a replica set. It uses about 6.5 times the storage for a per-row access pattern we rarely need, on a database where storage is the hard limit. Revisit it if the database moves to a paid tier and queries by individual execution become common.

**Why not C.** The user would learn that the upload was invalid only after CI had moved on.

MongoDB time-series collections were ruled out early because they do not support unique indexes.

## Data model

```
repos 1 ──── * runs        runs.repoId
repos 1 ──── * tests       tests.repoId
runs.results[].t ────────► tests._id
scores.t ─────────────────► tests._id (one document per series)
```

### `repos`

```ts
{
  _id: ObjectId,
  githubRepoId: string,       // GITHUB_REPOSITORY_ID; survives renames. Authoritative.
  owner: string, name: string,
  ownerLower: string, nameLower: string,
  uploadTokens: [{ id: string, hash: Binary /* 32 B */, createdAt: Date, revokedAt?: Date }],
  visibility: "public",      // verified during administrative registration
  retentionDays: 90,         // ordinary CI; reference retention options remain open
  storageQuotaBytes?: number, // default 50 MiB for older registrations
  createdAt: Date
}
```

### `runs`: one uploaded report

A CI run with three jobs has three documents, grouped by `(repoId, runId, runAttempt)`.

```ts
{
  _id: ObjectId,
  repoId: ObjectId,
  runId: string,              // digits; a string avoids precision questions
  runAttempt: number,
  uploadKey: string,          // which report within this attempt
  payloadHash: Binary,        // 32 B
  schemaVersion: 1, identityVersion: 1,

  sha: string,                // commit actually checked out and tested
  branch: string, event: string, workflow: string, job: string,
  workflowPath?: string, workflowCallId?: string,
  seriesId: Binary,          // omitted on pre-R1 runs until backfill
  variant: string,            // OS, Node version and matrix values
  framework: "jest" | "vitest",
  testOutcome: "success" | "failure" | "cancelled" | "infrastructure_error",
  executedAt: Date,           // client clock; orders the timeline
  receivedAt: Date,           // MongoDB's clock; drives expiry
  durationMs: number,

  evidence: "complete" | "partial",
  totals: { tests, passed, failed, skipped },   // counted from observed, unique test cases
  suiteErrors: [{ scope: "file" | "hook", file: string, name?: string, message: string }],
  warnings: [{ code: string, count: number }],
  fileHashes: [{ p: string, h: string }],       // optional; test file -> Git blob SHA
  results: [{
    t: Binary,                // tests._id, 16 B
    o: 0 | 1 | 2,             // passed, failed, skipped
    d: number,                // duration, integer ms
    m?: string                // sanitized failure text, failures only
  }],                         // report order is kept: useful for order-dependent flakes

  scoringPendingAt?: Date,    // present means "not scored yet"
  scoringRevision?: ObjectId, // identifies that request; a series reset replaces it
  expiresAt: Date             // receivedAt + 90 days
}
```

Short field names are used only inside `results`, where they repeat thousands of times. The repository layer maps them to readable names. `fileHashes` is an array because file paths contain dots, which make poor field names.

New runs always store `testOutcome`. The validator permits historical documents without this field so they remain readable and can be maintained; later scoring must treat missing step-outcome evidence as unknown.

### `tests`: one stable identity

```ts
{
  _id: Binary,                // testKey, 16 B
  repoId: ObjectId,
  file: string, suite: string, name: string,    // display copies, 512 characters max each
  firstSeenAt: Date,
  lastSeenAt: Date,           // refreshed at most once a day
  expiresAt: Date             // lastSeenAt + retention + 7 days
}
```

### Derived scoring data (HS-208-R1)

Runs carry a computed `seriesId`. Its first 16 SHA-256 bytes hash JSON of [repository ObjectId hex, exact branch, workflow identity, normalized job, variant]. Workflow identity is `["path", workflowPath, workflowCallId ?? null]` or `["legacy", normalizedName]`. Upload uniqueness and test identity stay unchanged.

`series_state` stores the series ID as _id, repository ID, epoch, generation and monotone asOf. It has no TTL. The worker stores one replaceable summary per test and series under the first 16 SHA-256 bytes of JSON `["score-v1", testKeyHex, seriesIdHex]`. Each summary records context, epoch and generation, model output including scoreSensitivity, evidence counts and completeness, conditional rate and basis, diagnostics, source status, baseline, latest execution coordinates, execution bounds, scoring horizon, staleAfter and expiry. See [ADR-005](005-scoring.md) and [the worker contract](../reviews/hs-208-r1-remediation.md).

HS-209 adds worker state ([ADR-003](003-queue-and-worker.md)). None of it counts towards a repository's quota.

| Where | What |
|---|---|
| `repos.scoringPausedAt` | Set while an operator has paused scoring |
| `repos.scoringOperation` | The purge or series reset that owns the repository: ID, kind, series, machine, process, last confirmation and, if it failed, its end. Scoring and uploads are off while it exists. It never expires (HS-211B-R1) |
| `repos.activeUploads` | Uploads being stored: ID, machine, process and start. A purge or reset waits for them. Absent when there are none |
| `tests.incarnation`, `scoring_failures.incarnation` | Random value, new each time the document is created, so that a late delete cannot match a recreated row (HS-211A, corrected in HS-211B-R1). Absent on older rows |
| `series_state.confirmation` | Random ID written with majority concern to confirm a claim before clearing markers |
| `scoring_failures` | One row per series and kind of work, while an attempt runs or a failure is unresolved: attempt token and lease, category, code, counts and next attempt. Deleted on success, and 97 days after the last change |
| `scoring_workers` | One heartbeat per worker process, the repository it is scoring, its last reconciliation and last score. Deleted after one day of silence |

### Indexes

```js
db.repos.createIndex({ githubRepoId: 1 }, { unique: true, name: "uniq_github_repo" })
db.repos.createIndex({ ownerLower: 1, nameLower: 1 }, { unique: true, name: "uniq_owner_name" })
db.repos.createIndex({ "uploadTokens.hash": 1 }, { unique: true, name: "uniq_token_hash",
  partialFilterExpression: { "uploadTokens.hash": { $exists: true } } })

db.runs.createIndex({ repoId: 1, runId: 1, runAttempt: 1, uploadKey: 1 },
  { unique: true, name: "uniq_upload" })                         // idempotency; lists a CI run's reports
db.runs.createIndex({ repoId: 1, executedAt: -1 }, { name: "repo_recent" })   // timelines
db.runs.createIndex({ repoId: 1, seriesId: 1, "results.t": 1, executedAt: -1, _id: -1 }, { name: "test_history" })
db.runs.createIndex({ repoId: 1, seriesId: 1, executedAt: -1 }, { name: "series_recent" })   // whole-series scans for large suites (HS-209)
db.runs.createIndex({ repoId: 1, seriesId: 1, scoringPendingAt: 1, _id: 1, executedAt: 1 }, { name: "series_requests",
  partialFilterExpression: { scoringPendingAt: { $exists: true } } })         // replaces series_pending (HS-209-R2)
db.series_state.createIndex({ repoId: 1 }, { name: "repo_state" })
db.scoring_failures.createIndex({ repoId: 1 }, { name: "repo_failures" })
db.scoring_failures.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0, name: "ttl_failures" })
db.scoring_workers.createIndex({ heartbeatAt: 1 }, { expireAfterSeconds: 86400, name: "ttl_workers" })
db.scores.createIndex({ staleAfter: 1 }, { name: "stale_scores" })
db.scores.createIndex({ repoId: 1, seriesId: 1, epoch: 1, staleAfter: 1 }, { name: "series_epoch" })   // replaces series_stale
db.scores.createIndex({ repoId: 1, score: -1 }, { name: "repo_score" })
db.scores.createIndex({ repoId: 1, branch: 1, t: 1 }, { name: "branch_test" })   // replaces repo_test
db.scores.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0, name: "ttl_scores" })
db.runs.createIndex({ scoringPendingAt: 1 }, { name: "scoring_pending",
  partialFilterExpression: { scoringPendingAt: { $exists: true } } })         // only unscored runs
db.runs.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0, name: "ttl_runs" })

db.tests.createIndex({ repoId: 1, lastSeenAt: -1 }, { name: "repo_tests" })
db.tests.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0, name: "ttl_tests" })
```

`tests` needs no separate `(repoId, testKey)` index: `_id` is unique and already includes the repository. Do not index `results.t`. It would add an entry per execution and undo most of the storage saving.

The API creates these indexes before accepting its first upload. Transient initialization failures return 503; permanent database configuration failures return 500 with `DATABASE_ERROR`. An upload must never be accepted without `uniq_upload` in place.

### Support for later features

| Feature | How the model supports it |
|---|---|
| Scoring | Read through `test_history` for the target keys in one repository and series. Select each test independently and group its outcomes by SHA |
| Timeline | The same window filtered to one `testKey`, ordered by `executedAt` |
| Diagnosis | Sanitized failure text in `results.m`; a diagnosis cites `(runs._id, testKey)` |
| Quarantine | Superseded by [ADR-007](007-quarantine.md): a collection of its own, per test, branch, workflow and job. `tests` still expires |
| Isolation | Every document has `repoId`; `testKey` also includes the repository |
| Evaluation | The parser is a library, so the harness can read zoo files without the API |

**`variant` matters.** With a Node 20/22 matrix, a test that always fails on 22 both passes and fails on one commit. Grouped by commit alone, a consistently broken test looks flaky. The scorer must never mix variants. Job and legacy workflow names use trimmed, NFC-normalized case-sensitive identifiers. Path-qualified histories use the canonical workflow file and optional call ID. Keep the existing environment fingerprint unchanged. Run IDs, attempts and upload keys distinguish executions only.

**`fileHashes` is collected now** because it cannot be reconstructed later. The spec says a failure that began after the test file changed is not flakiness evidence, and JUnit does not say whether a file changed. B1 requires a later pass on the same SHA with matching hashes for the same test file. Missing or ambiguous file proof gives `unverified`. Conflicting hashes exclude the entire cell.

### Storage budget

| Item | Allowance |
|---|---|
| Runs, 90-day default retention | ~300 MB, about 5 million executions at 56 bytes |
| Tests | ~20 MB (estimate) |
| Scores, diagnoses, labels, LLM cache | ~80 MB |
| Headroom | ~110 MB |

At 400 MB of data plus indexes, `/ingest` returns 507 and stores nothing. The server caches database statistics for 30 seconds and reserves estimated write footprints within that window, including possible registry entries. The estimate is process-local and conservative; the actual byte count is periodically refreshed on demand. Ordinary CI retention is 90 days, allowing late GitHub re-runs to meet earlier attempts. Keep versioned reference inputs separately from ordinary CI, for example the sanitized reference fixture archive. The seeded demo dataset has a finite storage budget and must be replaced or evicted within that budget. HS-203 enables ordinary 90-day retention only. The exact demo cap and any non-default retention override remain open before demo/reference administration is enabled.

Each repository has a configurable **50 MiB default logical storage allocation**. Admission sums the BSON sizes of its retained run and test documents using repository-scoped queries and adds the proposed run and new registry document sizes. This application allocation excludes repository registrations, index overhead, and Atlas physical compression. The global storage guard continues independently. Duplicate lookup precedes quota admission, including a second lookup under the repository write lock. Quota admission and registry/run writes are serialized per repository within the single API process. The storage measurement is performed on new uploads, so TTL expiration and confirmed purges reclaim capacity on subsequent checks. This requires scanning the matched BSON documents; revisit if measured ingestion latency warrants a reconciled usage counter. Changing the quota does not delete existing evidence.

Administrators can inspect the allocation and actual logical usage, adjust the quota, and preview a repository-scoped purge. Purge defaults to dry-run. Execution requires `--execute --yes --writers-stopped --confirm-repository-id <id>` matching the explicit repository selection. Stop the API, the worker and every other writer first. The purge also blocks new uploads and scoring itself, waits for those in progress, and changes nothing if they do not end. Inspection reports derived scores separately from repository quota usage. Purge removes the selected repository's runs, generation state, scores, scoring failures and then test registry, reports deletion counts, and preserves registration, quota and token records. One purge or series reset runs at a time per repository. After a partial failure uploads and scoring stay off until an operator recovers the purge by its ID ([ADR-003](003-queue-and-worker.md#purge-and-reset)). No automated purge is scheduled.

## API contract: `POST /ingest`

### Request

```
POST /ingest
Authorization: Bearer hsc_<43 base64url characters>
Content-Type: application/json; charset=utf-8
Content-Encoding: gzip            (optional, recommended)
```

```jsonc
{
  "schemaVersion": 1,
  "metadata": {
    "repository": "octo-org/shop",
    "repositoryId": "123456789",
    "runId": "50638971743",
    "runAttempt": 1,
    "uploadKey": "test/0/__heisenscope_upload",
    "sha": "06866bb27de1d5353a1933b01dd9ef4ba8acd167",
    "branch": "main",
    "event": "push",
    "workflow": "CI",
    "workflowPath": ".github/workflows/ci.yml",
    "job": "test",
    "variant": "Linux;node=24",
    "executedAt": "2026-12-21T13:51:51.000Z",
    "durationMs": 973,
    "testOutcome": "failure",
    "pathPrefix": "packages/cart",
    "fileHashes": [{ "path": "packages/cart/tests/a.test.ts", "blobSha": "…40 hex…" }]
  },
  "report": { "format": "junit", "framework": "vitest", "xml": "<?xml …" }
}
```

JSON was chosen over multipart because one Zod schema then covers the whole request and no upload-parsing dependency is needed.

| Field | Rule |
|---|---|
| `repository` | `owner/name`, 140 characters max. Informational; a rename must not break uploads |
| `repositoryId`, `runId` | String of 1–20 digits, no leading zero |
| `runAttempt` | Integer 1–1,000 |
| `uploadKey` | 1–200 of `A-Z a-z 0-9 . _ / -` |
| `sha`, `blobSha` | 40 lowercase hex characters |
| `branch`, `event`, `workflow`, `job`, `variant` | 256 characters max; `variant` may be empty |
| `executedAt` | ISO 8601 UTC; at most 10 minutes in the future when admitting a new upload |
| `durationMs` | Integer 0–86,400,000 |
| `workflowPath` | Optional for legacy clients. Exact NFC repository path under `.github/workflows/`, one .yml or .yaml filename, 512 characters maximum. Disallow @, colon, backslash and path aliases |
| `workflowCallId` | Optional trimmed nonblank caller discriminator up to 256 characters. Requires workflowPath |
| `testOutcome` | Required: `success`, `failure`, `cancelled` or `infrastructure_error` |
| `pathPrefix` | Optional; repository-relative directory that report paths are relative to |
| `fileHashes` | Optional; 5,000 entries max. Repository-root-relative paths normalized by the same rules as test paths, independently of `pathPrefix`. Conflicting hashes for one normalized path are rejected; identical aliases collapse in storage |
| `framework` | Required: `jest` or `vitest`. The client knows; guessing from XML would be fragile |

Objects are strict: unknown fields are rejected. In particular, zoo seeds, modes and labels cannot leak into detector data by accident.

The shared `validateIngestRequest` boundary helper produces response-safe errors. For idempotency, structural validation precedes the retained upload lookup and the clock-relative check applies only to a new upload. The HTTP body limit applies to both wire bytes and the decompressed UTF-8 JSON envelope; the parser additionally bounds the XML string.

**`uploadKey`** names one report within one run attempt. HS-205 implements a versioned digest of the workflow reference, job ID, GitHub action identifier, canonical matrix, `strategy.job-index`, shard, reusable-workflow call ID, independent execution ID and normalized report path. The Action accepts a valid explicit override. Workflows supply the relevant discriminators when using matrices or repeatedly invoking the same reusable workflow. The key and serialized request stay identical across transport retries. See [ADR-004](004-github-actions-upload.md).

**`variant`** must include everything about the environment that could legitimately change a result. It must not include the attempt, time, seed or repetition index.

### Responses

`201 Created` for a new upload; `200 OK` with `"status": "duplicate"` and the original result for a repeat.

```json
{
  "status": "stored",
  "uploadId": "6766c0f1e4b0a1b2c3d4e5f6",
  "evidence": "complete",
  "totals": { "tests": 40, "passed": 30, "failed": 10, "skipped": 0 },
  "warnings": []
}
```

Errors extend the API's existing `{ "error": string }` shape. `details` holds at most 20 items and never repeats submitted values.

```json
{ "error": "Tests have no file path.", "code": "MISSING_TEST_FILE",
  "details": [{ "path": "report.xml", "message": "Set addFileAttribute to \"true\" in jest-junit." }] }
```

| HTTP | `code` | When | Client should |
|---|---|---|---|
| 400 | `INVALID_JSON`, `INVALID_REQUEST` | Body or metadata fails validation | Not retry |
| 400 | `MALFORMED_XML` | Not well-formed, truncated, or contains a DOCTYPE | Not retry |
| 400 | `INVALID_REPORT` | Valid XML but not a usable JUnit report | Not retry |
| 400 | `MISSING_TEST_FILE`, `INVALID_TEST_PATH` | No file, or an absolute path or one outside the repository | Fix configuration |
| 400 | `EMPTY_REPORT` | No tests and no suite errors | Not retry |
| 400 | `DUPLICATE_TEST_IDENTITY` | Ambiguous duplicate identity in a report | Give parameterized cases distinct names or split executions into independent uploads |
| 401 | `UNAUTHORIZED` | Missing, malformed, unknown or revoked token (all identical) | Not retry |
| 403 | `REPOSITORY_MISMATCH` | Token belongs to another repository | Not retry |
| 408 | `BODY_TIMEOUT` | Body transmission did not complete in time | Retry with backoff |
| 409 | `UPLOAD_CONFLICT` | Same key, different content | Set a distinct `uploadKey` |
| 413 | `PAYLOAD_TOO_LARGE`, `REPORT_LIMIT_EXCEEDED` | Over a size or count limit | Not retry |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | Not JSON, or unsupported encoding | Not retry |
| 429 | `RATE_LIMITED` | Too many uploads | Retry after `Retry-After` |
| 500 | `INTERNAL_ERROR` | Unexpected | Retry (safe) |
| 500 | `DATABASE_ERROR` | Permanent database validation, authorization or configuration rejection | Investigate and correct the server configuration |
| 503 | `UNAVAILABLE` | Transient database failure or a request stage is busy | Retry after `Retry-After` |
| 507 | `STORAGE_LIMIT` | Storage guard reached | Not retry |
| 507 | `REPOSITORY_STORAGE_LIMIT` | Repository logical allocation reached | Inspect usage or adjust the allocation administratively |

### Limits

| Limit | Value | Reason |
|---|---|---|
| Body, on wire and after decompression | 5 MB each | A 40-test zoo report is 8 KB raw and 1.6 KB gzipped |
| Body-read deadline | 30 seconds | Absolute deadline for authenticated body transmission |
| HTTP headers / request deadline | 15 / 45 seconds | Bounds slow HTTP requests |
| Test cases per report | 10,000 | About 0.5 MB stored |
| XML nesting depth | 16 | JUnit needs about 5 |
| XML elements (including ignored elements) | 100,000 | Bounds dense reports even when they contain few tests |
| Total attribute length on one element | 65,536 characters | Bounds dense or oversized tags, including ignored attributes |
| Full file, suite and test name | 4,096 characters each | Bounds identity inputs while preserving names longer than the display limit |
| Raw captured failure text | 16,384 UTF-8 bytes per case | Bounds text before sanitization |
| Failure text | 2,048 UTF-8 bytes per test, 262,144 per run | Bounds the main variable-size field; suite errors share the budget |
| Identities per repository | 20,000 | Stops names with random values growing without limit |
| Uploads per repository | 300 per 5 minutes | Allows a 200-execution zoo job |
| Authentication lookups | 8 in flight; starts paced to roughly 50/s | Bounds anonymous DB work; no cumulative failed-token lockout |
| Concurrent body reads / parsing | 8 per process | Bounds buffered bodies and gzip expansion |
| Concurrent ingestion processing | 4 per process | Separate gate after authentication and body parsing; excess gets 503 |

### Interpreting a report

| Input | Handling |
|---|---|
| Passed | `o: 0` |
| `<failure>` or `<error>` on a test | `o: 1`, with sanitized text |
| `<skipped>` | `o: 2`. Kept for the timeline; **never** scoring evidence. Failure wins if both are present |
| Jest `Test suite failed to run` | One file-scope `suiteErrors` entry (the two XML entries collapse); no test result; `partial` |
| Vitest failure where `name` equals the suite name and is the file's only case | File-scope suite error; `partial` |
| Vitest failure where `name` equals the suite name and the file has other cases | Hook-scope suite error; `partial` |
| Vitest failure whose `name` matches a `describe` segment of another case in the same file | Hook-scope suite error; `partial` |
| Jest synthetic `Test execution failure: could be caused by test hooks like 'afterAll'.` | Hook-scope suite error; `partial` |
| Unknown case child elements or outcome attributes | Reject with `INVALID_REPORT`; a reliable test outcome cannot be established |
| Header counts differ from actual cases | Accept observed cases, mark `partial`, warn `COUNT_MISMATCH` |
| `testOutcome` is `failure` but nothing failed | Accept as `partial`, warn `UNEXPLAINED_FAILURE`. Typical of a crashed Jest suite with default settings |
| `testOutcome` is `success` but a failure or suite error was observed | Accept observed evidence as `partial`, warn `CONTRADICTORY_OUTCOME` |
| `testOutcome` is `cancelled` or `infrastructure_error` | Accept observed evidence as `partial` |
| Missing or unknown `testOutcome` in an upload | Reject with `INVALID_REQUEST`. Standalone parser calls without metadata yield partial evidence and `MISSING_TEST_OUTCOME` |
| Truncated XML | Reject. We cannot tell what is missing |
| No report file | The Action warns and uploads nothing |
| `system-out`, `system-err`, `properties`, `hostname` | Ignored and never stored |

**Partial runs** exclude the whole execution for cancelled, infrastructure-error, missing or contradictory step outcomes. Exclude tests in files with suite or hook errors. Observed passes and failures in other files and reports with only count mismatches or unexplained failures remain eligible. Skipped tests and missing environments are excluded. Missing tests remain unknown.

**Known imprecision:** a real Vitest test with exactly the same name as a `describe` block in its file is recorded as a hook error when it fails. This can miss a flake but cannot invent one.

The actual reporter fixtures also show that Jest can attribute a failing `beforeAll` to individual cases, and can emit an explicit synthetic execution-failure case after `afterAll`. Only the latter marker is separable by XML alone. Jest's `todo` has no skipped marker and is indistinguishable from a pass; Vitest's todo is skipped. Neither format identifies successful in-runner retries. Missing cases remain unknown. Vitest's delimiter-based full name cannot disambiguate literal ` > ` inside a title (the reporter provides a flattened name); equivalent identities across frameworks require consistent suite/title configuration.

## Test identity

```
testKey = first 16 bytes of SHA-256( JSON.stringify(["v1", githubRepoId, file, suite, name]) )
```

A JSON array keeps field boundaries unambiguous, so `("a", "bc")` and `("ab", "c")` differ. `githubRepoId` survives repository renames and is the same in every environment.

| | `file` | `suite` | `name` |
|---|---|---|---|
| Jest | `testcase@file` (required) | `testcase@classname` | `testcase@name` |
| Vitest | `testcase@file`, else `testsuite@name` | Everything before the last ` > ` in `testcase@name`, else empty | The remainder |

Equivalent Jest and Vitest suites produced identical keys in my check, so migrating between them keeps history if Jest uses the recommended settings:

```
addFileAttribute: "true"        classNameTemplate: "{classname}"    titleTemplate: "{title}"
ancestorSeparator: " > "        reportTestSuiteErrors: "true"
```

If every case in a Jest report has `classname` equal to `name`, the templates are probably still the defaults. The upload is accepted with a `SUITE_NOT_SEPARATED` warning. Identities remain stable until the settings change.

**Path normalization**, in order: replace `\` with `/`; reject absolute paths (`/…`, `C:/…`, `//server/…`) and control characters; join to `pathPrefix`; resolve `.` and `..`; reject anything outside the repository; apply Unicode NFC. Case is preserved because Linux paths are case-sensitive. Suite and name get NFC and trimming only.

**Missing file:** rejected, not guessed. Without it, same-named tests in different files would merge into one apparently flaky test, and quarantine could not find the test.

**Duplicate names in one report** (usually `test.each` without a placeholder) reject the entire report with `DUPLICATE_TEST_IDENTITY`. Test names need stable disambiguating parameters, and independent executions need separate upload keys. This preserves conflicting outcomes for analysis. The recognized pair of synthetic Jest file-crash markers represents a suite error, with zero test executions. Repeated or ambiguous Vitest hook markers are rejected if their identity conflicts with another case.

**Renames** create a new identity. Linking old to new is out of scope. Names containing timestamps or random values create a new identity every run; the 20,000 limit contains this.

**Changing the rules** requires a new version prefix (`v2`) and a migration decision, because all history hangs off these keys.

## Idempotency

`payloadHash` is SHA-256 of `JSON.stringify` of the structurally Zod-parsed envelope. Zod outputs keys in schema order, so JSON key order and whitespace do not matter. File-hash paths are normalized for storage after hashing the validated submitted envelope, preserving exact transport-retry identity.

Idempotency is guaranteed for retained run documents. After ordinary retention expires, the upload key may be accepted again. The stored run is the authoritative evidence; incomplete registry writes may leave identities with no corresponding execution until they expire.

### Write sequence

1. Authenticate, then read and validate the body.
2. Look up the key. If it exists, answer now: same hash gives 200, different hash gives 409. If the stored run lacks some of its test names, a request with the same hash continues instead and restores them (HS-211B-R1). Apply the clock-relative future timestamp check only for new uploads so an accepted retry survives clock skew. The clock is MongoDB's, so a wrong API host clock can neither admit nor refuse a report (HS-209-R2).
3. Parse the XML and compute identities. Nothing has been written yet.
4. Under the repository write lock, record the upload in `repos.activeUploads`. This fails with 503 while a purge or reset holds the repository. Then recheck the upload key, enforce the repository identity capacity, logical quota and global storage guard, insert unknown `tests` unordered, and verify any duplicate-key races and registry membership within the authenticated repository. Refresh `lastSeenAt` where it is over a day old. Hold the lock through step 6.
5. **Insert the `runs` document with majority write concern.** This is the commit point.
6. On a duplicate-key error, read the winner and compare hashes as in step 2. Otherwise check that all test names still exist, so that `stored` always promises both. Remove the entry from `repos.activeUploads`.
7. Try to enqueue scoring without waiting for it, and respond.

Step 2 is an optimization. Correctness comes from the unique index in step 5, because two requests can both pass step 2. In a local test, 25 simultaneous inserts of one key with two different payloads gave exactly one stored run, 12 duplicates and 12 conflicts.

| Situation | Result |
|---|---|
| Client retries after a lost response | 200 `duplicate` |
| Two identical uploads at once | One 201, one 200 |
| Existing key, changed payload | 409. The first upload stays; nothing is overwritten |
| Matrix or multiple jobs | Different `uploadKey`, so all are stored |
| "Re-run failed jobs" | New `runAttempt`, so stored as new evidence |
| Repeated suite in one job | Different index in `uploadKey`, so all are stored |
| Same workflow run ID in two repositories | Separate, since `repoId` is in the key. GitHub only promises uniqueness within a repository |
| One reusable workflow called twice | Keys may collide. The result is a visible 409, not silent loss |

Overwriting on conflict was rejected: it would let a leaked token or a misconfigured job rewrite history.

## Security

**Tokens.** `hsc_` plus 32 random bytes in base64url. Only the SHA-256 is stored; a slow hash adds nothing for a 256-bit random secret. The token is shown once, looked up by hash, and can be revoked. Two may be active at once so rotation needs no downtime. An administrator script issues them, since the spec excludes user accounts.

The admin command verifies the immutable ID and public visibility from GitHub before issuing or rotating a token. Revocation is available even if a repository is no longer public. Registration is an administrative verification point; continuous visibility synchronization remains a later concern. The command requires `--yes` for a remote database and prints the token once on standard output, with the token ID on standard error. The API queries active token hashes on every request.

**Order of checks.** Token, then that repository's rate limit, then bounded body read/decompression, then ingestion processing. Malformed tokens require no database lookup. Well-formed tokens use a separate bounded, paced authentication stage, and a 2,048-entry, 30-second negative digest cache avoids repeated unknown-token lookups. Positive authorization is looked up in MongoDB on each request. Failed authentication never consumes a repository upload quota or creates a cumulative global lockout. Separate body and processing gates release on completion, failure or cancellation; slow bodies cannot occupy processing slots. `/ingest` is mounted before the existing global `express.json({ limit: "100kb" })`.

Readiness and ingestion share one explicit MongoDB client with a named application database in `MONGODB_URI`. Ingestion explicitly calls `connect()` before database operations, permitting recovery from a closed topology after initial connection failure. Readiness checks connectivity with a bounded ping. Only classified transient MongoDB conditions yield a retryable 503; permanent database errors yield safe 500 errors without retry guidance.

Schema validators and indexes initialize lazily with bounded MongoDB operations, sharing one in-flight initialization promise and permitting retry after a failed initialization. Collection validators constrain stored document shapes and array lengths. The upload key unique index remains the commit arbiter across concurrent requests.

**Isolation.** `repoId` always comes from the token, never the body. The body's `repositoryId` must match it, which catches a secret copied to the wrong repository. Every repository-layer function requires a `repoId`.

**XML.** HS-201 evaluated `saxes`, a strict streaming parser with one dependency, against `fast-xml-parser` on the same inputs:

| | `saxes` 6 | `fast-xml-parser` 5 |
|---|---|---|
| Undefined entity, two roots, control characters | Rejected | Accepted |
| Truncated file | Rejected | Parsed, unless a separate validator is called |
| Internal DTD entity | Rejected through its DOCTYPE event | Expanded |
| Stop early on count or depth | Yes, streaming | Depth only |
| Dense 5 MB report | 60 ms | 338 ms |

HS-202 selected [`@federicocarboni/saxe` 0.8.0](https://www.npmjs.com/package/@federicocarboni/saxe) for the maintained-parser requirement. The [original `saxes` repository was archived on 31 Dec 2025](https://github.com/lddubeau/saxes). The replacement has no runtime dependencies, includes TypeScript types, handles XML 1.0 strictly, exposes early SAX events and processing bounds, prohibits DTDs by default and does not fetch external entities. HS-202 explicitly prohibits DTDs and supplies no entity resolver. Its smaller adoption and pre-1.0 version warrant keeping the parser isolated behind `xml.ts`, using the lockfile and running the hostile-input tests when upgrading. The measurements above remain historical results for the original candidates.

**Decompression bombs.** HS-204 reads at most 5 MB of authenticated wire bytes and uses capped gzip expansion at 5 MB before decoding UTF-8 JSON. A 300 MB expansion regression exercises the HTTP boundary.

**Sensitive text.** Failure and suite-error messages are untrusted. Before storage, both have ANSI codes removed, absolute paths and user directories shortened, and recognizable credentials (including AWS, Stripe, Slack, npm, JWT, password assignments, Basic and Bearer authentication) and email addresses replaced by `[redacted]`, and are then cut to 2,048 UTF-8 bytes without splitting characters. Test names retain identity-relevant text; the documentation must warn against putting secrets in names. Redact the bounded capture before storage truncation, dropping an incomplete trailing token if capture was capped. Pattern matching is best effort. Registration is limited to public repositories, and public visibility alone never makes failure text safe for external LLM disclosure. The later diagnosis feature must independently establish that evidence is cleared for disclosure; potentially sensitive or uncertain failure text stays within the application. The zoo exporter's `privacyIssue` patterns are the starting list.

**Logs and errors** contain the upload ID, repository ID, code and counts. They never contain the token, body, XML, failure text or database driver messages.

**Injection.** Zod guarantees scalar types before any query, so an operator object such as `{ "$ne": null }` cannot reach MongoDB. The dashboard must render names and messages as text.

**Pull requests from forks** receive no secrets, so the Action must skip with a notice and exit successfully. Documentation must not suggest `pull_request_target` as a workaround: it exposes secrets to untrusted code.

**Accepted risk.** A leaked token lets someone add false runs to that one repository until it is revoked. They cannot read data or change stored runs.

## Queue compatibility

**[ADR-003](003-queue-and-worker.md) now decides the queue and worker design.** This section records the constraints it had to meet.

MongoDB and Redis cannot commit together, so MongoDB is the source of truth and the queue is only a prompt to do work.

- `scoringPendingAt` is written in the same insert as the run. A stored run is therefore always marked as needing scoring.
- After storing, the API tries to enqueue a job. If Redis is down, it logs that and still returns 201.
- A sweep finds old `scoringPendingAt` values through the small partial index and enqueues them again.
- The worker acknowledges captured IDs only after durable writes cover their entire test set and the claim is still current. See the [HS-209 contract](../reviews/hs-208-r1-remediation.md).

This also covers Redis losing its data after accepting a job, which a "queued" flag would not. Runs stored before the queue exists will be picked up when it ships.

**Notes for ADR-003**
- Jobs may run more than once, so the worker must recompute from `runs`, never increment counters.
- Using the upload ID as the BullMQ job ID removes duplicates, but a retained completed or failed job with that ID makes a later add do nothing. Configure removal on completion and failure.
- Cap sweep attempts so one bad run cannot loop forever.
- *Superseded by ADR-003, which explains why.* Do not sweep on a permanent timer. It creates outbound traffic that can stop Railway sleeping. Sweep at startup, after each stored upload, and on a backoff timer active only while something is pending.

## Failure scenarios

| Failure | State left behind | Recovery |
|---|---|---|
| API asleep or restarting | Nothing | Action retries with backoff |
| Crash before step 4 | Nothing | Retry stores it |
| Crash between steps 4 and 5 | Some identities with no results | Harmless; retry reuses them, or they expire |
| Crash after step 5, before the response | Complete run, marked pending | Retry gets 200; the sweep scores it |
| Database timeout during step 5 | Unknown | 503; retry gives 201 or 200 |
| Database unavailable | Nothing | 503 with `Retry-After` |
| Redis down | Complete run, marked pending | Sweep |
| Worker crashes mid-score | Still pending | Sweep; recomputation is safe |
| Unique index missing | Nothing accepted | 503 until indexes exist |
| Storage guard reached | Nothing | 507; remove data under the approved demo/reference policies or review the capacity budget |
| Job cancelled mid-test | No file, or truncated XML | Nothing stored; a missing run is not evidence |
| Railway's outbound IP changes | Nothing; every upload gets 503 | Update the Atlas allowlist. Known from ADR-001, still unresolved |

## Acceptance criteria

The architecture is met when all of these pass. The [plan](../plans/hs-202-203-ingestion.md) assigns each to a ticket.

1. The 50 zoo reference reports produce exactly 40 identities, 2,000 results and 430 failures.
2. Those 50 reports, sent under one `runId` and attempt with distinct `uploadKey`s, are stored as 50 runs.
3. Sending all 50 again changes no stored result and adds no documents.
4. Concurrent identical uploads store one run; a changed payload under the same key gets 409 and leaves the original intact.
5. Windows and Linux forms of the same report give the same identities.
6. Equivalent Jest and Vitest suites give the same identities.
7. Suite crashes and hook failures never become test results.
8. A failure injected between any two writes is repaired by a plain retry.
9. A token for repository A can never create or alter data for repository B.
10. DOCTYPE, entity-expansion, deep-nesting and decompression-bomb inputs are refused within the limits.
11. No token, hostname, home directory or fake secret planted in failure text appears in the database, logs or responses.
12. Every newly stored run has `scoringPendingAt`.

## Non-goals

- Scoring, baseline rule, bands or any statistics
- BullMQ, Redis, workers or the sweep itself
- The GitHub Action, dashboard, quarantine endpoints or LLM tagger
- User accounts, self-service sign-up or a token-management screen
- CI providers other than GitHub Actions, or test frameworks other than Jest and Vitest
- Storing raw XML or console output
- Linking renamed tests, or detecting in-runner retries
- Loading zoo labels, or using seeds and modes as detector input

## Conflicts with the specification

The technical lead explicitly approved the ingestion decisions in HS-202, and `spec.md` has been amended for those decisions. The table preserves the HS-201 comparison with the brief, with approval status below.

| # | Specification says | Problem | Proposed change |
|---|---|---|---|
| 1 | Unique on `runId + attempt` (spec §4.4, brief §6, §7, §16) | Keeps one report per attempt, dropping matrix jobs and 49 of 50 zoo executions. Run IDs are also only unique within a repository | Unique on `(repoId, runId, runAttempt, uploadKey)` |
| 2 | Separate `executions` collection, written in batches, with TTL (brief §7) | About 6.5 times the storage, and needs a transaction or cleanup | Embed results in `runs`; TTL moves to `runs` |
| 3 | Index `(testKey, sha)` on executions | No such collection under change 2 | Scoring reads a window through `test_history` |
| 4 | Evidence unit is one test on one commit SHA (brief §7) | In a matrix, a test broken on one Node version looks flaky | Evidence unit is repository + test + SHA + `variant` + workflow + job |
| 5 | Failure after the test file changed is not evidence (spec §5) | JUnit has no file-change information | Collect `fileHashes` in the upload |
| 6 | One `tokenHash` per repository | Rotation would need downtime | An array of token hashes |
| 7 | Repositories unique on `(owner, name)` | Renames break the link | Also unique on GitHub's repository ID |
| 8 | Five lines of YAML (F1) | Default `jest-junit` output cannot identify tests | HS-205 documents reporter configuration in the test step and a five-line post-test upload for workflows with compatible reports and an existing API URL configuration |
| 9 | Upload enqueues a re-score job (spec §4.4) | The queue does not exist yet | HS-203 only marks runs as pending |

Changes 1–4 and 9 are approved. The approved immutable repository identity and revocable repository token model are consistent with changes 6–7. HS-205 collects optional verified Git blob hashes and defines the five-line upload step and reporter setup (see [ADR-004](004-github-actions-upload.md)). HS-207 resolves (5) in [ADR-005](005-scoring.md).

Two notes on the zoo:

- The 50-run reference was executed locally and has no GitHub run ID. The evaluation harness should read it through the parser library, not through production `/ingest`.
- Its recorded commit is a private one that is absent from the public repository's history (see the zoo's `docs/public-history.md`).

## Decisions from HS-201

| # | Decision | Approved resolution |
|---|---|---|
| D1 | Embed results (B) or one document per execution (A)? | B, embed in runs |
| D2 | Adopt the four-part upload key? | Yes |
| D3 | Reject Jest reports without file paths, or accept them with weaker identity? | Reject unreliable file identity with actionable configuration guidance |
| D4 | Default retention? | 90 days for ordinary CI; versioned reference evidence separately preserved; bounded demo storage |
| D5 | Public repositories only for v1.0? | Yes; public visibility alone cannot authorize external disclosure of failure text |
| D6 | How do outside users get a token? | RP issues high-entropy repository-scoped revocable tokens by administrative script for the 3–5 invited users. Later, consider GitHub OIDC |

## Open decisions

- Review whether a future registry should support full paths for baseline verification beyond the display limit.
- Specify the demo storage cap, the administration of any reference datasets in MongoDB, and non-default retention overrides.
- Define an explicit clearance mechanism before sending failure evidence to an external LLM provider.

## Consequences

**Easier:** idempotency is one index and one insert, so it can be explained and tested simply. Storage lasts about six times longer. The evaluation harness and API share one parser.

**Harder:** questions about individual executions need aggregation. Jest users need the compatible reporter settings documented in the integration guide. The brief's interview answer on duplicate uploads needs updating.

**Revisit if:** timelines get slow, reports regularly exceed 10,000 tests, the API runs more than one replica (rate limits are per process), or the database moves to a paid tier.
