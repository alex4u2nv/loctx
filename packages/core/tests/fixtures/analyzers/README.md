# Recorded analyzer output (#591)

Golden inputs for the batch runners' splitters. Each `<tool>-batch.stdout`
is one run over all three sources in `src/`; each `<tool>-<name>.stdout`
is a single-file run over one of them. Tests check that splitting the
batch output gives exactly the single-file result for every file.

- `src/*.ts.txt`: generic TypeScript sources. The `.txt` suffix keeps
  them out of biome and tsc; tests copy them to a temp dir as `.ts`.
  The names include a space and a comma on purpose.
- `semgrep-rules.yml`: the one local rule the semgrep recordings used.
- ast-grep recordings used the bundled rules in `src/rules/ast-grep`.
- `*.stdout`: raw tool stdout, with the recording directory rewritten
  to `/work/fixture`. Recorded with lizard 1.23.0, semgrep 1.167.0 and
  ast-grep 0.43.0, passing absolute target paths.

semgrep's `check_id` (`rules.no-eval`) depends on the working directory
the rule file was loaded from; batch and single runs used the same one.

`with space.ts` trips the bundled error-severity `loctx-no-focused-test-ts`
rule, so ast-grep exited 1 for `astgrep-with space.stdout` and
`astgrep-batch.stdout` while still writing the full JSON result. The
runners treat that as a successful scan. ast-grep's match order varies
between runs, so its parser sorts findings.

`tests/unit/analyzer_batch_real_tools.test.ts` re-checks all of this
against real binaries. It is opt-in: set `LOCTX_TEST_TOOLS_DIR` to a
directory laid out like loctx's managed installs (`venv/bin/lizard`,
`venv/bin/semgrep`, `bin/ast-grep`). Without it the suite skips, and the
recorded-fixture tests are the coverage.
