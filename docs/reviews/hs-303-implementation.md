# HS-303 / HS-401 implementation report

**Date:** 28 December 2026. **Branch:** `hs-303-401-release`, from `1bdfc71`. **Status:** implemented and verified locally. Not deployed, not independently reviewed.

## Delivered

| Item | What |
|---|---|
| Flip timeline | New read endpoint over stored runs ([ADR-006](../adr/006-dashboard-read-access.md#execution-history)) and a run-by-run view. Exclusion reasons come from the scoring model's own evidence selection |
| Demo | `?demo`: 160 answers recorded from the real API over synthetic reports. No server, database or token. No model output |
| Separation | The demo has its own reader, a banner, "Demo" in the title and no controls. The recorder refuses a file with a token or address |
| Onboarding | Setup steps on the connect page, and the demo link |
| Root causes | Rules labelled "experimental fallback", folded away when a model has answered. Rules and prompt are byte-identical |
| Model evaluation | [Harness](../../eval/src/llm.ts) and [protocol](../../eval/rootcause/llm-protocol.md), gated on a clearance for the exact text |
| Polish | "Quarantine" in the summary card renamed to "Quarantine eligibility": it showed "Eligible" above "Quarantined". The model section says it is optional, experimental and unmeasured |
| Local setup | [compose.yaml](../../compose.yaml) with MongoDB, Redis, API, worker and dashboard |
| Licensing | [MIT](../../LICENSE) for original code, with [third-party notices](../../THIRD_PARTY_NOTICES.md). The [Stage 2 handoff](../operations/stage2-handoff.md) lists the merge input |
| Documents | [README](../../README.md) with screenshots, [demo script](../release/demo-script.md), [project description](../release/project-description.md), [release verification plan](../operations/release-verification.md), amendments to the specification and ADR-006 and 008 |

Two small changes outside the feature code: `ProviderError` no longer uses a parameter property, so that Node can run the adapter directly for the evaluation, and `eval/src/rootcause.ts` exports the measures the new harness shares. `score --check` must still reproduce the published root-cause numbers.

The frozen model, parser, harness and protocol are unchanged (`freeze.ts check`). No database migration.

## Blocked: model evaluation

No model was measured. The development computer has no local model and no API key, and no text is cleared for transfer. No external call was made.

To unblock:

1. Commit the protocol.
2. Provide either a local model with an OpenAI-compatible server, or a free account without billing.
3. For a service: run `node eval/src/llm.ts prepare`, read the file (479 messages, 161 KiB, SHA-256 `c202d6fee7120a19af334524d9ff0cf74fb593928ea3726bac405eea0f313dd0`) and sign the clearance.

Even then the result is not a blind test: both cohorts were used for the rules, and the prompt was written after cohort B had been read. The hand-labelled Node.js split of the specification does not exist.

## Verification

All on this computer (Windows 11, Node 24, MongoDB 8.0.4). No hosted system, GitHub runner or Redis was used.

| Check | Result |
|---|---|
| Lint, type checks (shared, API, web, Action, eval) | Pass |
| Shared tests | 285 passed |
| API tests, `--maxWorkers=3`, real MongoDB | 643 passed, 16 skipped (live Redis) |
| Web tests, including three against a real API | 115 passed |
| Action tests | 124 passed |
| Evaluation tests | 55 passed. They have a 5 s limit that one of them exceeded once while the API suite ran beside them |
| Builds (API, dashboard, Actions) | Pass. Committed Action bundles are unchanged |
| `freeze.ts check`, `run.ts heldout --check`, `realworld.ts --check`, `rootcause.ts score --check`, `report.ts --check` | Reproduced |
| Independent Python check, held-out and development | 368 values each, all equal |
| Demo in headless Edge at 1280 and 390 pixels | No horizontal overflow, unnamed control, console error or request to another origin |
| Connect page with an unreachable API | Says so, and still offers the demo |
| `compose.yaml` against the Compose specification's JSON schema | Valid; every published port bound to this computer |
| Image build rehearsed from exactly the files `.dockerignore` allows | `npm ci` and the API build pass. No file that Git ignores is included. The API reached `ready` on an empty database, and the dashboard dev server answered |

## Not verified

- Hosted anything, the two Actions on GitHub, live Redis, the demo on a hosted dashboard.
- **`docker compose up` itself.** Docker is not installed on the development computer, so no image was built by Docker, and the worker was not run with a Redis.
- The load test: planned, not written or run.
- Screen readers and browsers other than headless Edge. Widths checked: 1280 and 390 pixels.

## Needs the owner

- Merge input: the Stage 2 worktree has uncommitted changes in three queue files. It was read and not modified.
- Check the name in the licence: it is the Git user name.
- Run `docker compose up --build` once where Docker is installed.
- Publish the reviewed Action commit under the release tag.
