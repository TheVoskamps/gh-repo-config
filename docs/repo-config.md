# A repo's own settings: `.github/gh-repo-config.json`

A managed repo may carry a settings file, `.github/gh-repo-config.json`,
on its default branch. The sweep renders what the file holds into that
repo's payload files and its `protect-main` ruleset. The file is
optional, and a repo without one gets the standard payload and ruleset.

```json
{
  "codeql-paths-ignore": [
    "packages/native-plugin/ios/**",
    "packages/native-plugin/android/**"
  ],
  "allowed-nested-pnpm-roots": ["tools/deploy"],
  "dependabot-npm-directories": ["/"],
  "required-checks": ["ci"]
}
```

The file belongs to the repo. The converger reads it and never creates,
changes or deletes it, so a repo's settings change through a pull
request in that repo, under that repo's own review.

## Keys

The file is one JSON object. Every key is optional, and an absent key
leaves what it governs as a repo without the file has it. A value is a
non-empty array of non-empty strings. No string is run as code or read
for tokens, whatever quotes, shell syntax or `__…__` run it holds: where
one lands in a rendered file, it is quoted there as data.

### `codeql-paths-ignore`

Patterns CodeQL leaves out of analysis, added after the standard ones.
The list is rendered into two files:

- `.github/codeql/codeql-config.yml`, as further `paths-ignore` entries,
  each as written;
- `.github/scripts/codeql-language-present.sh`, which decides the
  languages the CodeQL workflow analyzes, as paths its detection leaves
  out.

A language whose only source is among the files the detection leaves
out is not detected, and so not analyzed. `actions` is the exception:
it needs no source and is always analyzed.

The detection first drops the whitespace around a pattern, then one
leading and one trailing `/`, then any trailing `**` segments. It reads
what remains this way: a `*` with no other `*` beside it stops at a `/`,
a segment that is exactly `**` spans any number of directories, every
other character is literal, and whatever the pattern matches is left out
with everything below it.

Write `**` only as a whole segment. CodeQL's configuration does not
allow it beside other characters, the converger does not reject such a
pattern, and the detection may then leave out files at any depth.

Some patterns are not read that way. One with nothing remaining, such as
`**`, `//` or a single space, leaves every file out of the detection.
One whose remainder has an empty, `.` or `..` segment, or that holds a
NUL character, leaves nothing out of it. One that holds a `?`, `[`, `]`
or backslash also leaves out the path that has a backslash before each
of those characters: `app/[id]` leaves out `app/\[id\]/h.py` as well as
`app/[id]/h.py`.

### `allowed-nested-pnpm-roots`

Repo-relative directories whose own `pnpm-workspace.yaml` may sit below
another one. `.github/scripts/dependency-pinned-gate.sh` skips every
`pnpm-workspace.yaml` under a `node_modules/`, `cdk.out/` or `.build/`
directory. Among the rest, it fails a repo that tracks one beneath
another, and accepts the nested one where it sits directly in a listed
directory. A nested one in any other directory still fails.

Every other check of the gate still covers the packages at or below a
listed root. A package at or below a listed root that holds its own
`pnpm-workspace.yaml` resolves its catalog references and its lockfile
no higher than the nearest such root, as pnpm does, so a catalog or
lockfile above that root never satisfies the gate for it.

A listed path that is absolute, leaves the repo or holds a NUL character
is ignored.

### `dependabot-npm-directories`

The `directories` of the npm entry in `.github/dependabot.yml`, in place
of the standard `**/*`, which covers every directory. No other
ecosystem's entry changes. Dependabot updates no npm manifest outside
the listed directories, one added later included.

The key sets the entry's directories and never adds the entry. The npm
entry is rendered only where the repo's default branch holds a
`package.json` outside every `node_modules/`, `cdk.out/` and `.build/`
directory, whether or not that file is in a listed directory.

### `required-checks`

Status check names the repo's `protect-main` ruleset requires, added to
the standard ones. No key removes a standard check. Each converge of the
ruleset sets its required checks to the standard names and the listed
ones, and no others: a check removed by hand comes back, and one added
by hand or dropped from the file goes.

The converger applies each name as written, and never looks up whether
a check has reported under it. A required name that no check reports
blocks every pull request on the repo: none merges until an admin, or
another bypass actor of the ruleset, bypasses the ruleset for it.
Require a job whose name will not change, such as one aggregate job that
`needs:` the others, and rename a required job and its entry here
together.

Where an org-level ruleset governs the repo's default branch, the repo
has no `protect-main`, so `required-checks` has no effect there.

## When an edit takes effect

Nothing reads the settings file when a workflow runs. The rendered files
and the ruleset are its whole effect, so an edit does nothing until a
sweep reads it.

The sweep hashes the file on the default branch of each managed repo,
and compares the hash with the one the repo's last completed converge
stamped in the org custom property `gh-repo-config-repo-file-hash`. A
repo with no file compares as unset, which is how a completed converge
leaves the property on such a repo. Where the two differ, that repo is
due and no other repo is, which is how adding, editing or deleting the
file reaches the next sweep. The hash is of the file's bytes, not its
values, so a whitespace-only edit counts as an edit.

An edit starts no sweep: the repo waits for the next run. Where a file
the settings render differs from the default branch, a converge puts
those files in the repo's converger pull request, opening one if none is
open. The ruleset is converged only after they are on the default
branch: at the earliest in the run where the sweep itself merges that
pull request, and otherwise in a later one. Where no rendered file
differs, as after an edit to `required-checks` alone on a converged
repo, there is no pull request to wait for, and the same run can
converge the ruleset. A dry run reports what it would do and writes
none of it. An edit on any other branch is not read.

A pull request that needs a setting at once may make the same edit to
the rendered file alongside the settings change. The next converge then
finds nothing to change in that file. An edit that differs from what the
converger renders is overwritten by that converge's pull request.

The self-tests shipped beside the rendered scripts,
`test-codeql-language-present.sh` and `test-dependency-pinned-gate.sh`,
run the same cases whatever the settings are: each tests its script
without the lines the settings rendered.

## An invalid file fails its repo

Each of these fails the repo's converge:

- the file is not valid UTF-8 JSON;
- its top level is not an object;
- it holds a key other than the ones above;
- a value is not a non-empty array of non-empty strings;
- a string holds an unpaired surrogate, which no rendered file could
  hold as written;
- the read of the file fails for any reason but the file's absence,
  such as a directory at that path.

An unknown key fails rather than being ignored: a misspelled key would
otherwise leave the repo without the check or exclusion it asked for,
with nothing to say so.

The error names the repo, the file and, where one is at fault, the key,
and the repo's line in the sweep log carries it:

```text
  <repo>: failed, not converging — settings file failed: <org>/<repo>: .github/gh-repo-config.json "<key>": unknown key; the known keys are …
```

The sweep writes nothing to a repo it fails this way: no file, setting,
ruleset or stamp. It does not merge the repo's open converger pull
request either, since that pull request may hold files the settings no
longer render. The other repos are still swept, the run exits non-zero,
and each later sweep fails the repo again while the same fault stands.
