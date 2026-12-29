# Workflows and payloads

## A rendered copy under `.github/` is never hand-edited

A file under this repo's `.github/actions/`, `.github/scripts/`, or
`.github/workflows/` that renders from a file under `assets/` is sweep
output, converged whenever the sweep runs over this repo; the change
goes into `assets/`. A workflow with no `assets/` counterpart is
repo-own and hand-maintained here. A repo-own script goes under
`scripts/`, never `.github/scripts/`.

One exception: a PR that changes this repo's
`.github/gh-repo-config.json` may make in the rendered copy the edit
that settings change renders, because the next converge then finds
nothing to change.

## `template/` holds only what every adopter's sweeper repo carries

`release.yml` publishes `template/` as the whole tree of
`TheVoskamps/gh-repo-config-sweeper-template`, and each adopting org's
sweeper repo is a copy of that tree that later merges it again. So
`template/` gains no workflow, `dependabot.yml`, `CODEOWNERS`, community
file, or protection file, and never tracks `gh-repo-config.json`, which
is the adopter's own.

## The template repo takes no commit but the publish

A change to the template repo's content is made under `template/` here.
Nothing is pushed there by hand, and no skill that commits into the repo
it runs on, `/github-setup:gh-repo-setup-public` included, is run on it.

## This repo is never named as a sweeper repo

`assets/sweeper-sweep.yml` renders to `.github/workflows/sweep.yml` only
on the repo `GH_REPO_CONFIG_SWEEPER_REPO` names. This repo carries no
sweep workflow, and nothing sets that variable to this repo, so no
sweep writes one here.

## A repo-own required check is listed in the repo's settings file

A status check a repo-own workflow must pass is required through
`required-checks` in that repo's `.github/gh-repo-config.json`, never
through `assets/protect-main-ruleset.json`, which every managed repo
gets.

## No fanned-out workflow gains a job

GitHub bills a whole minute per job, rounded up, while a check name is
free, so per-leg work in a rendered workflow stays a step or a
`run`-block loop inside its existing jobs, and a stage's ordering comes
from steps, not from separate jobs. `test/files.test.js`'s
`EXPECTED_JOBS` table pins every rendered workflow's job ids, so adding
a job means editing that table, and the PR argues the billing cost
there.

## A repo receives the payloads plus what the converger makes configurable

What a managed repo receives is this repo's payloads plus the
configurability the converger defines at org and repo level. The payloads
decided by the repo itself are the sweeper workflow, which lands on one
repo per org, by the repo's identity; `dependabot.yml`, whose ecosystem
entries are the ones the repo's file list has files for; and each
seed-if-absent community file, such as `LICENSE`, by the repo's
visibility and its tree — it is written only on a public repo, and
skipped, never overwritten, wherever the repo already holds a copy at the
root, under `.github/`, or under `docs/`.

## A detection mode reports over stdout only

A payload script's detection mode (`--present`, `--matrix`) prints its
result to stdout for the calling step to capture, and writes nothing to
`$GITHUB_OUTPUT`; a step that needs the result later derives its own
output from that capture.

## Every App token mint uses `client-id:`

Every `actions/create-github-app-token` step passes `client-id:`, fed
from a secret holding the App's Client ID, never the deprecated
`app-id:`, whose `deprecationMessage` would warn on every run of every
managed repo. The Client ID and the numeric App ID are different
values, so the secret is a different secret, not a renamed one.

## The rebase and auto-merge workflows stay split by event

Of the work that rebases and merges PRs, `auto-rebase-prs.yml` owns
every trigger but `pull_request`, and `auto-enable-automerge.yml` owns
`pull_request` alone. Neither is merged into the other or retired: the
converger has no delete path, so a retired rendered workflow keeps
running, and billing, on every managed repo.

## The sweeper workflow's policy bullets follow `writer.ts`

`assets/sweeper-sweep.yml`'s header `sweeper-update-policy` bullets
follow `src/converge/writer.ts`: the `manual` bullet says the PR is
opened as a draft, and the `auto` and `off` bullets each say the hold
is released.
