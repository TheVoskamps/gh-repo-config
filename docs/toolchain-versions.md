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

## Invocation

```bash
bash .github/scripts/toolchain-versions.sh [DIR]
```

`DIR` is the directory to read, `.` when omitted. The script needs bash
and `python3` 3.11 or later, which parses the JSON and TOML.

The script reads files under `DIR` only. It never executes, sources or
installs anything from `DIR`, and never touches the network, so a
trusted copy of the script can read an untrusted checkout.

## Output

Stdout is zero or more `key=value` lines, each key at most once, in the
order of this table, and nothing else:

| Key | Printed when | Value |
| --- | --- | --- |
| `node` | a version file pins Node in an accepted form | `MAJOR`, `MAJOR.MINOR` or `MAJOR.MINOR.PATCH` in decimal digits, without a `v` |
| `node_source` | `node` is printed | the version file `node` came from, relative to `DIR` |
| `node_rejected` | the search for Node stopped at a candidate the script does not accept | `true` |
| `pnpm` | the root `package.json` pins a pnpm release | the release version, `X.Y.Z` with an optional `-prerelease` |
| `pnpm_sha512` | `packageManager` pins that release with a `+sha512.` hash | the hash's 128 hex digits |
| `pnpm_rejected` | pnpm is named in a form no install can use, or cannot be read while a lockfile shows the repo uses it | `true` |

A key whose condition does not hold is not printed, so no value is ever
empty. Every value is checked against its form in the table before it
is printed, which is what lets the output be appended to
`$GITHUB_OUTPUT` or read by a POSIX shell with `.` as it stands, with no
quoting.

`node` and `node_rejected` never appear together, and neither do `pnpm`
and `pnpm_rejected`.

A repo that pins Node in `.nvmrc` and pnpm in `packageManager` prints:

```text
node=22.14.0
node_source=.nvmrc
pnpm=10.4.1
pnpm_sha512=<128 hex digits>
```

## Node

### Candidates

The script reads these candidates under `DIR` in this order and stops
at the first that specifies Node:

| Candidate | Specifies Node when | Accepted when |
| --- | --- | --- |
| `package.json`'s `devEngines.runtime`, an object or an array of objects | an entry whose `name` is `node` has a `version` | exactly one entry is named `node`, and its `version` is a version |
| `.nvmrc`, then `.node-version` | the file exists | once any `#` comment is removed from each line, the file holds one non-blank line that is a version, with nothing else but surrounding whitespace |
| the mise config files, in the order mise reads them: `.mise.toml`, `mise.toml`, `mise/config.toml`, `.mise/config.toml`, `.config/mise.toml`, `.config/mise/mise.toml`, `.config/mise/config.toml` | the file does not parse as TOML, or its `[tools]` table has a `node` key | the file parses as TOML and `[tools] node` is a version, or a table whose `version` is one |
| `.tool-versions` | a line, after any `#` comment is removed, has `node` or `nodejs` as its first word | exactly one line names `node` or `nodejs`, and it holds that word and one version |

A `devEngines.runtime` whose `node` entries carry no `version` pins
nothing, so the search goes on to `.nvmrc`.

A comment runs from a `#` to the end of its line, so `.nvmrc` holding
`22 # LTS` prints `node=22`.

A UTF-8 byte-order mark at the start of a candidate file or of
`package.json` is ignored: the file yields what it would without the
mark.

These are not candidates:

- `package.json`'s `engines.node`, which states what the package
  supports rather than what to build with.
- `mise.local.toml`, environment-specific mise files and `conf.d`
  fragments.

### Accepted versions

A version is one of:

- `MAJOR`, `MAJOR.MINOR` or `MAJOR.MINOR.PATCH` in decimal digits,
  optionally prefixed `v`. `node` is the version without the `v`.
- `lts/` followed by a codename from this table. `node` is that
  codename's `MAJOR`.

  | Codename | `MAJOR` |
  | --- | --- |
  | `argon` | 4 |
  | `boron` | 6 |
  | `carbon` | 8 |
  | `dubnium` | 10 |
  | `erbium` | 12 |
  | `fermium` | 14 |
  | `gallium` | 16 |
  | `hydrogen` | 18 |
  | `iron` | 20 |
  | `jod` | 22 |
  | `krypton` | 24 |

  A codename outside the table is rejected, so a later LTS line's
  codename is rejected until the script's table gains it.

Anything else is rejected: a range such as `>=22` or `^22`, `lts/*`,
`lts`, `latest`, `node`, an empty file, a file holding only comments,
more than one version. A range,
an alias or a list of versions is not a pin, because different
consumers would resolve it to different versions.

### No minimum version

The script applies no minimum Node version. An accepted version is
printed as pinned whatever its `MAJOR`, and the script writes no
warning for the version's age, so `.nvmrc` holding `16` prints
`node=16`. A caller that needs a minimum Node checks `node` itself.

### `node_rejected`

When the first candidate that specifies Node is not accepted, the
script prints `node_rejected=true`, prints no `node` or `node_source`,
writes a warning, and reads no later candidate. A rejected `.nvmrc` is
therefore never rescued by a valid `.tool-versions` behind it.

A mise config file that does not parse as TOML is rejected the same
way, whether or not it would have named Node.

A caller treats `node_rejected` as a failure, not as "no Node pinned".

### File states

A version file is read only when it is a regular file that no symlink
leads to and that the script can read. `.nvmrc`, `.node-version`, a
mise config file or `.tool-versions` that exists in any other state is
rejected unread, whatever it or its target holds, and ends the search
with `node_rejected=true`:

- it is a symlink;
- it is reached through a symlinked directory;
- it is not a regular file;
- it cannot be read.

Refusing those states is what keeps the read inside `DIR`: a symlink in
an untrusted checkout cannot point the script at a file outside it.

A root `package.json` in one of those states is skipped rather than
rejected, with a warning, and so is one that does not parse as JSON or
is not a JSON object. The search for Node continues with `.nvmrc`.

### No Node pinned

When no candidate specifies Node, the script prints no `node` line and
writes no warning for the missing pin. A root `package.json` it skips
still gets its skip warning. A caller that reads no
`node` installs no Node, so the environment's own Node runs. When that
is the wrong Node, the fix is in the repo: pin the version in one of
the candidates.

## pnpm

pnpm is read from the root `package.json` and nowhere else, from
`devEngines.packageManager` first and `packageManager` second.

### `devEngines.packageManager`

The field is an object or an array of objects, and its pnpm entries are
those whose `name` is `pnpm`. It decides the pnpm result in these
cases, and `packageManager` is then not read for the version:

- **One pnpm entry whose `version` is a pnpm release version** prints
  `pnpm=<version>`.
- **One pnpm entry with any other `version`**, such as the range `>=10`
  or `^10.0.0`, prints `pnpm_rejected=true` and no `pnpm`, with a
  warning quoting the version. A range is not a pin.
- **More than one pnpm entry** is rejected the same way, whatever
  versions the entries carry, with a warning quoting them.

A pin taken from this field prints `pnpm_sha512` only when
`packageManager` pins the same version with a suffix of `sha512.`
followed by 128 hex digits. A `packageManager` that names another
version, or is in a form the script would otherwise reject, changes
nothing here and gets no warning.

With no pnpm entry, or one pnpm entry that has no `version`, the field
decides nothing and the script reads `packageManager`.

### `packageManager`

When `devEngines.packageManager` does not decide the result:

- **Pinned.** `pnpm@<version>` or `pnpm@<version>+<suffix>`, where
  `<version>` is a pnpm release version, prints `pnpm=<version>`. A
  suffix of `sha512.` followed by 128 hex digits also prints
  `pnpm_sha512`. Any other suffix prints no hash and gets a warning that
  it is ignored.
- **Rejected.** A `packageManager` starting `pnpm@` whose version is not
  a release version, such as `pnpm@`, `pnpm@9`, `pnpm@latest` or
  `pnpm@file:../x`, prints `pnpm_rejected=true` and no `pnpm`, with a
  warning quoting the field.

### An unreadable `package.json`

A skipped root `package.json` prints `pnpm_rejected=true` when a
`pnpm-lock.yaml` exists anywhere under `DIR` outside `node_modules/`
and `.git/`: the lockfile shows the repo uses pnpm, and no pin was
read. Its warning gives the reason the file was skipped and the
lockfile's path:

```text
toolchain-versions: warning: package.json is not a JSON object, so no pnpm pin was read, and `pnpm-lock.yaml` exists; pnpm rejected
```

An entry named `pnpm-lock.yaml` that is not a directory counts, a
symlink included, whatever it points at, since the script never follows
it.

### No pnpm pinned

In every other case the script prints no pnpm line and writes no
warning for the missing pin. That covers a `package.json` in which
neither field names pnpm, whether or not a `pnpm-lock.yaml` exists, and
a skipped root `package.json` with no `pnpm-lock.yaml` to count, which
still gets its skip warning.

A caller that reads no `pnpm` installs no pnpm, so a repo with a
`pnpm-lock.yaml` and no pin gets none. The fix is in the repo: pin the
version in `devEngines.packageManager` or `packageManager`.

### `pnpm_sha512` is reported, not checked

The script reports the hash and checks nothing: it never downloads
pnpm, so it has nothing to check the hash against. Checking it is left
to whatever installs pnpm. A caller that installs pnpm with
`npm install --global "pnpm@$pnpm"` runs it unverified unless it checks
the hash itself.

## Warnings

Each warning is one line on stderr and names the file it concerns:

| `GITHUB_ACTIONS` | Line |
| --- | --- |
| `true` | `::warning::<message>`, a workflow command, so it surfaces as an annotation on the run |
| anything else, or unset | `toolchain-versions: warning: <message>` |

A warning for a rejected form names the file, quotes what the script
found, cut to 300 characters, and lists the forms accepted for that
kind of file:

```text
toolchain-versions: warning: .nvmrc: rejected `>=22`; accepted: one line holding MAJOR, MAJOR.MINOR or MAJOR.MINOR.PATCH, optionally prefixed v, or lts/<codename> (argon, boron, carbon, dubnium, erbium, fermium, gallium, hydrogen, iron, jod, krypton)
```

A warning for a rejected file state names the file and the state:

```text
toolchain-versions: warning: .nvmrc is a symlink; rejected without reading it
```

## Exit statuses

| Exit | Meaning |
| --- | --- |
| 0 | the versions were reported, warnings and rejections included |
| 1 | an internal error: a value failed its output form, so no line was printed for it or for any key after it. Stderr names the key |
| 2 | more than one argument, a `DIR` that is not a directory, or no `python3` 3.11 or later. Stderr carries a `toolchain-versions: error:` line and stdout is empty |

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
test.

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
after it. It also needs `n` and `npm` on the build image's `PATH`.

This recipe installs pnpm unverified: `pnpm_sha512` is in the shell as
`$pnpm_sha512` for a buildspec that checks it.

## Verifying

`.github/scripts/test-toolchain-versions.sh` runs the script against
one throwaway fixture directory per case and asserts the exit status,
the exact stdout, that reading that stdout with `.` sets exactly the
variables it names, and the warning lines:

```bash
bash .github/scripts/test-toolchain-versions.sh
```
