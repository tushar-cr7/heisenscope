# Node.js flaky-test history: why it could not be scored

The scorer needs passes and failures of the same test on the same commit. I checked on 28 December 2026 whether the public Node.js record can supply them. It cannot.

| Source | What it holds | Result |
|---|---|---|
| [nodejs/reliability](https://github.com/nodejs/reliability) `reports/` | 815 daily reports, 30 Aug 2024 to 28 Dec 2026. Each lists tests that failed in two or more pull requests, with links to the pull requests and CI jobs | Failures only. In the report I read (2026-12-28) there are no passes, commit SHAs or counts of runs per commit |
| ci.nodejs.org (Jenkins), JSON API and job pages | Per-test results of every run | HTTP 403, "Authentication required", on all four jobs tried: `node-test-commit-linux`, `node-test-commit`, `node-daily-master`, `node-stress-single-test` |
| GitHub Actions on nodejs/node | Job conclusions are public | Job logs return HTTP 403 without repository rights. The run checked had no artifacts |
| `test/parallel/parallel.status` | 25 lines containing `FLAKY` on `main` | Usable as labels made by maintainers, but there are no outcomes to join them to |

A flakiness score from failure lists alone would need invented passes, so none was computed. The status files remain suitable for the root-cause tagger, their original purpose in the project brief. That needs hand labelling and is outside HS-301.

**To unblock:** read access to ci.nodejs.org test reports from a Node.js collaborator, or a self-run stress job on a fixed commit for the tests listed in the status files.
