# gh-repo-config sweeper

This repo is an org's sweeper repo for
[gh-repo-config](https://github.com/TheVoskamps/gh-repo-config): the one
private repo in the org whose scheduled `sweep` workflow runs the
converger against every managed repo in the org. It starts life as a
copy of the public template
`TheVoskamps/gh-repo-config-sweeper-template`, which
`scripts/consumer-init.sh` creates, and carries these files of its own:

- `gh-repo-config.json` — the org's configuration. It is org-owned: the
  sweep reads it, and the converger never writes it. The template never
  tracks it — `.gitignore` lists the name, and the template ships only
  `gh-repo-config.example.json` — so a template merge never touches
  the org's copy. `consumer-init.sh` creates it from the example and
  force-adds it once; a tracked file is no longer subject to the ignore
  rule, so every later edit is committed as usual.
- `gh-repo-config.example.json` — the starting content of
  `gh-repo-config.json`: a complete config, with a placeholder in angle
  brackets wherever one of your org's App slugs goes.
- `scripts/consumer-init.sh` — creates this repo from the template, as
  a private repo: it adds the template as the `upstream` remote and
  merges `upstream/main` once with `--allow-unrelated-histories`, since
  a repo created from a template shares no history with it and every
  later template merge needs that merge base. It then places the sweep
  workflow at `.github/workflows/sweep.yml` from a converger release and
  disables it, so no tick runs before the Apps, secrets and custom
  properties are in place. Once the first sweep has run, the converger
  owns that file. The script runs before this repo exists, so it is
  fetched from the template on its own rather than from a clone.
- `scripts/sync-upstream.sh` — merges the template's later changes into
  this repo over the `upstream` remote.

## Operator steps

Run these once, as an org owner, in this order. `ORG` is your org's
login.

1. **Create this repo with `consumer-init.sh`**, from the directory the
   clone should land in, under your own `gh` authentication:

   ```bash
   gh api -H "Accept: application/vnd.github.raw" \
     repos/TheVoskamps/gh-repo-config-sweeper-template/contents/scripts/consumer-init.sh > consumer-init.sh
   bash consumer-init.sh -o "$ORG"
   cd gh-repo-config-sweeper
   ```

   `-n` picks another repo name, which is also the clone's directory;
   without it the repo is `gh-repo-config-sweeper`, the name every
   command below assumes. `-o` defaults to the authenticated user, so an
   org's repo needs it. `-p <tag>` pins a converger release, as its
   `vX.Y.Z` tag: the script writes it into `gh-repo-config.json` as
   `version-pin` and takes the sweep workflow from that release; without
   it the config carries no pin and the workflow comes from the latest
   release. The script refuses a tag of any other form, and refuses to
   run when the directory already exists, and creates nothing in either
   case. It registers no App and sets no secret. When it finishes,
   `gh-repo-config.json` holds the example content, the default branch
   is pushed, and `.github/workflows/sweep.yml` is in place and
   disabled: edit and commit the config there from now on.

   The workflow is copied from the release tarball after
   `gh attestation verify` passes on it, and committed straight to the
   default branch, which a fresh template copy's lack of a ruleset
   allows. The script then waits, for up to a minute, until
   `gh workflow view` lists the workflow before disabling it, and names
   the `gh workflow disable` command to run by hand if the wait runs
   out.

2. **Register the org's two GitHub Apps**, both owned by the org and
   installed on all of its repositories:
   - the converger App, which renders, opens, and merges the converger
     PRs, converges repo settings and the `protect-main` and
     `protect-automerge-branches` rulesets, and reads and writes the org
     custom properties;
   - the PR-automation App, which the rendered workflows run as on
     every managed repo when they rebase and merge pull requests, tag a
     version change, or find after a rebase that every change in a pull
     request is already on its base branch: they then delete its
     branch, say so in a comment on it, and close it. In a repo that
     uses changesets they also open the Version PR as it, and add a
     changeset to each of Dependabot's pull requests that needs one.

   Then replace the placeholders in `gh-repo-config.json`, each value
   in angle brackets, with the Apps' slugs: the converger App's
   under `converger-identity`, and the PR-automation App's under
   `pr-automation-identity`, in `app-name` and in `bot-slug` (see "Org
   config keys" below). Commit and push that change to the default
   branch. A sweep run with a placeholder still in the file fails
   before it reads any repo.

3. **Set the secrets and the org custom properties.**
   - Org secrets `CONVERGER_APP_CLIENT_ID` and
     `CONVERGER_APP_PRIVATE_KEY`, in the Actions store, visible to this
     repo.
   - Org secrets `AUTOMERGE_APP_CLIENT_ID` and
     `AUTOMERGE_APP_PRIVATE_KEY`, visible to all repositories, in both
     the Actions and the Dependabot store.
   - Each `*_CLIENT_ID` secret holds the App's **Client ID** from its
     settings page, never its numeric App ID.
   - Org custom property `gh-repo-config-mode`: single-select over
     `opt-in` / `opt-out`, `required: true`, with a `default_value`.
     Set this repo's own value to `opt-in`: the sweep converges only
     managed repos, so an unmanaged sweeper repo never has its sweep
     workflow converged.
   - Org custom property `gh-repo-config-version`: a string.
   - Org custom property `gh-repo-config-repo-file-hash`: a string, with
     no default. The sweep stamps each converged repo with the hash of
     that repo's own optional settings file,
     `.github/gh-repo-config.json`, and converges a repo whose file no
     longer has the stamped hash. Without the property the sweep fails
     before it reads any repo, dry run included, naming the property.
   - Org custom property `gh-repo-config-private-code-security`:
     single-select over `enable` / `leave-as-is`, `required: true`,
     with a `default_value`. It applies to private and internal repos
     only, and a public repo ignores it. `enable` has the sweep turn
     Code Security on, which GitHub bills per active committer on a
     private repo; `leave-as-is` has it write nothing. A repo's own
     value overrides the default. Without the property, or without its
     default, the sweep still acts on a repo's own value, so a private
     repo set to `enable` has Code Security turned on, and billed. It
     turns Code Security on in no private repo that has no value of its
     own, leaves each of those unstamped, and fails the tick. A changed
     value, the default or a repo's own, lands when the repo is next
     converged: at the next converger release, after the next merged
     change to `gh-repo-config.json` or to the repo's own
     `.github/gh-repo-config.json`, at the next sweep that finds the
     `.github/dependabot.yml` on the repo's default branch absent or not
     the one it would render, as after the repo gains or drops a package
     ecosystem, or at once after the repo's `gh-repo-config-version` is
     cleared.
   - Org custom property `gh-repo-config-tag-on-version-merge`,
     optional: `true_false`, `required: true`, with a `default_value`
     of `false`. On a repo whose value is `true`, a push to the default
     branch that changes `version` in the root `package.json` gets the
     tag `v<version>`, created as the PR-automation App so that the
     repo's own release workflow starts on it. Nothing else is created,
     and any other value tags nothing. Without the property, no repo is
     tagged.

4. **Enable the sweep workflow**, which `consumer-init.sh` left
   disabled:

   ```bash
   gh workflow enable sweep.yml --repo "$ORG/gh-repo-config-sweeper"
   ```

5. **Trigger the first sweep**, as a dry run first:

   ```bash
   gh workflow run sweep.yml --repo "$ORG/gh-repo-config-sweeper" -f dry-run=true
   gh workflow run sweep.yml --repo "$ORG/gh-repo-config-sweeper"
   ```

   The dry run decides and logs which repos it would converge and stamps
   none. Read its log before dispatching the real run.

## Trust

TheVoskamps ships code. Your org owns every credential and all authority
over itself: both Apps are registered by and installed on your org, every
secret lives in your org, and nothing in the sweep holds a credential
TheVoskamps controls.

The trust that remains — that a converger release does what it should —
is narrowed three ways:

- **Attested immutable releases.** The sweep, and `consumer-init.sh`,
  run `gh attestation verify` against `TheVoskamps/gh-repo-config` on
  the release tarball before anything in it is unpacked or run.
- **An org-controlled version pin.** Once set, `version-pin` holds your
  org on a release you chose, and a new release reaches your org only
  when you move the pin, through a change to this repo.
- **The `manual` sweeper-update policy, by default.** A converger change
  to this repo's own sweep workflow, where the verify and the pin live,
  is held as a draft PR a human in your org must review and merge.

## Org config keys

`gh-repo-config.json` is one JSON object, and the sweep does not run
without it: a tick fails before it reads any repo when the file is
missing. The sweep fails the tick on a malformed value, naming the key,
and warns on a key it does not know. `converger-identity` and
`dependabot-identity` are required, and every other key is optional.

A merged change to `gh-repo-config.json` starts a sweep run that
re-converges every managed repo, with no converger release: a push to
the default branch that changes the file triggers the sweep workflow,
and the run queues behind one already in progress. GitHub holds at most
one pending run in that queue and cancels it when another arrives, so a
dry run, which writes nothing, runs outside the queue: it neither waits
behind a sweep in progress nor cancels the pending one, which can be the
run a config change started. Every managed repo
is due in that run because its `gh-repo-config-version` stamp carries a
hash of the file beside the converger version, and the sweep converges
a repo whose stamp carries another hash, or none, whatever version it is
stamped at. So moving `version-pin` back re-converges every managed
repo with the older release, provided that release compares the hash
too. The hash is of the file's bytes, so an edit that changes no value,
such as whitespace, re-converges every managed repo as well.

A repo whose default branch already holds everything the converger
would write gets no PR, and a converger PR an earlier config left open
there is closed, since merging it would put that earlier config's files
back.

A run that writes reads `gh-repo-config.json` at the default branch's
current head, whatever started it. A dispatch on another branch and a
re-run of an earlier run each apply the merged config, never the copy at
their own commit: any difference in the file makes every managed repo
due, so an unmerged or outdated copy would be converged across the org.
A dry run writes nothing and reads the file at the commit it was
dispatched on, so a dry run on a branch previews that branch's config
before it merges:

```bash
gh workflow run sweep.yml --repo "$ORG/gh-repo-config-sweeper" --ref <branch> -f dry-run=true
```

What decides the commit is the `ref:` input of the `Checkout` step in
`sweep.yml`, and a dispatch runs the dispatched branch's copy of that
file. A copy whose `Checkout` step has no `ref:` reads the config at its
own commit on a run that writes too.

### `sweeper-update-policy`

How this repo takes a converger change to its own
`.github/workflows/sweep.yml`. Absent means `manual`.

- `manual` — the change arrives as a draft PR, which the sweep never
  merges. Review it, mark it ready, and merge it in one sitting: every
  tick drafts it again.
- `auto` — the change merges like any other converger PR.
- `off` — the file is not converged at all. A draft PR that `manual`
  left open is no longer held: the next tick with something to commit
  drops this file's change from the PR and marks it ready, and a tick
  that converges this repo with nothing to commit closes it.

```json
{
  "sweeper-update-policy": "manual"
}
```

### `version-pin`

The converger release to run, as its tag: `v` then `MAJOR.MINOR.PATCH`.
Absent means the latest release, resolved at each tick.

```json
{
  "version-pin": "v0.8.0"
}
```

### `converger-identity`

Your org's converger App, the App this repo's sweep runs as. Required:
a config without it fails the tick.

- `app-name` — the App's slug. The sweep adds it as a bypass actor on
  each managed repo's `protect-main` and `protect-automerge-branches`
  rulesets. The second lets only the Apps this file names create and
  push to the branches whose pull requests merge unattended.

A name that is not the slug of the App the sweep runs as, the one whose
`CONVERGER_APP_CLIENT_ID` the sweep workflow mints its token from, fails
the tick before any repo is read.

```json
{
  "converger-identity": {
    "app-name": "acme-repo-config-converger"
  }
}
```

### `dependabot-identity`

The App that opens Dependabot's pull requests. Required: a config
without it fails the tick.

- `app-name` — the App's slug, which is `dependabot` on github.com. The
  sweep adds it as a bypass actor on each managed repo's
  `protect-automerge-branches` ruleset.

A name that is not an App's slug fails the tick before any repo is read.

```json
{
  "dependabot-identity": {
    "app-name": "dependabot"
  }
}
```

### `pr-automation-identity`

Your org's PR-automation App. All four sub-keys are required together.
Absent means the identity TheVoskamps uses for its own org, whose App no
other org can install, so every other org sets it.

- `app-name` — the App's slug. The rendered PR-automation workflows run
  as it, and the sweep adds it as a bypass actor on each managed repo's
  `protect-main` and `protect-automerge-branches` rulesets.
- `app-client-id-secret` — the name of the org secret holding the App's
  Client ID.
- `app-private-key-secret` — the name of the org secret holding the
  App's private key.
- `bot-slug` — the git identity the rebase sweep commits as.

Each rendered workflow replaces the per-repo tokens `__GH_ORG__`,
`__GH_REPO__`, and `__DEFAULT_BRANCH__` in every sub-key's value with
the managed repo's own org, name, and default branch, so a `bot-slug` of
`__GH_REPO__-auto-rebase[bot]` differs per repo. The bypass actor is
`app-name` as written, with no token replaced. A value that could leave
any other `__…__` run of capitals, digits, and underscores in a rendered
workflow, such as `__MY_BOT__`, fails the tick, naming the sub-key: the
converger reserves that shape for its own placeholders.

```json
{
  "pr-automation-identity": {
    "app-name": "acme-pr-automations",
    "app-client-id-secret": "AUTOMERGE_APP_CLIENT_ID",
    "app-private-key-secret": "AUTOMERGE_APP_PRIVATE_KEY",
    "bot-slug": "acme-pr-automations[bot]"
  }
}
```

### `auto-rebase-schedule`

When the rendered `auto-rebase-prs` workflow ticks on every managed
repo, as a non-empty array of cron strings in UTC. Each entry becomes
one `schedule:` entry of the workflow, in order, with no token replaced.
Absent means the default schedule: hourly from 15:00 UTC through 02:00
UTC the next day, Monday to Friday, and once at 15:00 UTC on Saturday
and Sunday. When set, the array replaces the default entirely.

Each entry is five fields joined by exactly one space: minute (`0`–`59`),
hour (`0`–`23`), day of the month (`1`–`31`), month (`1`–`12` or
`JAN`–`DEC`) and day of the week (`0`–`6` or `SUN`–`SAT`). A field is a
comma-separated list in which each item is `*`, a value, or an ascending
range such as `1-5`, optionally followed by `/` and a step of 1 or more.
A name is read in any letter case.

Any other entry fails the tick, naming the key and the entry: one with a
tab or a doubled, leading or trailing space, a value outside its field's
range such as `60 * * * *`, a `7` for Sunday, a range that runs
backwards such as `22-4`, or `?`, `L` or `@daily`. The fields, their
ranges and the `*`, `,`, `-` and `/` operators are the ones GitHub's
documentation gives for a `schedule:` entry, and the check keeps every
other entry out of the rendered workflow.

```json
{
  "auto-rebase-schedule": ["0 8-18 * * 1-5", "0 12 * * 0,6"]
}
```

### `sweep-schedule`

When this repo's own sweep workflow runs, as a non-empty array of cron
strings in UTC. It overrides the sweep workflow's schedule: each entry
becomes one `schedule:` entry of `.github/workflows/sweep.yml`, in
order, and the array replaces the default entirely. Absent means the
default schedule, which "Schedule" below gives.

The entry rule is the one `auto-rebase-schedule` has: both keys accept
and reject exactly the same entries, and an entry outside the rule fails
the tick, under every `sweeper-update-policy`.

It is a list because each entry is rendered as a cron string with no
time zone, which GitHub Actions runs in UTC, and a local-time window
that crosses the UTC date line takes more than one entry. The example
runs the sweep hourly from 10:00 through 23:00 Pacific Standard Time,
Monday to Friday:

```json
{
  "sweep-schedule": ["0 18-23 * * 1-5", "0 0-7 * * 2-6"]
}
```

The new schedule reaches this repo as a converger change to
`.github/workflows/sweep.yml`, so `sweeper-update-policy` governs it:
under `manual` it waits in a draft PR for a human to merge, under `auto`
it merges unattended, and under `off` the key is checked and has no
effect.

### `named-dependabot-groups`

Dependabot groups rendered into every managed repo's
`.github/dependabot.yml`, each mapping a group name to a non-empty list
of dependency patterns. A group covers every update type, majors
included, and takes precedence over the per-ecosystem minor-and-patch
catch-all and over `github-actions-major`, the catch-all for major
versions of GitHub Actions. When set, the map replaces the converger's
built-in groups entirely; `{}` renders no named groups.

```json
{
  "named-dependabot-groups": {
    "aws-cdk": ["aws-cdk", "aws-cdk-lib", "@aws-cdk/*", "constructs"],
    "codeql-action": ["github/codeql-action/*"]
  }
}
```

### `additional-dependabot-groups`

Dependabot groups added to the effective named groups: the ones
`named-dependabot-groups` sets, or the converger's built-in groups when
that key is absent. The value takes the shape `named-dependabot-groups`
has, and `{}` adds no group. It adds a group, such as one for the
packages your org publishes, without restating the built-in ones, which
setting `named-dependabot-groups` would replace.

The added groups render ahead of every other group in each ecosystem
entry of every managed repo's `.github/dependabot.yml`. Dependabot puts
a dependency in the first group that matches it, so an added group takes
a dependency a later group matches too. Like a named group, an added
group covers every update type, majors included.

A name another rendered group uses fails the tick, naming the key and
the group, because the two would be one key in the rendered `groups:`
map. The other rendered groups are the effective named groups, every
ecosystem's `<ecosystem>-minor-and-patch` and `<ecosystem>-security`
groups, such as `npm-security`, and `github-actions-major`.

A per-repo token in a group name, such as `__GH_REPO__`, resolves to
each managed repo's own value, and the names are compared again once it
has. A repo where an added group then shares a name with another added
group or an effective named group fails its convergence with the same
error, and is retried on the next tick.

```json
{
  "additional-dependabot-groups": {
    "acme": ["@acme/*"]
  }
}
```

### `dependabot-ignore`

Dependencies Dependabot leaves alone, such as internal packages their
owners release and bump themselves, as a non-empty array of
dependency-name patterns in which `*` is Dependabot's wildcard. The key
ignores version updates, of every version, for every matching
dependency, in every ecosystem of every managed repo. GitHub's Dependabot
options reference marks `ignore` as applying to security updates as well
as version updates, so an ignored dependency is documented to get no
security update either. Absent adds no ignore entry.

A grouped update bypasses Dependabot's `ignore`, so each pattern is also
excluded from every rendered group. A repeated pattern, or a pattern
that appears verbatim in a group, fails the tick. The groups checked are
the ones `additional-dependabot-groups` adds, then
`named-dependabot-groups` when set and the converger's built-in groups
when not. The error names the pattern and, for a group match, the group
and its key: `additional-dependabot-groups`, or
`named-dependabot-groups` for a named or built-in group.

```json
{
  "dependabot-ignore": ["@acme/*", "acme-internal-sdk"]
}
```

### `dependabot-cooldown-exclude`

Dependencies the Dependabot cooldown does not delay, such as internal
packages your org wants the day they are published, as an array of
dependency-name patterns in which `*` is Dependabot's wildcard. Every
ecosystem entry of the rendered `.github/dependabot.yml` carries a
`cooldown:` block, which holds back a version update of any dependency
until its release is some days old. The patterns render, in order, as
that block's `exclude:` list, in every ecosystem of every managed repo.
Absent renders no `exclude:`.

The array holds 1 to 150 non-empty patterns, none repeated: 150 is the
most Dependabot accepts in a cooldown `exclude:` list. Any other value
fails the tick, naming the key and, for a repeat, the pattern. A pattern
renders as written, with no token replaced, so a per-repo token such as
`__GH_REPO__` stays that text.

```json
{
  "dependabot-cooldown-exclude": ["@acme/*", "acme-internal-sdk"]
}
```

### `dependabot-registries`

Private registries rendered into every managed repo's
`.github/dependabot.yml`, each mapping a registry name to its Dependabot
registry definition. A name is non-empty: `""` as a name fails the tick.
A definition is a flat object that carries `type`,
and each of its values is a non-empty string or a boolean, so a numeric
field such as an AWS account ID is written as a string. The converger
replaces no token in a value: a `${{secrets.NAME}}` reference stays a
reference in the rendered file, and a per-repo token such as
`__GH_REPO__` stays that text. Absent, or `{}`, renders no registry.

`type` decides which ecosystems' updates use the registry, and any other
`type` fails the tick:

| `type`                | Ecosystems        |
| --------------------- | ----------------- |
| `cargo-registry`      | `cargo`           |
| `composer-repository` | `composer`        |
| `docker-registry`     | `docker`          |
| `goproxy-server`      | `gomod`           |
| `maven-repository`    | `gradle`, `maven` |
| `npm-registry`        | `npm`             |
| `python-index`        | `pip`             |
| `rubygems-server`     | `bundler`         |
| `terraform-registry`  | `terraform`       |

Every managed repo carries every configured registry, so a registry's
credentials must admit every managed repo: a secret it references is
available to Dependabot in each, and the role an OIDC registry assumes
trusts each. In a repo the credentials do not admit, Dependabot's
updates for the ecosystems that registry reaches may fail.

```json
{
  "dependabot-registries": {
    "acme-npm": {
      "type": "npm-registry",
      "url": "https://npm.acme.example",
      "token": "${{secrets.ACME_NPM_TOKEN}}",
      "replaces-base": true
    }
  }
}
```

## Schedule

The sweep runs hourly on weekdays from 12:00 through 20:00 UTC, the
default schedule, unless `sweep-schedule` in `gh-repo-config.json` sets
another. Set the schedule there, never in `.github/workflows/sweep.yml`:
the sweep workflow is a converge-and-overwrite payload, so what happens
to an edit of its `schedule:` depends on `sweeper-update-policy`:

- `auto` — the sweep's converger PR reverts it.
- `manual` — the sweep opens a held PR that reverts it, which a human
  in your org must merge.
- `off` — the file is not converged, so the edit stays and
  `sweep-schedule` has no effect.

A merged change to `gh-repo-config.json` and `gh workflow run sweep.yml`
each run a tick outside the schedule, under any policy. The first is a
trigger `sweep.yml` itself carries, so a sweeper repo whose copy lacks
it gets it when the converger's change to that file merges, and never
under `off`. Without it a config change takes effect at the next
scheduled tick.

## Taking template changes

The converger updates only the files it renders. A change to the
template it cannot express — a later revision of `consumer-init.sh` or
`sync-upstream.sh`, say — is taken by merging the template in, over the
`upstream` remote `consumer-init.sh` added:

```bash
./scripts/sync-upstream.sh
```

It fetches `upstream` and merges `upstream/main` into the default
branch, then stops: pushing the merge is your next step. It refuses,
changing nothing, unless `refs/remotes/origin/HEAD` is set (its message
names `git remote set-head origin -a` as the fix), an `upstream` remote
exists, tracked files carry no uncommitted change, and the default
branch is checked out. It also refuses to merge a default branch that
shares no history with `upstream/main`, which marks a repo that was not
set up by `consumer-init.sh`; such a repo is started over with it.

Resolve any conflict in favour of your own `gh-repo-config.json`, then
push the merge through your usual review.
