# Evaluation

Measures scoring model v1 against assigned labels and two simple baselines.

| Read | For |
|---|---|
| [results.md](results.md) | The numbers, including where the baselines win |
| [methodology.md](methodology.md) | How they were produced and what they can support |
| [protocol.md](protocol.md) | The rules frozen before the held-out run |
| [realworld/results.md](realworld/results.md) | Agreement with published findings on real Jest projects |
| [realworld/nodejs-history.md](realworld/nodejs-history.md) | Why Node.js core history could not be scored |
| [rootcause/results.md](rootcause/results.md) | How well fixed rules name root causes: poorly. Language models are unmeasured |
| [rootcause/llm-protocol.md](rootcause/llm-protocol.md) | How a language model will be measured, and what must be cleared first. Not run |
| [resume-summary.md](resume-summary.md) | Claims that can be quoted, with their conditions |

## Reproduce

Needs Node 24, a Git checkout and `npm ci`. The last two checks need Python 3 with no packages. Run from the repository root.

The public release squashes the development history. The release verifier pins the original manifest and uses the identical scoring, parser and reference fixture Git trees from development commit `9735a99`. The original verifier is archived as `data/manifests/freeze.original.ts.txt` for its pre-study hash check. The public tree supports replay of the recorded evidence. It cannot independently establish the dates of the private preregistration commits.

```sh
npm run build -w @heisenscope/shared
node eval/src/freeze.ts check                       # model, parser, harness and protocol are the frozen ones
node eval/src/run.ts heldout --check                # recompute everything, about 35 seconds
node eval/src/realworld.ts --check
node eval/src/rootcause.ts score --check            # needs the commit messages, see rootcause/results.md
node eval/src/report.ts --check                     # tables and charts match the results
npx vitest run --root eval                          # harness tests
python -I eval/verify/independent_check.py heldout  # second implementation, no project code
python -I eval/verify/independent_check.py development
```

`--check` compares with the committed files and changes nothing. On Windows, start from a path with an upper-case drive letter, or Vitest fails to load its configuration.

These commands start from the recorded evidence. The held-out seeds are **not** run again: `collect-zoo.ts heldout` refuses once the evidence exists. To check that the zoo itself is deterministic, regenerate the development seeds in a clone of the [Flaky Zoo](https://github.com/tushar-cr7/heisenscope-flaky-zoo) at `b4d61ad` and compare `outcomesSha256` in the manifest. Timings differ between runs, so `inputsSha256` will too:

```sh
node eval/src/collect-zoo.ts development <clean zoo clone with npm ci done>
```

To rebuild the real-project histories, download the 621 MB archive from [Zenodo](https://zenodo.org/records/13852085) and run `python -I eval/realworld/extract.py <zip>`.

## Files

| Path | Content |
|---|---|
| `data/heldout`, `data/development` | Detector input: sanitized JUnit, one line per execution. No labels or seeds |
| `data/truth` | Zoo labels, pinned by hash. Never readable by the detector process |
| `data/manifests` | Seeds, source commits, hashes, and the freeze |
| `data/realworld` | Histories from JS-TOD (CC BY 4.0) and the authors' published counts |
| `data/rootcause` | Observations from 12 zoo tests, seeds 4000020–4000219. The commit messages of Hashemi et al. are not committed |
| `results/*.json` | All results, machine readable. `development*` is a harness check, not evidence |
| `.work` | Intermediate files, not committed. Their hashes are in the results |

`eval` is deliberately not an npm workspace, so the lockfile and the release gate are unchanged. CI does not run these tests yet.
