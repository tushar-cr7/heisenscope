# Upload test results from GitHub Actions

Heisenscope accepts one observed Jest or Vitest execution per upload. Use the Action after your test command, even when tests fail. The repository must be registered by the Heisenscope administrator.

The examples use `tushar-cr7/heisenscope/actions/upload@v0.1.0`. After publication, resolve the release tag with `git rev-parse v0.1.0^{commit}` in a verified checkout and pin both Actions to that full SHA. During local development of Heisenscope itself you can use `./actions/upload` after checkout.

## Configure the repository

1. Request a repository-scoped upload token from the administrator. The administrator registers your public repository with its immutable GitHub repository ID. See the [administrative CLI](../plans/hs-202-203-ingestion.md).
2. In your GitHub repository settings, open **Secrets and variables → Actions**. Create a repository secret `HEISENSCOPE_UPLOAD_TOKEN` containing the issued token. Use a repository variable `HEISENSCOPE_API_URL` with the HTTPS API base URL. The Action appends `/ingest`.
3. Provide the API variable to your job and use `permissions: contents: read` for checkout. The Action uses its repository token and needs no additional GitHub API permissions.

~~~yaml
permissions:
  contents: read
jobs:
  test:
    runs-on: ubuntu-latest
    env:
      HEISENSCOPE_API_URL: ${{ vars.HEISENSCOPE_API_URL }}
    steps:
      - uses: actions/checkout@v5
      - uses: actions/setup-node@v5
        with:
          node-version: '24'
      - run: npm ci
      # Add the test and upload steps below.
~~~

Pin the other Actions to reviewed full commit SHAs when adopting the workflow. Revoke and replace a leaked token through the administrator. Avoid placing secrets in reports, matrix values, environment labels, paths or workflow logs.

## Five-line upload step

If your job already produces a compatible repository-relative `junit.xml` from Jest, gives its test step the ID `tests`, and has the API URL configured as above, add these five lines.

~~~yaml
- uses: tushar-cr7/heisenscope/actions/upload@v0.1.0
  if: ${{ !cancelled() && steps.tests.outcome != 'skipped' }}
  with:
    token: ${{ secrets.HEISENSCOPE_UPLOAD_TOKEN }}
    test-outcome: ${{ steps.tests.outcome }}
~~~

The status function permits the upload step after a failed test while avoiding upload after cancellation. `steps.tests.outcome` preserves the original step outcome even with `continue-on-error`. A failing test remains failing under the job's existing settings; by default, an upload error only emits a warning. See the [GitHub steps context](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts#steps-context).

Additional reporter setup or upload options are required if your workflow uses another report name, Vitest, monorepo-relative paths or matrix coordinates.

## Jest reporter setup

Install and commit the reporter dependency and lockfile in your test repository (`npm install --save-dev jest-junit`). The reporter must have file attributes enabled, stable suite/test names and suite-error reporting. The following step assumes Jest is already installed and your tests use Jest's normal configuration.

~~~yaml
- name: Run Jest
  id: tests
  env:
    JEST_JUNIT_OUTPUT_FILE: junit.xml
    JEST_JUNIT_ADD_FILE_ATTRIBUTE: 'true'
    JEST_JUNIT_CLASSNAME: '{classname}'
    JEST_JUNIT_TITLE: '{title}'
    JEST_JUNIT_ANCESTOR_SEPARATOR: ' > '
    JEST_JUNIT_REPORT_TEST_SUITE_ERRORS: 'true'
    JEST_JUNIT_INCLUDE_CONSOLE_OUTPUT: 'false'
    JEST_JUNIT_INCLUDE_SHORT_CONSOLE_OUTPUT: 'false'
  run: npx jest --ci --reporters=default --reporters=jest-junit
~~~

Follow it with the five-line upload step. Existing Jest reporter config can supply the same settings. See the [jest-junit reporter options](https://github.com/jest-community/jest-junit#configuration).

Start with a fresh report for each invocation. If the test command runs under a package directory and the XML paths are relative to that directory, pass a root-relative `report-path` such as `packages/cart/junit.xml` and `path-prefix: packages/cart`. If the XML already contains repo-root-relative paths, leave `path-prefix` empty.

## Vitest

Vitest has a built-in JUnit reporter. Use its default file-based suite names and normal test names.

~~~yaml
- name: Run Vitest
  id: tests
  run: npx vitest run --reporter=default --reporter=junit --outputFile.junit=junit.xml

- uses: tushar-cr7/heisenscope/actions/upload@v0.1.0
  if: ${{ !cancelled() && steps.tests.outcome != 'skipped' }}
  with:
    token: ${{ secrets.HEISENSCOPE_UPLOAD_TOKEN }}
    test-outcome: ${{ steps.tests.outcome }}
    framework: vitest
~~~

See [Vitest reporters and output files](https://vitest.dev/guide/reporters.html). Use relative test-file paths and avoid ambiguous duplicate test names.

## Matrix and shards

For a matrix, explicitly pass the complete matrix and the zero-based strategy job index. An optional shard ID distinguishes separately scheduled shards. Set `fail-fast: false` so a failing matrix leg does not cancel other measurements.

~~~yaml
strategy:
  fail-fast: false
  matrix:
    os: [ubuntu-latest, windows-latest]
    node: [22, 24]
    shard: [1, 2]
runs-on: ${{ matrix.os }}
env:
  HEISENSCOPE_API_URL: ${{ vars.HEISENSCOPE_API_URL }}
steps:
  - uses: actions/checkout@v5
  - uses: actions/setup-node@v5
    with:
      node-version: ${{ matrix.node }}
  - run: npm ci
  - name: Run Jest shard
    id: tests
    env:
      JEST_JUNIT_OUTPUT_FILE: junit.xml
      JEST_JUNIT_ADD_FILE_ATTRIBUTE: 'true'
      JEST_JUNIT_CLASSNAME: '{classname}'
      JEST_JUNIT_TITLE: '{title}'
      JEST_JUNIT_ANCESTOR_SEPARATOR: ' > '
      JEST_JUNIT_REPORT_TEST_SUITE_ERRORS: 'true'
    run: npx jest --ci --shard=${{ matrix.shard }}/2 --reporters=default --reporters=jest-junit
  - uses: tushar-cr7/heisenscope/actions/upload@v0.1.0
    if: ${{ !cancelled() && steps.tests.outcome != 'skipped' }}
    with:
      token: ${{ secrets.HEISENSCOPE_UPLOAD_TOKEN }}
      test-outcome: ${{ steps.tests.outcome }}
      matrix: ${{ toJSON(matrix) }}
      matrix-job-index: ${{ strategy.job-index }}
      shard-id: ${{ matrix.shard }}
~~~

The comparable environment groups equivalent shards and separates Node/OS configurations. For repeated executions, give each independent invocation its own `execution-id` when the same job, action identifier and report path would otherwise collide. A job rerun automatically has a new GitHub run attempt.

## Workflow identity and upgrades

Upgrade the API before the Action. The upload reads `GITHUB_WORKFLOW_REF` from the runner. For `octo/shop/.github/workflows/ci.yml@refs/heads/main`, it checks the repository and sends `workflowPath` as `.github/workflows/ci.yml`. A missing or ambiguous reference fails validation. Use a canonical NFC filename ending in .yml or .yaml without @, colon or backslash. The display name may change without resetting history. Moving the workflow file starts a new series. Old clients that omit the path keep a separate name-based history. Their reports cannot establish evidence in a path-qualified series.

## Reusable workflow calls

For a called workflow that can be invoked more than once by the same parent, require an input such as `caller-id` and forward it to the Action's `workflow-call-id`. Each call site supplies a stable, unique discriminator.

~~~yaml
# Called workflow, relevant fragment
on:
  workflow_call:
    inputs:
      caller-id:
        type: string
        required: true
    secrets:
      HEISENSCOPE_UPLOAD_TOKEN:
        required: true

# In the called workflow upload step:
# with:
#   workflow-call-id: ${{ inputs.caller-id }}
#   token: ${{ secrets.HEISENSCOPE_UPLOAD_TOKEN }}
#   test-outcome: ${{ steps.tests.outcome }}
~~~

~~~yaml
# Caller workflow, relevant fragment
jobs:
  contract:
    uses: ./.github/workflows/test.yml
    with:
      caller-id: contract
    secrets:
      HEISENSCOPE_UPLOAD_TOKEN: ${{ secrets.HEISENSCOPE_UPLOAD_TOKEN }}
  integration:
    uses: ./.github/workflows/test.yml
    with:
      caller-id: integration
    secrets:
      HEISENSCOPE_UPLOAD_TOKEN: ${{ secrets.HEISENSCOPE_UPLOAD_TOKEN }}
~~~

Forward the matrix and job-index inputs as applicable. Use a stable discriminator for each reusable call site that could otherwise share a job ID, including distinct called files. It becomes `workflowCallId` in the comparison key. Keep the same call ID across repetitions. Matrix dimensions and job index already distinguish execution keys. An explicit `upload-key` can be supplied when a workflow has custom execution coordinates.

## Inputs and outputs

| Input | Default / meaning |
|---|---|
| `api-url` | HTTPS API base URL. Defaults to `HEISENSCOPE_API_URL`. |
| `token` | Required repository upload token; use an Actions secret. |
| `test-outcome` | Required. `success`, `failure`, `cancelled` or `infrastructure_error`. `skipped` skips upload. |
| `report-path` | `junit.xml`, relative to `GITHUB_WORKSPACE`. One UTF-8 XML report. |
| `framework` | `jest` or `vitest`; defaults to Jest. |
| `path-prefix` | Optional repository-relative directory for report file identities. |
| `runtime` | Optional stable runtime label. By default, the Action detects the Node executable on PATH. |
| `environment`, `variant` | Optional stable comparison labels for settings that affect test behavior. |
| `matrix`, `matrix-job-index` | Optional JSON object via `toJSON(matrix)` and zero-based `strategy.job-index`. Supply both for matrix jobs. |
| `shard-id` | Optional independent shard coordinate. |
| `workflow-call-id` | Unique caller coordinate for repeated reusable-workflow invocations. |
| `execution-id` | Optional independent execution coordinate within a job. |
| `upload-key` | Optional explicit key, 1–200 ASCII letters, digits, dots, underscores, slashes or hyphens. |
| `executed-at` | UTC ISO 8601 observation timestamp, otherwise upload preparation time. |
| `duration-ms` | Observed execution duration in whole milliseconds, otherwise sum of case durations. |
| `allow-local-http` | `false`; explicitly set `true` only for loopback local integration tests. |
| `fail-on-error` | `false`; explicitly set `true` to fail the upload step when ingestion fails. |

| Output | Meaning |
|---|---|
| `status` | `stored`, `duplicate`, `skipped` or `failed`. |
| `upload-id` | Original database upload ID on success. |
| `evidence` | `complete` or `partial` on success. |
| `error-code` | Safe diagnostic code when failed or skipped. |

Add `id: upload` to the step if another step needs outputs, for example `steps.upload.outputs.status`.

## Quarantine gate

Optional. Without it, a quarantine changes nothing in CI. With it, a job passes if every failed test is [quarantined](../adr/007-quarantine.md) and still currently flaky. The tests run and are uploaded as before.

1. Get a **read** token (`hsr_…`) from the administrator and store it as the secret `HEISENSCOPE_READ_TOKEN`. It cannot quarantine anything.
2. Let the job continue after the test step, give the upload an ID, and add the gate after it.

~~~yaml
- name: Run Jest
  id: tests
  continue-on-error: true   # the gate below decides instead
  run: npx jest --ci --reporters=default --reporters=jest-junit

- uses: tushar-cr7/heisenscope/actions/upload@v0.1.0
  id: upload
  if: ${{ !cancelled() && steps.tests.outcome != 'skipped' }}
  with:
    token: ${{ secrets.HEISENSCOPE_UPLOAD_TOKEN }}
    test-outcome: ${{ steps.tests.outcome }}

- uses: tushar-cr7/heisenscope/actions/quarantine@v0.1.0
  if: ${{ !cancelled() && steps.tests.outcome != 'skipped' }}
  with:
    read-token: ${{ secrets.HEISENSCOPE_READ_TOKEN }}
    test-outcome: ${{ steps.tests.outcome }}
    upload-status: ${{ steps.upload.outputs.status }}
~~~

**Never use `continue-on-error` on the test step without the gate, and never on the gate itself.** Failing tests would go unnoticed.

Give `report-path`, `framework`, `path-prefix` and `workflow-call-id` the same values as in the upload step. `wait-seconds` (default 90, at most 300) is how long the gate waits for this run to be scored.

| Output `result` | Job |
|---|---|
| `passed` | The tests passed |
| `suppressed` | Passes. Every failed test is quarantined, and a warning lists them |
| `failed` | Fails. `reason` says why |

| `reason` | Meaning |
|---|---|
| `NOT_QUARANTINED` | At least one failed test is not quarantined for this branch, workflow and job |
| `QUARANTINE_NOT_IN_EFFECT` | It is quarantined, but its label is no longer flaky |
| `NOT_SCORED_IN_TIME`, `UNAVAILABLE` | Heisenscope could not confirm it in time |
| `REPORT_NOT_UPLOADED`, `INCOMPLETE_REPORT` | The failures of this run are not fully known |
| `NO_FAILED_TEST` | The step failed, but no test did |

Know before you use it:

- **Put only the tests into the test step.** Run coverage thresholds, infrastructure checks and cleanup as separate required steps. Remove any old JUnit file before testing. A complete report cannot reveal an unrelated failure outside the XML. Tags, JUnit error elements and ambiguous decisions leave the job failed.
- A quarantine on `main` does not apply to pull request branches.
- Pull requests from forks have no access to secrets, so their failures always stand.
- The gate has been tested against simulated GitHub environments and a local API. It has not yet run on GitHub.

## Reliability and security

The Action derives run metadata from GitHub's runner context. It prefers the actual checked-out HEAD for the tested SHA. If Git cannot identify a checkout, it uses the context SHA and omits file hashes. Use the checkout whose source was tested. The normalized Git blob SHA is only sent for tracked regular files whose working-tree bytes match their committed blobs. Modified, untracked, missing, symlinked and oversized files are omitted. Only blob hashes and their paths are attached. A missing hash means file-change evidence is unavailable.

The comparable-environment fingerprint includes relevant OS, architecture, Node runtime, framework, user labels and stable matrix dimensions. Standard run, seed, execution/shard and timestamp matrix keys are excluded from comparison. Keep experimental seed values and timestamps in their dedicated coordinates or local experiment metadata. Names of arbitrary custom matrix fields cannot convey their meaning to the Action automatically.

A request receives at most four attempts with a 15-second per-request timeout, exponential jittered backoff and Retry-After handling. Retry-After waits over 30 seconds end the attempt sequence. All attempts within an invocation send the same upload key and serialized payload. An independent process replay requires the original report, metadata, and `executed-at` (and identical environment). A GitHub rerun is a new attempt. Validation, invalid tokens, conflicts and quota responses fail immediately. No redirects are followed.

| Diagnostic | What to check |
|---|---|
| `REPORT_MISSING`, `INVALID_REPORT_PATH` | Report exists under checkout, is XML, and has no symlink or traversal. |
| `MISSING_TEST_FILE`, `INVALID_TEST_PATH`, `DUPLICATE_TEST_IDENTITY` | Reporter file attributes, prefix, and distinct test names. |
| `INVALID_TEST_OUTCOME` | Pass the original step outcome with the correct step ID. |
| `UNAUTHORIZED`, `REPOSITORY_MISMATCH` | Repository registration and repository secret. |
| `UPLOAD_CONFLICT` | Use distinct execution coordinates for distinct observations. |
| `REPOSITORY_STORAGE_LIMIT`, `STORAGE_LIMIT` | Administrator can inspect the applicable storage allocation. |
| `UNAVAILABLE`, `RATE_LIMITED`, `REQUEST_TIMEOUT`, `NETWORK_ERROR` | Retry budget was exhausted or the requested delay exceeded the limit. |
| `UNTRUSTED_PULL_REQUEST`, `UNTRUSTED_EVENT`, `TEST_NOT_RUN` | Upload was intentionally skipped. |

Remote requests require HTTPS. Local HTTP requires explicit opt-in and a loopback host. The Action skips fork PRs and privileged `pull_request_target`, `workflow_run` and `issue_comment` events before handling the token. Keep workflows on ordinary `push` or `pull_request` events, use only needed permissions, and avoid running fork code in a privileged workflow. The Action never logs the authorization header, report contents, raw HTTP failures or response bodies.

JUnit XML itself can contain assertions, paths, stack traces or sensitive output. Configure reporters to minimize unnecessary content and review it before external transmission. API-side redaction is best effort. A public repository alone does not establish clearance for its failure text.

## Verify the Action on GitHub

Not run yet. It needs a deployed API and is the first real upload ([rollout, step 9](../operations/deployment.md#rollout)).

**Prepare**

1. Publish the commit that holds the Action. Use its full SHA, never a branch.
2. Register the Flaky Zoo and note the token. It is printed once:
   ```bash
   npm run admin:repo -w @heisenscope/api -- create --repository tushar-cr7/heisenscope-flaky-zoo --repository-id <numeric-id> --yes
   ```
3. In the Flaky Zoo repository add the secret `HEISENSCOPE_UPLOAD_TOKEN` and the variable `HEISENSCOPE_API_URL`.
4. Add the workflow [below](#proposed-flaky-zoo-integration-for-review) with that SHA. It starts by hand only and uses no reserved reference or holdout seed.

**Run and compare**

| Do | Expect |
|---|---|
| Start the workflow | Two jobs. Each upload reports `stored`. A failing test still fails its job |
| Compare with the job's own report | Same totals of passed, failed and skipped |
| Look at the worker's log | One `scoring.job_completed` per series, and `pendingUploads` back to 0 |
| Open the dashboard with a read token | The branch and its tests appear |
| "Re-run all jobs" | New uploads with attempt 2, not duplicates |
| Set a wrong token, start again | Upload reports `failed` with a warning. The job result does not change |
| Stop the `worker` service, start again, start the service | `stored` at once, scored after the start |
| Search the log for the token | Not found |

**Afterwards** record run IDs, both commit SHAs and the results in the release notes. Revoke the token used for the test with `revoke-token`. Keep these uploads apart from the official reference data.

## Proposed flaky-zoo integration (for review)

The existing public zoo's managed harness produces one execution directory per ordinary experiment and its detector-input exporter sanitizes the XML. The proposal creates two independent ordinary executions in separate jobs, uploads only the sanitized JUnit reports and uses the verified Jest exit status to preserve the original assertion outcome. It avoids reserved reference/holdout seeds; the ordinary harness chooses its own seed. Keep official reference data separate from CI measurements.

~~~yaml
name: Heisenscope ordinary evidence
on:
  workflow_dispatch:
permissions:
  contents: read
jobs:
  evidence:
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        execution: [1, 2]
    env:
      HEISENSCOPE_API_URL: ${{ vars.HEISENSCOPE_API_URL }}
    steps:
      - uses: actions/checkout@v5
      - uses: actions/setup-node@v5
        with:
          node-version: '24'
      - run: npm ci
      - name: Run one ordinary execution and sanitize
        id: tests
        shell: bash
        run: |
          set -euo pipefail
          npm run run:once -- --mode ordinary
          experiments=(reports/ordinary/*)
          test "${#experiments[@]}" -eq 1
          experiment="${experiments[0]}"
          npm run export:inputs -- "$experiment" --output artifacts/hs205
          node -e 'const m = require("./artifacts/hs205/runs/0001/metadata.json"); if (![0,1].includes(m.jestExitCode)) process.exit(2); process.exit(m.jestExitCode)'
      - uses: tushar-cr7/heisenscope/actions/upload@v0.1.0
        if: ${{ !cancelled() && steps.tests.outcome != 'skipped' }}
        with:
          token: ${{ secrets.HEISENSCOPE_UPLOAD_TOKEN }}
          report-path: artifacts/hs205/runs/0001/junit.xml
          test-outcome: ${{ steps.tests.outcome }}
          matrix: ${{ toJSON(matrix) }}
          matrix-job-index: ${{ strategy.job-index }}
          execution-id: ${{ matrix.execution }}
~~~

Run this on fresh GitHub-hosted jobs, where the harness verifies its source snapshot. The harness returns success for validated executions even when Jest assertions failed. The final wrapper command exits with the recorded Jest exit code from verified exported metadata to preserve the observed failure at the workflow step boundary. An infrastructure error stops the wrapper before producing a valid export. This proposal has been reviewed against the zoo's local public harness and export contract and has yet to run in the separate repository.

