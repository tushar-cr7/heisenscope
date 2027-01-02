# Third-party material

The [MIT license](LICENSE) covers the original code and documents of this project. It does not replace the licenses below.

## Code bundled into the GitHub Actions

The committed bundles `actions/upload/dist/index.js` and `actions/quarantine/dist/index.js` contain:

| Package | License | Text |
|---|---|---|
| [zod](https://github.com/colinhacks/zod) | MIT | [upload](actions/upload/licenses/zod.txt), [quarantine](actions/quarantine/licenses/zod.txt) |
| [@federicocarboni/saxe](https://github.com/federicocarboni/saxe) | Apache-2.0 | [upload](actions/upload/licenses/saxe.txt), [quarantine](actions/quarantine/licenses/saxe.txt) |

Other dependencies are installed from npm and keep their own licenses.

## Fonts in the dashboard

| Path | Source | License |
|---|---|---|
| `apps/web/src/fonts/*.woff2` | IBM Plex Sans (variable) and IBM Plex Mono 400 and 500, Latin subsets, unmodified files of `@fontsource-variable/ibm-plex-sans` and `@fontsource/ibm-plex-mono` 6.0.1 | [SIL Open Font License 1.1](apps/web/src/fonts/OFL.txt), copyright IBM Corp., reserved font name "Plex" |

## Data

| Path | Source | License |
|---|---|---|
| `eval/data/realworld` | *Detecting and evaluating order-dependent flaky tests in JavaScript* (JS-TOD), [Zenodo 13852085](https://zenodo.org/records/13852085) | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). **Changed here:** reduced to passes and failures and put in a new sequence |

[Hashemi et al., Zenodo 7111773](https://zenodo.org/records/7111773), used for the root-cause evaluation, is **not** redistributed: its rows are not in this repository, only counts computed from them. The record states CC BY 4.0 and the archive CC BY-SA 4.0.

The test reports under `packages/shared/test/junit/fixtures` and the other evaluation data were produced by the author from the [Flaky Zoo](https://github.com/tushar-cr7/heisenscope-flaky-zoo) and from synthetic tests.
