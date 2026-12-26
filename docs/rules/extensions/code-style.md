# Code Style: gh-repo-config extension

## For Authors

### Committed code imports only what `package.json` declares

No import the diff adds under `src/`, `test/`, or `assets/` names a
package the root `package.json` does not declare. pnpm links only
declared packages into the root `node_modules`, so an undeclared import
does not resolve. Tests inspect rendered YAML with hand-rolled string
helpers, since no YAML parser is declared.

### A test fixture never coincides with the runtime value it stands in for

Every fixture the diff adds for a real runtime value is chosen so no
future change can make the two equal — `9.9.9` for a version that only
moves up.

### A change that makes a fixture equal its runtime value fixes every such fixture

A diff that makes an existing fixture equal the runtime value it stands
in for changes, in the same PR, every test that uses the same constant
so none coincides with it. Replacing the literal with the symbolic
constant beats editing two literals.

### A canonical-source-driven loop has no hardcoded selector above it

When the diff replaces a hardcoded enumeration with a loop over a
canonical asset, no string literal naming a member of that asset
remains in the enclosing function, including in whatever selects the
things being looped over.

### Prose about a canonical-source-driven loop is rewritten at both levels

When the diff replaces a hardcoded enumeration with a loop over a
canonical asset, the prose describing the mechanism is rewritten for
both the loop and whatever selects the things it loops over.

### A replacement for a passes-by-coincidence assertion is seen to fail

A diff answering a finding that an assertion passes by coincidence
comes with the replacement having been run against the input it exists
to reject — the pre-change shape from `git show origin/main:<path>`,
fed from a scratch `.mjs` under `.claude/tmp/<task slug>/` or by editing
the gitignored `dist/` — and having failed there.

### A replacement for a passes-by-coincidence assertion asserts a value

A diff answering a finding that an assertion passes by coincidence
asserts the exact expected value rather than a count, so a leaked entry
names itself in the failure.

## For Authors and Checkers

### Code passes `pnpm lint`

Every Code file the diff touches passes `pnpm lint`, run from the
worktree root; `pnpm format` writes the formatting fixes it reports.
Run a linter only through `pnpm lint`, which spells each the way CI
runs it: actionlint's `-shellcheck=`, for one, turns off its own
shellcheck pass over `run:` blocks, so a bare `actionlint` picks up
`shellcheck` from `PATH` and fails on `SC2016` findings CI never
reports.

A linter absent from `PATH` is a stop-and-report, never an install, and
the report gives the PR's `gh pr checks <N>` state, since CI runs
`pnpm lint`.

### A TSDoc comment on an exported symbol states its contract and why

Every doc comment the diff adds to an exported symbol states the
contract and the reason behind it, never what the signature already
shows.

### A test title still describes its fixture

When the diff renames a vocabulary or inverts a meaning, every test
title in the changed test files is checked against the fixture in its
own body, by grepping for the retired token and the old sense. A
flipped fixture under an unflipped title passes every suite.

### A third-party action is pinned by commit SHA

Every `uses:` the diff adds under `.github/workflows/` or `assets/`
that names a third-party action pins a 40-hex commit SHA with a version
comment, never a tag or branch.
