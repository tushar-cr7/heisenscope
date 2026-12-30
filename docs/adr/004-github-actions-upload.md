# ADR-004 — GitHub Actions upload integration

- Status: Implemented for HS-205, pending technical-lead review
- Context: [ADR-002](002-ingestion-and-data-model.md) and the mandatory `metadata.testOutcome` contract
- Integration guide: [GitHub Actions](../integrations/github-actions.md)

## Decision

Ship a bundled JavaScript Action at `actions/upload` with TypeScript source, a Node 24 runtime entry point, and the shared ingestion contract and bounded JUnit parser. Bundle the runtime with esbuild and include the dependency license notices. The Action directory contains everything necessary for execution once GitHub downloads it.

| Option | Operational considerations |
|---|---|
| Composite Action | Straightforward for a shell command, but HTTP retries, secure path inspection and XML validation would require multiple platform-dependent commands or dependency installation at runtime. |
| Bundled JavaScript Action | One cross-platform runtime with native fetch, AbortSignal, Git subprocesses and the existing shared parser. Consumers can run it without installing Heisenscope or its dependencies. |

GitHub supports `runs.using: node24` for JavaScript Actions. The runner sets repository, run, workflow, job and step identifiers in environment variables. Matrix coordinates and a reusable-workflow caller discriminator are explicit inputs because the Action cannot reliably infer every call site. [Action metadata syntax](https://docs.github.com/en/actions/reference/workflows-and-actions/metadata-syntax), [Default environment variables](https://docs.github.com/en/actions/reference/workflows-and-actions/variables), [Contexts](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts).

The Action runs after tests. Reporter setup belongs in the existing test command or its configuration, where Jest and Vitest generate reliable file identities. Workflows with a compatible report, configured API base and repository secret can add a five-line upload step.

## Execution identity and comparability

The API's unique index remains `(repoId, runId, runAttempt, uploadKey)`. The versioned `action-v1/<sha256>` key uses the workflow reference, job ID, GitHub action-step identifier, canonical full matrix, matrix job index, shard, reusable call ID, explicit independent execution ID and normalized report path. A valid caller-supplied upload key can override this calculation. Two invocations of the same reusable workflow must be given distinct caller IDs. Matrix jobs must supply the matrix object and job index. The entire serialized request, including timestamp and outcome, is created once and reused across transport retries.

The separate `env-v1/<sha256>` fingerprint uses the runner OS and architecture, OS release, Node runtime on PATH (or explicit runtime description), runtime platform/architecture, reporter framework, stable environment and variant labels and canonical matrix dimensions. Standard transient coordinates, seed-named keys and time-related keys are removed recursively from the comparison matrix. Callers must keep transient coordinates and secret values out of free-form environment labels and use the dedicated execution discriminators. HS-208-R1 keeps both digests unchanged. The Action checks the exact repository prefix and ref suffix of `GITHUB_WORKFLOW_REF` and sends the canonical repository-relative `workflowPath` plus `workflowCallId` when supplied. The API validates shape and trusts the authenticated sender for provenance. It never requests the workflow file. Branch, file, call ID, job and variant partition histories before the scorer builds commit cells. Display names are informational for path-qualified reports.

Upgrade the strict API before updating the Action. Legacy clients can omit both fields and retain their separate name-based history. File renames and caller ID changes start new histories. Reusable workflows must forward stable, unique call-site IDs when jobs could overlap. The runner reference alone cannot distinguish such invocations.

The upload sends the original test-step outcome. The default timestamp is the time the Action prepares the request and the default duration is the sum of reported case durations. Callers with observed wall-clock values can supply both. The checked-out Git HEAD provides the tested commit when reliably available; otherwise the Action uses the GitHub context SHA and omits file hashes.

## File-change evidence

The same parser resolves test and suite-error paths using the ADR-002 normalization rules. Only matching regular files in the checked-out Git tree are eligible. A file must be contained within the checkout and its exact working-tree bytes must reproduce the committed Git blob SHA-1. Path traversal, Git metadata paths, symlinks and ambiguous normalized aliases cannot supply hashes. Missing, modified, generated or oversized files and Git errors yield absent hashes. Source reads are bounded (2 MiB per file, 32 MiB total plus a bounded Git tree listing and the API's 5,000-entry cap). The upload contains normalized paths and blob IDs only, alongside the JUnit report.

This conservatively omits evidence when checkout transformations such as CRLF conversion cause bytes to differ from the commit. Even a reliable unchanged test-file hash cannot show that its dependencies or configuration were unchanged. HS-206 still needs to define the baseline treatment of missing file evidence.

## HTTP and trust boundary

The upload sends UTF-8 JSON, optionally gzip-compressed, with the repository bearer token. It uses HTTPS for remote destinations and permits HTTP only to explicit loopback testing destinations. Redirects are returned as permanent errors. Four total requests are allowed, each with a 15-second request timeout. Transient transport failures and the transient API/edge status codes receive exponential backoff with jitter, respecting Retry-After up to a 30-second wait budget. A longer server delay ends that attempt sequence. Validation, auth, mismatches, conflicts, quotas and explicit permanent database errors terminate the upload. Diagnostic output consists of known status and error codes.

Fork pull requests fail closed before token handling. The Action also skips privileged pull_request_target, workflow_run and issue_comment events. Users must avoid executing fork-controlled code with privileged credentials. Ordinary same-repository PRs require matching immutable head and base repo IDs. [GitHub guidance on secure pull_request_target use](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target).

The default exit code is zero for upload errors so an unavailable service cannot change a successful test job into a failed one. An opt-in flag can make upload failures fatal. The Action neither modifies the test step nor changes its recorded outcome.

## Verification

The root build produces the distributable bundle and the test command builds it before exercising the local API. An isolated integration test executes a copied bundle under Node 24 with a separate checkout and database, sends a failed test report and checks duplicate storage, independent shard identity and authentication failure behavior. The CI drift check verifies that the committed runtime corresponds to source.

