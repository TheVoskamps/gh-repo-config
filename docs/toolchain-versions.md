# toolchain-versions.sh: the Node and pnpm versions a repo pins

The converger writes `.github/scripts/toolchain-versions.sh` to every
managed repo. The script reads the repo's own version files and prints
the Node and pnpm versions to set up. It installs nothing, and no
fanned-out workflow runs it: a workflow or buildspec adopts it with one
of the recipes below.

The reason for each choice in the script's design is recorded in
`docs/adr/0001-toolchain-versions-script.md`.

## Output

Stdout is zero or more `key=value` lines, each key at most once, in the
order of this table, and nothing else:

| Key | Printed when | Value |
| --- | --- | --- |
| `node` | the first of `.mise.toml`, `mise.toml`, `.tool-versions` and `package.json`'s `devEngines.runtime` that specifies Node pins one exact version | that version |
| `node_source` | `node` is printed | the file `node` came from, relative to the directory read |
| `node_rejected` | that first file does not pin one exact version, or no file specifies Node before the script reaches a mise file that does not parse as TOML or a `package.json` that does not parse as a JSON object | `true` |
| `pnpm` | the root `package.json`'s `devEngines.packageManager`, or else its `packageManager`, pins one exact pnpm release | that release's version |
| `pnpm_rejected` | the one of those fields that decides pnpm does not pin one exact release, or `package.json` does not parse as a JSON object | `true` |

A key whose condition does not hold is not printed, so no value is ever
empty.

## GitHub workflow recipe

A step installs `dasel` by running `.github/scripts/install-dasel.sh`.
The next appends the script's stdout to `$GITHUB_OUTPUT`, which makes
each key a step output. The job fails when either `_rejected` output is
set, and each setup step runs only when its version is:

```yaml
steps:
  - uses: actions/checkout@<sha> # vX.Y.Z
  - name: Install dasel
    run: bash .github/scripts/install-dasel.sh
  - id: toolchain
    run: bash .github/scripts/toolchain-versions.sh >> "$GITHUB_OUTPUT"
  - if: steps.toolchain.outputs.node_rejected == 'true' || steps.toolchain.outputs.pnpm_rejected == 'true'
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
```

## CodeBuild recipe

An install phase installs `dasel` by running
`.github/scripts/install-dasel.sh`, runs the script to a file, reads the
file with `.`, fails when either `_rejected` variable is set, and
installs each version that is set: Node with `n`, pnpm with
`npm install --global`.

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
