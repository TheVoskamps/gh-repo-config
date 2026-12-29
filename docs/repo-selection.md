# Repo selection: the `gh-repo-config-mode` property

Whether the converger touches a repo at all is decided by exactly one
org custom property, `gh-repo-config-mode`. The property carries both
levels of the decision: a repo's own value, and — in the same property's
schema — the `default_value` every repo without a value of its own falls
back to.

No other property the sweep uses takes part in this decision:
`gh-repo-config-version` is the per-repo stamp of the release and the
org config file last applied in full,
`gh-repo-config-repo-file-hash` is the per-repo stamp of the repo's own
settings file as that converge applied it, and
`gh-repo-config-private-code-security` chooses Code Security on a
private repo that is already managed.

## Provisioning contract

`gh-repo-config-mode` must be defined on the org as:

- `value_type`: `single_select`
- `allowed_values`: `opt-in`, `opt-out`
- `required`: `true`
- `default_value`: `opt-in` or `opt-out`

`required: true` is not decoration. GitHub rejects a `default_value` on
an optional property:

```text
422 Validation failed: Default value must be empty
```

A required property shows its effective value on every repo's
custom-properties surface. That is a display of the inherited default,
not a value written onto the repo.

## Truth table

The value always describes **the repo's state**, at both levels. `opt-in`
means managed; `opt-out` means not managed.

| Repo value           | Schema `default_value` | Managed? |
| -------------------- | ---------------------- | -------- |
| `opt-in`             | (any)                  | yes      |
| `opt-out`            | (any)                  | no       |
| unset / unrecognized | `opt-in`               | yes      |
| unset / unrecognized | `opt-out`              | no       |

Fail-safe collapses feed that table:

- A repo value that is not exactly `opt-in` or `opt-out` — missing,
  empty, or a typo — normalizes to unset, and then follows the default.
- A missing or unrecognized `default_value` resolves as `opt-out`, so an
  unprovisioned org manages nothing.

Read-through is implemented in the sweep's own code, not assumed of the
API: the sweep reads the schema's `default_value` once per tick and each
repo's own value through the bulk values read, then applies the table.
A repo whose read returns the inherited default therefore resolves
exactly as an unset repo does, since both arms of the table agree there.

## What the sweep reports and exits on

Every sweep, a dry run included, logs a header line naming the default
it resolved and where that default came from, then one line per repo
with its decision and the reason:

```text
Sweep of <org>: version=<version>, default=opt-out (gh-repo-config-mode default_value="opt-out"), <n> repo(s)
  <repo>: skip-unmanaged — not managed (mode=unset, default=opt-out)
  <repo>: converge — managed, stamp (unset) behind <version>
  <repo>: converge — managed, stamp <stamp> does not carry the current config hash <hash>
  <repo>: converge — managed, settings file hash <hash> differs from the stamped <hash>
  <repo>: converge — managed, .github/dependabot.yml is not the one the sweep would render
  <repo>: skip-current — managed, stamp <stamp> is current (<version>+cfg.<hash>)
  <repo>: failed, not converging — settings file failed: <error>
  <repo>: failed, not converging — file list failed: <error>
```

A repo's decision is `skip-unmanaged`, `skip-current`, or `converge`,
and the text after the dash is its reason. `stamp` in a reason is the
repo's `gh-repo-config-version`. The sweep gives the first reason that
applies, in this order:

- `behind <version>` — the stamp names an older release than the one
  running. `stamp (unset)` is a repo with no stamp: one never converged,
  or one whose earlier converge did not complete.
- `does not carry the current config hash <hash>` — the stamp was
  written under other contents of the org config file, or carries no
  config hash.
- `settings file hash <hash> differs from the stamped <hash>` — the
  repo's own `.github/gh-repo-config.json` on its default branch is not
  the one its `gh-repo-config-repo-file-hash` stamp names: the file was
  added, edited or deleted since the repo's last completed converge. The
  first hash reads `(no file)` where the repo has none, and the second
  `(unset)` where the repo carries no such stamp.
- `.github/dependabot.yml is not the one the sweep would render` — the
  stamps are current, and the file on the repo's default branch is
  absent or differs from the render: the repo gained or dropped a
  package ecosystem, or the file was edited by hand.
- `is current (<stamp>)` — the parenthesis is the version stamp this
  sweep writes. The repo's settings-file stamp matches its file as well,
  and its `.github/dependabot.yml` is the one the sweep would render.

A managed repo gets no decision when a read its decision needs fails.
Its line reads `failed, not converging`, then which read failed:

- `settings file failed` — the repo's settings file cannot be read, or
  is invalid. `<error>` names the repo, the file and, where one is at
  fault, the key.
- `file list failed` — the repo's default branch or that branch's file
  list cannot be read, or GitHub returned the list truncated.

The sweep writes nothing to that repo, and the run exits non-zero.

A sweep on an org that does not define `gh-repo-config-repo-file-hash`
logs none of this. It fails before it reads any repo, dry run included,
with:

```text
Sweep failed: Org custom property gh-repo-config-repo-file-hash is not defined on <org>. Define it as a string property, then re-run.
```

What the header's parenthesis reports, and what the run exits with:

- **`default_value="<value>"`** — the schema carries a default. The
  value is printed as GitHub returned it, so a default that is neither
  `opt-in` nor `opt-out` shows here while `default=` reads `opt-out`.
  The run exits zero, absent other failures.
- **`defined with no default_value, fail-safe fallback`** or
  **`NOT DEFINED on the org, fail-safe fallback`** — the property is not
  provisioned as the contract above requires. The tick still runs in
  full under the `opt-out` fallback, then prints
  `Sweep control plane not provisioned: …`, naming the property and its
  state, and exits non-zero.

The loud failure exists because the fail-safe collapse is otherwise
indistinguishable from a correctly configured org with nobody opted in.
That ambiguity once masked a real outage: the selection properties did
not exist on the org at all, and every scheduled tick reported all repos
unmanaged.

## Flip the org default

An org provisioned with `default_value: opt-out` manages only the repos
flagged `opt-in`. Flipping the default to `opt-in` manages every repo
without a value of its own, so the repos that must stay unmanaged are
flagged first. No code change is involved.

```bash
ORG=<your-org>

# Each repo's current value: the audit input for the flagging below, and
# after the flip the first half of the confirming check.
gh api /orgs/$ORG/properties/values --paginate \
  --jq '.[] | [.repository_name, (.properties[] | select(.property_name == "gh-repo-config-mode") | .value // "(unset)")] | @tsv'

# Flag every repo that must stay unmanaged. Repeat per repo.
gh api -X PATCH /orgs/$ORG/properties/values \
  -f "repository_names[]=<repo>" \
  -f "properties[][property_name]=gh-repo-config-mode" \
  -f "properties[][value]=opt-out"

# Flip the default.
gh api -X PUT /orgs/$ORG/properties/schema/gh-repo-config-mode \
  -f value_type=single_select \
  -F required=true \
  -f default_value=opt-in \
  -f "allowed_values[]=opt-in" \
  -f "allowed_values[]=opt-out"

# Dry run: the second half of the confirming check. The sweep runs on
# the org's sweeper repo.
gh workflow run sweep.yml --repo "$ORG/gh-repo-config-sweeper" -f dry-run=true
```

Confirm the flagged repos stayed out by re-running the listing and
reading the dry run's log:

- In the listing, every flagged repo still reads `opt-out`.
- The dry run's header reads
  `default=opt-in (gh-repo-config-mode default_value="opt-in")`. A header
  still naming `opt-out`, or reporting the property undefined or without
  a default, is a failed flip.
- In the dry run, every flagged repo logs
  `skip-unmanaged — not managed (mode=opt-out)`, and the repos that had
  no value of their own no longer log `skip-unmanaged`.

A flagged repo that reads anything but `opt-out`, or that the dry run
logs as `converge` or `skip-current`, is managed: flag it again and
repeat the check.

Then review what the real run would do to each converging repo. After
its `converge` line, the repo logs one of these:

- `<n> file(s) would change (dry-run, no branch: it would be created and
  a PR opened)` — the repo has no converger branch, and the real run
  creates it and opens a converger PR carrying those files.
- `<n> file(s) would change (dry-run, branch with no open PR: it would
  be reset and a PR opened)` — the converger branch exists with no PR
  open on it, as a closed converger PR leaves it, and the real run
  resets it onto a new commit and opens a new PR. Where the real run
  would name commits the reset discards, the line ends
  `; other authors' commits would be discarded from the branch: <sha>, …`.
  The real run's `PR #<N> opened (<url>)` line names the same commits,
  after `; other authors' commits discarded from the branch:`.
- `<n> file(s) would change (dry-run, branch with open PR #<N>: it would
  be updated) (<url>)` — a converger PR is open, and the real run moves
  its branch to a new commit: the branch holds other files, or the
  default branch moved since it was written.
- `PR #<N> unchanged (<url>)` — the open converger PR already holds the
  files on the default branch's current head, and the real run leaves
  its branch alone.
- `no diff, no PR` — the default branch already holds everything the
  converger would write.
- `no diff, obsolete PR #<N> would be closed (<url>)` — the default
  branch already holds everything the converger would write, and the
  real run closes the converger PR an earlier run left open.

The dry run also logs each open PR the converger App authored on a
managed repo, except one the repo's line above says would be closed and
any on a repo whose line reads `failed, not converging`, as
`<repo>#<N>: <outcome> — <reason>`, settled as the real run would leave
it: in the draft state that run would set and, where it would move the
branch, on the commit it would move it to. A PR the real run would open
has no number yet, and is logged as
`<repo>: [dry-run] the PR it would open: <outcome> — <reason>`.

- `merged` — the real run would merge it. A PR it would first update,
  or open, reads `merged` only where the default branch requires no
  checks.
- `pending` — a required check has yet to pass. On a PR the real run
  would update that is every required check, since none has run on the
  new commit.
- `blocked` — a required check is red.
- `awaiting-human` — the PR is a draft, or changes the sweeper repo's
  own sweep workflow under `sweeper-update-policy: manual`. A draft the
  real run would mark ready is read on its checks instead.
- `awaiting-retry` — the real run would leave the PR open for a later
  sweep. Either it would not read the PR's checks:
  - the repo's converge failed, so the PR may be one it would have
    closed or replaced;
  - the repo is stamped current, so no converge ran, and the PR is on
    the converger's branch, `gh-repo-config/converge`. It stays open
    until the repo is next converged;
  - the PR is listed at another head than the one the converge read.

  Or every required check is green and GitHub would refuse the merge:
  - the PR conflicts with its base branch;
  - the PR changes a file that an earlier merge of the same sweep, into
    the same base branch, changes too. The dry run compares whole
    files, so it reads this where the real run would still merge two
    PRs whose changes to one file do not touch.
- `merge-unknown` — every required check is green, and the dry run
  cannot tell whether the real run's merge would go through: GitHub is
  still computing whether the PR merges cleanly, or an earlier PR that
  changes the same file is itself `merge-unknown`. Only a dry run
  reports it, and it fails nothing.

Of the rulesets the sweep converges on a repo, only `protect-main` waits
for the repo's converger PR.

`protect-automerge-branches` does not wait. The real run converges it in
the same pass as the repo's files, whether or not the converger PR has
merged, so on every converging repo the dry run previews it, whatever
the lines above say of that PR, on the line
`<repo>: protect-automerge-branches ruleset: <outcome>`. The outcome is
`created`, `updated (changed: <fields>)` or `unchanged`. Where the step
fails, the line reads
`<repo>: protect-automerge-branches ruleset convergence failed, not stamping — <error>`,
and the repo is failed.

`protect-main` waits for the repo's converger PR to merge. The real run
converges it and stamps the repo only once the default branch holds the
files that run converged, so on a converging repo the dry run settles
both on the lines above. The first of these that holds decides:

- The dry run fails the repo, on a converge step, the
  `protect-automerge-branches` step among them, the merge pass or the
  `protect-main` ruleset read: it previews neither.
- The converger PR carrying the repo's files, open or yet to open, reads
  anything but `merged` or `merge-unknown`, or another PR the converger
  App authored on the repo reads `merged`, which can change the files
  the converge compared: the
  real run would defer both to the next sweep, and the dry run previews
  neither. It logs
  `<repo>: protect-main ruleset deferred — <why> (retry next tick, not stamping)`.
- The repo's converger PR, or another PR the App authored on the repo,
  reads `merge-unknown`: the dry run previews neither, and logs
  `<repo>: [dry-run] whether the protect-main ruleset is converged and the repo stamped is not known yet — it turns on whether a converger PR merges`.
- Otherwise the default branch would hold the files: the repo's
  converger PR reads `merged`, or the repo reads `no diff` and has no
  merge to wait for. The dry run previews `protect-main` on the repo's
  `protect-main ruleset: …` line, and counts the repo in
  `[dry-run] would stamp <n> repo(s) with <stamp>`.

A private repo that logs
`not stamping — private repo with no gh-repo-config-private-code-security value and no schema default`
has its `protect-main` ruleset previewed and is left out of that count.

Let the next scheduled tick run, or dispatch the workflow without
`dry-run`.

## Tag a version change: `gh-repo-config-tag-on-version-merge`

A second org custom property, `gh-repo-config-tag-on-version-merge`,
decides whether a repo's version changes are tagged. It takes no part
in selection, and the sweep neither reads nor writes it: the rendered
`tag-on-version-merge` workflow reads it, on the repo it runs in.

It is defined as a `true_false` property with `required: true` and a
`default_value` of `false`. Defining it is optional: on an org without
it, no repo is tagged.

On a repo whose value is `true`, a push to the default branch that
changes `version` in the root `package.json` gets the tag `v<version>`
on the pushed commit. A `package.json` that first appears with a
`version` counts as a change. The workflow creates the tag and nothing
else: building a release stays the repo's own workflow, started by the
tag. Where the tag already exists the run fails and the tag stays where
it is, so a version is tagged once.

Any other value, unset included, tags nothing, and the repo is tagged
by hand. The flag is all or nothing: a repo that wants a tag on only
some version changes leaves it `false`.

Two decisions shape the mechanism:

- **The property is read at run time.** The workflow ships on every
  managed repo, whatever its value. The converger never deletes a file,
  so a workflow rendered only where the property is `true` would keep
  tagging after the property is cleared.
- **The tag is created as the PR-automation App.** A tag pushed with a
  workflow's default token starts no other workflow, so the repo's
  release workflow would never run.

Define the property, then opt a repo in:

```bash
ORG=<your-org>

gh api -X PUT /orgs/$ORG/properties/schema/gh-repo-config-tag-on-version-merge \
  -f value_type=true_false \
  -F required=true \
  -f default_value=false

# Repeat per repo.
gh api -X PATCH /orgs/$ORG/properties/values \
  -f "repository_names[]=<repo>" \
  -f "properties[][property_name]=gh-repo-config-tag-on-version-merge" \
  -f "properties[][value]=true"
```
