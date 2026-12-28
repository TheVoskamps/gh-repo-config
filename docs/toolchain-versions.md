# toolchain-versions.sh: the Node, pnpm and Python versions a repo pins

The converger writes `.github/scripts/toolchain-versions.sh` to every
managed repo. The script reads the repo's own version files and prints
the Node, pnpm and Python versions to set up. It installs nothing: a
workflow or buildspec adopts it with one of the recipes below.

The reason for each choice in the script's design is recorded in
`docs/adr/0001-toolchain-versions-script.md`.

## Output

Stdout is zero or more `key=value` lines, each key at most once, in the
order of this table, and nothing else:

| Key | Printed when | Value |
| --- | --- | --- |
| `node` | the first of `.mise.toml`, `mise.toml`, `.tool-versions` and `package.json`'s `devEngines.runtime` that specifies Node pins one exact version, and the script reaches no mise file it cannot read as TOML before that file | that version |
| `node_source` | `node` is printed | the file `node` came from, relative to the directory read |
| `node_rejected` | that first file does not pin one exact version, or no file specifies Node before the script reaches a mise file it cannot read as TOML or a `package.json` that does not parse as a JSON object | `true` |
| `pnpm` | the root `package.json`'s `devEngines.packageManager`, or else its `packageManager`, holds a pnpm pin | that pin's release version, without its suffix |
| `pnpm_sha512` | `pnpm` is printed and its pin's suffix is `+sha512.<hex>` | that hex, in lowercase |
| `pnpm_rejected` | the one of those fields that decides pnpm does not hold a pin, or `package.json` does not parse as a JSON object | `true` |
| `python` | the first of `.mise.toml`, `mise.toml` and `.tool-versions` that specifies Python pins one exact version that is 3.11 or later, and the script reaches no mise file it cannot read as TOML before that file | that version |
| `python_source` | `python` is printed | the file `python` came from, relative to the directory read |
| `python_rejected` | that first file does not pin one exact version, or pins one below 3.11, or no file specifies Python before the script reaches a mise file it cannot read as TOML | `true` |

The script cannot read a mise file as TOML when `dasel` fails on it,
and `dasel` does not fail on every file that is invalid TOML. A mise
file that repeats a key or a table is read, not rejected: under `dasel`
3.12.1 a repeated key holds the value given last, and a repeated table
holds the keys of every copy.

A mise file specifies Python with a `python` or `core:python` key in its
`tools` table, and `.tool-versions` with a `python` line. `package.json`
is never a source of Python, whatever its `devEngines` or `engines`
hold.

A Python version takes the forms a Node version does: `MAJOR`,
`MAJOR.MINOR` or `MAJOR.MINOR.PATCH`. A bare `3` is accepted, and every
other version below 3.11, such as `3.10` or `2.7.18`, is rejected. The
file that rejects Python ends the search, so a later file's valid pin is
not read.

A pnpm pin is one exact release, then an optional `+suffix`, in either
field. A suffix that contains `sha512.` must be exactly `+sha512.<hex>`:
any other is not a pin, so it sets `pnpm_rejected` rather than passing
for a pin with no hash. A suffix that names no `sha512.` is accepted
and not reported.

A key whose condition does not hold is not printed, so no value is ever
empty. `pnpm_sha512` is absent, and so empty as a step output, where
the pin carries no `+sha512.` suffix or `pnpm` is not printed.

The script compares nothing with the hash. The hex is the SHA-512 of
the npm tarball of that pnpm release, for a caller that installs pnpm
itself to check the tarball against.

## GitHub workflow recipe

A step installs `dasel` by running `.github/scripts/install-dasel.sh`.
The next appends the script's stdout to `$GITHUB_OUTPUT`, which makes
each key a step output. The job fails when a `_rejected` output is set,
and each setup step runs only when its version is. A job that needs
only some of the tools checks those tools' `_rejected` outputs alone
and drops the other setup steps:

```yaml
steps:
  - uses: actions/checkout@<sha> # vX.Y.Z
  - name: Install dasel
    run: bash .github/scripts/install-dasel.sh
  - id: toolchain
    run: bash .github/scripts/toolchain-versions.sh >> "$GITHUB_OUTPUT"
  - if: >-
      steps.toolchain.outputs.node_rejected == 'true' ||
      steps.toolchain.outputs.pnpm_rejected == 'true' ||
      steps.toolchain.outputs.python_rejected == 'true'
    run: |
      echo "::error::toolchain-versions.sh rejected a version pin; its warning names the file"
      exit 1
  - if: steps.toolchain.outputs.pnpm != ''
    uses: pnpm/action-setup@<sha> # vX.Y.Z
    with:
      version: ${{ steps.toolchain.outputs.pnpm }}
  - if: steps.toolchain.outputs.node != ''
    uses: actions/setup-node@<sha> # vX.Y.Z
    with:
      node-version: ${{ steps.toolchain.outputs.node }}
  - if: steps.toolchain.outputs.python != ''
    uses: actions/setup-python@<sha> # vX.Y.Z
    with:
      python-version: ${{ steps.toolchain.outputs.python }}
```

## CodeBuild recipe

An install phase installs `dasel` by running
`.github/scripts/install-dasel.sh`, runs the script to a file, reads the
file with `.`, fails when the `_rejected` variable of a tool it installs
is set, and installs each version that is set: Node with `n`, pnpm with
`npm install --global`. It installs no Python, so it leaves
`python_rejected` unchecked, and a later command can read `$python`.

```yaml
version: 0.2

phases:
  install:
    commands:
      - bash .github/scripts/install-dasel.sh
      - bash .github/scripts/toolchain-versions.sh > /tmp/toolchain-versions
      - . /tmp/toolchain-versions
      - |
        if [ -n "${node_rejected:-}${pnpm_rejected:-}" ]; then
          echo "toolchain-versions.sh rejected a version pin; its warning names the file" >&2
          exit 1
        fi
      - if [ -n "${node:-}" ]; then n "$node"; fi
      - if [ -n "${pnpm:-}" ]; then npm install --global "pnpm@$pnpm"; fi
```
