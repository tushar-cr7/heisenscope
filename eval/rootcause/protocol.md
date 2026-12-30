# Root-cause evaluation: protocol

**Fixed and committed before any evaluation text was read.** At that point I knew the datasets' columns, category names and counts. This study is separate from HS-301: it uses other data, and nothing here can change scoring model v1.

## What is measured

| Classifier | Status |
|---|---|
| Rules in [rules.ts](../../packages/shared/src/diagnosis/rules.ts), the deterministic fallback | Measured |
| Majority class, always answers the most frequent cause | Reference |
| Language model | **Not measured.** No provider is configured, and no evidence has been cleared for one |

The rules are not tuned on the results. If they change later, the numbers must be produced again and called exploratory.

## Cohort A: developers' descriptions of fixes

[Hashemi et al., ICSME 2022](https://zenodo.org/records/7111773): 481 commits that deal with flaky tests, with a cause that the authors assigned by hand.

- **Input:** the commit message without trailers such as `PR-URL` and `Reviewed-By`, redacted as in production and cut to five excerpts of 400 characters. No diff, repository name, link or keyword.
- **This is not production input.** A fix describes a cause in words, and a failure message usually does not. The result says how the rules handle such descriptions, not how they handle failures.
- The dataset's rows are not copied here. Its archive contains the text of CC BY-**SA** 4.0, while Zenodo's metadata says CC BY 4.0.

| Published cause | Here |
|---|---|
| concurrency, async wait | `async_timing` |
| os, platform, hardware, environment, test env, browser | `environment` |
| network | `network` |
| time | `date_time` |
| test order | `state_or_order` |
| random | `randomness` |
| hard | Not scored, because the authors found no cause. The share of abstentions is reported |
| UI, resource leak, IO, imp dependency, floating point operation, any combination with "/" | Not scored, no single counterpart |
| duplicated, irrelevant | Dropped |

`state_or_order` joins `shared_state` and `test_order`.

## Cohort B: failure messages from the Flaky Zoo

The 12 flaky tests of the [Flaky Zoo](https://github.com/tushar-cr7/heisenscope-flaky-zoo), executed with new seeds 4000020–4000219 in `ordinary` mode: 10 cohorts of 20 runs. HS-301 used neither these seeds nor the messages.

- **Input:** what `observe()` makes of the 20 runs: message excerpts and run patterns. Test names and files are not part of it.
- **Labels:** `rootCause` in the zoo's `labels.json`, joined after classification.
- **Correction before any text was read:** the first commit of this protocol named seeds 4000000–4000199. The zoo reserves the first two of them and refused that block, so the range moved by one block.
- **Limits:** 12 tests are a demonstration, not a sample. The cohorts repeat the same tests, so the unit is the test. The project owner wrote the messages, and I had worked with this zoo before writing the rules, so this cohort is not blind.

## Measures

- **Accuracy:** correct answers among all scored items. `unknown` counts as wrong.
- **Coverage** (share answered), **accuracy when answering**, and **abstention rate**.
- **Precision and recall per cause**, and **macro-F1** over the causes present in the cohort.
- The confusion matrix.
- 95% intervals: exact for shares, percentile bootstrap over items for macro-F1 (10,000 resamples, seed `HS-302/rootcause/v1`).
- Time per classification. External cost is zero because nothing external is called.

## Leakage controls

Labels are joined by position after all predictions of a cohort are made. The classifier takes observations only. Its source cannot name a dataset, and the hash of its three files is stored with the results.
