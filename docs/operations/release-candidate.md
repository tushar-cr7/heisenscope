# Release-candidate workflow

How to run [release-candidate.yml](../../.github/workflows/release-candidate.yml) in a separate, isolated private GitHub repository. The empty-repository instructions below describe initial setup only. For an existing isolated repository verify isolation, included usage and the active workflow first. Push only the clean candidate SHA to a fresh non-default branch. Verify its SHA and dispatch on that ref. Preserve the default branch and prior runs.

## What it proves

| Job | Passes only if |
|---|---|
| `verify` | Lint, types, all tests, builds and the Action bundle pass. Exactly two tests may be skipped: those that stop a Redis server |
| `redis` | All 14 live queue tests pass in each of five runs, and both restart tests pass: 16 distinct tests, none skipped |
| `compose` | The development stack builds and starts, the dashboard serves HTML, and the API and worker report ready |
| `audit` | npm finds no production vulnerability of moderate severity or higher, no other one of high severity or higher, and all registry signatures are valid |

Vitest reports success when tests are skipped. [require-tests.mjs](../../.github/scripts/require-tests.mjs) therefore reads the test reports and fails the job on a skipped, missing, failed or unexpected test. Adding or removing a live Redis test means changing the numbers in the workflow; a test checks that they agree.

The workflows can only read the repository, use no secret, keep no checkout credentials, deploy nothing and upload nothing. `npm ci` runs with `--no-audit`, so only the `audit` job sends dependency data to npm for an audit.

## Approvals

Each needs its own decision by the owner:

1. **Publishing the code** and its whole history to the isolated repository, although it is private.
2. **The online audit.** It sends the names and versions of all dependencies to the npm registry. The workflow always runs this job, so **dispatching it includes the audit**. Without this approval, do not dispatch.
3. **Merging** anything to the production repository's `main`. This procedure does not need it.

## Prerequisites

**The commit**

- [ ] An independent review has accepted HS-211B-R1.
- [ ] One reviewed commit contains the whole working tree, including files that are untracked today. Use its full 40-character SHA throughout.
- [ ] The history that will be pushed was searched for secrets. `atlas-credentials.env` is excluded only by `.git/info/exclude` on one computer. Never force-add it, and never publish an archive of the working directory.

**The repository**

- [ ] New, empty, private and not a fork. A push to the production repository instead could start a Railway or Vercel deployment.
- [ ] No Railway, Vercel or other deployment app has access. Check apps that were given access to *all* repositories of the account.
- [ ] No secrets, variables, environments, webhooks, deploy keys or self-hosted runners, neither its own nor inherited from an organization.
- [ ] Enough included Linux minutes, and a spending limit of zero.

**Actions settings of that repository**

- [ ] Disabled until the push is done.
- [ ] Then: allow only `actions/checkout@v5`, `actions/setup-node@v5` and the repository's own workflows. Default token permission *read*. Actions may not create or approve pull requests.

**Registration**

- [ ] `release-candidate.yml` is on the isolated repository's **default branch**. GitHub offers manual start only for workflows there ([GitHub](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow)). In an empty repository the first branch pushed becomes the default.

**Your access**

- [ ] The GitHub CLI is logged in to an account with write access. Its token may push workflow files (`workflow` scope) and start workflows.

## Procedure

Run this in PowerShell, from a clean checkout of the approved commit.

1. Push only the candidate branch:

   ```powershell
   $repo = 'OWNER/EMPTY-PRIVATE-CI-REPO'
   $sha = 'REVIEWED-40-CHARACTER-SHA'
   $branch = 'rc/hs-211'
   if ((git rev-parse HEAD) -ne $sha -or (git status --porcelain)) { throw 'Wrong or dirty checkout' }
   $target = gh api "repos/$repo" | ConvertFrom-Json
   if (!$target.private -or $target.fork) { throw 'Not isolated' }
   $url = "https://github.com/$repo.git"
   $refs = git ls-remote $url
   if ($LASTEXITCODE -ne 0 -or $refs) { throw 'Expected an empty repository' }
   git push --no-follow-tags $url "${sha}:refs/heads/$branch"
   if ($LASTEXITCODE -ne 0) { throw 'Push failed' }
   ```

2. Enable Actions with the settings above, then check the registration:

   ```powershell
   if ((gh api "repos/$repo" --jq .default_branch) -ne $branch) { throw 'Wrong default branch' }
   if ((gh api "repos/$repo/git/ref/heads/$branch" --jq .object.sha) -ne $sha) { throw 'Wrong commit' }
   if ((gh api "repos/$repo/actions/workflows/release-candidate.yml" --jq .state) -ne 'active') { throw 'Not registered' }
   ```

   If it is not registered although it is on the default branch, delete the repository, create it again and push with Actions enabled. That push also starts `CI`, which is harmless and does not audit.

3. With the audit approved, start it **once** and wait:

   ```powershell
   gh workflow run release-candidate.yml --repo $repo --ref $branch
   if ($LASTEXITCODE -ne 0) { throw 'Not started. Look at the Actions page before trying again' }
   Start-Sleep -Seconds 15
   $runs = @(gh run list --repo $repo --workflow release-candidate.yml --event workflow_dispatch --commit $sha --json databaseId | ConvertFrom-Json)
   if ($runs.Count -ne 1) { throw 'Look at the Actions page before trying again' }
   gh run watch $runs[0].databaseId --repo $repo --exit-status
   gh run view $runs[0].databaseId --repo $repo --json url,headSha,conclusion,jobs
   ```

4. Look at the logs, not only at the colour:
   - `redis` ends with `Release gate open: 16 distinct tests passed`.
   - `verify` shows the gate open with two skipped tests, both in `redis-restart.integration.test.ts`.
   - All four jobs ran and succeeded.
5. Record the run's address, the SHA, the Redis image and version, the test counts and the audit result in the release review.

A changed commit needs a new run. Keep debug logging off, and never add a step that prints the environment.

## Accepted risk

`actions/checkout@v5`, `actions/setup-node@v5`, `mongo:8.0` and `redis:8.2` are tags that their publishers can move. The run records which Redis image it used. Pin all four to fixed versions before the workflow is ever given a secret.
