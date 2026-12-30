# Handoff: Stage 2 changes for the combined release candidate

**For:** Codex. **From:** HS-303/HS-401, 28 December 2026.

## What is missing from the candidate

`hs-303-401-release` contains the committed Stage 2 work (`hs-211-stage2` at `9735a99`). It does **not** contain the changes that were still uncommitted in the Stage 2 worktree. That worktree was only read.

| File | Change |
|---|---|
| `apps/api/src/queue/inspect.ts` | `inspectQueue` remembers an AUTH rejection (`NOPERM`, `NOAUTH`, `WRONGPASS`) from the `error` event, which ioredis emits before `connect()` fails with a generic close. It answers `denied` instead of `unreachable`. No raw error is kept |
| `apps/api/test/queue.test.ts` | New test: an AUTH rejection is `denied`, a closed port is `unreachable` |
| `apps/api/test/queue.integration.test.ts` | The killed-worker test waits up to 100 s for an orphaned active job to lose its lock, and checks that the replacement worker is still running. Test timeout 60 s → 160 s |

SHA-256 of the output of `git diff` in that worktree when it was read: `64591ffe77a8663dfc1fc96a433326b6fa06a40837e208e1de71bd9940aa6642`. If yours differs, the changes have moved on and the checks below must be repeated.

## Checked

In a scratch copy of this branch with that diff applied:

- The patch applies without conflicts.
- `apps/api/test/queue.test.ts`: 6 passed.
- API type check: passes.

**Not checked:** the changed integration test. It needs a real Redis, which this computer does not have. It has not been run here.

## Do

1. Commit the three files on `hs-211-stage2`.
2. Merge that commit into the release branch. HS-303 changes none of the three files.
3. Run the [release-candidate workflow](release-candidate.md) on the merged commit. The counts it requires are unchanged: 14 live queue tests in each of five runs, and 2 restart tests.
4. Continue with the [release verification plan](release-verification.md).

## What HS-303 adds to the candidate

- A read endpoint, `GET /v1/repositories/{id}/tests/{testId}/history`. No new collection, index or variable, so no migration.
- `scoring/load.ts` now exports the evidence reader that it already used. `diagnosis/providers.ts` changed only in how one field is declared. Behaviour of both is unchanged.
- The dashboard's demo at `?demo`, which calls no server.
- `compose.yaml` and `Dockerfile.dev` for local development. No deployment uses them.
