# ADR 0001: The toolchain-versions script

Status: accepted, 2026-12-21.

## Context

A managed repo's Node and pnpm are set up in several places: its GitHub
workflows, its AWS CodeBuild buildspecs and each developer's shell.
Nothing made those places agree. On 2026-12-21 the fanned-out workflows
that install a repo's dependencies set up Node with a hardcoded
`node-version: 22`, whatever the repo pinned, so a repo pinned to
another Node major had its lockfile checked under a Node its developers
do not run.

Python had the same fault. On 2026-12-27 the dependency gates set up a
hardcoded Python 3.11, and pip refuses a package whose
`Requires-Python` excludes the running version, so a repo pinning a
package that needs Python 3.12 failed its install gate on a manifest
that installs on the repo's own Python.

`toolchain-versions.sh` reads the repo's own version files and prints
the Node, pnpm and Python versions to set up. This record gives the
reason for each choice that shaped it.

## One script for every environment

Every managed repo carries the same script, and a workflow, a buildspec
and a developer all run it.

A reader per environment would each decide which file wins and what
counts as a pin, and the readers would drift. With one script the
version a repo pins is the version every environment installs, and a
build server's default Node never decides it for a repo that pins one.

The script only reports, as `key=value` lines that are valid both in
`$GITHUB_OUTPUT` and as input to a POSIX shell's `.`. Installing differs
by environment, `actions/setup-node` in one and `n` in another, so it
stays with the caller.

## dasel v3 as the only parser

The script parses `package.json` and the mise files with `dasel` v3 and
runs no other program.

Earlier versions of the script are the alternatives this choice
rejects:

- **An embedded Python program**, in the version of 2026-12-14, parsed
  JSON and TOML itself. It made Python 3.11 or later a requirement of
  every environment that ran the script, and was dropped to take Python
  out of the runtime and to shrink the script.
- **`jq` for JSON and an `awk` line reader for the mise files**, in the
  version of 2026-12-17. A line reader is not a TOML parser. It needed
  its own rules for quoting, comments, multi-line strings and arrays,
  and it still read some files differently from mise: a Node key under
  an unrelated table rejected the file, and a key spelled with an escape
  sequence was missed.

`dasel` reads both formats with a real parser, from one binary. Its
cost is that an environment has to provide it. Every environment does
so the same way, by running `install-dasel.sh` before the script: each
job of this repo's workflows that runs the script's tests, the release
job included, and an adopting workflow or buildspec before its own run.
A job that runs those tests without it fails them: on 2026-12-26 the
release job installed no `dasel`, and the runs for the tags `v0.28.0`
and `v0.29.0` stopped at the tests and published no release. That
installer holds the one pinned `dasel` version
and its checksums, so no workflow, buildspec or recipe pins a second
copy that could fall out of step with it.

The queries are written in `dasel` v3's query language, so the script
checks the major version up front and exits 2 on any other, rather than
failing one query at a time.

The same check exits 2 on a 3.x release older than 3.12.0. The queries
use features added within 3.x, and before 3.12.0 `dasel` reads some
invalid TOML or JSON as an empty or partial document instead of
failing. Such a file would then pass for one that pins nothing, which
is the silent absence the rejection rule below exists to prevent. A
3.12.0 prerelease precedes 3.12.0, so it is refused as older.

These properties of `dasel` shaped how the script runs it:

- `dasel` loads `~/dasel.yaml` on every query and fails when that file
  does not parse, so the script passes an empty config and a machine's
  own config never changes the result.
- `dasel`'s parse errors quote the input, so the script discards its
  stderr and writes a warning of its own. No warning quotes what a file
  holds, which keeps a version file's content out of a build log.

npm and mise accept a `package.json` or a mise file that starts with a
UTF-8 byte-order mark, so a repo can carry one and build. The script
skips the mark itself before `dasel` reads the rest, so such a file is
read the same way whatever the `dasel` on `PATH` does with a leading
mark. It strips the mark from `.tool-versions` too, which `dasel` never
reads: left in place, the mark is part of the first line's tool name,
and a pin on that line is silently missed.

The mark is three bytes, and the script looks for it with `read -n 3`,
which bash documents as counting characters, not bytes. One function
decides whether a file starts with the mark, for every file the script
reads, and it sets `LC_ALL=C`, where a character is a byte, so the read
takes exactly three bytes whatever locale the caller runs in. The
function that runs `dasel` sets it as well, for the read that skips
those bytes.

That look reads with a NUL as its delimiter. bash 5 otherwise drops a
NUL the read meets, and the mark's bytes with a NUL before or between
them would then pass for a mark. Such bytes do not start the file with
a mark, so the script leaves them where they are.

A file the script cannot read is rejected, never read as a file that
pins nothing: every tool whose search reaches it gets its `_rejected`
key. A tool's search reads its candidates in order and ends at the
first that specifies the tool or that the script cannot read. So a mise
file rejects Node and Python, each unless an earlier file specified it,
and `package.json` rejects pnpm, and Node too when no earlier candidate
specified it. A broken parse must not pass for a missing pin, because a
missing pin says nothing. An earlier candidate that specifies a tool
has already decided it, so a later file the script cannot read changes
nothing for that tool.

The script cannot read each kind of file in these cases and no others:

- **A mise file**, when a `dasel` query that reads it as TOML fails, or
  prints anything but a result that query can yield, nothing included.
- **`package.json`**, when a `dasel` query that reads it as JSON fails,
  or prints anything but a result that query can yield, nothing
  included, or when `dasel` reads its root as anything other than an
  object.
- **`.tool-versions`**, never. The script reads its lines itself, and a
  line it does not accept rejects that tool's pin, not the file.

A candidate that is missing, is not a regular file, or that the script
has no permission to open is absent rather than rejected, and a search
moves past it to the next candidate.

The script checks no TOML or JSON syntax of its own, so a file `dasel`
reads without failing is read as `dasel` reads it, valid or not, with
no rejection and no warning. A syntax check would be the second parser
this choice rules out. The check on `package.json`'s root is not one:
it asks `dasel` for the type of the document `dasel` parsed.

A file the script cannot read gets one warning, and it covers every
tool the file rejects: Node and pnpm for a `package.json`, Node and
Python for a mise file, whose warning gives the accepted form for each.
Rejecting the second tool writes no warning of its own, since a second
line would report the same file and the same cause twice. A mise file
the script reads that pins both Node and Python in a rejected form has
two causes, and gets a warning for each.

## A bash read loop for `.tool-versions`

`.tool-versions` is read with a `while read` loop in bash.

The format is one tool per line: a name, then versions separated by
blanks, with `#` starting a comment. Bash parameter expansion splits
that without a parser. An `awk` script would do the same work, but `awk`
would then be a second program the script requires, so the loop keeps
the requirement at bash and `dasel`.

## The Node candidate order

Node comes from the first of `.mise.toml`, `mise.toml`, `.tool-versions`
and `package.json`'s `devEngines.runtime` that specifies it.

The order follows what a developer's shell runs. mise, or an asdf-style
tool reading `.tool-versions`, installs and activates Node first.
`devEngines.runtime` is only consulted afterwards, by the package
manager that Node runs. Reading the files in that order reports the Node
the developer already has, and an order that put `devEngines.runtime`
first would report a version the shell never activates.

`.mise.toml` comes before `mise.toml` because mise lets it override
`mise.toml`: with both pinning Node in one directory, mise 2026.12.10
resolves the `.mise.toml` version.

`package.json`'s `engines.node` is not a candidate. It states what the
package supports, not what to build with.

The list is short and fixed. Every further source is another
precedence rule to get right and to keep in step with the tool that
owns it. The version of 2026-12-14 also read `.nvmrc`, `.node-version`
and further mise config paths, and each was dropped for a cost of its
own:

- **`.nvmrc` and `.node-version`** have no one place in an order that
  follows the developer's shell, because which tool reads them differs
  by machine. mise 2026.12.14 resolves Node from either file only when
  its `idiomatic_version_file_enable_tools` setting names `node`, and
  otherwise ignores them, so a pin there reaches one developer's shell
  and not another's. `.nvmrc` also invites nvm's aliases: that version
  of the script carried a table from each `lts/` codename to its major,
  and rejected a new LTS line's codename until the table gained it.
- **The other mise config paths** made the script a partial copy of
  mise's own resolution. Each path needed its precedence against every
  other one, and the list still left out `mise.local.toml`,
  environment-specific files and `conf.d` fragments, so it matched mise
  only for repos that used none of them. `.mise.toml` and `mise.toml`
  need one precedence rule, the one above.

## The Python candidate order

Python comes from the first of `.mise.toml`, `mise.toml` and
`.tool-versions` that specifies it, the order those files have for Node
and for the same reason: it is the Python the developer's shell
activates.

`package.json` is not a candidate, whatever its `devEngines` or
`engines` name.

Node and Python are searched separately. A file that specifies one and
not the other decides the one and lets a later file answer for the
other.

## Exact pins only

The script accepts one exact version, `MAJOR`, `MAJOR.MINOR` or
`MAJOR.MINOR.PATCH`, for Node and for Python, and one release for pnpm,
and rejects everything else.

A range, an alias or a list of versions is not a pin: different
consumers would resolve it to different versions, which is the drift
the script exists to remove.

A candidate that specifies Node or Python in a rejected form stops that
tool's search with its `_rejected` key rather than letting a later
candidate answer. That candidate is the one the developer's tools obey,
so a later one would report a version the repo does not run on. The
rejection is a key on stdout with exit 0, which leaves the decision to
fail with the caller.

## No minimum Node version

An accepted Node version is printed whatever its major, with no
warning.

The script reports what the repo pins. A floor is policy, and it differs
by caller, so a caller that needs a minimum Node checks `node` itself.

## A minimum Python version of 3.11

A Python version below 3.11 is rejected like a range or an alias, with
`python_rejected=true` and a warning that names the minimum. A bare `3`
is accepted: it names no minor, so it does not ask for one below 3.11.

Python gets the floor Node does without because of what the reported
version is used for. The dependency gates set up the reported Python
and run their own scripts on it, and those scripts parse
`pyproject.toml` with `tomllib`, which Python 3.11 added. A lower pin is
therefore a version the gates cannot run on at all, not one a caller
might prefer to refuse. Reported as a version, it would be set up and
then fail inside a gate script on a missing module. Rejected, it fails
a gate that needs Python before anything is set up, with a warning that
names the file and the accepted form.

## Reading only the mise `tools` table

A mise file specifies Node only through a `node`, `nodejs` or
`core:node` key of its `tools` table, and Python only through a
`python` or `core:python` key, in any TOML spelling of that table. A
tool named anywhere else in the file is ignored.

mise ignores keys outside `tools` when it picks a tool's version, so a
`node` key under `[settings]`, a task named for Node or a `run` string
that calls `node` pins nothing. Reading the parsed table makes the
script agree with mise on those files, which the line reader could not.

Within `tools` the script accepts, for each tool, one of its keys
holding a version string. An array, an inline table or a number there
is rejected, like any other form that is not one exact version.

## Consequences

- Every environment that runs the script installs `dasel` first, with
  `install-dasel.sh`, and a `dasel` upgrade is a change to that
  installer's pinned version and checksums and to nothing else.
- A repo that pins Node, pnpm or Python as a range or an alias is
  reported as rejected, so a caller that fails on a rejection fails
  that repo's build until it pins one version.
- A repo that pins a Python below 3.11 in a file the script reads is
  reported as rejected for every caller, whether or not that caller
  runs a script that needs `tomllib`.
- A repo that pins nothing has nothing reported, so a caller that
  installs only what is reported leaves the environment's own Node
  running as it did before.
- A workflow that passes `pnpm` to `pnpm/action-setup` fails in a repo
  whose `devEngines.packageManager` pins one pnpm version and whose
  `packageManager` names another. The script prints the first, and the
  action compares its `version` input with the second and stops with
  `Multiple versions of pnpm specified` (`readTargetVersion` in
  `src/install-pnpm/run.ts` at v6.1.1). The fix is in the repo: make
  the two fields agree, or drop one.
- A buildspec that reads the output with `.` needs `version: 0.2`,
  which runs every command in one shell, so the variables `.` sets are
  still set in the commands after it.
