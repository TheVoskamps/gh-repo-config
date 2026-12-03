# GitHub App: `thevoskamps-repo-config-converger`

The TheVoskamps org's sweep runs as the GitHub App
**`thevoskamps-repo-config-converger`** rather than the default
`GITHUB_TOKEN`. Its sweeper workflow mints a short-lived installation
token per run from the Client ID and private key stored in secrets;
there is no long-lived token to rotate.

This document is the checked-in record of that App.

## Identity

| Field | Value |
| --- | --- |
| App name (slug) | `thevoskamps-repo-config-converger` |
| App ID | `4319606` |
| Owner | `TheVoskamps` |
| Scope | `organization` |
| Settings / install URL | `https://github.com/organizations/TheVoskamps/settings/apps/thevoskamps-repo-config-converger` |
| Recorded | `2026-07-16` |

No webhook is configured: the App is used only for minting installation
tokens in CI, not for receiving event deliveries.

## Required permissions

The sweep requires these of the App's installation, and refuses to run
against one granting less. A granted level above the required one
satisfies it.

| Settings-page section | Permission | Level |
| --- | --- | --- |
| Repository | Metadata | Read-only |
| Repository | Contents | Read and write |
| Repository | Workflows | Read and write |
| Repository | Pull requests | Read and write |
| Repository | Checks | Read-only |
| Repository | Commit statuses | Read-only |
| Repository | Administration | Read and write |
| Repository | Code scanning alerts | Read and write |
| Organization | Administration | Read-only |
| Organization | Custom properties | Read and write |

## Secrets

The App's Client ID and private key are stored as `organization`
secrets:

| Secret | Holds | Read by |
| --- | --- | --- |
| `CONVERGER_APP_CLIENT_ID` | the App's Client ID | the sweeper workflow's token mint and permission preflight |
| `CONVERGER_APP_PRIVATE_KEY` | the App's PEM private key | the same two steps, and no other |

The sweeper workflow, `.github/workflows/sweep.yml` on the org's sweeper
repo, is the one workflow that reads these secrets, and it provisions
neither: both must exist under those names before its first run.

`CONVERGER_APP_CLIENT_ID` holds the Client ID, never the numeric App ID.
The two are distinct values and neither is derivable from the other:
read the Client ID off the App's settings page and set the secret by
hand.

## Key rotation

The private key is never committed and never printed to logs. To rotate
it, generate a new private key in the App's settings, update the
`CONVERGER_APP_PRIVATE_KEY` secret, then delete the old key in the App's
settings.

## When a preflight fails

An App's permissions change only through the GitHub web UI, so the sweep
cannot repair a shortfall. It checks both Apps before it reads any repo,
under a dry run too, and a shortfall in either stops the whole run: no
PR is opened, no setting changed, nothing stamped.

### The converger App

The sweeper workflow's "Check converger App permissions" step fails, and
the job stops before "Run sweep". What its log says decides what to do:

- **`The converger App <slug> lacks permissions the sweep needs on
  <org>:`** — each line after it names one missing permission as the
  settings page words it, such as
  `Repository permissions > Commit statuses: Read-only (needs Read-only, granted none)`,
  followed by the App's permissions settings URL. Grant the permissions
  there, then accept the updated permissions on the App's installation
  as an org owner, and re-run the workflow. Until that acceptance the
  minted token keeps the old grant and the step keeps failing.
- **`Preflight failed: …`** — the check could not read the installation.
  A response GitHub refused carries its HTTP status and GitHub's own
  message. Check that `CONVERGER_APP_CLIENT_ID` holds this App's Client
  ID and `CONVERGER_APP_PRIVATE_KEY` a key the App's settings page still
  lists.

### The PR-automation App

The "Run sweep" step fails with `Sweep failed: …` before any repo is
read. The check covers the App the fanned-out `auto-enable-automerge`
and `auto-rebase-prs` workflows run as: the one `pr-automation-identity`
names in the sweeper repo's `gh-repo-config.json`, and
`thevoskamps-pr-automations` when that key is absent.

- **`The PR-automation App <slug> is not installed on <org>.`** —
  install the App on the org with access to all repositories, then
  re-run. When the App is installed under another slug, correct
  `pr-automation-identity.app-name` instead.
- **`The PR-automation App <slug> on <org> lacks permissions its
  workflows need:`** — each line after it names one shortfall as
  `<permission>: <granted, or none> (need <required>)`. Grant them on
  the App's settings page under "Permissions & events", then accept the
  updated permissions on the installation as an org owner, and re-run.
  Until that acceptance the installation keeps its old grant and the
  check keeps failing.

The check reads the org's installation of the App and not the
repositories that installation covers, so an App installed on a selected
set that omits a managed repo passes it. Keep the App installed on all
repositories.
