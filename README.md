# gh-repo-config

GitHub Organization-wide Repo configuration for fan-out of rulesets, actions, and workflows to protect and automate

## Development

```bash
pnpm install --frozen-lockfile
pnpm run build
pnpm test
pnpm lint
```

A release needs no step beyond merging. A pull request that carries a
changeset, written with `pnpm changeset`, leads to an attested GitHub
Release once it merges: the changesets pending on `main` are turned
into one Version PR, which merges without a person once its checks
pass, and the merge that changes `version` is tagged and released.
Nobody pushes a tag by hand.

A changeset names a bump level and cannot set a version. To get a
specific version, edit `version` in `package.json` in a pull request.
Its merge is released as that version, and the next Version PR bumps
from that value.

The tag is automatic while this repo's
`gh-repo-config-tag-on-version-merge` custom property is `true`.
Setting it to `false` returns the repo to hand tagging: a version is
then released only when a maintainer pushes the tag `v<version>` onto
the merge commit on `main` that carries that version.

## Architecture decisions

Each decision below holds today, with the reason it was taken.

### The standard is converged, never scaffolded

Every sweep reads each managed repo's settings, rulesets and files,
compares them with the state it would write, and writes only what
differs, so a repo that has drifted is brought back and an
already-converged repo gets no write at all. A
GitHub template repository would copy files once at creation and never
again, so it plays no part.

### One public source, consumed as an attested release

The converger lives in this one public repo, and an org consumes it as
a release tarball, never as a fork: a fork pulls the wrong way and
drifts silently, while a public release asset needs no access beyond a
workflow's default token to download. A release carries a build-provenance attestation, and every consumer runs
`gh attestation verify` against this repo on the tarball before
unpacking or running anything from it.

### A release ships only what `main` merged

Every org's sweep downloads the latest release, and a tag can be pushed
onto any commit, independently of any pull request, so the tag is the
one point where unreviewed code could reach every managed repo. The release
workflow therefore accepts only a tag at a merge commit on `main`'s
first-parent history — a commit `main` reached by merging a pull request
through its review and merge gates — and fails on any other tag, a
feature-branch commit included, before it installs or builds anything.
No ruleset in this repo targets tags, so this check is what stands in
for one.

### Each org sweeps itself from its own private repo

The sweep runs in the org's own private sweeper repo, as a GitHub App
the org registers and installs itself, with secrets the org holds.
Every credential and all authority over the org stay in the org; what
this repo ships is code, verified at the point of use. A run starts on
a schedule, on a manual dispatch, and on a push to the sweeper repo's
default branch that changes the org's `gh-repo-config.json`, so a
merged config change is acted on without waiting for the schedule. The
sweep is the one path to a repo: a newly created repo is an unstamped
repo the next run picks up, so no on-create path exists beside it.

### Every change reaches a repo as a pull request

The converger never pushes to a default branch. It commits onto one
fixed work branch per repo and opens or updates one pull request, which
is the same path on a repo's first convergence and on every later one,
since a protected default branch admits nothing else.

The sweep treats a repo's files as converged on one condition: the
default branch already holds everything the converger would write, after
the reconcile of `uses:` pins. A converge that finds them converged
writes no commit and opens no pull request, and closes the pull request
an earlier run left open: it was rendered from an earlier config,
release, state of the repo's own settings file or file list of the repo,
and merging it would undo the state that run found converged.

A converge that finds its pull request open, and still has files to
change, replaces a description that is not the one it renders, a hand
edit included. The description it renders lists the files the pull
request changes, and explains the draft hold exactly while the pull
request changes the sweeper repo's own sweep workflow under
`sweeper-update-policy: manual`, the hold the sweep itself places. For a
pull request a maintainer converted to a draft by hand it explains
nothing.

The description is not what a converge delivers, so an update of it that
fails does not fail the repo. The sweep names the error after the pull
request, on the repo's log line and in its closing summary, the pull
request still merges on its checks with the description it had, and the
next converge that finds it open tries the update again.

A pull request can merge or be closed while the sweep is comparing a
repo's files with it, which leaves that comparison out of date, so the
converge starts over on the default branch as it then stands. After a
few attempts that each end that way the sweep fails the repo, naming the
pull request, and leaves it unstamped for the next run, so no sweep
stays on one repo without end.

### Closing a converger pull request rejects its content

Closing a converger pull request rejects what it carried, and leaves its
work branch on the repo with no pull request open on it. It does not
take the repo out of the sweep: the next sweep run that still finds
files to change resets that branch onto a fresh converger commit alone,
made on the default branch's current head, and opens a new pull request
from it. Nothing the closed pull request's branch held carries over.

The reset discards every commit the branch held, a commit someone else
pushed onto the pull request before it was closed included. The repo's
line in the sweep log therefore names, by SHA, each discarded commit
whose GitHub author is not the converger App, and none the App authored.
A dry run names the commits a real run would name. Where the new pull
request cannot be opened, the reset has already discarded them, so the
line reporting that failure names them instead.

A work branch that shares no history with the default branch, as one
left from before the default branch's history was rewritten does, is
named more narrowly. Every commit under such a branch is one the default
branch lacks, most of them the history the App's commit was made on
rather than anything pushed onto the pull request. The line therefore
names only the commits the branch head reaches without passing through a
commit the App authored: the ones added on top of the App's. The history
beneath the App's commit goes unnamed, unless the head also reaches it
through a merge that goes around that commit.

The converger decides between creating and resetting the work branch
from whether the branch exists, never from whether a pull request is
open, since a closed pull request leaves the one without the other.

### A pin the repo holds newer is kept

A managed repo's own Dependabot moves its `uses:` pins forward as
releases appear, and the payloads under `assets/` follow later, so a
payload can pin an action at an older release than the repo already
holds. Writing the payload's pin would be a downgrade that merges
unattended, so the sweep reconciles each file it would write against the
repo's copy on the default branch before comparing the two.

The sweep keeps a pin the repo holds newer than the payload's when the
pin's SHA is the commit its version's tag resolves to in the action's
repository, an annotated tag peeled to its commit, and writes the
payload's pin otherwise. The version comment beside a pin is only the
repo's say-so, and the tag is what ties the SHA to that version: without
the check, a comment claiming a newer version would hold the repo on
whatever SHA stood beside it.

A pin is a line of the form
`uses: <action>[/<subpath>]@<sha> # vX.Y.Z`, with a full three-part
version, and pins are matched by action and subpath together, so
`github/codeql-action/init` and `github/codeql-action/analyze` are
reconciled separately. Where the repo's copy pins one action and subpath
at several versions, the highest is the one compared, against each of
the payload's lines for that action and subpath in turn: a line it is
newer than takes it when its SHA passes the tag check, and every other
line is written with the payload's pin.

A tag lookup that fails for any reason other than the tag not existing
fails the repo's file convergence for that run, so a transient error
never writes a downgrade.

### Converger pull requests merge unattended

The review that matters happens once, upstream, on the change to this
repo; re-reviewing its mechanical fan-out once per repo per release
would add toil, not scrutiny. The required checks on each converger
pull request are what still bind: a red check leaves the pull request
open, which is the escalation to a human.

On a repo the sweep skips, it does not merge a pull request on the work
branch, whatever its checks say. No converge runs there, so the sweep
leaves that pull request open until the repo is next converged, when the
converge closes it or brings it to that run's files. The stamps say the
default branch already holds the current files, so such a pull request,
an obsolete one someone reopened for instance, could only replace them,
and the stamps would keep every later sweep from noticing any replaced
file but `.github/dependabot.yml`.

That hold is the sweep's alone. The `auto-enable-automerge` workflow
each managed repo carries enables GitHub's native auto-merge on a pull
request when it is reopened, unless it is a draft or carries the
`do-not-merge` label, and native auto-merge merges it once the rules on
the default branch are met. Under `protect-main` those include an
approving review and a code-owner review, so green checks alone do not
merge it: approving a reopened obsolete pull request is what lets it
replace the current files.

### The sweep creates the `do-not-merge` label and never rewrites it

The `auto-enable-automerge` and `auto-rebase-prs` workflows each managed
repo carries leave alone a pull request that carries the `do-not-merge`
label. They only test for the label and never create it, and no file
the sweep delivers creates it either, so without this step a repo has
the label only where a person made it by hand. The sweep therefore reads
the label on each repo it converges and creates it where the read
answers 404, with color `B60205` and the description "Opts a pull
request out of auto-merge and auto-rebase", so the label the workflows
test for is there to apply on every managed repo.

A label the repo already has gets no write, whatever its color and
description: those are a maintainer's to choose, and the workflows match
the label by name alone. The name the sweep creates and the name
rendered into the workflows come from one definition, so the two cannot
differ.

The repo's line in the sweep log says whether the label was created or
already existed, and the closing summary names each repo whose label was
created. A dry run makes the read alone and reports in both places the
label it would create.

### What was applied to a repo is stamped in org custom properties

Each converged repo carries two stamps, each an org custom property.

`gh-repo-config-version` holds the converger version that was applied
and a hash of the org's `gh-repo-config.json` as that run read it:
`<version>+cfg.<hash>`, the hash being the first 8 hex digits of the
SHA-256 of the file's bytes.

`gh-repo-config-repo-file-hash` holds the hash of the repo's own
settings file, `.github/gh-repo-config.json`, as the converge read it on
the default branch: the first 8 lowercase hex digits of the SHA-256 of
the file's bytes. It is unset on a repo with no such file.

The sweep skips a repo when all of these hold:

- its version stamp is at or past the running version;
- that stamp carries the current hash of the org's
  `gh-repo-config.json`;
- its settings-file stamp is the hash of the file as it now is, or is
  unset where the repo has no file;
- the `.github/dependabot.yml` on its default branch is, byte for byte,
  the one the sweep would render.

A new release and a config edit therefore each make every managed repo
due, and an org's config change needs no converger release to take
effect. Adding, editing or deleting one repo's settings file makes that
repo alone due, and so does a `.github/dependabot.yml` that is absent or
is not the rendered one, which no stamp records. The version stamp is
one value across every repo a sweep converges, and the settings-file
stamp is each repo's own.

The config hash sits in semver build metadata, which the version
comparison ignores, so a release that knows nothing of the hash still
reads the stamp's version. A differing hash, of either file, converges a
repo stamped by a newer release too: the config edit that moves
`version-pin` back to an older release has to reach every managed repo
when that release runs.

The sweep clears a due repo's version stamp before the converge's first
write and writes both stamps, in one request, only once that converge
has finished, so a repo carries a version stamp only for a converge that
completed. An unset version stamp therefore means a repo never converged
or one whose converge is unfinished, such as one whose pull request is
still open. Left in place, the old stamp would match again once a config
edit is reverted, and the sweep would skip a repo holding some of the
reverted config's files. A repo whose stamp cannot be cleared is failed
and not converged in that run, and a dry run clears no stamp. The
settings-file stamp is not cleared, since a repo with no version stamp
is due whatever that stamp says.

The settings-file stamp is the hash of the bytes the converge rendered
from, never of a second read. A hash read later could name an edit that
was never rendered, and the repo would then not come due for it, so an
edit that lands while a sweep runs is picked up by the next one.

A sweep, dry run included, fails before it reads any repo when
`gh-repo-config-repo-file-hash` is not defined on the org, naming the
property and the org. Both stamps go in one request, so without the
property the sweep would converge every due repo and stamp none of them.

A custom property is queryable across the org in one paginated call and
survives churn in the repo's own tree, which a stamp kept in a file in
the repo is not and does not.

### `dependabot.yml` has an entry only for an ecosystem the repo has files for

Dependabot fails its run for a configured ecosystem the repo has no
files for. On 2026-12-28 this repo's `dependabot.yml` listed every
ecosystem the converger knows, and Dependabot started one run per entry.
The `github-actions` and npm runs succeeded and every other run failed,
the cargo one with:

```text
ERROR <job_1830554330> Error during file fetching; aborting: /**/* not found
```

Such failures recur on every scheduled run, and a real one, such as a
registry Dependabot cannot log in to, looks the same among them. The
sweep therefore renders the `github-actions` entry on every repo, and
the entry of each other ecosystem only where the repo's default branch
holds a file of it:

| Ecosystem | Files |
| --- | --- |
| `bundler` | `Gemfile`, `gems.rb`, `*.gemspec` |
| `cargo` | `Cargo.toml` |
| `composer` | `composer.json` |
| `docker` | `*Dockerfile`, `*Dockerfile.*`, `*.dockerfile`, `Containerfile` |
| `gomod` | `go.mod`, `go.work` |
| `gradle` | `build.gradle`, `build.gradle.kts` |
| `maven` | `pom.xml` |
| `npm` | `package.json` |
| `pip` | `pyproject.toml`, `Pipfile`, `setup.py`, `setup.cfg`, and any path that contains `requirements` and ends in `.txt` or `.in` |
| `terraform` | `*.tf`, `*.hcl` |

A name without a `*` is a file's whole name, in any directory. A file
under a `node_modules/`, `cdk.out/` or `.build/` directory at any depth
never counts, since such a tree is generated or vendored and says
nothing of the repo's own ecosystems.

Nothing about a repo's ecosystems is configured or stored. A repo gains
or drops one in a commit of its own, with no converger release and no
config edit, so no stamp can say whether its `dependabot.yml` still
fits. On every run, for every managed repo whatever its stamps, the
sweep reads the default branch's name and that branch's recursive file
list, renders the file from the list, and compares the render's git blob
hash with the one the list carries for the file in place. That is two
requests per repo and no file content. A repo whose file is absent or
differs is due, so the next sweep adds the entry of an ecosystem the
repo gained, removes that of one it dropped, and puts back a hand edit.

A repo whose default branch or file list cannot be read, or whose file
list GitHub returns truncated, is failed. The sweep writes nothing to
it: no file, setting, ruleset or stamp. It does not merge the repo's
open converger pull request either. The other repos are still swept,
the run exits non-zero, and the next sweep tries the repo again. A
partial list could lack the only file of an ecosystem the repo has, and
a render from it would drop that ecosystem's entry.

### A failed concern does not stop the others

Within a repo, the file convergence, the security settings, the CodeQL
default-setup write, the `do-not-merge` label step and the
`protect-automerge-branches` ruleset step each run in their own error
scope: a failure in one is recorded against the repo and the others
still run. The `protect-main` ruleset step, which follows them,
does not run for that repo, and the repo is left unstamped so the next
tick retries it. A setting a repo's
plan does not entitle it to is reported and skipped rather than failed.
The exception is a private repo whose
`gh-repo-config-private-code-security` resolves to `enable`: there a
422 on enabling Code Security, or a 403 on the default-setup read once
Code Security is on, fails the repo rather than being skipped. The
operator asked for a state the sweep could not reach, and a stamp would
hide that until the repo is next due. When the same pass
turned Code
Security on, the sweep re-reads that 403 a few times, seconds apart,
before failing the repo, so a single 403 on the read that follows its
own enable does not cost the repo a tick.
The sweep as a whole fails when any repo did.

The deletion of stale CodeQL configurations is no such concern. It is
cleanup, so an error in it is a warning that neither fails the repo nor
leaves it unstamped.

### Private vulnerability reporting is on for every public repo

The sweep enables private vulnerability reporting on each public
managed repo, so a reporter always has a private channel and a
vulnerability is never first disclosed in a public issue. The sweep
reads and writes the setting on public repos only: a private or
internal repo gets neither call, and its skip is not counted as drift.
The sweep only ever enables it, and undoes nothing on a repo that goes
private.

### Code Security on a private repo is the operator's choice

Where the default-setup read on a private repo answers 403, the sweep
takes code scanning as unavailable there: it leaves default setup as it
found it and deletes none of its stale configurations. Code Security on
a private repo is billed per active committer, so the sweep never turns
it on unasked. The org custom property
`gh-repo-config-private-code-security` decides: a repo's own value,
else the property's schema `default_value`.

- `enable` — the sweep turns Code Security on, before the default-setup
  step of the same pass, so that step reads the repo's real state.
- `leave-as-is` — the sweep writes nothing, reports default setup
  skipped where its read answers 403, and stamps the repo.

Private and internal repos are both private here, and a public repo
ignores the property.

Where the property is not defined on the org, or is defined with no
`default_value`, every private repo with no value of its own gets
`leave-as-is`, so nothing is billed on a guess. Those repos are left
unstamped and the sweep exits non-zero naming the property and the org,
so the tick after the property is provisioned converges them, where a
stamped repo would wait until it is next due.

### `protect-main` is a repo-level ruleset

The sweep converges a `protect-main` ruleset on each managed repo to
the canonical shape, and when an active org-level branch ruleset
already governs the repo's default branch it deletes the repo-level
copy and defers to it. The converger App and the org's PR-automation
App are `pull_request` bypass actors on the ruleset; a bypass actor an
operator added is preserved, every other field converges to the
canonical shape.

The status checks the ruleset requires are the standard ones, the same
on every managed repo, plus the names under `required-checks` in the
repo's own `.github/gh-repo-config.json`. A repo's names are added to
the standard ones and remove none of them, so no repo can opt out of a
standard check. This is how a check from a workflow only one repo has
becomes required there, without a second, hand-made ruleset beside
`protect-main`.

### Only the Apps that own an automerge branch can write to it

The automated merges waive the required review, and they recognise
their own pull requests by the author recorded on each commit, a field
anyone can set. Left unguarded, a branch whose pull request merges
unattended would let any account with write access push a commit under
a forged author and have it merged unreviewed.

The sweep therefore converges a second ruleset,
`protect-automerge-branches`, on each managed repo. It covers the
branches matching `dependabot/**/*`, `gh-repo-config/*`, which holds the
converger's own work branch, and `changeset-release/*`. Its rules block
creating a matching branch and pushing to one. Its bypass actors are the
converger App, Dependabot and the org's PR-automation App, each
bypassing always, and no role and no person: those Apps alone create
and push to these branches. It has no deletion rule, so the ruleset
stops nobody from deleting one.

The org's `gh-repo-config.json` names the Apps, under
`converger-identity`, `dependabot-identity` and
`pr-automation-identity`, and the sweep resolves each name to the App ID
a bypass actor takes. The converger's and the PR-automation App's come
from the org's installations, and Dependabot's from
`GET /apps/{app-name}`, which needs no installation on the org. A
ruleset written with an App missing from its bypass list would lock that
App out of its own branches, so a sweep, dry run included, fails before
it reads any repo when `converger-identity.app-name` is not the App the
sweep runs as, or when one of the names resolves to no App ID.

The ruleset differs from `protect-main` in these ways:

- **It does not wait for the converger pull request to merge.**
  `protect-main` requires status checks, so the sweep converges it only
  once the default branch holds the files that run converged. This
  ruleset requires no check, so the sweep converges it on every repo it
  converges, beside the security settings and the label, whether or not
  the repo's converger pull request has merged.
- **Its bypass list is exact.** A bypass actor an operator added is
  removed by the next converge, since each one is a way onto a branch
  that merges unreviewed.
- **No org-level ruleset stands in for it.** The sweep converges it on a
  repo whose default branch an org-level ruleset governs too.

### A repo that uses changesets has its Version PR opened and merged

Two pull requests that each bump a repo's version by hand pick the same
next version and merge without a conflict on the line, so one bump is
lost. With changesets each pull request instead adds a file of its own
under `.changeset/`, and one later pull request, the Version PR, turns
the pending files into the version and the changelog.

A repo uses changesets when its default branch holds
`.changeset/config.json`. Every managed repo receives the workflows
that do the work below, and each tests for that file when it runs, so a
repo without it does no changeset work. A repo that uses changesets
must install with pnpm, pin pnpm in its root `package.json`, and have
`@changesets/cli` 3 among its dependencies.

What a merge does to the version depends on whose it is:

| A merged change | Version bump |
| --- | --- |
| Only under `.github/**`, whoever made it | None. It ships with the next bump of other content |
| Dependabot's, touching anything else | Patch, where changesets versions the top-level package |
| A person's | The author's call: they write a changeset or they do not |

No automation adds a changeset to a person's pull request, and none
rejects one for lacking it.

#### `version-pr.yml` opens the Version PR

The workflow runs on a push to the default branch that changes
something under `.changeset/`, and on a manual dispatch. A run that
finds no `.changeset/config.json`, or no changeset pending, ends
successfully after that check, before any toolchain is set up. The run
a Version PR's own merge starts is one of those, since that merge
removes the changeset files.

Otherwise the job installs the repo's dependencies from the lockfile,
without package scripts, and runs `changesets/action`. The action runs
`changeset version`, commits the result to
`changeset-release/<default branch>`, and opens the pull request from
that branch or updates the one already open. It publishes nothing and
creates no tag and no release.

These choices shape the job:

- **It acts as the PR-automation App.** A push or a pull request made
  with the workflow's default `GITHUB_TOKEN` starts no other workflow,
  so the Version PR's required checks would never run.
- **The action pushes through the GitHub API.** It is not given
  `push-with-git-cli`, under which git would push the commit, unsigned
  and not as the App, and the merge below would refuse it.
- **One run at a time, and a running one is never cancelled.** Each run
  versions every changeset pending at its own commit, so a pending run
  that a newer push replaces loses nothing.
- **The checkout holds the full history,** because `changeset version`
  looks up the commit that added each changeset.
- **`changeset version` starts without a GitHub token.** It runs code
  from the repo's dependencies and versioning needs no token, so the
  job gives it none. A changelog plugin that needs a GitHub token
  therefore does not work with this workflow.

#### The REST-merge pass merges the Version PR

`protect-main` requires a review, so a Version PR left to native
auto-merge would wait for a person every time. The REST-merge pass of
`auto-rebase-prs.yml` therefore merges the Version PR as it merges
Dependabot's: once every required check is green and the head is
current with the base, with the merge pinned to the head it judged.
That merge waives the review, so the pass admits a pull request as the
Version PR only when all of these hold:

- it is not a draft and does not carry the `do-not-merge` label;
- its author is the PR-automation App;
- its head branch is `changeset-release/<default branch>`, in the same
  repo;
- every commit on it that the base lacks is the App's or the job's.

A commit is the App's when its author is the App's bot user and its
committer is GitHub, that bot user, or the git identity the rebase job
commits as, which is the committer a rebase by that job leaves. A
commit is the job's when its author and its committer are both that git
identity. A pull request with more commits than the pass's query
returns is refused, since not all of them were seen.

A red or conflicting Version PR stays open for a person. Between
changeset pushes, the rebase pass keeps the Version PR current as it
does any pull request that is not Dependabot's.

#### A Dependabot pull request is given its changeset

Dependabot writes no changeset, so a dependency bump would merge
without ever causing a version. The REST-merge pass adds one to the
pull request itself, so the bump travels with the change it describes
and the two merge as one unit.

- **Which pull requests.** One the pass's Dependabot candidate filter
  admits, so not a draft, not one labelled `do-not-merge` and not one
  with a person's commit on it, that changes a file outside
  `.github/**` and adds no `.changeset/*.md` of its own.
- **When.** Once every required check is green on its head. A red or
  pending pull request gets no changeset, so closing and lockfile
  repair judge the same heads as they do in a repo without changesets.
- **The commit.** One commit on top of Dependabot's, none of which it
  amends or squashes, adding only `.changeset/dependabot-pr-<N>.md`: a
  patch changeset for the package the top-level `package.json` names,
  with the pull request's title as its summary. Its author and
  committer are the rebase job's git identity and its message contains
  `[dependabot skip]`, so Dependabot keeps managing the pull request
  and the passes still count it as Dependabot's.
- **The push.** With a lease on the head the pass judged, in one push
  with the rebase where the pull request is behind the base. The pass
  does not merge the pull request in that run: the checks run on the
  new head, and a later run merges it.
- **After a drop.** When Dependabot rebases the pull request and drops
  the commit, the pass adds it again once the new head is green.

The pass adds a changeset only where changesets versions the top-level
package: `package.json` has a `name` and a `version`, the package is in
the workspace, no `ignore` pattern of `.changeset/config.json` matches
it, and, for a private package, `privatePackages` turns versioning on.
A changeset that names a package outside the workspace makes every
later `changeset version` fail, so one added on a guess would break the
Version PR workflow once merged. Where changesets does not version the
top-level package, the pass adds no changeset, writes one line to the
log, and merges the pull request without one.

The pass reads `pnpm-workspace.yaml` with dasel. Where a pull request
that may need a changeset holds that file and no dasel is on `PATH`,
the pass neither pushes to it nor merges it, and writes one line to the
log.

A Dependabot pull request whose rebase leaves no commit but the
changeset commit has its changes on the base already. The pass deletes
its branch, comments on it and closes it, as it does one whose rebase
leaves no commit at all.

### CodeQL advanced setup, and default setup off

Every managed repo gets the advanced-setup CodeQL workflow, which
detects at run time which languages the repo holds outside the patterns
under `codeql-paths-ignore` in its own `.github/gh-repo-config.json`,
and has GitHub's default setup driven to not-configured, since the two
are mutually exclusive. The setups that workflow replaces — default setup and the
earlier per-language matrix — uploaded one CodeQL configuration per
language, under a `/language:` category the shipped workflow never
writes, so those configurations stop updating and would otherwise sit
in the repo's Security tab forever with their last alerts. The sweep
deletes each `/language:` configuration on the default branch that
GitHub lists a deletable analysis for, and no category outside that
prefix, since only the setups it replaces wrote it and a third-party
tool's category is not its to remove. A deletion can only start from
an analysis listed as deletable, so a `/language:` category with none
is left as it is, and the sweep does not report it.
Deleting a configuration cannot be undone, so the deletion runs only
once default setup is not-configured and the shipped workflow is on
the default branch. Where the same sweep's default-setup step did not
confirm not-configured, the deletion reads the state itself, and a
response that carries no state does not count as not-configured.

The deletion is cleanup, and nothing the sweep delivers depends on it:
the files, the settings, the rulesets and default setup at
not-configured are in place whether or not the old configurations are
gone. It therefore runs last in every sweep, after the merges and the
stamps, on every managed repo whose settings file, default branch and
file list were read, a repo the sweep skips included:

- after the stamps, so it cannot hold one back;
- after the merges, so it sees a workflow that a converger pull request
  merged in that sweep put on the default branch;
- on a repo the sweep skips, since a skipped repo is not converged and
  nothing else would retry a deletion that failed.

It writes no stamp and leaves a repo's stamps as they are.

A failed or unfinished deletion is a warning. It does not fail the
repo, does not withhold its stamp, and does not change the sweep's exit
status. The next sweep tries again, and the warning recurs until the
deletion goes through. A request that fails is one, and so is a status
other than 403 or 404 from GitHub, whose response body the warning
carries. A 403 or 404 on the default-setup read, the analyses list or a
deletion means code scanning is unavailable there, and is reported as a
skipped deletion with its reason, without a warning. The warning is on
the repo's line in the sweep log, and the closing summary counts the
warnings and names each repo with one, since a run that exits zero
would otherwise read as clean.

A dry run deletes nothing and previews the configurations the real run
would delete. It judges the workflow as the merges the dry run itself
reports, that of a pull request the real run would open included, would
leave the default branch, so the preview is only as good as those
reports:

- The dry run takes two pull requests that change the same file as
  conflicting, and reports only the first as merging. The real run
  merges both where their changes do not touch, so where the second
  puts the workflow on the default branch or takes it off, the real run
  deletes where the preview reads skipped, or skips where the preview
  names configurations.
- Where the workflow turns on a pull request the dry run cannot tell
  the merge of, it reports a warning in place of the preview.
- On a repo the dry run logs `merge pass failed` for, the preview rests
  on the merges reported before the failure alone, and is not to be
  relied on. It carries no warning of that.

The sweep confirms every deletion it starts with `confirm_delete`,
whatever the number of analyses the category lists: removing the whole
configuration, its last analysis and alert history included, is the
purpose, so there is no case in which it would hold the confirmation
back. After the deletions it lists the analyses again, and repeats
while the list still shows a deletable analysis under the prefix, so a
category that one chain of deletions does not empty is still cleared in
the same sweep. Where a list still shows as deletable an analysis the
sweep already started a deletion from, another round would make no
progress: the sweep stops deleting there, and the deletion is
unfinished, with a warning that names the analysis and its category.

### Community files are the org's own, seeded once

The community and governance files the converger places in a repo are
read from the org's own `.github` repo at sweep time, not shipped from
this repo, since another org's license and contributor policy are its
own.

They are seeded on public repos only, since an open-source license and
a contributor policy written for a public repo do not belong on the
default branch of one that is not. A private or internal repo, and one
whose visibility GitHub reports as any other value or not at all, gets
none of them and still receives every other payload file.

On a public repo, each is seeded only where the repo has no copy of its
own at any location GitHub honors for that file. An existing copy is
never overwritten or deleted, whatever the repo's visibility, so
community files already seeded into a private repo are not removed:
taking them out is a commit of the repo's own.

Visibility is not part of what makes a repo due. A repo made public
gets the community files at its next converge, not at the moment its
visibility changes.

### oxfmt skips everything under `.github/` on a managed repo

The payload files are written in one style, the same on every repo, so
a managed repo that formats with oxfmt under a style of its own, such
as `singleQuote`, would fail its own format check on them. Where that
check is required, the converger pull request would never merge, and
the repo would never be stamped. Where it is not, the repo's formatter
would rewrite the payload files and the next converge would put them
back.

Every managed repo therefore receives `.github/.oxfmtrc.json`, an oxfmt
config whose one setting ignores every file below it. oxfmt formats
each file under the nearest config above it, so this config, not the
repo's root config, governs `.github/`, and oxfmt skips everything
there. A payload file a later release adds under `.github/` is covered
with no change to the config.

The config cannot tell a payload file from one the repo wrote, so the
repo's own files under `.github/`, such as its CI workflow, are not
format-checked or formatted by oxfmt either.

The file is the same on every repo, and is written whether or not the
repo uses oxfmt, since a repo that does not is unaffected by it. It
takes effect only under an oxfmt that reads a nested config: with oxfmt
0.84.0, on a repo whose root config sets `singleQuote`,
`oxfmt --check` fails on the payload files without the file and passes
with it.

### dasel ships as a pinned installer a repo runs itself

A CI script that reads TOML, YAML or JSON needs a parser, and one
hand-rolled in shell is long and fragile, so every managed repo
receives `.github/scripts/install-dasel.sh`, which installs dasel. As a
script rather than an action, it runs the same from a GitHub Actions
step, an AWS CodeBuild buildspec and an AWS CodeDeploy hook. A repo's
own CI runs it where it needs dasel.

Of the workflows the converger renders, those that read the toolchain
versions call it, since that read takes dasel, and each only when it
reads them: the pinned gate on every run, the install gate where the PR
head has any package manager the gate checks, pip included, the
auto-rebase lockfile regen job where the default branch tracks a Node
lockfile, and the Version PR workflow, `version-pr.yml`, where a
changeset is pending. The regen also calls it on demand, when a PR head
tracks a pnpm lockfile and no dasel is on `PATH`. The install gate of a
repo with no package manager downloads no dasel, and neither does a
`version-pr.yml` run that finds no changeset pending.

The dasel version and the SHA-256 of each release binary are constants
in the script, and no environment variable overrides either. The script
installs no download whose checksum differs from the pinned one, and
moving to another dasel release is a change to the script, which
reaches a repo only through a release of this repo.

The install directory alone decides whether the script downloads. An
executable `dasel` there whose `dasel version` prints the pinned version
is kept: nothing is downloaded and no SHA-256 is checked, so a binary
already in the install directory is trusted on the version it reports.
Otherwise the script downloads the release binary, checks it, and
installs it as `dasel` in that directory. A `dasel` elsewhere on `PATH`
never counts, whatever version it reports, since counting it would skip
the install and leave the install directory without one.

An install directory that does not exist is created, parents included,
so a job may install into a fresh directory such as `./bin` on its
first run. The script uses `sudo` only where the caller, not being
root, cannot write the directory in question, and it asks that twice:
of the nearest existing ancestor to create a missing install directory,
and of the install directory itself, once it exists, to install into
it. A caller who can write that ancestor therefore creates and fills
the directory without `sudo`.

Whether it kept a binary or installed one, the script then checks what
a bare `dasel` would run: if `PATH` finds a `dasel` at all, it must be
the file in the install directory or a link to it. A `PATH` that finds
no `dasel` passes, so a caller may install into a directory outside
`PATH` and run the binary by its path. A `PATH` that finds any other
file fails the script, whatever version that file reports, since a bare
`dasel` would run it in place of the installed one. That covers a
runner whose own dasel comes before the install directory on `PATH`,
and one whose own dasel is on a `PATH` the install directory is not on
at all. The failure comes after the install directory already holds the
pinned dasel, and the step keeps failing until the other copy is
removed or the install directory precedes it on `PATH`.

### The dependency gates and the lockfile regen run the toolchain a repo pins

The install gate replays a repo's lockfiles and the auto-rebase
lockfile regen rewrites them, so each runs the Node and the pnpm the
repo pins: a lockfile checked or written under another toolchain is not
the one the project's developers get. The install gate's pip check
runs under the Python the repo pins for the same reason: pip refuses a
package whose `Requires-Python` excludes the running version, so under
another Python it fails a manifest that installs on the repo's own. The
pinned gate installs none of the repo's dependencies, but its script
runs on Python, and it sets up the repo's as the install gate does. The
`version-pr` job of `version-pr.yml` installs the repo's dependencies
and runs `changeset version` with them, so it runs the Node and the
pnpm the repo pins too.

All of them take those versions from
`.github/scripts/toolchain-versions.sh`, and no workflow parses a
version file itself, so they agree on what a repo pins.

Each job needs only some of the tools the script reports. It sets up no
other tool, and no other tool's rejected pin changes it:

| Job | Tools it needs |
| --- | --- |
| Install gate | Node where the PR head has npm, pnpm or yarn; pnpm where it has pnpm; Python where it has pip |
| Pinned gate | Python, on every run |
| `rebase` job of `auto-rebase-prs.yml` | Node and pnpm, where the default branch tracks a Node lockfile |
| `version-pr` job of `version-pr.yml` | Node and pnpm, where a changeset is pending |

So in a repo whose only package manager is pip the install gate sets up
no Node and no pnpm, and a rejected Node pin does not fail it. In one
with npm or yarn and no pnpm it sets up no pnpm, even where the root
`package.json` pins one.

For a tool the job needs, what the script reports decides what the job
sets up:

| Reported | Install gate and pinned gate | `rebase` job | `version-pr` job |
| --- | --- | --- | --- |
| a Node version | that Node is set up | that Node is set up | that Node is set up |
| no Node pin | none is set up, and the runner image's Node runs | the same | the same |
| a Python version | that Python is set up | not a tool the job needs | not a tool the job needs |
| no Python pin | Python 3.11 is set up, with no warning | not a tool the job needs | not a tool the job needs |
| a rejected pin | the job fails with an error before any toolchain is set up and any check runs | an error is written, the rejected tool is not set up, the other tool still is where its pin is valid, and only the lockfile-regen pass is skipped | the run fails with an error before any toolchain is set up and anything is installed |

A gate's Python is therefore the version the script reports for the PR
head. A gate chooses the version itself, 3.11, only when no file
specifies Python: a rejected Python pin fails the job rather than
falling back to it. 3.11 is the oldest Python the gate scripts run on,
since they parse `pyproject.toml` with `tomllib`. A reported version
that `actions/setup-python` cannot set up fails the job at that step.

A rejected pin fails a gate because the gate's own run is the check.
The `rebase` job's rebase and REST-merge passes need none of the repo's
toolchain, so they still run.

A rejected Node or pnpm pin fails the `version-pr.yml` run as well,
where a changeset is pending: an install and a `changeset version`
under that toolchain are all the run does, so there is no other work
for it to go on with.

Each gate reads the PR head it checks out. The `rebase` job holds an
App token that can push, so it reads the default branch, before any PR
head is checked out, and no PR chooses the Node that job runs. A PR's
own root pnpm pin still decides how its lockfiles are regenerated: the
regen reads it from each PR head, with the default branch's copy of the
script. The `version-pr` job reads the commit its run checks out, which
is on the default branch for the run a push starts.

The pinned gate reads the versions on every run, since its script needs
Python for every ecosystem. The others read them only where they need a
tool: the install gate where the PR head has any package manager it
checks, pip included, the `rebase` job where the default branch tracks
a Node lockfile, and the `version-pr` job where a changeset is pending.
Otherwise each sets up nothing, and the `rebase` job's lockfile-regen
pass still runs, under the runner image's Node.

pnpm comes from `pnpm/action-setup` where the job needs pnpm and the
root `package.json` pins one, and no step runs Corepack for pnpm.

In the install gate and the `rebase` job the action is given no
`version` input and reads the root `package.json` itself, since with
that input it fails wherever `packageManager` names another version.
Its read differs from the script's for two roots the script accepts: it
skips an array `devEngines.packageManager`, and it fails on a
`package.json` that opens with a UTF-8 byte order mark. In the `rebase`
job the action installs into a `dest` under the runner's tool cache,
where the regen step finds the pnpm it copies for the user the regen
runs npm and pnpm as.

In the `version-pr` job the action is given the version the script
reports, so the pnpm it installs is the one the script read, with
neither difference. The action would still read `package.json` beside
that input, failing where the file is not plain JSON or its
`packageManager` names another version, and it skips a file that does
not exist. The job therefore names, as the action's `package_json_file`,
a path under `.git/`, where no tracked file can be.

A manifest or lockfile whose nearest `packageManager` below the repo
root, or failing that the root's pin, names another pnpm version than
the one set up, or names one where no pnpm can be run, gets the pinned
version, which the install gate or the regen installs with npm. Where
no pnpm can be run and nothing pins one, the install gate fails the
manifest and the regen leaves the lockfile as it is, each with an
error saying to pin pnpm in the root `package.json`'s `packageManager`.

A pin can carry a `+sha512.<hex>` hash, and that npm install checks
it, for the root's pin and a nested one alike. The install gate and the
regen fetch the pinned version's tarball with `npm pack`, which runs
nothing, and install that tarball only where its SHA-512 is the pin's
hex. On a mismatch they install nothing: the install gate fails the
manifest and the regen leaves the lockfile as it is, each with an
error naming the file, the version and the mismatch. A nested pin whose suffix holds
`sha512.` in any other form also fails its manifest or leaves its
lockfile as it is. A pin with no hash is installed by version alone,
and the pnpm `pnpm/action-setup` installs is not checked against the
root pin's hash.

Yarn still comes from Corepack: the install gate's yarn mode runs
`corepack enable` before its install.

## Contributing

This is a public repository. Contributions are welcome:

- **Fork** the repository and create a feature branch from the default
  branch.
- **Open a pull request** from your fork. PRs require a passing CI run,
  code-owner review (`@evoskamp`), and all review conversations
  resolved before they can merge.
- **File an issue** to report a bug or propose a change. Any logged-in
  GitHub user can open and comment on issues.

Outside contributors have read access: you can fork, open PRs from your
fork, and file/comment on issues. Push access, merging, and issue
triage are reserved for maintainers.
