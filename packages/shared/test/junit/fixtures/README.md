# JUnit fixtures

## Reference evidence

`zoo/0001.xml` through `zoo/0050.xml` are the original sanitized XML contents from the `runs/*/junit.xml` entries of [the HS-105 detector-input archive](https://github.com/tushar-cr7/heisenscope-flaky-zoo/blob/b4d61ad11afec60207f88475387ee3fd9cc36c87/reference/hs105/detector-inputs.zip), copied from the local public checkout. The archive SHA-256 is `fe59c9b13c01727d72ede52881f6d3f3d84a2df2ef55272fbf6c43733ac7000d`. The files were flattened and renamed by run number. No ground-truth labels, seeds, modes, metadata or evaluation output are part of the fixture set.

HS-204-R1 replay supplies the required synthetic test-step outcome in its test envelope from the original JUnit root failure count. The XML fixture files themselves retain their original sanitized bytes. The production Action must supply the independently observed test-step outcome.

## Reporter edge cases

- `jest-default.xml` and `jest-recommended.xml` were generated from synthetic tests using Jest 30.5.2 and jest-junit 17.0.0, with the reporter defaults and ADR-002 settings respectively.
- `vitest.xml` was generated with Vitest 4.1.12's built-in JUnit reporter using equivalent synthetic tests.
- Synthetic test cases exercise nested suites, duplicate names, parameterized titles with and without placeholders, todo, skip, timeout, import errors, and top-level and nested hook errors. Stack locations were removed, the Vitest hostname was replaced with a synthetic hostname and temporary directory paths were made relative. JUnit structure and outcome markers are retained.

The parser treats these formats as evidence of observed reporter behavior. See [ADR-002](../../../../../docs/adr/002-ingestion-and-data-model.md) for the interpretation rules and limitations, including retry and todo semantics.
