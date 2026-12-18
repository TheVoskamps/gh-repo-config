# toolchain-versions.sh: the Node and pnpm versions a repo pins

The converger writes one script to every managed repo that reads the
repo's own version files and prints the Node and pnpm versions to set
up:

| Path in the target repo | Kind |
| --- | --- |
| `.github/scripts/toolchain-versions.sh` | verbatim script |
| `.github/scripts/test-toolchain-versions.sh` | its self-test |

A GitHub workflow, an AWS CodeBuild buildspec and a developer's shell
can all run the same script, so the version a repo pins is the version
each of them installs, and a build server's default Node never decides
it for a repo that pins one. The script only reports. It installs
nothing, and no fanned-out workflow runs it: a workflow or buildspec
adopts it with one of the recipes below.

The script is deliberately small. It reads a short, fixed list of
files, parses JSON with `jq`, reads the other files line by line with
`awk`, and accepts only a single exact version. Anything it cannot read
that simply it rejects out loud rather than guesses at.

## Invocation

```bash
bash .github/scripts/toolchain-versions.sh [DIR]
```

`DIR` is the directory to read, `.` when omitted. The script needs
bash, `jq` 1.6 or later and `awk` on `PATH`.

The script opens only the version files this page names, under `DIR`.
It never executes, sources or installs anything from `DIR`, and never
touches the network.

A version file that does not exist, or is not a file the script can
read, is treated as absent. A version file that is a symlink is read
through the link like any other file.

## Output

Stdout is zero or more `key=value` lines, each key at most once, in the
order of this table, and nothing else:

| Key | Printed when | Value |
| --- | --- | --- |
| `node` | the first candidate that specifies Node does so in an accepted form | `MAJOR`, `MAJOR.MINOR` or `MAJOR.MINOR.PATCH` in decimal digits, without a `v` |
| `node_source` | `node` is printed | the file `node` came from, relative to `DIR` |
| `node_rejected` | the first candidate that specifies Node does so in a form the script does not accept | `true` |
| `pnpm` | the root `package.json` pins a pnpm release | the release version, `X.Y.Z` with an optional `-prerelease` |
| `pnpm_rejected` | the root `package.json` names pnpm in a form other than one exact release | `true` |

A key whose condition does not hold is not printed, so no value is ever
empty. Every value is checked against its form in the table before it
is printed, which is what lets the output be appended to
`$GITHUB_OUTPUT` or read by a POSIX shell with `.` as it stands, with no
quoting. The script writes nothing to `$GITHUB_OUTPUT` itself.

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
| `.mise.toml`, then `mise.toml` | outside `#` comments, a table header or the key of a `key = value` line mentions `node`, `nodejs` or `core:node` | the file's only such mention is one key under the `[tools]` header, and its value is one quoted version |
| `.tool-versions` | a line, after any `#` comment is removed, has `node` or `nodejs` as its first word | exactly one line names `node` or `nodejs`, and it holds that word and one version |
| `package.json`'s `devEngines.runtime`, an object or an array of objects | an entry whose `name` is `node` has a `version`, or more than one entry is named `node` | exactly one entry is named `node`, and its `version` is a version string |

The order follows what a developer's shell runs. mise, or an asdf-style
tool reading `.tool-versions`, installs and activates Node first, and
`devEngines.runtime` is only consulted afterwards, by the package
manager that Node runs. `.mise.toml` comes before `mise.toml` because
mise lets it override `mise.toml`: with both pinning Node in one
directory, mise 2026.12.10 resolves the `.mise.toml` version.

A lone `devEngines.runtime` node entry with no `version` pins nothing.
It is the last candidate, so the script then prints no `node` line.

These are not candidates:

- `package.json`'s `engines.node`, which states what the package
  supports rather than what to build with.
- Any other file, including every mise config path other than
  `mise.toml` and `.mise.toml` at `DIR`'s root.

### Accepted versions

A version is `MAJOR`, `MAJOR.MINOR` or `MAJOR.MINOR.PATCH` in decimal
digits, each component `0` or a number with no leading zero, optionally
prefixed `v`. `node` is the version without the `v`.

Anything else is rejected: a range such as `>=22` or `^22`, any `lts/`
alias, `lts`, `latest`, `node`, a version with a leading zero such as
`022` or `22.04.0`, more than one version. A range, an alias or a list
of versions is not a pin, because different consumers would resolve it
to different versions.

### How a mise file is read

The script does not parse TOML. It reads a mise file one line at a
time, ends each line at the first `#` outside a quoted string, and
looks for a Node name: `node` or `nodejs` standing as a word of its
own, which `core:node` contains. A line mentions Node when it is a
table header holding a Node name, or when the key of a `key = value`
on it holds one. A string value that holds a Node name, such as
`run = "node build.js"`, is not a mention.

A string opened by `'''` or `"""` counts as quoted and closes only at
the same three quotes, so a single quote character inside one never
hides a Node key later on the same line: `x = '''it's''', node = 1`
mentions Node.

The one accepted form is a line under the `[tools]` header whose key is
`node`, `nodejs` or `core:node`, bare or quoted, and whose value is one
double- or single-quoted version, optionally followed by a `#` comment:

```toml
[tools]
node = "22.14.0"
```

Every other mention of Node rejects the file, under any table and in
any quoting:

- a table header naming Node, such as `[tools.node]`, `[tools."node"]`
  or `[[tools.nodejs]]`;
- a dotted key, such as `node.version` under `[tools]` or a top-level
  `tools.node`;
- a key inside an inline table, such as `tools = { node = "22" }`;
- a Node key under `[[tools]]` or under any table other than `[tools]`;
- a `[tools]` Node key whose value is unquoted, an array, an inline
  table, or a quoted string that is not a version;
- a second mention of any kind beside an accepted one.

Reading lines rather than TOML leaves these accepted limits:

- **A Node key under an unrelated table rejects the file**, though mise
  itself ignores it there.
- **A key name spelled with an escape sequence is not recognised.**
  `"\u006eode" = "22"`, which TOML reads as the key `node`, is passed
  over as naming no Node.
- **A multi-line value is not parsed.** A line inside a `'''` or `"""`
  string, or inside a `[` array, that an earlier line left open is
  never read as a table header: a `[tools]` there opens no table, and a
  `[tools.node]` there is no mention of Node. Its keys are still read
  as on any other line, so a line there that reads as `node = …` counts
  as a Node key and rejects the file, under `[tools]` included.
- **A quoted string value is never read as a key**, whatever `=` or
  Node name it holds, on the line that opens it.
- **No UTF-8 byte-order mark is stripped**, here or in
  `.tool-versions`. In `.tool-versions` a mark hides a Node line that
  is the file's first line. In a mise file it hides a table header on
  the first line: a header naming Node there, such as `[tools.node]`,
  is passed over, and a `[tools]` there is not seen, so an otherwise
  accepted Node key under it is rejected. A Node key on a mise file's
  first line still counts as a mention behind a mark, and rejects the
  file as it does without one.

Each limit either errs toward a loud rejection or is accepted as rare.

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

An `awk` that fails, or prints nothing, while reading a mise file or
`.tool-versions` rejects that file the same way, with a warning that
the file could not be read for its Node version. A broken reader never
passes for a file that pins nothing.

A caller treats `node_rejected` as a failure, not as "no Node pinned".

### An unusable `package.json`

A root `package.json` that exists but does not parse as one JSON object
gets a warning and specifies no Node. The candidates before it are read
as usual, so a pin in a mise file or `.tool-versions` still decides.

### No Node pinned

When no candidate specifies Node, the script prints no `node` line and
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

### `devEngines.packageManager`

The field is an object or an array of objects, and its pnpm entries are
those whose `name` is `pnpm`. It decides the pnpm result in these
cases, and `packageManager` is then not read:

- **One pnpm entry whose `version` is a pnpm release version** prints
  `pnpm=<version>`.
- **One pnpm entry with any other `version`**, such as the range `>=10`
  or `^10.0.0`, prints `pnpm_rejected=true` and no `pnpm`, with a
  warning. A range is not a pin.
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
warning for the missing pin. That covers a `package.json` in which
neither field names pnpm, a `package.json` that does not parse as one
JSON object, which still gets its skip warning, and no `package.json`
at all.

A caller that reads no `pnpm` installs no pnpm, so a repo that uses
pnpm and pins none gets none. The fix is in the repo: pin the version
in `devEngines.packageManager` or `packageManager`.

## Warnings

Each warning is one line on stderr:

| `GITHUB_ACTIONS` | Line |
| --- | --- |
| `true` | `::warning::<message>`, a workflow command, so it surfaces as an annotation on the run |
| anything else, or unset | `toolchain-versions: warning: <message>` |

Each message names the file it concerns and the form the script
accepts there. No warning quotes anything read from a file, so a
version file's content never reaches a build log through one:

```text
toolchain-versions: warning: mise.toml: Node is not pinned in an accepted form; accepted: [tools] node, nodejs or core:node set to one quoted MAJOR, MAJOR.MINOR or MAJOR.MINOR.PATCH, optionally prefixed v, no component with a leading zero
toolchain-versions: warning: package.json packageManager: pnpm is not pinned in an accepted form; accepted: pnpm@X.Y.Z with an optional -prerelease, no component of X.Y.Z with a leading zero, then an optional +suffix
toolchain-versions: warning: package.json does not parse as a JSON object; skipped
```

## Exit statuses

| Exit | Meaning |
| --- | --- |
| 0 | the versions were reported, warnings and rejections included |
| 2 | more than one argument, a `DIR` that is not a directory, or no `jq` or no `awk` on `PATH`. Stderr carries a `toolchain-versions: error:` line and stdout is empty |

A rejection is not an exit status. `node_rejected` and `pnpm_rejected`
arrive on stdout with exit 0, so a caller that only checks the exit
status installs nothing for a repo whose pin it could not read, and
carries on. Both recipes below fail on either key.

## GitHub workflow recipe

A step appends the script's stdout to `$GITHUB_OUTPUT`, which makes
each key a step output. The job fails when either `_rejected` output is
set, and each setup step runs only when its version is:

```yaml
steps:
  - uses: actions/checkout@<sha> # vX.Y.Z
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
test. The runner needs `jq` and `awk` on `PATH`.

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

An install phase runs the script to a file, reads the file with `.`,
fails when either `_rejected` variable is set, and installs each
version that is set: Node with `n`, pnpm with `npm install --global`.

```yaml
version: 0.2

phases:
  install:
    commands:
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
after it. It also needs `jq`, `awk`, `n` and `npm` on the build
image's `PATH`.

## Verifying

`.github/scripts/test-toolchain-versions.sh` runs each case against a
throwaway fixture directory and asserts the exit status, the
exact stdout, that reading that stdout with `.` sets exactly the
variables it names, and the warning lines:

```bash
bash .github/scripts/test-toolchain-versions.sh
```
