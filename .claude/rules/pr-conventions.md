# PR conventions

## A PR that changes what ships adds a changeset

A PR that changes anything outside `.github/**` adds a changeset with
`pnpm changeset`: `patch` for a fix or a process change, `minor`
otherwise. Never write a `major` changeset; that level is a human's.

## Acceptance criteria yield to a correct design

When a review finding shows an issue's acceptance criterion or Design
section encodes the wrong design, implement the one correct mechanism
and update the issue body to match. Never keep the old mechanism beside
it so the criterion's wording stays true, and reconcile against every
criterion on the live issue, not only the ones the finding names.

## Sweep the repo for prose a structural change falsified

After a structural change — a job shape, a file move, a renamed
export — grep the retired term across the whole repo
(`--exclude-dir=node_modules --exclude-dir=dist`) rather than
re-reading the diff's own files, since the falsified prose mostly sits
in files the diff never touched. Historical narration stays, a
present-tense claim is a defect. Fixing an out-of-diff one-line
comment is in scope; a refactor is not.
