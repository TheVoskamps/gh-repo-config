# Sweeper template runbook

The public template repo `TheVoskamps/gh-repo-config-sweeper-template`,
from which each managed org creates its private sweeper repo, is
publish output of this repo's `template/`: on every release,
`.github/workflows/release.yml`'s `publish-template` job pushes the
commit `git subtree split --prefix=template` makes to the template
repo's `main`, so that repo holds `template/`'s contents at its root and
nothing else. Nobody edits it by hand, and the release tarball does not
carry it.

A sweeper repo takes two things from two places. The operator scripts
and the example config come by git from the template repo:
`consumer-init.sh` creates the sweeper repo from it, and
`sync-upstream.sh` later merges it in over the `upstream` remote. The
converger and its payloads come as attested release tarballs from
`TheVoskamps/gh-repo-config`: `consumer-init.sh` places
`.github/workflows/sweep.yml` from one, and from the first sweep on the
converger keeps that file current. The template never tracks
`gh-repo-config.json`, so a template merge never touches the org's
config.

The template repo is never itself a sweeper repo: TheVoskamps adopts it
into a private repo like any other org, so the pin and the update
policy of the org that publishes the template stay private.

## Constraints on the template repo

These hold for `TheVoskamps/gh-repo-config-sweeper-template` as long as
it is published. The key, the rulesets and the property value are the
repo's own, and an adopter's copy inherits none of them.

### It is publish output nobody edits by hand

Every file the template repo carries lands in each adopter's copy, so it
holds `template/`'s content and nothing else. A change to that content
is made under `template/` in this repo and reaches the template repo
with the next release. Nothing else is committed or pushed to it.

### The publish key is its only deploy key

`release.yml` pushes with a write deploy key whose private half is the
`TEMPLATE_DEPLOY_KEY` Actions secret of `TheVoskamps/gh-repo-config`.
No second deploy key is added. The `publish-only` ruleset bypasses for
the `DeployKey` actor type, which covers every deploy key on the repo,
so a second key would share the publish key's write path. GitHub's REST
reference for "Create a repository ruleset" states this of a bypass
actor's `actor_id`: "Required for `Integration`, `RepositoryRole`,
`Team`, and `User` actor types. ... If `actor_type` is `DeployKey`, this
should be null." A deploy-key bypass names no key, so it names them all.

### Two rulesets guard the default branch

A bypass actor skips every rule in its ruleset, and the rules of all
rulesets on a branch aggregate, so the split is what lets the deploy key
create and update `main` but never delete or rewrite it:

- `publish-only` blocks creation and update of the branch for everyone
  but a deploy key, its one bypass actor.
- `protect-history` blocks deletion and non-fast-forward pushes for
  everyone, the deploy key included: it has no bypass actor.
  `release.yml` never force-pushes, so each publish is a fast-forward of
  the previous one, and this ruleset turns anything else into a failed
  job rather than rewritten history consumers have merged.

The rules of both apply to `main` when this lists `creation`, `update`,
`deletion` and `non_fast_forward`:

```bash
gh api repos/TheVoskamps/gh-repo-config-sweeper-template/rules/branches/main
```

### It stays `opt-out`

The repo keeps the value `opt-out` in the org custom property
`gh-repo-config-mode`, whatever the org default, so TheVoskamps' own
sweep never manages it:

```bash
gh api -X PATCH /orgs/TheVoskamps/properties/values \
  -f "repository_names[]=gh-repo-config-sweeper-template" \
  -f "properties[][property_name]=gh-repo-config-mode" \
  -f "properties[][value]=opt-out"
```

## Adopt the template in an org

Run as an owner of the adopting org. `acme` stands for that org's login
throughout, including in the Claude Code commands and URLs, where no
shell variable expands. Set `ORG` once, in the shell every command below
runs in:

```bash
ORG=acme
```

### 1. Create the sweeper repo

Fetch `consumer-init.sh` from the template and run it from the
directory the clone should land in:

```bash
gh api -H "Accept: application/vnd.github.raw" \
  repos/TheVoskamps/gh-repo-config-sweeper-template/contents/scripts/consumer-init.sh > consumer-init.sh
bash consumer-init.sh -o "$ORG"
cd gh-repo-config-sweeper
```

It creates `$ORG/gh-repo-config-sweeper` from the template, private,
clones it, adds the template as `upstream` and merges `upstream/main`
once with `--allow-unrelated-histories`, so later template merges have
a merge base, then creates `gh-repo-config.json` from
`gh-repo-config.example.json`, commits it, and pushes. It then
downloads the converger release, verifies its attestation before
unpacking it, commits the release's sweep workflow to
`.github/workflows/sweep.yml` on the default branch, pushes, and
disables the workflow, so no tick runs before the Apps, secrets and
properties are in place. The name is the convention, and `-n` changes it; the visibility is
not optional, and the script offers no flag for it. `-p <tag>` pins a
release, as its `vX.Y.Z` tag: it is written into `gh-repo-config.json`
as `version-pin` and is the release the workflow comes from. Without
it the config carries no pin and the latest release is used. A repo
created from the template by hand, in the GUI or with
`gh repo create --template`, has no `upstream` remote and no merge
base, and `scripts/sync-upstream.sh` refuses it later.

### 2. Register the two Apps

Run each `gh-create-app` command from the root of the clone, in Claude
Code. At the install step, install the App on **All repositories**.
Every sweep checks both installations' grants before it reads any repo
and stops on a shortfall naming each missing permission, so a permission
left out here costs a failed first run rather than a half-converged org.

An org that already has a PR-automation App reuses it rather than
registering a second: it registers the converger App, then follows
"Reusing an existing PR-automation App" in place of "Registering a
PR-automation App".

The converger App, with **Custom** permissions `Administration: write`,
`Contents: write`, `Pull requests: write`, `Workflows: write`,
`Checks: read`, `Commit statuses: read`, `Code scanning alerts: write`,
`Organization administration: read`,
`Organization custom properties: write`, `Metadata: read`:

```text
/github-setup:gh-create-app --scope=org --owner=acme --app-name=acme-repo-config-converger --permissions=custom --secret-scope=organization --app-id-secret=CONVERGER_APP_CLIENT_ID --app-key-secret=CONVERGER_APP_PRIVATE_KEY --metadata-path=docs/github-app-converger.md
```

The skill stores the numeric App ID in the secret it is given for it,
and step 3 overwrites that secret with the Client ID.

Each `--metadata-path` is relative to the root of the sweeper clone the
skill runs in. There it writes, uncommitted, a record of the App it
registered: the slug, App ID, settings and install URL, and the
permissions granted. Each record describes the adopter's own App and
lives in the adopter's sweeper repo. The converger record's path is also
the one this repo keeps its own converger App's record under, and
nothing the runbook runs writes to this repo.

#### Registering a PR-automation App

The PR-automation App, with **Custom** permissions `Contents: write`,
`Pull requests: write`, `Workflows: write`, `Issues: write`,
`Actions: read`, `Checks: read`, `Commit statuses: read`,
`Metadata: read`:

```text
/github-setup:gh-create-app --scope=org --owner=acme --app-name=acme-pr-automations --permissions=custom --secret-scope=organization --app-id-secret=AUTOMERGE_APP_CLIENT_ID --app-key-secret=AUTOMERGE_APP_PRIVATE_KEY --metadata-path=docs/github-app-pr-automation.md
```

`consumer-init.sh` wrote `gh-repo-config.json` with a placeholder, in
angle brackets, wherever one of the org's App slugs goes. Replace each
placeholder with the slug of the App it stands for, as that App's record
gives it. The file then reads:

```json
{
  "sweeper-update-policy": "manual",
  "converger-identity": {
    "app-name": "acme-repo-config-converger"
  },
  "dependabot-identity": {
    "app-name": "dependabot"
  },
  "pr-automation-identity": {
    "app-name": "acme-pr-automations",
    "app-client-id-secret": "AUTOMERGE_APP_CLIENT_ID",
    "app-private-key-secret": "AUTOMERGE_APP_PRIVATE_KEY",
    "bot-slug": "acme-pr-automations[bot]"
  }
}
```

`converger-identity` and `dependabot-identity` are both required, and a
sweep fails on a config that lacks either:

- In `converger-identity`, `app-name` is the slug of the converger App,
  the App the sweep runs as.
- In `dependabot-identity`, `app-name` is the slug of the App that opens
  Dependabot's pull requests. On github.com that is `dependabot`, which
  the file already holds.

The sweep lets only the Apps these keys name create and push to the
branches whose pull requests merge unattended, so it checks the names
before it reads any repo. A placeholder left in the file fails that
check.

Commit the file with the two App records the skill wrote:

```bash
git add gh-repo-config.json docs/github-app-converger.md docs/github-app-pr-automation.md
git commit -m "Name the org's Apps and record both"
git push origin HEAD
```

#### Reusing an existing PR-automation App

No `gh-create-app` command runs for a reused App, so nothing writes a
`docs/github-app-pr-automation.md`. The existing App qualifies when
both of these hold:

- It is installed on the org on **All repositories**, with the
  permissions "Registering a PR-automation App" lists.
- The org secrets holding its Client ID and its private key exist in
  both org secret stores, Actions and Dependabot, each visible to all
  repositories. Secrets that already meet this need no change;
  otherwise set them with the PR-automation `gh secret set` commands
  below, under the names the config gives.

Replace the placeholders in `gh-repo-config.json` as "Registering a
PR-automation App" describes, with the existing App's values under
`pr-automation-identity` in place of that example's. `app-name` is its
slug, and `bot-slug` is the git identity its rebase commits carry.
`app-client-id-secret` and `app-private-key-secret` are the names of the
org secrets holding its Client ID and private key: `consumer-init.sh`
wrote `AUTOMERGE_APP_CLIENT_ID` and `AUTOMERGE_APP_PRIVATE_KEY` there,
so change them where the existing App's secrets go by other names. With
the PR-automation placeholder left in place, the sweep stops before
reading a repo, reporting an App of that name as not installed.

Commit the edited config with the converger App's record, the only one
the skill wrote:

```bash
git add gh-repo-config.json docs/github-app-converger.md
git commit -m "Name the org's Apps and record the converger App"
git push origin HEAD
```

### 3. Set the four org secrets

Each Client-ID secret holds the App's **Client ID**, read off the App's
settings page at
`https://github.com/organizations/acme/settings/apps/<app slug>`, never
its numeric App ID: every workflow mints through
`actions/create-github-app-token`'s `client-id:` input. Each private-key
secret holds the `.pem` the App's settings page generated.

The converger App's pair, in the Actions store, visible to the sweeper
repo:

```bash
gh secret set CONVERGER_APP_CLIENT_ID --org "$ORG" --app actions \
  --visibility selected --repos gh-repo-config-sweeper \
  --body "<converger App Client ID>"
gh secret set CONVERGER_APP_PRIVATE_KEY --org "$ORG" --app actions \
  --visibility selected --repos gh-repo-config-sweeper \
  < "<path to the converger App .pem>"
```

The PR-automation App's pair must exist in **both** org secret stores,
Actions and Dependabot, each with all-repositories visibility:

```bash
gh secret set AUTOMERGE_APP_CLIENT_ID --org "$ORG" --app actions \
  --visibility all --body "<PR-automation App Client ID>"
gh secret set AUTOMERGE_APP_CLIENT_ID --org "$ORG" --app dependabot \
  --visibility all --body "<PR-automation App Client ID>"
gh secret set AUTOMERGE_APP_PRIVATE_KEY --org "$ORG" --app actions \
  --visibility all < "<path to the PR-automation App .pem>"
gh secret set AUTOMERGE_APP_PRIVATE_KEY --org "$ORG" --app dependabot \
  --visibility all < "<path to the PR-automation App .pem>"
```

### 4. Define the org custom properties

The sweep needs every property below but
`gh-repo-config-tag-on-version-merge`, which is optional.

`gh-repo-config-mode` is a single-select over `opt-in` / `opt-out`,
defined with `required: true` and a schema `default_value`. It must be
required, for the reason `docs/repo-selection.md` → "Provisioning
contract" gives. And it must carry a default, because without one
every repo lacking a value of its own reads as unmanaged: an
all-unmanaged tick that looks exactly like a healthy one. The sweep exits non-zero on that
state rather than reporting it quietly. The org-wide default lives in
this property's own schema; `opt-out` starts the org with nothing
managed but the repos flagged `opt-in`:

```bash
gh api -X PUT "/orgs/$ORG/properties/schema/gh-repo-config-mode" \
  -f value_type=single_select \
  -F required=true \
  -f default_value=opt-out \
  -f "allowed_values[]=opt-in" \
  -f "allowed_values[]=opt-out"
```

`gh-repo-config-version` is the string stamp the converger writes on
each repo it converges:

```bash
gh api -X PUT "/orgs/$ORG/properties/schema/gh-repo-config-version" \
  -f value_type=string
```

`gh-repo-config-repo-file-hash` is the string stamp the converger writes
beside it, holding the hash of the repo's own settings file,
`.github/gh-repo-config.json`. It carries no default and is not
required, since a repo with no settings file has it unset. A sweep on an
org without it fails before reading any repo, dry run included:

```bash
gh api -X PUT "/orgs/$ORG/properties/schema/gh-repo-config-repo-file-hash" \
  -f value_type=string
```

`gh-repo-config-private-code-security` is a single-select over
`enable` / `leave-as-is`, defined with `required: true` and a schema
`default_value`, as `gh-repo-config-mode` is. It decides
whether the sweep turns Code Security on, and only on a private or
internal repo, where GitHub bills it per active committer; a public
repo ignores it. Without the property, or without its default, the
sweep still acts on a repo's own value, so a private repo set to
`enable` has Code Security turned on, and billed. It turns Code
Security on in no private repo that has no value of its own, leaves
each of those unstamped, and exits non-zero. `leave-as-is` starts the
org with nothing enabled but the repos flagged `enable`:

```bash
gh api -X PUT "/orgs/$ORG/properties/schema/gh-repo-config-private-code-security" \
  -f value_type=single_select \
  -F required=true \
  -f default_value=leave-as-is \
  -f "allowed_values[]=enable" \
  -f "allowed_values[]=leave-as-is"
```

A repo's own value overrides the default:

```bash
gh api -X PATCH "/orgs/$ORG/properties/values" \
  -f "repository_names[]=<repo>" \
  -f "properties[][property_name]=gh-repo-config-private-code-security" \
  -f "properties[][value]=enable"
```

Flag the sweeper repo `opt-in`. The sweep converges only managed repos,
so an unmanaged sweeper repo never has its own sweep workflow
converged:

```bash
gh api -X PATCH "/orgs/$ORG/properties/values" \
  -f "repository_names[]=gh-repo-config-sweeper" \
  -f "properties[][property_name]=gh-repo-config-mode" \
  -f "properties[][value]=opt-in"
```

`gh-repo-config-tag-on-version-merge` is optional, and the sweep neither
reads nor writes it. It is a `true_false` property that opts a repo into
having each change to `version` in its root `package.json` on its
default branch tagged `v<version>`. An org that leaves it undefined has
no repo tagged, and it can be defined at any later time.

### 5. Enable the sweep workflow

`consumer-init.sh` left it disabled; with the Apps, secrets and
properties in place it can run:

```bash
gh workflow enable sweep.yml --repo "$ORG/gh-repo-config-sweeper"
```

### 6. Trigger the first sweep

Dry run first, and watch it to the end:

```bash
gh workflow run sweep.yml --repo "$ORG/gh-repo-config-sweeper" -f dry-run=true
gh run watch --repo "$ORG/gh-repo-config-sweeper"
```

Then the real run:

```bash
gh workflow run sweep.yml --repo "$ORG/gh-repo-config-sweeper"
```

The dry run's summary header names the declared default, `opt-out`, and
lists `gh-repo-config-sweeper` as the only converge candidate. A header
reporting `gh-repo-config-mode` undefined or without a default is a
failed step 4, and so is a run that ends on
`Code Security control not provisioned: …`, which names
`gh-repo-config-private-code-security` as undefined or without a
default, and one that fails before any header on
`Sweep failed: Org custom property gh-repo-config-repo-file-hash is not defined on acme.`

The dry run also exercises both App preflights. The workflow's "Check
converger App permissions" step fails before the sweep starts when the
converger App's installation grants less than the sweep requires, and
the sweep itself fails before reading any repo when the PR-automation
App is not installed on the org or its installation lacks a permission
the fanned-out workflows need. Either message names the permissions to
grant and the settings page to grant them on. Grant them, accept the
updated permissions on the App's installation as an org owner, and
re-run; until that acceptance the installation keeps its old grant and
the run fails the same way.

The dry run checks the App names in `gh-repo-config.json` too, before
it reads any repo. A failed step 2 shows as one of these:

- `Sweep failed: org config "converger-identity.app-name" is "<name>", but the sweep runs as the App "<slug>".`
  The name is not the converger App's slug, as when its placeholder was
  never replaced.
- `Sweep failed: The PR-automation App <name> is not installed on acme.`
  The name under `pr-automation-identity` is not the slug of an App
  installed on the org, as when its placeholder was never replaced.
- `Sweep failed: org config "<key>.app-name": "<name>" does not resolve to an App ID, …`
  The name under that key is not an App's slug.

Correct the name in `gh-repo-config.json` and push the change to the
default branch. With the workflow enabled, that push starts a sweep run
of its own, and one that writes. To dry-run the correction before any
run writes, push it to another branch and dispatch the dry run there
with `--ref <branch>`: a dry run reads the config at the commit it was
dispatched on.
