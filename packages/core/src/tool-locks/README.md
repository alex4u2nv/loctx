# Update the optional analyzer pins

Update the version and SHA-256 verification metadata in the same change.

- ast-grep: In `../tool-artifacts.ts`, set `AST_GREP_VERSION` to the exact
  [upstream release tag](https://github.com/ast-grep/ast-grep/releases).
  Read `assets[].name` and `assets[].digest` from the
  [GitHub Releases API for that tag](https://api.github.com/repos/ast-grep/ast-grep/releases/tags/0.51.4).
  Copy each supported zip's name and SHA-256 digest (without the `sha256:` prefix).
  Check that the release still provides an asset for each supported platform and
  that each zip contains `ast-grep` (or `ast-grep.exe`).
- Lizard and Semgrep: Confirm the release and wheel tags on PyPI
  ([Lizard](https://pypi.org/project/lizard/), [Semgrep](https://pypi.org/project/semgrep/)).
  Keep each analyzer and its transitive dependencies pinned with hashes.
  The current locks use Lizard 1.23.0 (Python 3.8+) and Semgrep 1.167.0
  (wheels for Python 3.10 through 3.14, including Intel macOS).

Generate each Python lock from PyPI. Run the following from this directory
with uv 0.14.0, replacing the version and minimum Python version as needed:

```sh
tool=lizard
version=1.23.0
minimum_python=3.8
# For Semgrep, use tool=semgrep, version=1.167.0, minimum_python=3.10.
printf '%s==%s\n' "$tool" "$version" |
  uv --no-config pip compile - --universal --python-version "$minimum_python" \
    --no-python-downloads --generate-hashes --no-annotate --no-header \
    --only-binary :all: --index-url https://pypi.org/simple \
    --output-file "$tool.txt"
```

Review the resulting pins and Python markers, including any dependencies
shared by both locks. Compare the root analyzer wheel hashes to the
versioned PyPI JSON metadata. Confirm compatible wheels exist for the
Python versions and platforms the release is meant to support. The installer
rejects source distributions, even if the generated lock lists their hashes.
If a compatible wheel is unavailable, the install fails instead of building
from source or selecting a different analyzer version.

Run `pnpm --filter @loctx/core exec vitest run tests/unit/tools.test.ts`
before publishing the update. The tests use inert fixtures and mock downloads
and subprocesses.
