# gh-repo-config

Org-wide repo-configuration converger: TypeScript, Node >=22, ESM. A
scheduled sweep renders the payloads under `assets/` onto every managed
repo in an org through one converger PR per repo, converges each repo's
settings and its `protect-main` and `protect-automerge-branches` rulesets
through the API, and stamps the repo with this package's `version`, a
hash of the org's `gh-repo-config.json`, and a hash of the repo's own
optional settings file, `.github/gh-repo-config.json`. A repo is due when
any of them has changed since its stamps, or when its
`.github/dependabot.yml` is not the one the sweep would render.

## Commands

```bash
pnpm install --frozen-lockfile  # install from the lockfile
pnpm run build                  # TypeScript -> dist/
pnpm run build && pnpm test     # tests import dist/, so build first
pnpm lint                       # every linter, as CI runs them
pnpm format                     # rewrite the tree's formatting
```

`pnpm lint`'s Markdown set includes `.claude/agent-memory/**/*.md`, so
an agent-memory entry file needs a `# H1` as its first line after the
front matter.

The Bash tool runs zsh, which aborts the whole call before any part of
it runs on an unquoted glob or leading `=` in a word: `--include=*.md`
fails with `no matches found` and `echo =====` with `==== not found`.
Quote both (`--include='*.md'`, `echo '====='`), and read either
message as a failed call, never as a grep that found nothing.

A sweep, dry run included, throws before reading any repo when the
PR-automation App is not installed on the org or lacks a permission its
fanned-out workflows need, when the org config's
`converger-identity.app-name` is not the App the sweep runs as, or when an
App name in that config resolves to no App ID. Those checks are in
`src/converge/app-permissions.ts`.

## Index

- `docs/rules/workflows-and-payloads.md` — read before editing a file
  under `assets/`, `.github/workflows/` or `template/`, or acting on the
  sweeper template repo. Kernel: the file under `assets/` is the
  payload, and this repo's own rendered copy of it under `.github/` is
  sweep output that is never hand-edited, save for the edit a change to
  this repo's `.github/gh-repo-config.json` renders, made in the same PR.
- `docs/rules/converger-source.md` — read before editing a file under
  `src/`, `bin/`, or `test/`. Kernel: a sweeper-repo converger PR is
  held for a human by two locks, its draft state and the merge pass's
  `humanApprovalPaths`, and both stay.
