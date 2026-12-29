# CodeArtifact auth: operator prerequisites

The converger fans out a `codeartifact-auth` composite action to every
managed repo:

| Path in the target repo | Kind |
| --- | --- |
| `.github/actions/codeartifact-auth/action.yml` | verbatim composite action |
| `.github/scripts/codeartifact-auth.sh` | verbatim script (all of the logic) |
| `.github/scripts/test-codeartifact-auth.sh` | its self-test |

The action authenticates npm and pnpm, and yarn Berry when
`CODEARTIFACT_ROLE` names no npm scope (§4), against an AWS
CodeArtifact repository using GitHub OIDC, so that real installs can
resolve against a CodeArtifact-backed registry. It is **inert, with zero
configuration, on every managed repo that does not use CodeArtifact**.

The workflows the converger renders call it from these jobs:

| Workflow | Job | What resolves packages there |
| --- | --- | --- |
| `dependency-install-gate.yml` | `install-gate-required` | the strict install of every present package manager |
| `auto-rebase-prs.yml` | `rebase` | the lockfile-regen pass, which regenerates and replays a gate-red PR's npm or pnpm lockfile |
| `version-pr.yml` | `version-pr` | the pnpm install that precedes `changeset version`, where a changeset is pending |

**Node package managers only.** A CodeArtifact-backed PyPI registry
is out of scope: the endpoint is validated by host, so a `/pypi/<repo>/`
path parses, but nothing configures pip and the install gate skips the
action entirely on a repo whose only package manager is pip (its detect
step's `node` output guards the auth step). Do not set
`CODEARTIFACT_ROLE` to a pypi endpoint and expect it to work.

Everything below is provisioned by an operator in the target AWS account
and in GitHub. None of it is built by this repo.

## 1. The GitHub OIDC identity provider

Create the GitHub Actions OIDC provider in the AWS account that owns the
CodeArtifact domain, if it does not already exist:

- Provider URL: `https://token.actions.githubusercontent.com`
- Audience: `sts.amazonaws.com`

One provider per account serves every repo in every organization.

## 2. A role with `ReadFromRepository`

Create an IAM role whose permission policy grants read access to the one
CodeArtifact repository the consuming repos resolve from, plus the
domain-scoped token call:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "GetDomainScopedToken",
      "Effect": "Allow",
      "Action": "codeartifact:GetAuthorizationToken",
      "Resource": "arn:aws:codeartifact:us-west-2:111122223333:domain/my_domain"
    },
    {
      "Sid": "ReadFromRepository",
      "Effect": "Allow",
      "Action": [
        "codeartifact:ReadFromRepository",
        "codeartifact:GetRepositoryEndpoint",
        "codeartifact:DescribePackageVersion",
        "codeartifact:DescribeRepository",
        "codeartifact:GetPackageVersionReadme",
        "codeartifact:ListPackages",
        "codeartifact:ListPackageVersions",
        "codeartifact:ListPackageVersionAssets",
        "codeartifact:GetPackageVersionAsset"
      ],
      "Resource": [
        "arn:aws:codeartifact:us-west-2:111122223333:repository/my_domain/releases",
        "arn:aws:codeartifact:us-west-2:111122223333:package/my_domain/releases/*/*/*"
      ]
    },
    {
      "Sid": "StsGetTokenForCodeArtifact",
      "Effect": "Allow",
      "Action": "sts:GetServiceBearerToken",
      "Resource": "*",
      "Condition": {
        "StringEquals": { "sts:AWSServiceName": "codeartifact.amazonaws.com" }
      }
    }
  ]
}
```

The CodeArtifact authorization token is **domain-scoped** — the API call
takes no `--repository` argument — so per-repository restriction comes
from this policy, not from the token.

## 3. A trust policy naming concrete repositories

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": {
        "Federated": "arn:aws:iam::111122223333:oidc-provider/token.actions.githubusercontent.com"
      },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com"
        },
        "StringLike": {
          "token.actions.githubusercontent.com:sub": [
            "repo:MyOrg/first-consuming-repo:*",
            "repo:MyOrg/second-consuming-repo:*"
          ]
        }
      }
    }
  ]
}
```

**This is a hard requirement, not a recommendation.** The `sub`
condition must name concrete repositories. A wildcard such as
`repo:MyOrg/*:*` would let **any** repo in the organization assume the
role.

That matters because the rendered `dependency-install-gate.yml` grants
`id-token: write` on its single `install-gate-required` job, the
rendered `auto-rebase-prs.yml` grants it on its `rebase` job, and the
rendered `version-pr.yml` grants it on its `version-pr` job, for
**every** managed repo, including repos that do not use CodeArtifact
and, for `version-pr.yml`, repos that do not use changesets.
`permissions:` is static YAML and cannot be made conditional, so each
of these grants is latent everywhere, and the trust policy is the
control that keeps them inert.

Adding a consuming repo is an edit to this list **and** an edit to the
`CODEARTIFACT_ROLE` variable's repository-access list (§4) — two edits
that must be made together. There is still no converger-side step.

## 4. The `CODEARTIFACT_ROLE` variable

A GitHub Actions **variable** (not a secret — role ARNs are not secrets;
the trust policy is the control) holding a single line: the CodeArtifact
npm endpoint, whitespace, and the role ARN, optionally followed by
whitespace and an npm scope.

```text
my_domain-111122223333.d.codeartifact.us-west-2.amazonaws.com/npm/releases/  arn:aws:iam::111122223333:role/gh-actions-ca-releases-read
```

Without a scope, the endpoint becomes the default registry, so every
package an install resolves goes through CodeArtifact.

### The optional `@<scope>` field

A third field routes only that npm scope to the endpoint:

```text
my_domain-111122223333.d.codeartifact.us-west-2.amazonaws.com/npm/releases/  arn:aws:iam::111122223333:role/gh-actions-ca-releases-read  @myorg
```

Every package outside the scope keeps resolving from whatever registry
is otherwise configured, the public registry when nothing is. Use it
when CodeArtifact holds only the organization's own scope, as
`@myorg:registry=` on developer machines does: an unscoped value would
send CI's public packages through CodeArtifact while every other install
of the same lockfile resolves them from the public registry.

The scope must match `^@[a-z0-9][a-z0-9._-]*$`: a leading `@`, then
lowercase letters, digits, `.`, `_` and `-`, starting with a letter or
digit. Any other third field fails the run with a message naming the
value.

A scoped value leaves yarn Berry unconfigured (§5), so a yarn Berry
install gets no CodeArtifact credential from the action.

Set it at **organization** level for the CodeArtifact repository most
repos consume; set it at **repository** level on a repo that consumes a
different one. GitHub resolves a variable at the lowest level it is
defined, so the repository value replaces the organization value — the
override is GitHub's own precedence, and the action contains no merge
logic. Unset at both levels means the action no-ops.

The endpoint encodes the domain, the domain-owner account, and the
region, so none of the three is configured separately. The `https://`
scheme prefix and the trailing slash are both optional.

### The organization variable's repository access is a hard requirement

An organization variable created with **All repositories** access is
visible to every repo in the organization. The action arms purely on the
variable being non-empty, so that setting arms it **everywhere** —
including on repos the §3 trust policy deliberately does not name.

When you create or edit the organization variable, set its repository
access to **Selected repositories** and select **exactly the
repositories named in the §3 trust policy `sub` condition**. The two
lists are one list maintained in two places; keep them in lockstep.

What happens when they drift:

| Drift | Consequence |
| --- | --- |
| Repo has the **variable** but is **not** in the trust policy | The action arms, `AssumeRoleWithWebIdentity` is denied, and the role-assumption step fails. In `install-gate-required` that step has no `continue-on-error`, and the job is itself a **required check**, so that check fails. **Every PR on that repo is blocked, with no mechanism by which it could go green.** Where the default branch tracks a Node lockfile, the `rebase` job of `auto-rebase-prs.yml` shows the same step as failed and skips only its lockfile-regen pass, so that run regenerates no lockfile and still rebases and REST-merges. In the `version-pr` job of `version-pr.yml` the step has no `continue-on-error` either, so a run that finds a changeset pending fails there and opens or updates no Version PR. |
| Repo is in the **trust policy** but does **not** have the variable | The action no-ops. Installs and lockfile regens resolve from the public registry and fail on any private package. Nothing is blocked spuriously, and nothing is granted that was not already grantable. |

The first row is the failure this whole payload exists to eliminate,
reproduced in mirror image, so it is the one to guard against. If your
plan tier cannot scope an organization variable to selected
repositories, do **not** use an organization variable: put
`CODEARTIFACT_ROLE` at **repository** level on each consuming repo
instead. Repository-level placement makes the arming list and the trust
policy list the same enumeration by construction.

### Exactly one endpoint

A value naming more than one endpoint fails the run. Each message
states the expected form, `<endpoint> <role-arn> [@<scope>]`, and quotes
the value; which message it is depends on where the second endpoint
sits:

| Second endpoint | Message |
| --- | --- |
| on a line of its own | `CODEARTIFACT_ROLE has more than one line` |
| as the third and last field of the line | the third field `is not an npm scope` |
| anywhere on a line of more than three fields | `CODEARTIFACT_ROLE has too many fields` |

The too-many-fields message does not guess what a surplus field was
meant to be, since a second scope lands there as readily as a second
endpoint.

One endpoint is a constraint of the package managers, not a
simplification of convenience: npm, pnpm, and yarn each resolve a
package to exactly one registry — the default `registry`, or
`@scope:registry` when scoped — with no fallback chain. Two CodeArtifact
repositories holding the same npm scope therefore cannot both be
consumed; `@scope:registry` cannot separate them because the scope is
identical on both sides. Use CodeArtifact **upstream** relationships to
reach a second repository; that solves the problem at the CodeArtifact
layer rather than the package-manager layer.

## 5. Nothing to provision — the credential stays out of the working tree

There is no repo-side prerequisite for the credential itself. **The
action writes nothing into the working tree.** Every mechanism it sets
up is job-scoped and reached by environment variable:

| Package manager | Mechanism |
| --- | --- |
| npm, pnpm | `$RUNNER_TEMP/.npmrc` (mode 600), with `NPM_CONFIG_USERCONFIG` exported through `$GITHUB_ENV` to point at it |
| yarn Berry, unscoped value only | `YARN_NPM_REGISTRY_SERVER` / `YARN_NPM_AUTH_TOKEN` in `$GITHUB_ENV`, no file at all |

With a scoped `CODEARTIFACT_ROLE` (§4) the action writes neither
`YARN_NPM_*` variable, and yarn Berry is not configured. Routing one
scope in yarn Berry takes its `npmScopes` setting, which is an object,
and a `YARN_*` environment variable cannot express an object. The
action writes no yarn Berry file instead: the project `.yarnrc.yml` is
tracked, so a token there could be committed, and a home-level file is
not repo-local.

The step raises a `::warning` annotation titled `codeartifact-auth`
saying yarn Berry was not configured, and why. It is a warning rather
than a failure because the action cannot tell whether the repo uses
yarn Berry at all; where it does, the annotation sits beside the failed
install of a scoped package.

`$RUNNER_TEMP` is created and wiped per job, so the token the action
writes cannot be committed, and the file it writes does not outlive the
run. You do **not** need to add `.npmrc` to the repo's `.gitignore` for
this action's sake.

One copy of the token is not job-scoped. The lockfile-regen pass copies
that file outside `$RUNNER_TEMP`, for the user its npm and pnpm run as,
and points that user's `NPM_CONFIG_USERCONFIG` at the copy. The copy is
outside the working tree too, so it cannot be committed either, but the
runner's per-job wipe does not reach it: the regen removes it, and a
regen that is killed, or whose cleanup fails, leaves it on the runner,
where it outlives the job on a runner that keeps its filesystem.

### Coexisting with other registries

Only the lines the action owns are replaced in `$RUNNER_TEMP/.npmrc`,
and which lines those are depends on whether `CODEARTIFACT_ROLE` names a
scope:

| `CODEARTIFACT_ROLE` | Lines replaced | Lines written |
| --- | --- | --- |
| unscoped | the bare `registry=` line, and every line under the endpoint's `//<host><path>:` prefix | `registry=<endpoint>` and the endpoint's `//<host><path>:_authToken=` line |
| scoped | the same scope's `@<scope>:registry=` line, and every line under the endpoint's `//<host><path>:` prefix | `@<scope>:registry=<endpoint>` and the endpoint's `//<host><path>:_authToken=` line |

Every other line survives in both modes. Unscoped, another registry's
`@scope:registry=` line and its matching `//<other-host>/:_authToken=`
line both stay, so a repo that resolves its default registry from
CodeArtifact while pulling one scope from (say) GitHub Packages keeps
working. Scoped, the action writes no bare `registry=` line and leaves
one already in the file in place, along with every other scope's
`@<other>:registry=` line, so the default registry stays whatever it
otherwise is. In either mode a second run in the same job replaces
the action's lines rather than stacking duplicates.

Scoped mode, like unscoped mode, writes its `.npmrc` lines and exports
`NPM_CONFIG_USERCONFIG` through `$GITHUB_ENV`. The one thing it skips is
configuring yarn Berry.

The path is the same one `actions/setup-node` uses for its own
`registry-url` output, so the two converge on one file instead of each
pointing `NPM_CONFIG_USERCONFIG` somewhere different and winning by
step order.

## The lockfile-regen pass

A lockfile regen resolves packages as the install gate's replay does, so
in a repo whose packages come from CodeArtifact it needs the same
credential. Without it the gate goes red on a stale lockfile, the regen
cannot resolve the private packages, and the lockfile stays stale, which
is the case the regen exists to handle.

The `rebase` job of `auto-rebase-prs.yml` calls the action once, before
its first pass, and differs from the install gate in where it reads
from:

| | Install gate | `rebase` job |
| --- | --- | --- |
| Checkout when the action runs | the PR head | the default branch |
| Armed when | a Node package manager is present on the PR head | the default branch tracks a `package-lock.json`, `pnpm-lock.yaml` or `yarn.lock`; one under `node_modules`, `cdk.out` or `.build` does not count |
| On a failed role assumption | the required check fails | the auth step shows as failed and only the lockfile-regen pass is skipped; the rebase and REST-merge passes run |

The rebase and REST-merge passes resolve no packages, so a failed role
assumption costs the job only the pass that needs the credential. The
install gate has no such pass to fall back on: its install is the
check.

The job holds an App token that can push, so every script the job
itself invokes is the default branch's copy. A PR head still supplies
the manifests the regen resolves, and anything npm or pnpm loads or
executes because a file the head tracks names it, a script the head
tracks included. Its pnpmfile, whose hooks run in the regen's pnpm
process, is one such. The regen runs npm and pnpm as `lockfile-regen`,
a separate unprivileged user, so none of that code runs as the user
that holds the App token.

The action and its script run while the default-branch checkout is in
place. The job takes the default branch's copy of
`auto-rebase-lockfile-regen.sh` before any PR head is checked out, and
the regen runs that copy, so a PR head that rewrites the script does
not change what the job invokes. The job takes the scripts the regen
script itself runs the same way: `toolchain-versions.sh`, which reads a
PR head's root pnpm pin, and `install-dasel.sh`, which installs the
dasel that read needs where none is on `PATH`.

The job reads all of these into memory before the first regen. Each
PR's regen runs the regen script from that text, never from a file, and
gets the other scripts as files written fresh for it and removed after
it, so no regen runs a script file an earlier PR's regen was given.

The fresh files sit under `$RUNNER_TEMP`, which the user npm and pnpm
run as cannot write, and every process that user owns is killed after
each PR's regen. So nothing an earlier PR's regen started rewrites a
later PR's copy of `toolchain-versions.sh` or `install-dasel.sh`.

Where the default branch lacks any of these scripts under
`.github/scripts/`, the job writes a warning naming the missing script
and skips only the lockfile-regen pass. The rebase and REST-merge passes
run.

Where the default branch tracks none of those lockfiles, the job skips
the action and the lockfile-regen pass still runs. A PR that adds the
repo's first lockfile is therefore regenerated without the CodeArtifact
credential, and cannot resolve a private package in it.

### A pnpm the regen or the gate installs resolves through CodeArtifact

In every rendered job that calls the action, the `Set up pnpm` step
runs before it, so the pnpm that step sets up never resolves through
the registry the action configures.

The regen and the install gate each install a pnpm of their own, with
npm, for a lockfile or manifest pinned to a pnpm version other than the
one that step set up, or pinned to one where no pnpm can be run.

Each of these installs runs after the action, so with an unscoped
`CODEARTIFACT_ROLE` (§4) it resolves `pnpm` from CodeArtifact, and the
CodeArtifact repository must be able to serve the pinned version.

A pin that carries a `+sha512.<hex>` hash, the root's or a nested
`packageManager`'s, is checked there too. The tarball is fetched with
`npm pack`, through the same registry, and installed only where its
SHA-512 is that hex, so with an unscoped `CODEARTIFACT_ROLE` the
tarball CodeArtifact serves is the one the hash is compared with. On a
mismatch nothing is installed: the gate fails the manifest and the
regen leaves the lockfile as it is.

Where no pnpm can be run and nothing pins one, neither installs any: the
gate fails the manifest and the regen leaves the lockfile as it is.

### What the regen and gate processes start without

The regen script and the gate script run package managers over a PR
head's manifests, and need only the package-manager configuration the
action exports: `NPM_CONFIG_USERCONFIG` and the `YARN_NPM_*` variables.
By the time either runs, its job's environment holds more than that:
the action's role assumption exports the AWS session to every later
step, and `id-token: write` puts the OIDC request variables in the
job's environment.

Both processes therefore start without the AWS session and the OIDC
request variables. The regen process also starts without the App
token's environment variable, which the regen step's own `env:` holds.
The package managers they run resolve from CodeArtifact while their
environment holds no other credential: neither the AWS session, nor the
means to mint a fresh OIDC token, nor, in the regen, the App token.

The App token is in no file the regen process can read either. The
`rebase` job's checkout sets `persist-credentials: false`, so
`.git/config` never holds it. Each pass hands it to `gh` and to the git
commands that fetch from or push to origin, one command at a time, and
the credential helper that hands it to git answers only for the
`github.com` host, so a git configuration that redirects origin
elsewhere is never given it.

That leaves the CodeArtifact token, which the package managers must
read to resolve. Every regen and replay runs with `--ignore-scripts`,
so no package script runs to read it. A package script is not the only
PR-head code a package manager runs.

### Code a PR head names still runs

`--ignore-scripts` stops package scripts: npm's documentation gives it
as not running "scripts specified in package.json files". It does not
stop npm or pnpm loading or executing anything else a file the PR head
tracks names to it. Such code runs in the regen and in the install gate
alike, inside the package manager's process or as its child, and can
read whatever that process can:

| Credential | Install gate | Regen |
| --- | --- | --- |
| CodeArtifact token | readable | readable |
| AWS session credentials | not in the environment | not in the environment |
| OIDC request variables | not in the environment | not in the environment |
| App token | absent: the job holds none | absent: in neither the environment nor `.git/config` |

So code a PR head names to npm or pnpm can read the CodeArtifact token
in both, and no other credential in either. The exposure is bounded by
who can open a PR on the repo, and the regen skips a PR whose head is a
fork.

That class is defined by how the code comes to run, not by a list of
file names: a pnpmfile and an executable a project config setting names
are examples of it, not its extent.

#### A pnpmfile

`--ignore-scripts` does not stop pnpm loading a PR head's
`.pnpmfile.cjs`, so it still runs in the regen under that flag. Its
hooks run inside the pnpm process and can read the CodeArtifact token.

In the regen it reaches no App token, and it cannot reach a later
command through a git hook, git configuration, the runner's
file-command files, sudo, a `PATH` directory, or a background process,
because it runs as a separate unprivileged user.

The pnpmfile is whichever file the pnpm that runs loads as one, not
`.pnpmfile.cjs` alone. pnpm's `pnpmfile` setting names the local
pnpmfiles, and its default differs by version: pnpm 10's documentation
gives `.pnpmfile.cjs`, and pnpm's current documentation gives
`.pnpmfile.mjs`, or `.pnpmfile.cjs` where there is no `.pnpmfile.mjs`.
pnpm 10's documentation lists the project's `pnpm-workspace.yaml` among
the places pnpm reads its settings from, so a PR head that tracks one
can set `pnpmfile` there.

Neither script passes `--ignore-pnpmfile`. With that flag pnpm 9 and 10
leave the lockfile's `pnpmfileChecksum` uncomputed, so the frozen replay
of an in-sync lockfile would fail with
`ERR_PNPM_LOCKFILE_CONFIG_MISMATCH` in every repo that has a pnpmfile.

#### An executable a project config setting names

npm's documentation gives a `.npmrc` in the root of a project as setting
config values for that project, its `git` setting as the command "to
use for git commands", and a git remote dependency as installed by
"cloning it with git". A PR head can therefore track a `.npmrc` that
sets `git` to a script it also tracks, and a manifest with a git-hosted
dependency. The regen's `npm install --package-lock-only
--ignore-scripts` then runs that script as git, as a child of the npm
process and as the same unprivileged user, where it can read the
CodeArtifact token.

### The regen confines the code a PR head names

The `rebase` job pushes with an App token, and its REST-merge pass runs
after the regen. Code that could change what a later command in the job
runs would act with that token, so the regen runs npm and pnpm where
they can change nothing a later command runs or reads.

The regen step creates `lockfile-regen`, a system user in no group but
its own, with no sudo rights, no home and no login shell, denied cron
and at. Every npm and pnpm command against a PR head runs as that user:

- in a copy of the head's tracked files with no `.git`, which that user
  owns;
- with a `PATH` of a root-owned copy of the node, npm and pnpm the job
  set up, then `/usr/bin` and `/bin`.

The regen script copies only the regenerated lockfiles back into the
checkout, as the job's own user, and writes none through a symlink.

Each route from that code to a later command is closed by what the user
cannot do, and most by a second measure that holds even were the first
to fail:

| Route | Closed by | And behind that |
| --- | --- | --- |
| A git hook | the user cannot write the checkout's `.git` | every git command in the regen step and the steps after it passes `-c core.hooksPath=/dev/null` |
| Git configuration | the user cannot write the checkout's `.git/config` | the regen script writes `.git/config` back byte for byte after each PR's regen, and the same git commands run with `GIT_CONFIG_GLOBAL=/dev/null` and `GIT_CONFIG_NOSYSTEM=1`, so no user, XDG or system configuration applies |
| The runner's file-command files | the user cannot write them | the regen process runs with `GITHUB_ENV`, `GITHUB_PATH` and `GITHUB_OUTPUT` pointed at `/dev/null` |
| sudo | the user has no sudo rights | |
| A `PATH` directory | the user can write no directory on the job's `PATH`, no entry in one, and nothing an entry resolves to | |
| A background process | every process the user owns is killed after each PR's regen, before the next git command | the user is denied cron and at, so it schedules nothing to start later |

The restored `.git/config` is why a `core.fsmonitor`, a filter driver
or a `url.*.insteadOf` written there never applies to a later git
command.

Before any PR's regen, the step checks as `lockfile-regen` that the
user cannot run sudo and cannot write `$RUNNER_TEMP`, the file-command
files, the checkout's `.git/config` or `.git/hooks`, the copied
toolchain, `/usr/bin`, `/bin`, or any of those `PATH` paths. Where it
can, or the user or the toolchain copy cannot be made, the step writes
an error and skips the pass before any PR-head code runs.

Where a process the user owns survives being killed, or `.git/config`
cannot be written back, the step deletes the checkout's `.git`, runs no
further git command and fails. That fails the job, so the REST-merge
pass does not run.

### What the regen step changes on the runner

A hosted runner image leaves `/opt`, the tool cache and several
directories on `PATH` writable by every user, which would fail the
check above on every run. The step therefore removes group and other
write from:

- `/opt` and the runner's tool cache;
- each directory on the job's `PATH`, each entry in one, each link an
  entry's resolution passes through and what it resolves to, and each
  directory above any of them, wherever `lockfile-regen` can write it.

Each is changed with everything under it but links, which are not
followed. A sticky directory, such as `/tmp`, is shared scratch that
other steps write, so it keeps its write bits, and where
`lockfile-regen` can write one among those `PATH` paths the pass is
skipped.

The step creates the `lockfile-regen` user and, with it, a group of the
same name, and adds the user to `/etc/cron.deny` and `/etc/at.deny`. It
removes none of them.

Outside the checkout and `$RUNNER_TEMP`, the step and the regen script
it runs also write:

- dasel, installed into `/usr/local/bin` the first time a PR head
  tracks a pnpm lockfile and no dasel is on `PATH`, and left there;
- npm's cache, in the home of the step's own user, wherever a regen
  installs a pinned pnpm;
- a root-owned directory the step makes as `/lockfile-regen.XXXXXX`,
  holding the toolchain copy, each pinned pnpm, and each PR's work
  directory;
- whatever code a PR head names writes as `lockfile-regen` where that
  user can write, a sticky directory such as `/tmp` included.

A PR's work directory belongs to `lockfile-regen` and holds the copy of
the head's tracked files, the `HOME` and `TMPDIR` npm and pnpm run
with, and, where `NPM_CONFIG_USERCONFIG` is set, a copy of the file it
names. Where the action configured CodeArtifact, that copy holds the
CodeArtifact token, which the user must read to resolve.

Of these, only the root-owned directory and what it holds are removed,
each from a shell exit trap: a PR's work directory and pinned pnpms
when that PR's regen ends, and the directory itself when the step ends.
A work directory or root-owned directory that cannot be removed is left
with a warning, and a step killed before its traps run removes nothing.
Nothing removes what `lockfile-regen` wrote elsewhere.

The job runs on `ubuntu-latest`, a hosted runner discarded with the
job, so none of this outlasts it. On a runner that keeps its filesystem
between jobs, all of it persists:

- the removed write bits stay removed, for every later job on that
  runner;
- the step refuses a `lockfile-regen` user it did not create, so every
  run after the one that created it writes an error and skips the
  lockfile-regen pass, wherever a gate-red PR brings it that far, until
  that user is removed;
- dasel, the npm cache and anything `lockfile-regen` wrote outside its
  work directory stay;
- a `/lockfile-regen.XXXXXX` directory a failed removal or a killed
  step left behind stays, with the copy of the CodeArtifact token in
  any work directory still in it.

## The Version PR job

In a repo that uses changesets, the `version-pr` job of
`version-pr.yml` installs the repo's dependencies before it runs
`changeset version`, so in a repo whose packages come from CodeArtifact
that install needs the credential too.

The job calls the action only where it finds a changeset pending, after
the Node and pnpm setup and before the install. It reads from the
commit the run checked out, which is on the default branch for the run
a push starts, so the manifests the install resolves and the code pnpm
loads for it, a pnpmfile included, are merged code and never a PR
head's.

The install runs with `--frozen-lockfile --ignore-scripts` and starts
without the AWS session and the OIDC request variables, as the gate and
regen processes do. The job mints its App token after the install, so
the install cannot read it. The install does read the CodeArtifact
token, which it needs to resolve.

The step after the mint runs `changesets/action`, which starts the
repo's `changeset version`, and with it code from the repo's
dependencies. Versioning needs no credential, so that command starts
without:

- the AWS session;
- the OIDC request variables;
- the runner's token, `ACTIONS_RUNTIME_TOKEN`, which the runner gives a
  JavaScript action and whose value is that of the OIDC request token;
- the App's token, which `changesets/action` holds as `GITHUB_TOKEN`
  and as its `github-token` input.

That is a statement about what the command starts with, and no more.
`changesets/action` needs the App's token itself, for the commit and
the pull request, and its own process still holds every credential
above. It runs as the same user as the command, so code that looks for
them there may find them. The command can also still read the
CodeArtifact token, through the package-manager configuration the
CodeArtifact step wrote.

A failed role assumption fails the run, since the job has no work that
goes on without the install.

## Using the action from a repo-owned workflow

Any workflow in a managed repo can call the same action. It must grant
`id-token: write` on the job that calls it, and call it between checkout
and install:

```yaml
jobs:
  e2e:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: actions/checkout@<sha> # vX.Y.Z
      - uses: ./.github/actions/codeartifact-auth
        with:
          role: ${{ vars.CODEARTIFACT_ROLE }}
      - run: pnpm install --frozen-lockfile
```

The role assumption exports the AWS session to every step after the
action, not only to the install. A later step that runs code the
workflow does not trust can be started without it, as the lockfile-regen
pass starts its script.

The action's outputs are:

| Output | Value |
| --- | --- |
| `enabled` | `'true'` when CodeArtifact was configured, `'false'` when the action no-opped |
| `registry` | the CodeArtifact registry URL the package managers were pointed at, empty when the action no-opped |
| `scope` | the npm scope routed to CodeArtifact, empty when `CODEARTIFACT_ROLE` names no scope or the action no-opped |

## Threat model

Target repos are private, in a GitHub Team or Enterprise/EMU
organization, and every PR comes from an organization member. Public
repos that accept fork PRs do not use CodeArtifact.

- The configured endpoint is the allowlist: the action authenticates to
  that endpoint and no other, so a PR that redirects the registry to an
  attacker-controlled host receives no credentials.
- Role ARNs are not secrets; the IAM trust policy is the control.
- The minted token is masked in the log before it can reach any output
  line, and never enters the working tree at all — the action writes
  it to `$RUNNER_TEMP`, which the runner creates and wipes per job, and
  the lockfile-regen pass's copy of it sits in a directory of its own
  under `/`. The can't-be-committed property is therefore structural,
  not asserted: there is no in-tree path to get it wrong.
- That copy is outside `$RUNNER_TEMP`, so the runner's per-job wipe
  does not remove it. The regen step removes it, and a step killed
  before it does, or whose removal fails, leaves the token on a runner
  that keeps its filesystem.
- The `role` input reaches the shell as an environment variable, never
  interpolated into a `run:` body, so a crafted variable value cannot
  inject shell.
- Ephemeral GitHub-hosted runners are assumed. On a **self-hosted**
  runner, `$RUNNER_TEMP` is cleaned per job by the runner itself, but
  the machine is shared across jobs and repos in a way a hosted runner
  is not; a self-hosted fleet needs its own review of who can read the
  work directory while a job is live.

## Verifying

`.github/scripts/test-codeartifact-auth.sh` is a self-test that runs the
script's `parse` and `configure` subcommands against throwaway git repos
with a stubbed `aws` binary — no AWS account and no runner needed:

```bash
bash .github/scripts/test-codeartifact-auth.sh
```
