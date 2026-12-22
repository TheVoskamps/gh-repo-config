# toolchain-versions.sh: the Node and pnpm versions a repo pins

The converger writes one script to every managed repo that reads the
repo's own version files and prints the Node and pnpm versions to set
up:

| Path in the target repo | Kind |
| --- | --- |
| `.github/scripts/toolchain-versions.sh` | verbatim script |
| `.github/scripts/test-toolchain-versions.sh` | its self-test |

A GitHub workflow, an AWS CodeBuild buildspec and a developer's shell
all run the same script. The script only reports. It installs nothing,
and no fanned-out workflow runs it: a workflow or buildspec adopts it
with one of the recipes below.

## Invocation

```bash
bash .github/scripts/toolchain-versions.sh [DIR]
```

`DIR` is the directory to read, `.` when omitted.

The script opens only the version files this page names, under `DIR`.
It never executes, sources or installs anything from `DIR`, and never
touches the network.

A version file that does not exist, or is not a file the script can
read, is treated as absent.

## Requirements

The script needs bash and `dasel` v3 on `PATH`, and runs no other
program. It checks that `dasel version` reports major version 3 before
it reads anything.

The script runs `dasel` with an empty config, so no `dasel` config file
is read, `~/dasel.yaml` included.

## Output

Stdout is zero or more `key=value` lines, each key at most once, in the
order of this table, and nothing else:

| Key | Printed when | Value |
| --- | --- | --- |
| `node` | the first candidate that specifies Node does so in an accepted form | `MAJOR`, `MAJOR.MINOR` or `MAJOR.MINOR.PATCH` in decimal digits, without a `v` |
| `node_source` | `node` is printed | the file `node` came from, relative to `DIR` |
| `node_rejected` | the first candidate that specifies Node does so in a form the script does not accept, or no candidate before `package.json` specifies Node and the root `package.json` is unusable | `true` |
| `pnpm` | the root `package.json` pins a pnpm release | the release version, `X.Y.Z` with an optional `-prerelease` |
| `pnpm_rejected` | the root `package.json` names pnpm in a form other than one exact release, or is unusable | `true` |

A key whose condition does not hold is not printed, so no value is ever
empty. Every value is checked against its form in the table before it
is printed, so the output can be appended to `$GITHUB_OUTPUT` or read
by a POSIX shell with `.` as it stands, with no quoting. The script
writes nothing to `$GITHUB_OUTPUT` itself.

`node` and `node_rejected` never appear together, and neither do `pnpm`
and `pnpm_rejected`.

A repo that pins Node in `mise.toml` and pnpm in `packageManager`
prints:

```text
node=22.14.0
node_source=mise.toml
pnpm=10.4.1
```

## Node

### Candidates

The script reads these candidates at `DIR`'s root in this order and
stops at the first that specifies Node:

| Candidate | Specifies Node when | Accepted when |
| --- | --- | --- |
| `.mise.toml`, then `mise.toml` | its `tools` table has a `node`, `nodejs` or `core:node` key | the table has exactly one of those keys, and its value is a string that is a version |
| `.tool-versions` | a line, after any `#` comment is removed, has `node` or `nodejs` as its first word | exactly one line names `node` or `nodejs`, and it holds that word and one version |
| `package.json`'s `devEngines.runtime`, an object or an array of objects | an entry whose `name` is `node` has a `version`, or more than one entry is named `node` | exactly one entry is named `node`, and its `version` is a version string |

A lone `devEngines.runtime` node entry with no `version` pins nothing.
It is the last candidate, so the script then prints no `node` line.

No other file is a candidate. `package.json`'s `engines.node` is not
one, and neither is any mise config path other than `.mise.toml` and
`mise.toml` at `DIR`'s root.

### Accepted versions

A version is `MAJOR`, `MAJOR.MINOR` or `MAJOR.MINOR.PATCH` in decimal
digits, each component `0` or a number with no leading zero, optionally
prefixed `v`. `node` is the version without the `v`.

Anything else is rejected: a range such as `>=22` or `^22`, any `lts/`
alias, `lts`, `latest`, `node`, a version with a leading zero such as
`022` or `22.04.0`, more than one version.

### mise files

A mise file is parsed as TOML, and only its `tools` table is read. The
table and its Node key count in any TOML spelling, each of which pins
the same version:

```toml
[tools]
node = "22.14.0"
```

```toml
tools.node = "22.14.0"
```

```toml
tools = { "nodejs" = "22.14.0" }
```

A `tools` table that specifies Node in any other form rejects the
file:

- more than one of `node`, `nodejs` and `core:node`;
- a Node key whose value is not a string: a number such as
  `node = 22`, an array, an inline table, a `[tools.node]` table, or a
  dotted key such as `node.version`;
- a Node key whose string is not a version.

Node named anywhere outside the `tools` table's own keys is ignored, so
the file does not specify Node and the next candidate is read. That
covers a `node` key under `[settings]` or any other table, a table
header such as `[tasks."build:node"]`, a task's `run` string, a `tools`
key that only contains the name, such as `"npm:@types/node"`, and a
`tools` that is not a table, `[[tools]]` included.

A mise file that exists and that `dasel` cannot read as TOML is
rejected, with a warning of its own. A file that sets `tools.node`
twice, as a key and as a `[tools.node]` table, is one.

### No minimum version

The script applies no minimum Node version. An accepted version is
printed as pinned whatever its `MAJOR`, and the script writes no
warning for the version's age, so `.tool-versions` holding `node 16`
prints `node=16`. A caller that needs a minimum Node checks `node`
itself.

### `node_rejected`

When the first candidate that specifies Node is not accepted, the
script prints `node_rejected=true`, prints no `node` or `node_source`,
writes a warning, and reads no later candidate. A rejected `.mise.toml`
is therefore never rescued by a valid `mise.toml` beside it, nor a
rejected `mise.toml` by a valid `.tool-versions` behind it.

A mise file that could not be read as TOML is rejected the same way,
whether or not it pins Node.

An unusable root `package.json` prints `node_rejected=true` too, when
no candidate before it specifies Node.

A caller treats `node_rejected` as a failure, not as "no Node pinned".

### No Node pinned

When no candidate specifies Node and the root `package.json` is not
unusable, the script prints no `node` line and
writes no warning for the missing pin. A caller that reads no `node`
installs no Node, so the environment's own Node runs. When that is the
wrong Node, the fix is in the repo: pin the version in one of the
candidates.

## pnpm

pnpm is read from the root `package.json` and nowhere else, from
`devEngines.packageManager` first and `packageManager` second.

A pnpm release version is `X.Y.Z` with an optional `-prerelease`, each
of `X`, `Y` and `Z` `0` or a number with no leading zero, so `010.4.1`
is not one.

An unusable `package.json` prints `pnpm_rejected=true` and no `pnpm`,
and neither field is read.

### `devEngines.packageManager`

The field is an object or an array of objects, and its pnpm entries are
those whose `name` is `pnpm`. It decides the pnpm result in these
cases, and `packageManager` is then not read:

- **One pnpm entry whose `version` is a pnpm release version** prints
  `pnpm=<version>`.
- **One pnpm entry with any other `version`**, such as the range `>=10`
  or `^10.0.0`, prints `pnpm_rejected=true` and no `pnpm`, with a
  warning.
- **More than one pnpm entry** is rejected the same way, whatever
  versions the entries carry.

With no pnpm entry, or one pnpm entry that has no `version`, the field
decides nothing and the script reads `packageManager`.

### `packageManager`

When `devEngines.packageManager` does not decide the result:

- **Pinned.** `pnpm@<version>` or `pnpm@<version>+<suffix>`, where
  `<version>` is a pnpm release version, prints `pnpm=<version>`. The
  suffix is ignored.
- **Rejected.** A `packageManager` starting `pnpm@` whose version is not
  a release version, such as `pnpm@`, `pnpm@9`, `pnpm@latest` or
  `pnpm@file:../x`, prints `pnpm_rejected=true` and no `pnpm`, with a
  warning.

### No pnpm pinned

In every other case the script prints no pnpm line and writes no
warning for the missing pin. That covers a `package.json` whose
`devEngines.packageManager` decides nothing and whose `packageManager`
does not start `pnpm@`, and no `package.json` at all.

A caller that reads no `pnpm` installs no pnpm, so a repo that uses
pnpm and pins none gets none. The fix is in the repo: pin the version
in `devEngines.packageManager` or `packageManager`.

## An unusable `package.json`

A root `package.json` is unusable when it exists and `dasel` cannot
read it as one JSON object: a file that does not parse, an empty file,
JSON whose top level is not an object, such as an array, or an object
holding a number anywhere in it that `dasel` cannot decode, such as
`1e999` or a 30-digit integer.

The script writes one warning for it and takes neither Node nor pnpm
from it:

- It prints `pnpm_rejected=true` and no `pnpm`.
- It prints `node_rejected=true` when no candidate before it specifies
  Node. A mise file or `.tool-versions` that specifies Node decides the
  Node result as usual, so an accepted pin there still prints `node`
  and `node_source`.

With `.tool-versions` holding `node 22.14.0` beside an unusable
`package.json`, stdout is:

```text
node=22.14.0
node_source=.tool-versions
pnpm_rejected=true
```

## Warnings

Each warning is one line on stderr:

| `GITHUB_ACTIONS` | Line |
| --- | --- |
| `true` | `::warning::<message>`, a workflow command, so it surfaces as an annotation on the run |
| anything else, or unset | `toolchain-versions: warning: <message>` |

Each message names the file it concerns, and a rejection's message ends
with the form the script accepts there. No warning quotes anything read
from a file:

```text
toolchain-versions: warning: mise.toml: Node is not pinned in an accepted form; accepted: a tools table with exactly one of node, nodejs and core:node, set to a string that is MAJOR, MAJOR.MINOR or MAJOR.MINOR.PATCH, optionally prefixed v, no component with a leading zero
toolchain-versions: warning: mise.toml: the file could not be read as TOML; accepted: a tools table with exactly one of node, nodejs and core:node, set to a string that is MAJOR, MAJOR.MINOR or MAJOR.MINOR.PATCH, optionally prefixed v, no component with a leading zero
toolchain-versions: warning: package.json packageManager: pnpm is not pinned in an accepted form; accepted: pnpm@X.Y.Z with an optional -prerelease, no component of X.Y.Z with a leading zero, then an optional +suffix
toolchain-versions: warning: package.json could not be read as a JSON object, so neither Node nor pnpm is taken from it; accepted: a JSON object
```

## Exit statuses

| Exit | Meaning |
| --- | --- |
| 0 | the versions were reported, warnings and rejections included |
| 2 | more than one argument, a `DIR` that is not a directory, no `dasel` on `PATH`, or a `dasel` on `PATH` whose major version is not 3. Stderr carries a `toolchain-versions: error:` line and stdout is empty |

A rejection is not an exit status. `node_rejected` and `pnpm_rejected`
arrive on stdout with exit 0, so a caller that only checks the exit
status installs nothing for a repo whose pin it could not read, and
carries on. Both recipes below fail on either key.

## Installing dasel

Both recipes below install `dasel` before they run the script: they
download the `dasel_linux_amd64` binary of release v3.12.1 from
`github.com/TomWright/dasel` and stop unless it matches that binary's
SHA-256. Another release or another architecture is a different binary
with a checksum of its own, so the version, the asset name and the
checksum change together.

## GitHub workflow recipe

A step installs `dasel` and puts it on `PATH`. The next appends the
script's stdout to `$GITHUB_OUTPUT`, which makes each key a step
output. The job fails when either `_rejected` output is set, and each
setup step runs only when its version is:

```yaml
steps:
  - uses: actions/checkout@<sha> # vX.Y.Z
  - name: Install dasel
    env:
      DASEL_VERSION: v3.12.1
      DASEL_SHA256: faa0c23edcd91c400a9ce401a0b2ab0840a969b0c287fef6a79db498e0724001
    run: |
      set -euo pipefail
      mkdir -p "${RUNNER_TEMP}/dasel-bin"
      curl -fsSL -o "${RUNNER_TEMP}/dasel-bin/dasel" \
        "https://github.com/TomWright/dasel/releases/download/${DASEL_VERSION}/dasel_linux_amd64"
      echo "${DASEL_SHA256}  ${RUNNER_TEMP}/dasel-bin/dasel" | sha256sum --check --strict
      chmod +x "${RUNNER_TEMP}/dasel-bin/dasel"
      echo "${RUNNER_TEMP}/dasel-bin" >> "${GITHUB_PATH}"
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

A non-zero exit of the script fails the `toolchain` step itself. An
unset key reads as the empty string, which is what the `!= ''` guards
test.

`pnpm/action-setup` compares its `version` input with the root
`package.json`'s `packageManager` and fails the step with
`Multiple versions of pnpm specified` when that field names a different
pnpm version (`readTargetVersion` in `src/install-pnpm/run.ts` at
v6.1.1). The recipe meets that only in a repo whose
`devEngines.packageManager` pins one pnpm version and whose
`packageManager` names another, since the script prints the first and
the action reads the second. The fix is in the repo: make the two
fields agree, or drop one.

## CodeBuild recipe

An install phase installs `dasel`, runs the script to a file, reads the
file with `.`, fails when either `_rejected` variable is set, and
installs each version that is set: Node with `n`, pnpm with
`npm install --global`.

```yaml
version: 0.2

phases:
  install:
    commands:
      - curl -fsSL -o /tmp/dasel "https://github.com/TomWright/dasel/releases/download/v3.12.1/dasel_linux_amd64"
      - echo "faa0c23edcd91c400a9ce401a0b2ab0840a969b0c287fef6a79db498e0724001  /tmp/dasel" | sha256sum --check --strict
      - install -m 0755 /tmp/dasel /usr/local/bin/dasel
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

The recipe needs buildspec `version: 0.2`, which runs every command in
one shell, so the variables `.` sets are still set in the commands
after it. It also needs `curl`, `sha256sum`, `install`, `n` and `npm`
on the build image's `PATH`, and a `/usr/local/bin` that is on `PATH`
and that the build can write to.

## Verifying

`.github/scripts/test-toolchain-versions.sh` runs each case against a
throwaway fixture directory and asserts the exit status, the
exact stdout, that reading that stdout with `.` sets exactly the
variables it names, and the warning lines. It needs `dasel` v3 on
`PATH` too:

```bash
bash .github/scripts/test-toolchain-versions.sh
```
