/**
 * The selection-loop walking skeleton (issue #13, slice 2), plus the
 * merge pass that makes fan-out runs unattended end to end (issue #24).
 *
 * Reads the org custom properties that drive the sweep, applies the
 * precedence table + version, config-hash, settings-hash and
 * `dependabot.yml` skip to every repo, converges each due repo, and
 * re-stamps the converged repos with the current release version and the
 * org config file's hash, so a newer release or a changed config file
 * makes every managed repo due again.
 * Each managed repo's own settings file is read before its decision. Its
 * hash is a second stamp, so an edit to one repo's file makes that repo
 * alone due, and the settings read are the ones its converge renders. Its
 * file list is read before its decision too, since a repo whose
 * `dependabot.yml` is not the one its converge would render is due whatever
 * its stamps say. A repo whose settings file cannot be read or is invalid,
 * or whose default branch or file list cannot be read in full, is failed
 * there and then: nothing is written to it and its open converger PR is not
 * merged.
 * A due repo's old version stamp is cleared before its first write, so a
 * repo carries one only while the converge that stamp names is complete.
 * The settings-file stamp is left in place, since a repo without a version
 * stamp is due whatever its settings-file stamp says.
 * `runSweep`'s `converge` step is an injectable callback — the
 * function itself stays convergence-agnostic and tests supply their own
 * stub. `runSweepFromEnv` wires in the real converge step (issue #14,
 * `convergeRepoFiles` in `./converge/writer.js`), which renders this
 * slice's payload set and opens/updates one PR per repo. GHAS toggles
 * (issue #15), CodeQL default-setup, and the `protect-main` ruleset
 * (issue #16) all wire in the same way.
 *
 * Independent of the skip decision, every *managed* repo whose settings
 * file and file list were read also gets a merge pass: list the converger
 * App's own open PRs on that repo and settle each, merging the green ones
 * it may. A repo
 * can have an unmerged converger PR sitting open regardless of whether it's
 * due for a new convergence this tick, so the merge pass runs over every repo whose
 * decision is `converge` or `skip-current` — not just the ones
 * selected for `converge` this tick. Unmanaged (`skip-unmanaged`)
 * repos are never probed at all, their settings file included: the
 * converger has no business on a repo selection ruled out — whether by its own `opt-out` value or by
 * an `opt-out` default it never overrode — so scoping is explicit in
 * the iteration rather than resting on the author filter alone. Two
 * kinds of PR the merge pass leaves alone however green they are, both
 * settled as `awaiting-human` before a single check is read: on the
 * sweeper repo under `sweeper-update-policy: manual`, one touching the
 * sweeper workflow itself is reserved for a human (issue #92,
 * {@link sweeperHumanApprovalPaths}); and on any repo, a DRAFT one.
 * Those are the two locks on the anchor path — `writer.ts` has already
 * opened that PR as a draft, which is what also stops GitHub's own
 * native auto-merge, a mechanism this pass has no say over — and the
 * draft half additionally covers a PR a maintainer drafts by hand,
 * which the reservation never sees. Nor does the pass merge a PR whose
 * head this tick's file convergence meant to close or replace and did not,
 * or the PR on the converge branch of a repo that was not due
 * ({@link settlePullRequest}).
 *
 * The GHAS / merge-button settings convergence step (issue #15) is
 * pure API mutations (no files, no PR) and runs alongside the file
 * converge step, in the same `converge`-decision branch: both are
 * gated on the same skip decision, since both are things this
 * release's convergence is responsible for landing. The CodeQL
 * default-setup convergence step (issue #16) is a third such
 * pure-API concern in that same branch. The label convergence step, which
 * creates the label the PR-automation workflows read, is another pure-API
 * concern in that branch, and so is the `protect-automerge-branches`
 * ruleset convergence step, which requires no status check and so waits for
 * no PR.
 *
 * The `protect-main` ruleset convergence step (issue #16) is different:
 * it runs in a SEPARATE pass AFTER the merge pass, because it must not
 * require a status-check context whose producing workflow is not yet on
 * the target's default branch (the phantom-check guard). Per
 * repo per tick: file render/PR -> merge pass -> the ruleset step runs
 * only once the repo's file convergence has reached the default branch
 * (file convergence was a no-op, or the PR it wrote merged this tick).
 * A repo whose file PR is still open, or where the merge pass merged some
 * other converger-authored PR, is DEFERRED (ruleset skipped) and
 * NOT stamped this tick; the next tick retries. This ordering gate
 * applies only when a ruleset step is injected — without one, every repo
 * whose converge steps in that branch all succeeded is stamped,
 * less a repo whose merge pass threw and a private repo left unstamped
 * because its `gh-repo-config-private-code-security` value did not resolve.
 *
 * Last, after stamping, the stale `/language:*` CodeQL configuration
 * deletion runs over every managed repo whose settings file and file list
 * were read, due or not. It is cleanup, so it neither fails a repo nor
 * withholds a stamp: an error is a warning on that repo, and the next
 * sweep tries again. Running
 * after the merge pass, it sees a `codeql.yml` a converger PR put on the
 * default branch this tick; a dry run, which merges nothing, tells it which
 * PRs the real run would have merged. A stamp write that throws outright
 * still fails the sweep, once the deletion has run.
 */
import {
  normalizeDefaultMode,
  normalizeMode,
  resolveManaged,
  type DefaultMode,
} from "./config/selection.js";
import { decideRepo, formatStamp, type RepoAction } from "./stamp/decide.js";
import {
  OrgPropertiesClient,
  PartialStampError,
  PROPERTY_NAMES,
  type DefaultModeProvenance,
  type DefaultModeRead,
  type OrgPropertiesClientOptions,
  type RepoPropertyValues,
} from "./github/properties.js";
import {
  MergeClient,
  type MergeAttemptResult,
  type MergeClientOptions,
  type NewCommitResult,
  type OpenPullRequest,
} from "./github/merge.js";
import { ContentsClient, type ContentsClientOptions } from "./github/contents.js";
import {
  CONVERGE_BRANCH,
  convergeRepoFiles,
  dependabotYmlIsCurrent,
  describeDiscardedCommits,
  type ConvergeResult,
} from "./converge/writer.js";
import { readOrgCommunityFiles } from "./converge/community.js";
import {
  sweeperHumanApprovalPaths,
  sweeperPolicyReleasesHold,
  type CommunityFileContent,
  type SweeperOptions,
} from "./converge/files.js";
import { RepoSettingsClient, type RepoSettingsClientOptions } from "./github/settings.js";
import {
  convergeGhasSettings,
  type GhasConvergeResult,
  type PrivateCodeSecurity,
} from "./converge/ghas.js";
import { CodeScanningClient, type CodeScanningClientOptions } from "./github/code-scanning.js";
import {
  convergeDefaultSetup,
  deleteStaleConfigurations,
  type DefaultSetupConvergeResult,
  type PreviewedMerge,
  type StaleConfigurationsResult,
} from "./converge/default-setup.js";
import {
  LabelsClient,
  convergeDoNotMergeLabel,
  type LabelConvergeResult,
  type LabelsClientOptions,
} from "./github/labels.js";
import { RulesetsClient, type RulesetsClientOptions } from "./github/rulesets.js";
import {
  AUTOMERGE_RULESET_NAME,
  RULESET_NAME,
  convergeProtectAutomergeBranches,
  convergeProtectMainRuleset,
  type AppBypass,
  type RulesetConvergeResult,
} from "./converge/ruleset.js";
import {
  assertConvergerIdentity,
  assertPrAutomationPermissions,
  requireAppId,
} from "./converge/app-permissions.js";
import { DEFAULT_PR_AUTOMATION_IDENTITY, type OrgRenderOptions } from "./converge/render.js";
import {
  assertVersionPinSatisfied,
  parseSweeperRepo,
  readOrgConfig,
  type SweeperUpdatePolicy,
} from "./config/org-config.js";
import { readRepoConfig, type RepoConfig, type RepoConfigRead } from "./config/repo-config.js";
import { CURRENT_VERSION } from "./version.js";

/** One repo's outcome in a sweep run. */
export interface SweepRepoResult {
  readonly repo: string;
  readonly action: RepoAction;
  readonly reason: string;
}

/** One repo's file-convergence outcome, keyed by repo name. */
export interface SweepConvergeResult {
  readonly repo: string;
  readonly result: ConvergeResult;
}

/** One repo's GHAS/merge-button settings-convergence outcome, keyed by repo name. */
export interface SweepGhasResult {
  readonly repo: string;
  readonly result: GhasConvergeResult;
}

/** One repo's CodeQL default-setup convergence outcome, keyed by repo name. */
export interface SweepDefaultSetupResult {
  readonly repo: string;
  readonly result: DefaultSetupConvergeResult;
}

/**
 * Pairs a {@link StaleConfigurationsResult} with its repo, which the result
 * does not name, so {@link SweepReport.staleConfigurationsResults} can list
 * many repos. A repo whose deletion step threw still has an entry, with the
 * error as its warning.
 */
export interface SweepStaleConfigurationsResult {
  readonly repo: string;
  readonly result: StaleConfigurationsResult;
}

/**
 * Pairs a {@link LabelConvergeResult} with its repo, which the result does
 * not name, so {@link SweepReport.labelResults} can list many repos. A repo
 * whose label step threw has no entry and is in {@link SweepReport.failed}.
 */
export interface SweepLabelResult {
  readonly repo: string;
  readonly result: LabelConvergeResult;
}

/**
 * How the merge pass of a real run would settle the PR its file convergence
 * would open on a repo, as a dry run previews it. It is no
 * {@link MergeAttemptResult}, since a PR nobody has opened has no
 * {@link OpenPullRequest} to carry, so its repo is what identifies it.
 */
export interface SweepWouldOpenResult extends NewCommitResult {
  readonly repo: string;
}

/** The convergence outcome of one of a repo's rulesets, keyed by repo name. */
export interface SweepRulesetResult {
  readonly repo: string;
  readonly result: RulesetConvergeResult;
}

/** The full result of a sweep run, for logging and CI assertions. */
export interface SweepReport {
  readonly org: string;
  readonly version: string;
  readonly defaultMode: DefaultMode;
  /**
   * Where {@link defaultMode} came from (issues #67, #68).
   * {@link defaultMode} alone cannot distinguish an org that genuinely
   * declared `opt-out` from one whose `gh-repo-config-mode` property was
   * never provisioned with a `default_value`, since both resolve to the
   * fail-safe `opt-out`. `defined-no-value` and `not-defined` are both
   * anomalous — the required-with-default contract is unmet — and are
   * what the `sweep` CLI subcommand exits non-zero on (see
   * {@link describeDefaultModeProvenanceFailure}).
   */
  readonly defaultModeProvenance: DefaultModeProvenance;
  /**
   * Where the `gh-repo-config-private-code-security` schema default came
   * from. Either no-value provenance resolves every private repo with no
   * value of its own to `leave-as-is`, leaves it unstamped (see
   * {@link codeSecurityUnstamped}), and is what the `sweep` CLI
   * subcommand exits non-zero on (see
   * {@link describePrivateCodeSecurityProvenanceFailure}).
   */
  readonly privateCodeSecurityProvenance: DefaultModeProvenance;
  /**
   * Private repos whose converge steps, ruleset included, all succeeded
   * but that were not stamped, because they carry no
   * `gh-repo-config-private-code-security` value of their own and the
   * property has no schema default. Not
   * failures: the next tick after the property is provisioned converges
   * and stamps them.
   */
  readonly codeSecurityUnstamped: readonly string[];
  /** `true` when no stamping was performed (see {@link SweepOptions}). */
  readonly dryRun: boolean;
  readonly results: readonly SweepRepoResult[];
  /**
   * Repos whose converge steps succeeded and that were selected for
   * stamping (in dry-run, "would have been stamped"; otherwise identical
   * to `stamped` unless a mid-batch stamp write failed partway — see
   * {@link stamped}). Excludes the repos withheld from the stamp:
   * {@link rulesetDeferred}, {@link rulesetUnknown} and
   * {@link codeSecurityUnstamped}.
   */
  readonly converged: readonly string[];
  /**
   * Per-repo file-convergence outcome (which files changed, whether a PR
   * was opened, updated, or left unchanged and its number/url, or
   * `noop: true` when there was no diff to write, plus the obsolete PR
   * closed for that reason, if any) for every repo whose
   * `converge` step returned a {@link ConvergeResult}, including one a
   * later step failed or withheld from the stamp.
   * `runSweepFromEnv`'s real converge step (issue #14,
   * {@link convergeRepoFiles}) always returns one; a test stub that
   * returns nothing simply contributes no entry here. This is what lets
   * a sweep run's report surface what became of each repo's converger PR,
   * rather than only whether convergence succeeded.
   */
  readonly convergeResults: readonly SweepConvergeResult[];
  /**
   * Per-repo GHAS / merge-button settings-convergence outcome (issue
   * #15) — which settings changed, were already converged, or were
   * skipped (and why) — for every repo whose `convergeGhas` step ran.
   * Mirrors `convergeResults`' per-repo shape but for the pure-API
   * settings concern rather than the file-write concern.
   */
  readonly ghasResults: readonly SweepGhasResult[];
  /**
   * Per-repo CodeQL default-setup convergence outcome (issue #16) — a
   * pure-API mutation run alongside the file/GHAS converge steps: driven
   * to `not-configured`, already-converged, or skipped (feature/plan
   * unavailable). Only present for repos whose `convergeDefaultSetup`
   * step ran.
   */
  readonly defaultSetupResults: readonly SweepDefaultSetupResult[];
  /**
   * Per-repo label-convergence outcome: whether the sweep created the label
   * (under `dryRun`, would have) or found it there. Only present for repos
   * whose `convergeLabel` step returned a result. This lets a caller name
   * the repos that gained the label, which {@link converged} and
   * {@link stamped} do not tell apart from those that already had it.
   */
  readonly labelResults: readonly SweepLabelResult[];
  /**
   * Per-repo `protect-automerge-branches` ruleset convergence outcome —
   * created / updated / unchanged. Only present for repos whose
   * `convergeAutomergeRuleset` step returned a result, which includes repos
   * in {@link SweepReport.rulesetDeferred}: this ruleset does not wait for
   * the file PR.
   */
  readonly automergeRulesetResults: readonly SweepRulesetResult[];
  /**
   * Per-repo `protect-main` ruleset convergence outcome (issue #16) —
   * created / updated / unchanged / org-governed, plus any uninstalled
   * bypass Apps and whether `code_quality` was skipped. Only present for
   * repos whose ruleset step ran this tick — a repo whose file PR did
   * not merge yet is deferred (see {@link SweepReport.rulesetDeferred}),
   * so it contributes no entry here.
   */
  readonly rulesetResults: readonly SweepRulesetResult[];
  /**
   * Repos whose `protect-main` ruleset step was deferred this tick
   * because the default branch is not known to hold this tick's files:
   * their file convergence PR has not merged (checks pending), or the
   * merge pass merged another converger-authored PR, which can have
   * changed those files after file convergence compared them. Per the
   * ordering gate, the ruleset (which requires the file PR's
   * status-check contexts) must not be asserted until its producing
   * workflows are on the default branch. These repos are also NOT
   * stamped this tick, so the next tick converges them again. Not a
   * failure.
   */
  readonly rulesetDeferred: readonly string[];
  /**
   * Repos a dry run cannot tell whether the real run would converge the
   * `protect-main` ruleset of and stamp, or defer as {@link rulesetDeferred}
   * describes, because that turns on a PR in {@link mergeUnknown}. The
   * ruleset step does not run on them. Empty unless `dryRun`. Not a failure.
   */
  readonly rulesetUnknown: readonly string[];
  /**
   * What the stale `/language:*` CodeQL configuration deletion did on each
   * managed repo it ran on, due or stamped current: the categories it deleted
   * (under `dryRun`, would have), and why it skipped or the warning it
   * stopped on, if either. A warning neither fails the repo nor withholds its
   * stamp, so this is the only place in the report one appears.
   */
  readonly staleConfigurationsResults: readonly SweepStaleConfigurationsResult[];
  /**
   * Repos actually confirmed stamped by the properties API. Equal to
   * `converged` on a fully successful (non-dry-run) sweep. When a batch
   * `stampVersion` write fails partway through, this reflects only the
   * repos from batches that completed before the failure — the
   * authoritative "what actually got written" list, distinct from
   * `converged` ("what the sweep intended to stamp"). Empty on a
   * `dryRun` sweep (nothing is ever written).
   */
  readonly stamped: readonly string[];
  /**
   * Repos that did not end the sweep successfully: the repo's settings file
   * could not be read or is invalid, its default branch or file list could
   * not be read in full, or the old stamp could not be cleared
   * (and so nothing was converged), a converge step
   * (file, GHAS, default-setup, label or either ruleset) threw or
   * returned a `failed` outcome, convergence succeeded but the subsequent `stampVersion` batch
   * write for that repo failed, or that repo's merge-pass work (listing or
   * evaluating/merging its open PRs) threw an unexpected error. This
   * sweep stamps none of them, and the next one must retry each. A repo
   * that was not due, whose settings file or file list failed, or whose old
   * stamp could not be cleared, can still carry the stamp it had. A non-empty `failed`
   * means the sweep as a whole did not fully succeed; see `runSweepFromEnv`'s exit-code
   * contract in `bin/gh-repo-config.js`. Does NOT include repos whose PRs are simply
   * `awaitingChecks` (red/pending/405-409/held for a human) — that
   * is expected and not a failure. {@link awaitingChecks} says what each
   * of those waits for. Nor does it include a repo withheld from the stamp
   * alone — one in {@link rulesetDeferred} or {@link codeSecurityUnstamped} —
   * or one with a PR in {@link mergeUnknown},
   * or one whose only problem is a {@link staleConfigurationsResults} warning.
   */
  readonly failed: readonly string[];
  readonly skippedUnmanaged: number;
  readonly skippedCurrent: number;
  /**
   * Converger-authored PRs merged this tick (all required checks green,
   * mergeable, merge-commit issued — or, under `dryRun`, would have
   * been). The merge pass runs over every managed repo whose settings file
   * and file list did not fail it, whether or not the repo was due for
   * convergence this tick, and never over an unmanaged one. A PR a dry run found the real run
   * would open is in {@link wouldOpen} instead.
   */
  readonly merged: readonly MergeAttemptResult[];
  /**
   * The file convergence PRs the real run would open this tick, each with the
   * outcome that run's merge pass would give it. Such a PR has no number yet,
   * so it has no {@link merged} or {@link awaitingChecks} entry. Empty unless
   * `dryRun`, since a real run lists the PR it opened.
   */
  readonly wouldOpen: readonly SweepWouldOpenResult[];
  /**
   * Converger-authored PRs whose required checks are green but which a dry
   * run cannot tell whether the real run would merge, because GitHub had not
   * computed that yet, or because an earlier PR that changes the same file is
   * itself listed here. Empty unless `dryRun`. Not a failure.
   */
  readonly mergeUnknown: readonly MergeAttemptResult[];
  /**
   * Converger-authored PRs left open this tick: a required check is red
   * (the escalation-to-human path), a required check is still pending
   * (not yet, retried next tick), the merge call itself was rejected
   * with a 405/409 between the read and the merge attempt (head moved /
   * no-longer-mergeable — also retried next tick), a dry run found that the
   * call would be rejected because the PR conflicts with its base branch or
   * changes a file an earlier merge changes too, the PR was listed at a
   * head other than the commit this tick's converge left on its branch
   * (also retried next tick), the PR is on the converge branch of a repo
   * whose file convergence failed or never started (also retried next
   * tick), the PR is on the converge branch of a repo that was not due (left
   * open until the repo is next converged), a dry run found that the real
   * run would move the PR's branch to a new commit first, which the required
   * checks would then have to run on, or the PR is held for a person (issue
   * #92's `awaiting-human` — it changes a reserved path or it is a draft; a
   * human resolves that one, except where the reservation is withdrawn and
   * the converge pass releases its own hold, see `converge/files.ts`'s
   * `sweeperPolicyReleasesHold`, or where a later converge finds no diff and
   * closes the PR). None of these count as a sweep failure.
   */
  readonly awaitingChecks: readonly MergeAttemptResult[];
  /**
   * The sweeper repo (`owner/repo`) the invoking workflow named, echoed
   * from {@link SweepOptions.sweeperRepo}. `undefined` when no repo is
   * the sweeper this tick.
   */
  readonly sweeperRepo?: string;
  /**
   * The org's `sweeper-update-policy`, echoed from
   * {@link SweepOptions.sweeperUpdatePolicy}. `undefined` when the
   * caller supplied none — `runSweepFromEnv` always supplies one, since
   * the config parse applies the policy's default.
   */
  readonly sweeperUpdatePolicy?: SweeperUpdatePolicy;
}

/**
 * Record a repo's outcome as `failed` in `results`, in place.
 *
 * Every per-step catch in {@link runSweep} after a repo's decision, from the
 * clearing of the old stamp to the `PartialStampError` downgrade, needs to
 * encode "this repo did not end the sweep successfully, here's why" into the same `results`
 * array, so a re-sweep retries it. This is the one canonical way to do
 * that:
 *
 * - Finds the repo's existing entry by name (every repo already got a
 *   `results.push` from the initial selection loop, so an entry always
 *   exists by the time any caller runs).
 * - Leaves a prior `failed` entry alone rather than clobbering it with a
 *   less-specific reason — e.g. a repo whose `converge` step already
 *   threw this tick must not have that recorded failure overwritten by a
 *   later merge-pass error for the same repo.
 *
 * @param results the sweep's in-progress results array, mutated in place.
 * @param repo the repo name to mark failed.
 * @param reason the human-readable failure reason for this repo.
 */
function markFailed(results: SweepRepoResult[], repo: string, reason: string): void {
  const idx = results.findIndex((r) => r.repo === repo);
  if (idx !== -1 && results[idx].action !== "failed") {
    results[idx] = { repo, action: "failed", reason };
  }
}

/**
 * One-line human-readable summary of a repo's {@link ConvergeResult}, for
 * the sweep's per-repo log line and the CLI's closing summary, so the two
 * never word one outcome differently — e.g. "PR #12 opened", "PR #12
 * updated", "PR #12 unchanged", "no diff, no PR", "no diff, obsolete
 * PR #12 closed", or "3 file(s) would change (dry-run, branch with open
 * PR #12: it would be updated)". A dry run's line with a diff says whether
 * it found no work branch, one with no open PR, or one with an open PR.
 * The commits of other authors a branch with no open PR held, which
 * resetting it discards, are named by SHA, and a PR description that could
 * not be updated is named after the PR, with the error.
 */
export function describeConvergeResult(result: ConvergeResult, dryRun: boolean): string {
  if (result.noop) {
    const closed = result.closedPullRequest;
    return closed === undefined
      ? "no diff, no PR"
      : `no diff, obsolete PR #${closed.number} ${dryRun ? "would be closed" : "closed"} (${closed.url})`;
  }
  const discarded = describeDiscardedCommits(result.discardedCommits, dryRun);
  const pr = result.pullRequest;
  if (!pr) {
    // dryRun with a diff no open PR carries: files would change but no PR
    // is opened or updated.
    const outdated = result.outdatedPullRequest;
    const found =
      outdated !== undefined
        ? `branch with open PR #${outdated.number}: it would be updated) (${outdated.url})`
        : result.discardedCommits !== undefined
          ? "branch with no open PR: it would be reset and a PR opened)"
          : "no branch: it would be created and a PR opened)";
    return `${result.changed.length} file(s) would change (dry-run, ${found}${discarded}`;
  }
  const verb = pr.unchanged ? "unchanged" : pr.updated ? "updated" : "opened";
  const bodyError =
    result.bodyUpdateError === undefined
      ? ""
      : `; description not updated — ${result.bodyUpdateError}`;
  return `PR #${pr.number} ${verb} (${pr.url})${discarded}${bodyError}`;
}

/**
 * Why the merge pass leaves the PR on {@link CONVERGE_BRANCH} open on a due
 * repo whose file convergence threw or never started.
 */
const CONVERGE_FAILED_REASON =
  "file convergence did not complete, so the PR may be outdated — retrying next tick";

/**
 * Why the merge pass leaves the PR on {@link CONVERGE_BRANCH} open on a repo
 * that was not due. Its stamps say the default branch already holds the
 * current files, so the PR, such as an obsolete one someone reopened, could
 * only replace them, and the stamps would keep later sweeps from noticing
 * any replaced file but `dependabot.yml`.
 */
const CONVERGE_SKIPPED_REASON =
  "the repo is stamped current, so the PR may be outdated — left open until the repo is next converged";

/**
 * Settle one listed PR of a repo in the merge pass, merging it when it is
 * green and its listed head is one the sweep may merge. The PR file
 * convergence reported on, or the one on {@link CONVERGE_BRANCH} when that
 * step failed or the repo was not due, is never merged at a head not known to
 * be this tick's commit: its checks may be green while it holds files this
 * tick did not converge the repo to. Such a PR is still reported as held for
 * a human when it is. Any other PR may be merged at its listed head.
 *
 * A dry run settles the PR file convergence reported on as the real run
 * would leave it: with that run's draft state and, when its branch would
 * move, that run's commit.
 *
 * @param written the repo's file-convergence result, if it returned one.
 * @param notConverged why the repo's file convergence did not complete this
 *   tick, as the reason to report for leaving the PR on
 *   {@link CONVERGE_BRANCH} open: a completed one might have closed or
 *   replaced it. `undefined` when it completed.
 */
async function settlePullRequest(
  mergeClient: MergeClient,
  org: string,
  repo: string,
  pr: OpenPullRequest,
  written: ConvergeResult | undefined,
  notConverged: string | undefined,
  dryRun: boolean,
  options: SweeperOptions,
): Promise<MergeAttemptResult> {
  // Under `sweeper-update-policy: manual` the sweeper repo's own
  // trust-anchor workflow is reserved for a human: a PR of this repo's that
  // touches it is left open, however green it is. The reservation is per
  // repo, so every other repo's PRs — and the sweeper repo's PRs that do not
  // touch the anchor — merge as usual. Empty on every repo but the sweeper,
  // which is what keeps the extra file-listing request off the common path.
  const humanApprovalPaths = sweeperHumanApprovalPaths(org, repo, options);

  if (notConverged !== undefined && pr.headRef === CONVERGE_BRANCH) {
    // A draft whose hold the policy withdrew waits for the next converge to
    // release it, not for a human.
    const draft = pr.draft && !sweeperPolicyReleasesHold(org, repo, options);
    const held = await mergeClient.evaluateHold(org, repo, { ...pr, draft }, humanApprovalPaths);
    return held ?? { pr, outcome: "awaiting-retry", checks: [], reason: notConverged };
  }

  const left = written?.pullRequest ?? written?.outdatedPullRequest;
  if (written === undefined || left === undefined || pr.number !== left.number) {
    return mergeClient.evaluateAndMerge(org, repo, pr, dryRun, { humanApprovalPaths });
  }

  const asLeft = { ...pr, draft: left.draft };
  // The list can lag behind this tick's push to the branch and show the
  // head it replaced.
  const headSha = written.pullRequest?.headSha;
  if (headSha !== undefined && pr.headSha !== headSha) {
    const held = await mergeClient.evaluateHold(
      org,
      repo,
      asLeft,
      humanApprovalPaths,
      written.changed,
    );
    return (
      held ?? {
        pr,
        outcome: "awaiting-retry",
        checks: [],
        reason: `PR head is ${pr.headSha}, not this sweep's commit ${headSha} — retrying next tick`,
      }
    );
  }
  return mergeClient.evaluateAndMerge(org, repo, dryRun ? asLeft : pr, dryRun, {
    humanApprovalPaths,
    ...(written.outdatedPullRequest !== undefined ? { replacementPaths: written.changed } : {}),
  });
}

/**
 * Settle a PR a dry run found would merge, or could not tell that of, and that
 * changes `changed`, against the merges the real run would make before it.
 * GitHub's test merge knows nothing of those, so a PR changing a path one of
 * them changes on the same base branch is taken to conflict with it, or where
 * that merge is itself `unknown`, to be so too. That is by whole file: GitHub
 * would still merge two PRs whose changes to one file do not touch.
 */
function settleAfterMerges(
  attempt: MergeAttemptResult,
  changed: readonly string[],
  earlier: readonly PreviewedMerge[],
): MergeAttemptResult {
  const { pr, checks } = attempt;
  const sharedWith = (merges: readonly PreviewedMerge[]) =>
    merges
      .filter((merge) => merge.baseRef === pr.baseRef)
      .flatMap((merge) => merge.changed.filter((path) => changed.includes(path)));
  const replaced = sharedWith(earlier.filter((merge) => merge.kind !== "unknown"));
  if (replaced.length > 0) {
    return {
      pr,
      outcome: "awaiting-retry",
      checks,
      reason:
        `[dry-run] all required checks green, but merge would be rejected (an earlier merge ` +
        `this sweep changes ${replaced.join(", ")} too) — retrying next tick`,
    };
  }
  const undecided = sharedWith(earlier.filter((merge) => merge.kind === "unknown"));
  if (undecided.length > 0 && attempt.outcome === "merged") {
    return {
      pr,
      outcome: "merge-unknown",
      checks,
      reason:
        `[dry-run] all required checks green, but whether the PR merges is not known yet ` +
        `(neither is whether an earlier PR that changes ${undecided.join(", ")} too does)`,
    };
  }
  return attempt;
}

/**
 * One-line human-readable summary of a repo's {@link GhasConvergeResult},
 * for the sweep's per-repo log line — e.g. "3 changed, 2 already
 * converged, 1 skipped".
 */
function describeGhasResult(result: GhasConvergeResult): string {
  if (result.noop) {
    return "settings already converged";
  }
  const changed = result.results.filter((r) => r.outcome === "changed").length;
  const alreadyConverged = result.results.filter((r) => r.outcome === "already-converged").length;
  const skipped = result.results.filter((r) => r.outcome === "skipped");
  const failed = result.results.filter((r) => r.outcome === "failed");
  const parts = [`${changed} changed`, `${alreadyConverged} already converged`];
  if (skipped.length > 0) {
    parts.push(`${skipped.length} skipped (${skipped.map((s) => s.setting).join(", ")})`);
  }
  if (failed.length > 0) {
    parts.push(`${failed.length} failed (${failed.map((s) => s.setting).join(", ")})`);
  }
  return parts.join(", ");
}

/**
 * One-line human-readable summary of a repo's
 * {@link DefaultSetupConvergeResult}.
 */
function describeDefaultSetupResult(result: DefaultSetupConvergeResult): string {
  switch (result.outcome) {
    case "changed":
      return `default setup: ${result.reason ?? "changed"}`;
    case "already-converged":
      return "default setup: already not-configured";
    case "skipped":
      return `default setup: skipped (${result.reason ?? "unavailable"})`;
    case "failed":
      return `default setup: failed (${result.reason ?? "unavailable"})`;
  }
}

/**
 * One-line human-readable summary of what the stale `/language:*` CodeQL
 * configuration deletion did on a repo, or under `dryRun` would do,
 * including why it did not run or stopped, for the sweep's per-repo log line
 * and the CLI's closing summary, so the two never word one outcome
 * differently.
 */
export function describeStaleConfigurations(
  result: StaleConfigurationsResult,
  dryRun: boolean,
): string {
  const { deleted, skipped, warning } = result;
  const parts: string[] = [];
  if (deleted.length > 0) {
    parts.push(
      `stale CodeQL configurations ${dryRun ? "would be deleted" : "deleted"}: ${deleted.join(", ")}`,
    );
  }
  if (skipped !== undefined) {
    parts.push(
      deleted.length > 0
        ? `the rest skipped (${skipped})`
        : `stale CodeQL configuration deletion skipped (${skipped})`,
    );
  }
  if (warning !== undefined) {
    parts.push(`warning: stale CodeQL configuration deletion did not finish — ${warning}`);
  }
  return parts.length > 0 ? parts.join("; ") : "no stale CodeQL configurations found";
}

/**
 * One-line human-readable summary of a repo's {@link LabelConvergeResult},
 * for the sweep's per-repo log line and the CLI's closing summary, so the
 * two never word one outcome differently.
 */
export function describeLabelResult(result: LabelConvergeResult, dryRun: boolean): string {
  switch (result.outcome) {
    case "created":
      return `label ${result.label}: ${dryRun ? "would be created" : "created"}`;
    case "already-exists":
      return `label ${result.label}: already exists`;
  }
}

/**
 * One-line human-readable summary of a repo's
 * {@link RulesetConvergeResult} for the ruleset called `name`.
 */
function describeRulesetResult(name: string, result: RulesetConvergeResult): string {
  const extras: string[] = [];
  if (result.codeQualitySkipped) {
    extras.push("code quality: skipped (rule type not available)");
  }
  if (result.uninstalledApps && result.uninstalledApps.length > 0) {
    extras.push(`uninstalled bypass App(s): ${result.uninstalledApps.join(", ")}`);
  }
  let head: string;
  switch (result.outcome) {
    case "created":
      head = `${name} ruleset: created`;
      break;
    case "updated":
      head = `${name} ruleset: updated (changed: ${(result.changedFields ?? []).join(", ")})`;
      break;
    case "unchanged":
      head = `${name} ruleset: unchanged`;
      break;
    case "org-governed":
      head = `${name} ruleset: ${result.reason ?? "org-governed"}`;
      break;
  }
  return [head, ...extras].join("; ");
}

/**
 * One-line human-readable summary of where the declared default came
 * from, for the sweep header line — the part that tells "nothing is
 * opted in" apart from "the control plane is not provisioned".
 */
function describeDefaultModeRead(read: DefaultModeRead): string {
  switch (read.provenance) {
    case "set":
      return `${PROPERTY_NAMES.mode} default_value="${read.raw}"`;
    case "defined-no-value":
      return `${PROPERTY_NAMES.mode} defined with no default_value, fail-safe fallback`;
    case "not-defined":
      return `${PROPERTY_NAMES.mode} NOT DEFINED on the org, fail-safe fallback`;
  }
}

/**
 * The operator-facing error line for a sweep whose selection default was
 * never provisioned, or `undefined` when the read carried a declared
 * default.
 *
 * Both no-value provenances fail: GitHub accepts a schema
 * `default_value` only on a `required: true` property, so a
 * `gh-repo-config-mode` carrying no default is provisioning drift rather
 * than a steady state (issue #68).
 *
 * This is the `sweep` CLI subcommand's whole decision for the
 * provenance exit path (`bin/gh-repo-config.js`), kept here rather than
 * in the CLI so it is unit-testable without spawning a process against
 * the live API.
 */
export function describeDefaultModeProvenanceFailure(report: SweepReport): string | undefined {
  if (report.defaultModeProvenance === "set") {
    return undefined;
  }
  const state =
    report.defaultModeProvenance === "not-defined"
      ? `is not defined on ${report.org}`
      : `is defined on ${report.org} but carries no default_value`;
  return (
    `Sweep control plane not provisioned: org custom property ` +
    `${PROPERTY_NAMES.mode} ${state}. Every repo with no value of its ` +
    `own therefore fell back to the fail-safe default ` +
    `(${report.defaultMode}), which is indistinguishable from a genuine ` +
    `declared opt-out. Define ${PROPERTY_NAMES.mode} as a required ` +
    `single-select over opt-in|opt-out with a default_value, alongside ` +
    `the ${PROPERTY_NAMES.version} property, then re-run.`
  );
}

/**
 * The operator-facing error line for a sweep whose
 * `gh-repo-config-private-code-security` default was never provisioned,
 * or `undefined` when the read carried a declared default. The `sweep`
 * CLI subcommand exits non-zero on it, beside
 * {@link describeDefaultModeProvenanceFailure}.
 */
export function describePrivateCodeSecurityProvenanceFailure(
  report: SweepReport,
): string | undefined {
  if (report.privateCodeSecurityProvenance === "set") {
    return undefined;
  }
  const state =
    report.privateCodeSecurityProvenance === "not-defined"
      ? `is not defined on ${report.org}`
      : `is defined on ${report.org} but carries no default_value`;
  const unstamped =
    report.codeSecurityUnstamped.length > 0
      ? ` Every private repo with no value of its own was left as is and not ` +
        `stamped (${report.codeSecurityUnstamped.join(", ")}).`
      : "";
  return (
    `Code Security control not provisioned: org custom property ` +
    `${PROPERTY_NAMES.privateCodeSecurity} ${state}.${unstamped} Define ` +
    `${PROPERTY_NAMES.privateCodeSecurity} as a required single-select over ` +
    `enable|leave-as-is with a default_value, then re-run.`
  );
}

/** How to run the sweep. */
export interface SweepOptions {
  /**
   * When `true`, decide and log but neither clear a stamp nor write one
   * — used by `workflow_dispatch` runs that want to preview selection
   * before giving the sweep teeth. Defaults to `false`.
   */
  readonly dryRun?: boolean;
  /**
   * The org config file's hash (`OrgConfig.configHash`). It is part of
   * the value converged repos are stamped with, and a managed repo whose
   * stamp carries another hash, or none, is converged at any version.
   * Absent, stamps are the bare version and no config hash is compared.
   */
  readonly configHash?: string;
  /**
   * Injectable read of one managed repo's own settings file, called once per
   * managed repo per sweep, before that repo's decision. Its `hash` is
   * compared with the repo's `gh-repo-config-repo-file-hash` and is the value
   * a completed converge stamps there; its `config` is what
   * {@link converge} and {@link convergeRuleset} are handed. A throw marks
   * the repo `failed`, writes nothing to it, and leaves it out of the merge
   * pass, since its open converger PR may hold files its settings no longer
   * render. `runSweepFromEnv` wires in {@link readRepoConfig}. Absent, every
   * repo reads as having no file.
   */
  readonly readRepoConfig?: (repo: string) => Promise<RepoConfigRead> | RepoConfigRead;
  /**
   * Injectable check of whether one managed repo's default branch holds the
   * `dependabot.yml` its {@link converge} would render, called once per
   * managed repo per sweep, before that repo's decision and with the settings
   * {@link readRepoConfig} read. `false` makes the repo due whatever its
   * stamps say. A throw, meaning the repo's default branch or file list could
   * not be read in full, marks the repo `failed` with the same consequences
   * as a throw of {@link readRepoConfig}. `runSweepFromEnv` wires in the real
   * {@link dependabotYmlIsCurrent}. Absent, every repo reads as holding it.
   */
  readonly dependabotYmlIsCurrent?: (
    repo: string,
    repoConfig: RepoConfig,
  ) => Promise<boolean> | boolean;
  /**
   * Injectable converge step. `runSweep` has no built-in default and
   * stays convergence-agnostic; `runSweepFromEnv` supplies the real
   * (throwing-on-failure) converger (issue #14,
   * {@link convergeRepoFiles} in `./converge/writer.js`), and tests
   * supply their own stub. Returning normally means "converged, safe to
   * stamp"; throwing records that repo's outcome as `failed` in the
   * report (not stamped, not treated as up to date) and causes the
   * sweep as a whole to be reported as failed — see
   * {@link SweepReport.failed}. The callback may optionally return a
   * {@link ConvergeResult} describing what it wrote (or would have
   * written, under `dryRun`); when it does, `runSweep` carries it into
   * {@link SweepReport.convergeResults}, and the merge pass skips the PR
   * it reports closed, merges the PR it reports written only at that
   * result's `headSha`, and counts only that PR's merge as these files
   * reaching the default branch. Under `dryRun`, a PR it reports outdated
   * counts the same way, settled as the commit the real run would move it
   * to, and so does the PR it reports a real run would open, which goes into
   * {@link SweepReport.wouldOpen}. When it throws, or is not called because
   * the repo is not due, the merge pass leaves the PR on
   * {@link CONVERGE_BRANCH} open. A stub that
   * returns nothing (the common case in tests that don't care about file
   * convergence) simply contributes no `convergeResults` entry, and any
   * merge counts. `repoConfig` is the repo's own settings, as
   * {@link readRepoConfig} read them.
   */
  readonly converge?: (
    repo: string,
    repoConfig: RepoConfig,
  ) => Promise<ConvergeResult | void> | ConvergeResult | void;
  /**
   * Injectable GHAS/merge-button settings-convergence step (issue #15).
   * Like {@link converge}, stays convergence-agnostic here — tests
   * supply their own stub, `runSweepFromEnv` wires in the real
   * {@link convergeGhasSettings}. Runs in the same `converge`-decision
   * branch, alongside the file converge step: a thrown error is caught
   * independently (so a GHAS-settings failure doesn't also discard an
   * otherwise-successful file convergence result, and vice versa) but
   * either failure still marks the repo `failed` and skips stamping.
   * Returning normally with a {@link GhasConvergeResult} surfaces it in
   * {@link SweepReport.ghasResults}; a stub that returns nothing
   * contributes no entry. A returned result with a `failed` setting marks
   * the repo `failed` and skips stamping without discarding the result.
   * `privateCodeSecurity` is the repo's resolved
   * `gh-repo-config-private-code-security`: its own value, else the
   * schema default, else `leave-as-is`.
   */
  readonly convergeGhas?: (
    repo: string,
    privateCodeSecurity: PrivateCodeSecurity,
  ) => Promise<GhasConvergeResult | void> | GhasConvergeResult | void;
  /**
   * Injectable CodeQL default-setup convergence step (issue #16). A pure
   * API mutation run alongside {@link converge} and {@link convergeGhas}
   * in the same `converge`-decision branch, in its own try/catch: a
   * thrown error marks the repo `failed` and skips stamping, but does not
   * discard the other steps' results. `runSweepFromEnv` wires in the real
   * {@link convergeDefaultSetup}. A stub returning nothing contributes no
   * {@link SweepReport.defaultSetupResults} entry. A `failed` outcome
   * marks the repo `failed` with its reason and skips stamping. This step
   * runs after {@link convergeGhas}, so it sees Code Security that step
   * enabled; `codeSecurityEnabled` and
   * `codeSecurityEnabledThisPass` are that step's
   * {@link GhasConvergeResult.codeSecurityEnabled} and
   * {@link GhasConvergeResult.codeSecurityEnabledThisPass}, each `false`
   * when it returned nothing.
   */
  readonly convergeDefaultSetup?: (
    repo: string,
    codeSecurityEnabled: boolean,
    codeSecurityEnabledThisPass: boolean,
  ) => Promise<DefaultSetupConvergeResult | void> | DefaultSetupConvergeResult | void;
  /**
   * Injectable label-convergence step. A pure API mutation run alongside
   * {@link converge}, {@link convergeGhas} and {@link convergeDefaultSetup}
   * in the same `converge`-decision branch, in its own try/catch so a
   * thrown error does not discard the other steps' results. That error
   * marks the repo `failed` and skips the {@link convergeRuleset} step and
   * stamping, so the next sweep retries the repo. `runSweepFromEnv` wires
   * in the real {@link convergeDoNotMergeLabel}. A stub returning nothing
   * contributes no {@link SweepReport.labelResults} entry.
   */
  readonly convergeLabel?: (
    repo: string,
  ) => Promise<LabelConvergeResult | void> | LabelConvergeResult | void;
  /**
   * Injectable `protect-automerge-branches` ruleset convergence step. A pure
   * API mutation run alongside {@link convergeLabel} in the same
   * `converge`-decision branch, in its own try/catch, so it runs whatever
   * the other steps did and whether or not the repo's converger PR has
   * merged. A thrown error marks the repo `failed` and skips the
   * {@link convergeRuleset} step and stamping, so the next sweep retries the
   * repo. `runSweepFromEnv` wires in the real
   * {@link convergeProtectAutomergeBranches}. A stub returning nothing
   * contributes no {@link SweepReport.automergeRulesetResults} entry.
   */
  readonly convergeAutomergeRuleset?: (
    repo: string,
  ) => Promise<RulesetConvergeResult | void> | RulesetConvergeResult | void;
  /**
   * Injectable stale `/language:*` configuration deletion, run after
   * stamping over every managed repo whose settings file and file list were
   * read, whether or not it was due and whatever its converge steps did.
   * Being cleanup, it never fails a repo or withholds a stamp, and running
   * on stamped repos is what retries one that failed. `defaultSetupConfirmed` is `true` when the
   * repo's {@link convergeDefaultSetup} outcome this tick was `changed` or
   * `already-converged`; when it is `false` the callback must itself confirm
   * default setup is `not-configured` before deleting anything.
   * `previewedMerges` holds, only under `dryRun`, the repo's PRs the real run
   * would have merged, in merge order, so the callback can preview the
   * deletion against the default branch those merges would leave. An
   * `unknown` entry is a PR the dry run cannot tell that of.
   * A thrown error is recorded as the repo's warning. `runSweepFromEnv`
   * wires in the real {@link deleteStaleConfigurations}. A stub returning
   * nothing contributes no {@link SweepReport.staleConfigurationsResults}
   * entry.
   */
  readonly deleteStaleConfigurations?: (
    repo: string,
    defaultSetupConfirmed: boolean,
    previewedMerges: readonly PreviewedMerge[],
  ) => Promise<StaleConfigurationsResult | void> | StaleConfigurationsResult | void;
  /**
   * Injectable `protect-main` ruleset convergence step (issue #16). Runs
   * in a **separate pass after the merge pass**, gated by the ordering
   * rule: for each due repo not already failed this tick, the ruleset
   * step runs only once the repo's file convergence has reached the
   * default branch this tick — i.e. its file convergence was a no-op
   * (nothing to merge) OR the PR it wrote merged in the merge pass this
   * tick. When the file PR is still open
   * (opened this tick, checks pending), or the merge pass merged another
   * converger-authored PR on the repo, the ruleset is **deferred** and
   * the repo is not stamped (see {@link SweepReport.rulesetDeferred}); the
   * next tick retries. Under `dryRun`, a repo whose gate turns on a PR the
   * dry run cannot tell the merge of is not deferred, and the step does not
   * run on it (see {@link SweepReport.rulesetUnknown}). `runSweepFromEnv`
   * wires in the real {@link convergeProtectMainRuleset}.
   *
   * When this option is **omitted**, there is no ruleset pass and no
   * ordering gate: stamping is gated on the steps of the
   * `converge`-decision branch, on the merge pass not throwing, and on a
   * private repo's `gh-repo-config-private-code-security` value resolving. A
   * thrown error marks the repo `failed` and skips stamping. `repoConfig` is
   * the repo's own settings, from the same read {@link converge} was handed.
   */
  readonly convergeRuleset?: (
    repo: string,
    repoConfig: RepoConfig,
  ) => Promise<RulesetConvergeResult | void> | RulesetConvergeResult | void;
  /** Injectable logger (defaults to `console`). */
  readonly log?: (message: string) => void;
  /**
   * The merge client used for the merge pass (issue #24). When omitted,
   * the merge pass is skipped entirely (every list of PRs it fills comes
   * back empty) — used by callers/tests that only care about the
   * selection loop. `runSweepFromEnv` always supplies one.
   */
  readonly mergeClient?: MergeClient;
  /**
   * The converger App's slug (e.g. `my-converger-app`), used to match
   * `user.login === "<appSlug>[bot]"` when listing a repo's open PRs.
   * Required whenever `mergeClient` is supplied.
   */
  readonly appSlug?: string;
  /**
   * The sweeper repo (`owner/repo`) this sweep is running from, as the
   * invoking workflow stated it (issue #91). Absent means no repo is the
   * sweeper this tick. `runSweep` itself consumes it only in the merge
   * pass (issue #92, {@link sweeperHumanApprovalPaths}); the payload and
   * draft-hold halves are the caller's, since `converge` is injected —
   * see `DesiredFilesOptions.sweeperRepo`. Also carried through to
   * {@link SweepReport.sweeperRepo}.
   */
  readonly sweeperRepo?: string;
  /**
   * The org's `sweeper-update-policy` (issue #91). Absent takes
   * `DEFAULT_SWEEPER_UPDATE_POLICY`, matching what the org config parse
   * and `sweeperHumanApprovalPaths` apply. Consumed alongside
   * {@link sweeperRepo}, and carried through to
   * {@link SweepReport.sweeperUpdatePolicy}.
   */
  readonly sweeperUpdatePolicy?: SweeperUpdatePolicy;
}

/**
 * Run one full sweep against an org.
 *
 * It throws before any write, dry run included, when the org does not define
 * `gh-repo-config-repo-file-hash`, since no converged repo could then be
 * stamped.
 *
 * @param client the org custom-properties client (already authenticated).
 * @param version the converger version to compare stamps against and to
 *   stamp converged repos with, alongside
 *   {@link SweepOptions.configHash}. Defaults to {@link CURRENT_VERSION}.
 */
export async function runSweep(
  client: OrgPropertiesClient,
  org: string,
  version: string = CURRENT_VERSION,
  options: SweepOptions = {},
): Promise<SweepReport> {
  const log = options.log ?? ((m: string) => console.log(m));
  const readSettings = options.readRepoConfig ?? (() => ({ config: {} }));
  const isDependabotYmlCurrent = options.dependabotYmlIsCurrent ?? (() => true);
  const converge = options.converge ?? (() => {});
  const convergeGhas = options.convergeGhas ?? (() => {});
  const convergeDefaultSetupStep = options.convergeDefaultSetup ?? (() => {});
  const convergeLabel = options.convergeLabel ?? (() => {});
  const convergeAutomergeRuleset = options.convergeAutomergeRuleset ?? (() => {});
  const deleteStaleConfigurationsStep = options.deleteStaleConfigurations;
  const convergeRulesetStep = options.convergeRuleset;
  const dryRun = options.dryRun ?? false;
  const stamp = formatStamp(version, options.configHash);

  await client.assertRepoFileHashDefined();

  // Only a `set` read carries a value to normalize; both no-value
  // provenances feed `undefined` to the fail-safe collapse.
  const defaultModeRead = await client.readDefaultMode();
  const defaultMode = normalizeDefaultMode(
    defaultModeRead.provenance === "set" ? defaultModeRead.raw : undefined,
  );
  const codeSecurityDefaultRead = await client.readPrivateCodeSecurityDefault();
  const repos = await client.readAllRepoValues();

  log(
    `Sweep of ${org}: version=${version}, default=${defaultMode} ` +
      `(${describeDefaultModeRead(defaultModeRead)}), ${repos.length} repo(s)`,
  );
  if (codeSecurityDefaultRead.provenance !== "set") {
    log(
      `  ${PROPERTY_NAMES.privateCodeSecurity} ${codeSecurityDefaultRead.provenance}: ` +
        `private repos with no value of their own are left as is and not stamped`,
    );
  }

  const results: SweepRepoResult[] = [];
  const convergeResults: SweepConvergeResult[] = [];
  const ghasResults: SweepGhasResult[] = [];
  const defaultSetupResults: SweepDefaultSetupResult[] = [];
  const labelResults: SweepLabelResult[] = [];
  const automergeRulesetResults: SweepRulesetResult[] = [];
  const rulesetResults: SweepRulesetResult[] = [];
  const rulesetDeferred: string[] = [];
  const rulesetUnknown: string[] = [];
  const codeSecurityUnstamped: string[] = [];
  // Members of `convergedOk` that are private, carry no Code Security value
  // of their own, and have no schema default to inherit. They are converged
  // in full, ruleset included, and withheld from the stamp alone, so the
  // tick after the property is provisioned converges them again.
  const codeSecurityUnresolvedRepos = new Set<string>();
  // Repos whose per-repo converge steps (file + GHAS + default-setup +
  // label + automerge ruleset) all succeeded this tick — the ones the
  // `protect-main` ruleset pass below runs on, and the stamp candidates,
  // pending the ruleset ordering gate and less
  // a repo the merge pass throws on (which that pass removes from this list)
  // and `codeSecurityUnresolvedRepos`. Kept as an ordered list plus a
  // per-repo record of whether the file convergence was a no-op (no PR to
  // merge), which the ordering gate reads.
  const convergedOk: string[] = [];
  const fileConvergeNoop = new Map<string, boolean>();
  // Managed repos whose file convergence did not complete this tick, with the
  // reason the merge pass reports: repos that were not due, and due ones where
  // it threw, or never started because the old stamp could not be cleared.
  const fileNotConverged = new Map<string, string>();
  // Managed repos whose settings file and file list were read, whether or not
  // the repo happened to be due for convergence this tick. The merge pass and the
  // stale-configuration deletion (below) are scoped to this list explicitly,
  // the merge pass rather than resting on the author filter alone: an
  // unmanaged repo must never be probed, even defensively.
  const managedRepos: RepoPropertyValues[] = [];
  // Each of those repos' settings read, whose content its converge renders
  // and whose hash its stamp then carries.
  const settings = new Map<string, RepoConfigRead>();

  // Fail a managed repo on a read its decision needs. It gets no decision, so
  // nothing below writes to it, and it never enters `managedRepos`.
  const failUndecided = (repo: string, what: string, err: unknown): void => {
    const reason = `${what} failed: ${err instanceof Error ? err.message : String(err)}`;
    results.push({ repo, action: "failed", reason });
    log(`  ${repo}: failed, not converging — ${reason}`);
  };

  for (const repo of repos) {
    const managed = resolveManaged(normalizeMode(repo.mode), defaultMode);
    if (managed) {
      try {
        settings.set(repo.repo, await readSettings(repo.repo));
      } catch (err) {
        failUndecided(repo.repo, "settings file", err);
        continue;
      }
    }
    const repoConfig = settings.get(repo.repo)?.config ?? {};
    let dependabotYmlCurrent = true;
    if (managed) {
      try {
        dependabotYmlCurrent = await isDependabotYmlCurrent(repo.repo, repoConfig);
      } catch (err) {
        failUndecided(repo.repo, "file list", err);
        continue;
      }
    }
    const decision = decideRepo(
      { mode: repo.mode, version: repo.version, repoFileHash: repo.repoFileHash },
      defaultMode,
      version,
      options.configHash,
      settings.get(repo.repo)?.hash,
      dependabotYmlCurrent,
    );
    results.push({ repo: repo.repo, action: decision.action, reason: decision.reason });
    log(`  ${repo.repo}: ${decision.action} — ${decision.reason}`);

    if (decision.action !== "skip-unmanaged") {
      managedRepos.push(repo);
    }
    if (decision.action === "skip-current") {
      fileNotConverged.set(repo.repo, CONVERGE_SKIPPED_REASON);
    }

    if (decision.action === "converge") {
      // The old stamp goes before the first converge write, so a converge
      // that stops short of stamping leaves the repo due whatever config
      // the next sweep reads. Left in place, it would match again once a
      // config edit is reverted, and the sweep would skip a repo holding
      // some of the reverted config's files. A repo whose stamp cannot be
      // cleared is therefore not converged at all.
      if (repo.version !== undefined && !dryRun) {
        try {
          await client.clearVersion(repo.repo);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log(`  ${repo.repo}: stamp not cleared, not converging — ${msg}`);
          markFailed(results, repo.repo, `stamp clear failed: ${msg}`);
          fileNotConverged.set(repo.repo, CONVERGE_FAILED_REASON);
          continue;
        }
      }

      // File convergence and GHAS/merge-button settings convergence are
      // independent concerns, each in its own try/catch: a failure in
      // one must not swallow or skip the other, so both are always
      // attempted. Either failure still marks the repo `failed` overall
      // (via `markFailed`, which never clobbers an already-recorded
      // failure) and excludes it from `toStamp`.

      // Default to no-op-true so a repo whose injected converge step
      // returns nothing (the common test stub) is treated as "no PR to
      // wait on" by the ordering gate, matching prior stamp-immediately
      // behavior for such stubs.
      let repoFileNoop = true;
      try {
        const convergeResult = await converge(repo.repo, repoConfig);
        if (convergeResult) {
          convergeResults.push({ repo: repo.repo, result: convergeResult });
          repoFileNoop = convergeResult.noop;
          log(`  ${repo.repo}: ${describeConvergeResult(convergeResult, dryRun)}`);
        }
      } catch (err) {
        fileNotConverged.set(repo.repo, CONVERGE_FAILED_REASON);
        const msg = err instanceof Error ? err.message : String(err);
        log(`  ${repo.repo}: convergence failed, not stamping — ${msg}`);
        // A convergence failure is its own outcome — distinct from
        // "already up to date" (skip-current) — so the report can't be
        // misread as a clean run. It is not stamped and must be retried.
        markFailed(results, repo.repo, `convergence failed: ${msg}`);
      }

      // The repo's own value overrides the schema default; with neither,
      // or with any value but `enable`, nothing is enabled or billed.
      const codeSecurityRaw =
        repo.privateCodeSecurity ??
        (codeSecurityDefaultRead.provenance === "set" ? codeSecurityDefaultRead.raw : undefined);
      const privateCodeSecurity: PrivateCodeSecurity =
        codeSecurityRaw === "enable" ? "enable" : "leave-as-is";

      let ghasConvergeOk = true;
      let privateRepo = false;
      let codeSecurityEnabled = false;
      let codeSecurityEnabledThisPass = false;
      try {
        const ghasResult = await convergeGhas(repo.repo, privateCodeSecurity);
        if (ghasResult) {
          ghasResults.push({ repo: repo.repo, result: ghasResult });
          privateRepo = ghasResult.privateRepo;
          codeSecurityEnabled = ghasResult.codeSecurityEnabled;
          codeSecurityEnabledThisPass = ghasResult.codeSecurityEnabledThisPass;
          log(`  ${repo.repo}: ${describeGhasResult(ghasResult)}`);
          const failedSettings = ghasResult.results.filter((r) => r.outcome === "failed");
          if (failedSettings.length > 0) {
            ghasConvergeOk = false;
            const msg = failedSettings
              .map((r) => `${r.setting} failed: ${r.reason ?? "rejected"}`)
              .join("; ");
            log(`  ${repo.repo}: GHAS settings convergence failed, not stamping — ${msg}`);
            markFailed(results, repo.repo, msg);
          }
        }
      } catch (err) {
        ghasConvergeOk = false;
        const msg = err instanceof Error ? err.message : String(err);
        log(`  ${repo.repo}: GHAS settings convergence failed, not stamping — ${msg}`);
        markFailed(results, repo.repo, `GHAS settings convergence failed: ${msg}`);
      }

      // CodeQL default-setup convergence (issue #16): a pure API mutation,
      // independent concern in its own try/catch alongside file + GHAS.
      // It runs after the GHAS step, whose `codeSecurityEnabled` and
      // `codeSecurityEnabledThisPass` it takes.
      let defaultSetupOk = true;
      try {
        const dsResult = await convergeDefaultSetupStep(
          repo.repo,
          codeSecurityEnabled,
          codeSecurityEnabledThisPass,
        );
        if (dsResult) {
          defaultSetupResults.push({ repo: repo.repo, result: dsResult });
          log(`  ${repo.repo}: ${describeDefaultSetupResult(dsResult)}`);
          if (dsResult.outcome === "failed") {
            defaultSetupOk = false;
            const msg = dsResult.reason ?? "default-setup convergence failed";
            log(`  ${repo.repo}: default-setup convergence failed, not stamping — ${msg}`);
            markFailed(results, repo.repo, msg);
          }
        }
      } catch (err) {
        defaultSetupOk = false;
        const msg = err instanceof Error ? err.message : String(err);
        log(`  ${repo.repo}: default-setup convergence failed, not stamping — ${msg}`);
        markFailed(results, repo.repo, `default-setup convergence failed: ${msg}`);
      }

      // Label convergence: a pure API mutation, independent concern in its
      // own try/catch alongside file + GHAS + default-setup.
      let labelOk = true;
      try {
        const labelResult = await convergeLabel(repo.repo);
        if (labelResult) {
          labelResults.push({ repo: repo.repo, result: labelResult });
          log(`  ${repo.repo}: ${describeLabelResult(labelResult, dryRun)}`);
        }
      } catch (err) {
        labelOk = false;
        const msg = err instanceof Error ? err.message : String(err);
        log(`  ${repo.repo}: label convergence failed, not stamping — ${msg}`);
        markFailed(results, repo.repo, `label convergence failed: ${msg}`);
      }

      // `protect-automerge-branches` convergence: a pure API mutation,
      // independent concern in its own try/catch alongside the steps above.
      let automergeRulesetOk = true;
      try {
        const automergeResult = await convergeAutomergeRuleset(repo.repo);
        if (automergeResult) {
          automergeRulesetResults.push({ repo: repo.repo, result: automergeResult });
          log(`  ${repo.repo}: ${describeRulesetResult(AUTOMERGE_RULESET_NAME, automergeResult)}`);
        }
      } catch (err) {
        automergeRulesetOk = false;
        const msg = err instanceof Error ? err.message : String(err);
        const reason = `${AUTOMERGE_RULESET_NAME} ruleset convergence failed`;
        log(`  ${repo.repo}: ${reason}, not stamping — ${msg}`);
        markFailed(results, repo.repo, `${reason}: ${msg}`);
      }

      // A private repo whose Code Security setting fell back to
      // `leave-as-is` only because the property is unprovisioned is not
      // stamped, so the tick after provisioning converges it.
      const codeSecurityUnresolved =
        privateRepo &&
        repo.privateCodeSecurity === undefined &&
        codeSecurityDefaultRead.provenance !== "set";

      if (
        !fileNotConverged.has(repo.repo) &&
        ghasConvergeOk &&
        defaultSetupOk &&
        labelOk &&
        automergeRulesetOk
      ) {
        convergedOk.push(repo.repo);
        fileConvergeNoop.set(repo.repo, repoFileNoop);
        if (codeSecurityUnresolved) codeSecurityUnresolvedRepos.add(repo.repo);
      }
    }
  }

  // The merge pass (issue #24) runs BEFORE stamping and before the
  // ruleset pass, so the ordering gate below can observe which repos'
  // converger PRs merged this tick.
  const merged: MergeAttemptResult[] = [];
  const awaitingChecks: MergeAttemptResult[] = [];
  const wouldOpen: SweepWouldOpenResult[] = [];
  const mergeUnknown: MergeAttemptResult[] = [];
  // Repos whose file-convergence PR merged this tick, or under a dry run
  // would have — the ordering gate's "file convergence reached the default
  // branch" signal.
  const mergedThisTick = new Set<string>();
  // Repos where a converger-authored PR other than the one file convergence
  // wrote merged this tick, or under a dry run would have. It can have
  // changed the files that convergence compared, so the ordering gate defers
  // these repos to the next tick.
  const otherMergedThisTick = new Set<string>();
  // Repos a dry run cannot tell belong in `mergedThisTick`, and in
  // `otherMergedThisTick`, because it cannot tell whether such a PR merges.
  const mayMergeThisTick = new Set<string>();
  const otherMayMergeThisTick = new Set<string>();
  // Under a dry run, each repo's PRs the real run would or may merge, in order.
  const previewedMerges = new Map<string, PreviewedMerge[]>();
  const mergeClient = options.mergeClient;
  if (mergeClient) {
    const appSlug = options.appSlug;
    if (!appSlug) {
      throw new Error("appSlug is required when mergeClient is supplied");
    }
    // The merge pass runs over every *managed* repo whose settings file and
    // file list were read, independent of that repo's skip decision — a
    // stamped repo can still have an unmerged converger PR sitting open. Unmanaged repos are
    // excluded from the iteration itself (not just filtered out by
    // author match), so an unmanaged repo is never probed at all.
    //
    // Each repo's merge-pass work is isolated in its own try/catch,
    // mirroring the convergence loop above: an unexpected error (network,
    // 5xx, auth) merging repo A must not abort the merge pass for repos
    // B/C/D. This is distinct from the 405/409 "head moved / no longer
    // mergeable" case, which `evaluateAndMerge` already reports as the
    // non-throwing `awaiting-retry` outcome — this catch only ever sees
    // genuinely unexpected failures.
    for (const repo of managedRepos) {
      try {
        const prs = await mergeClient.listOwnOpenPullRequests(org, repo.repo, appSlug);
        const written = convergeResults.find((c) => c.repo === repo.repo)?.result;
        const previewed: PreviewedMerge[] = [];
        if (dryRun) previewedMerges.set(repo.repo, previewed);
        // The real run lists the PR it just opened first, the list being
        // newest first.
        const opened = written?.newPullRequest;
        if (written !== undefined && opened !== undefined) {
          const { baseRef } = opened;
          const { changed } = written;
          const settled = await mergeClient.evaluateNewCommit(
            org,
            repo.repo,
            opened,
            sweeperHumanApprovalPaths(org, repo.repo, options),
            changed,
          );
          wouldOpen.push({ repo: repo.repo, ...settled });
          log(
            `  ${repo.repo}: [dry-run] the PR it would open: ${settled.outcome} — ${settled.reason}`,
          );
          if (settled.outcome === "merged") {
            previewed.push({ kind: "converge", baseRef, changed });
            mergedThisTick.add(repo.repo);
          }
        }
        for (const pr of prs) {
          // Still listed when a dry run left it open, or when the list lags
          // behind the close.
          if (pr.number === written?.closedPullRequest?.number) continue;
          let attempt = await settlePullRequest(
            mergeClient,
            org,
            repo.repo,
            pr,
            written,
            fileNotConverged.get(repo.repo),
            dryRun,
            options,
          );
          const landsFiles =
            written === undefined ||
            pr.number === (written.pullRequest ?? written.outdatedPullRequest)?.number;
          if (dryRun && (attempt.outcome === "merged" || attempt.outcome === "merge-unknown")) {
            const { baseRef } = pr;
            const { testMergeSha } = attempt;
            const carriesConverge = written !== undefined && landsFiles;
            const changed = carriesConverge
              ? written.changed
              : await mergeClient.listChangedFiles(org, repo.repo, pr.number);
            attempt = settleAfterMerges(attempt, changed, previewed);
            if (attempt.outcome === "merged") {
              if (carriesConverge) previewed.push({ kind: "converge", baseRef, changed });
              else if (testMergeSha !== undefined) {
                previewed.push({ kind: "other", baseRef, changed, testMergeSha });
              }
            } else if (attempt.outcome === "merge-unknown") {
              previewed.push({
                kind: "unknown",
                baseRef,
                changed,
                converge: carriesConverge,
                reason: `whether ${org}/${repo.repo}#${pr.number} merges is not known yet`,
              });
            }
          }
          log(`  ${repo.repo}#${pr.number}: ${attempt.outcome} — ${attempt.reason}`);
          if (attempt.outcome === "merged") {
            merged.push(attempt);
            (landsFiles ? mergedThisTick : otherMergedThisTick).add(repo.repo);
          } else if (attempt.outcome === "merge-unknown") {
            mergeUnknown.push(attempt);
            (landsFiles ? mayMergeThisTick : otherMayMergeThisTick).add(repo.repo);
          } else {
            awaitingChecks.push(attempt);
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log(`  ${repo.repo}: merge pass failed — ${msg}`);
        // Record this repo's outcome as `failed`, the same way the
        // convergence loop above does — a non-empty `failed` means the
        // sweep as a whole did not fully succeed and this repo must be
        // retried next tick. Don't clobber a convergence failure already
        // recorded for this repo (e.g. `converge` threw earlier this
        // tick) — that's already `failed` and already the right reason.
        markFailed(results, repo.repo, `merge pass failed: ${msg}`);
        // Out of `convergedOk`, the repo is not stamped, so the next sweep
        // converges it again. A repo that was not due, or whose converge
        // already failed, was never in it.
        const convergedAt = convergedOk.indexOf(repo.repo);
        if (convergedAt !== -1) convergedOk.splice(convergedAt, 1);
      }
    }
  }

  // The `protect-main` ruleset pass (issue #16) runs AFTER the merge pass
  // so the ordering gate can observe which repos' file
  // convergence reached the default branch this tick. For each repo still
  // in `convergedOk`:
  //   - file convergence was a no-op (nothing to merge) OR the PR it wrote
  //     merged this tick  -> assert the ruleset now (stamp-eligible),
  //   - file PR not yet merged, or another converger-authored PR merged
  //     this tick  -> DEFER the ruleset AND skip stamping (retried next
  //     tick),
  //   - a dry run cannot tell which of the two holds, because it cannot tell
  //     whether a PR merges  -> report that, and preview neither.
  // The gate applies only when a ruleset step is injected. Without one,
  // there is no ruleset pass, so `convergedOk` is the stamp candidates
  // directly, before the Code Security withholding below.
  const toStamp: string[] = [];
  if (convergeRulesetStep) {
    for (const repo of convergedOk) {
      const fileLandedOnDefault = (fileConvergeNoop.get(repo) ?? true) || mergedThisTick.has(repo);
      const fileMayLand = fileLandedOnDefault || mayMergeThisTick.has(repo);
      if (!fileMayLand || otherMergedThisTick.has(repo)) {
        // Ordering gate: the default branch is not known to hold this
        // tick's files. Defer the ruleset and do not stamp — the next tick
        // converges the repo again.
        rulesetDeferred.push(repo);
        const why = fileMayLand
          ? "another converger PR merged after file convergence"
          : "file convergence PR not yet merged";
        log(`  ${repo}: protect-main ruleset deferred — ${why} (retry next tick, not stamping)`);
        continue;
      }
      if (!fileLandedOnDefault || otherMayMergeThisTick.has(repo)) {
        rulesetUnknown.push(repo);
        log(
          `  ${repo}: [dry-run] whether the protect-main ruleset is converged and the repo ` +
            `stamped is not known yet — it turns on whether a converger PR merges`,
        );
        continue;
      }
      try {
        const rulesetResult = await convergeRulesetStep(repo, settings.get(repo)?.config ?? {});
        if (rulesetResult) {
          rulesetResults.push({ repo, result: rulesetResult });
          log(`  ${repo}: ${describeRulesetResult(RULESET_NAME, rulesetResult)}`);
        }
        toStamp.push(repo);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log(`  ${repo}: ruleset convergence failed, not stamping — ${msg}`);
        markFailed(results, repo, `ruleset convergence failed: ${msg}`);
      }
    }
  } else {
    toStamp.push(...convergedOk);
  }

  // A private repo whose Code Security setting fell back to `leave-as-is`
  // only because the property is unprovisioned has been converged like any
  // other, and is withheld here from the stamp alone.
  for (const repo of toStamp.filter((name) => codeSecurityUnresolvedRepos.has(name))) {
    toStamp.splice(toStamp.indexOf(repo), 1);
    codeSecurityUnstamped.push(repo);
    log(
      `  ${repo}: not stamping — private repo with no ` +
        `${PROPERTY_NAMES.privateCodeSecurity} value and no schema default`,
    );
  }

  let stamped: string[] = [];
  // An error from the stamp write that does not say which repos it stamped.
  // It fails the sweep, but only after the stale-configuration deletion,
  // which does not depend on the stamps, has run.
  let stampFailure: { readonly error: unknown } | undefined;
  if (toStamp.length > 0 && !dryRun) {
    log(`Stamping ${toStamp.length} repo(s) with ${stamp}...`);
    try {
      const hashes = toStamp.flatMap((repo): [string, string][] => {
        const hash = settings.get(repo)?.hash;
        return hash === undefined ? [] : [[repo, hash]];
      });
      await client.stampVersion(toStamp, stamp, new Map(hashes));
      stamped = [...toStamp];
    } catch (err) {
      if (err instanceof PartialStampError) {
        stamped = [...err.stamped];
        const notStamped = [...err.failedBatch, ...err.notAttempted];
        log(
          `  stampVersion failed partway: ${stamped.length} repo(s) stamped, ` +
            `${notStamped.length} repo(s) not stamped (${notStamped.join(", ")}) — ${err.message}`,
        );
        // Downgrade the not-actually-stamped repos' recorded action to
        // `failed` so the report reflects reality: they were converged
        // but the stamp write never landed, so a re-sweep must retry
        // them rather than the report silently claiming success.
        for (const repoName of notStamped) {
          markFailed(results, repoName, `converged but stamp write failed: ${err.message}`);
        }
      } else {
        stampFailure = { error: err };
      }
    }
  } else if (toStamp.length > 0) {
    log(`[dry-run] would stamp ${toStamp.length} repo(s) with ${stamp}`);
  }

  // The stale-configuration deletion runs after stamping, so nothing it does
  // can hold a stamp back, and after the merge pass, so it reads a default
  // branch that holds any converger PR merged above.
  const staleConfigurationsResults: SweepStaleConfigurationsResult[] = [];
  if (deleteStaleConfigurationsStep) {
    for (const { repo } of managedRepos) {
      const outcome = defaultSetupResults.find((entry) => entry.repo === repo)?.result.outcome;
      const defaultSetupConfirmed = outcome === "changed" || outcome === "already-converged";
      let result: StaleConfigurationsResult | void;
      try {
        result = await deleteStaleConfigurationsStep(
          repo,
          defaultSetupConfirmed,
          previewedMerges.get(repo) ?? [],
        );
      } catch (err) {
        result = { deleted: [], warning: err instanceof Error ? err.message : String(err) };
      }
      if (result) {
        staleConfigurationsResults.push({ repo, result });
        log(`  ${repo}: ${describeStaleConfigurations(result, dryRun)}`);
      }
    }
  }

  if (stampFailure !== undefined) throw stampFailure.error;

  // Computed after the merge pass loop, ruleset pass and stamp write (not
  // before) so a failure any of them recorded above is reflected in `failed`
  // too — the same `results` array the convergence loop's failures already
  // flow through.
  const failed = results.filter((r) => r.action === "failed").map((r) => r.repo);

  return {
    org,
    version,
    defaultMode,
    defaultModeProvenance: defaultModeRead.provenance,
    privateCodeSecurityProvenance: codeSecurityDefaultRead.provenance,
    codeSecurityUnstamped,
    dryRun,
    results,
    converged: toStamp,
    convergeResults,
    ghasResults,
    defaultSetupResults,
    staleConfigurationsResults,
    labelResults,
    automergeRulesetResults,
    rulesetResults,
    rulesetDeferred,
    rulesetUnknown,
    stamped: dryRun ? [] : stamped,
    failed,
    skippedUnmanaged: results.filter((r) => r.action === "skip-unmanaged").length,
    skippedCurrent: results.filter((r) => r.action === "skip-current").length,
    merged,
    wouldOpen,
    mergeUnknown,
    awaitingChecks,
    ...(options.sweeperRepo !== undefined ? { sweeperRepo: options.sweeperRepo } : {}),
    ...(options.sweeperUpdatePolicy !== undefined
      ? { sweeperUpdatePolicy: options.sweeperUpdatePolicy }
      : {}),
  };
}

/**
 * Build a client and run a sweep from environment-provided config. This
 * is the CI entry point the `sweep` CLI subcommand calls.
 *
 * Before any repo is read, dry run included, it throws when
 * `converger-identity.app-name` is not the App the sweep runs as
 * ({@link assertConvergerIdentity}), when the PR-automation App is not
 * installed on the org or lacks a permission its workflows need
 * ({@link assertPrAutomationPermissions}), when an App the org config names
 * does not resolve to an App ID ({@link requireAppId}), or when
 * {@link runSweep} finds `gh-repo-config-repo-file-hash` undefined on the
 * org.
 *
 * Required env:
 * - `GH_REPO_CONFIG_ORG` — the org to sweep.
 * - `GH_REPO_CONFIG_TOKEN` — a bearer token (the App installation token).
 * - `GH_REPO_CONFIG_APP_SLUG` — the converger App's slug, used by the
 *   merge pass (issue #24) to match `user.login === "<slug>[bot]"` when
 *   listing a repo's open PRs, and by file convergence to tell the App's
 *   commits on a work branch from other authors'. The sweeper workflow,
 *   `assets/sweeper-sweep.yml`, already knows this — it's the App its
 *   token-mint step mints from.
 * - `GH_REPO_CONFIG_FILE` — path to the org config file
 *   (`./config/org-config.js`), the source of every per-org value. Its
 *   hash is part of each converged repo's `gh-repo-config-version` stamp.
 *   A missing, unreadable, or malformed file is a hard error before the
 *   first API call.
 *
 * Optional env:
 * - `GH_REPO_CONFIG_DRY_RUN` — `true` to decide/log without stamping or
 *   merging.
 * - `GH_REPO_CONFIG_SWEEPER_REPO` — the sweeper repo (`owner/repo`) this
 *   sweep runs from, as the invoking workflow states it. Absent or empty
 *   means no repo is the sweeper this tick; malformed is a hard error.
 * - `GITHUB_API_URL` — API base (GitHub Actions sets this).
 */
export async function runSweepFromEnv(env: NodeJS.ProcessEnv = process.env): Promise<SweepReport> {
  const org = env.GH_REPO_CONFIG_ORG;
  const token = env.GH_REPO_CONFIG_TOKEN;
  const appSlug = env.GH_REPO_CONFIG_APP_SLUG;
  if (!org) {
    throw new Error("GH_REPO_CONFIG_ORG is required");
  }
  if (!token) {
    throw new Error("GH_REPO_CONFIG_TOKEN is required");
  }
  if (!appSlug) {
    throw new Error("GH_REPO_CONFIG_APP_SLUG is required");
  }

  // The org config file and the sweeper-repo identity are resolved and
  // validated up front, before any client is built or any API call is
  // made: a pin or a policy that was silently ignored is worse than a
  // tick that failed loudly.
  const configFile = env.GH_REPO_CONFIG_FILE;
  if (!configFile) {
    throw new Error("GH_REPO_CONFIG_FILE is required: a sweep needs the org config file");
  }
  const config = await readOrgConfig(configFile);
  assertVersionPinSatisfied(config.versionPin, CURRENT_VERSION);
  assertConvergerIdentity(config.convergerIdentity.appName, appSlug);
  const sweeperRepo = parseSweeperRepo(env.GH_REPO_CONFIG_SWEEPER_REPO);

  // The render inputs the org config supplies, as one object handed to
  // every repo's converge alongside the community files. Each is
  // optional in `OrgConfig` and optional in `DesiredFilesOptions`, so one
  // the config omits takes its baked default. The repo's own settings
  // are not among them: they are added per repo, below.
  const renderOptions: OrgRenderOptions = {
    ...(config.namedDependabotGroups
      ? { namedDependabotGroups: config.namedDependabotGroups }
      : {}),
    ...(config.additionalDependabotGroups
      ? { additionalDependabotGroups: config.additionalDependabotGroups }
      : {}),
    ...(config.dependabotRegistries ? { dependabotRegistries: config.dependabotRegistries } : {}),
    ...(config.dependabotIgnore ? { dependabotIgnore: config.dependabotIgnore } : {}),
    ...(config.dependabotCooldownExclude
      ? { dependabotCooldownExclude: config.dependabotCooldownExclude }
      : {}),
    ...(config.prAutomationIdentity ? { prAutomationIdentity: config.prAutomationIdentity } : {}),
    ...(config.autoRebaseSchedule ? { autoRebaseSchedule: config.autoRebaseSchedule } : {}),
    ...(config.sweepSchedule ? { sweepSchedule: config.sweepSchedule } : {}),
  };

  const apiBase = env.GITHUB_API_URL;
  const clientOptions: OrgPropertiesClientOptions = {
    org,
    token,
    ...(apiBase ? { apiBase } : {}),
  };
  const client = new OrgPropertiesClient(clientOptions);

  const mergeClientOptions: MergeClientOptions = {
    token,
    ...(apiBase ? { apiBase } : {}),
  };
  const mergeClient = new MergeClient(mergeClientOptions);

  const contentsClientOptions: ContentsClientOptions = {
    token,
    ...(apiBase ? { apiBase } : {}),
  };
  const contentsClient = new ContentsClient(contentsClientOptions);

  const settingsClientOptions: RepoSettingsClientOptions = {
    token,
    ...(apiBase ? { apiBase } : {}),
  };
  const settingsClient = new RepoSettingsClient(settingsClientOptions);

  const codeScanningClientOptions: CodeScanningClientOptions = {
    token,
    ...(apiBase ? { apiBase } : {}),
  };
  const codeScanningClient = new CodeScanningClient(codeScanningClientOptions);

  const labelsClientOptions: LabelsClientOptions = {
    token,
    ...(apiBase ? { apiBase } : {}),
  };
  const labelsClient = new LabelsClient(labelsClientOptions);

  const rulesetsClientOptions: RulesetsClientOptions = {
    token,
    ...(apiBase ? { apiBase } : {}),
  };
  const rulesetsClient = new RulesetsClient(rulesetsClientOptions);

  const dryRun = env.GH_REPO_CONFIG_DRY_RUN === "true";

  // The `protect-main` bypass actors are the converger App and the
  // org's PR-automation App. The latter's slug is the RESOLVED
  // identity's `appName` (issue #91), not a baked constant: an org that
  // supplies its own PR-automation App must get that App as the bypass
  // actor, since it has not installed the default's.
  const prAutomationSlug = (config.prAutomationIdentity ?? DEFAULT_PR_AUTOMATION_IDENTITY).appName;

  // The org's installations are read once for the whole sweep (the
  // installation set is org-wide, not per-repo), before any repo is
  // touched. The PR-automation App preflight fails the sweep outright,
  // dry run included, when that App is missing or under-granted, and so
  // does any App name that resolves to no App ID. Dependabot is not an
  // installation on the org, so its name is looked up on its own. Both
  // rulesets take their bypass actors from the IDs resolved here.
  const installations = await rulesetsClient.readInstallationsBySlug(org);
  assertPrAutomationPermissions(installations, org, prAutomationSlug);
  const installedAppId = (key: string, slug: string): number =>
    requireAppId(installations.get(slug)?.appId, key, slug, `installed on ${org}`);
  const convergerAppId = installedAppId("converger-identity", appSlug);
  const prAutomationAppId = installedAppId("pr-automation-identity", prAutomationSlug);
  const dependabotSlug = config.dependabotIdentity.appName;
  const dependabotAppId = requireAppId(
    await rulesetsClient.readAppId(dependabotSlug),
    "dependabot-identity",
    dependabotSlug,
    "GitHub knows",
  );
  const appBypass: readonly AppBypass[] = [
    { slug: appSlug, appId: convergerAppId },
    { slug: prAutomationSlug, appId: prAutomationAppId },
  ];

  // The org's community-file seed content (issue #90) is per-org, not
  // per-repo: read it from the org's `.github` repo once, lazily, on the
  // first converge that needs it, and hand the same map to every repo's
  // converge rather than re-reading each file per repo per tick. The
  // memoized promise is shared as-is, so a non-404 read failure fails
  // every repo's converge this tick (each is recorded `failed`, none is
  // stamped) rather than one repo — a converge that seeded nothing
  // because a read broke would be wrong on every public repo, and the
  // next tick retries. A repo that is not public fails too, though it is
  // seeded nothing either way, because this read runs before the converge
  // reads the repo's visibility.
  let communityFiles: Promise<CommunityFileContent> | undefined;
  const resolveCommunityFiles = (): Promise<CommunityFileContent> => {
    communityFiles ??= readOrgCommunityFiles(contentsClient, org);
    return communityFiles;
  };

  // The real converge step (issue #14): render this slice's payload set
  // and open/update one PR per repo. It throws on any convergence
  // failure (unresolved token, git-data write error), which
  // `runSweep` records as that repo's `failed` outcome — the repo is
  // not stamped and is retried next tick. A failed update of an open PR's
  // description is returned instead, and fails nothing. Under `dryRun` it
  // computes the file diff without writing. Its return value (which files
  // changed, and the PR that was opened, updated, or left unchanged, or
  // `noop: true` and the obsolete PR it closed, if any) flows back into
  // `runSweep`, which carries it into `SweepReport.convergeResults`.
  return runSweep(client, org, CURRENT_VERSION, {
    dryRun,
    ...(config.configHash !== undefined ? { configHash: config.configHash } : {}),
    readRepoConfig: (repo: string) => readRepoConfig(contentsClient, org, repo),
    dependabotYmlIsCurrent: (repo: string, repoConfig: RepoConfig) =>
      dependabotYmlIsCurrent(contentsClient, org, repo, { ...renderOptions, repoConfig }),
    converge: async (repo: string, repoConfig: RepoConfig) =>
      convergeRepoFiles(contentsClient, org, repo, dryRun, {
        ...renderOptions,
        repoConfig,
        communityFiles: await resolveCommunityFiles(),
        // The sweeper-workflow payload (issue #92) lands on the one repo
        // named here, and only when the policy is not `off`.
        ...(sweeperRepo !== undefined ? { sweeperRepo } : {}),
        sweeperUpdatePolicy: config.sweeperUpdatePolicy,
        appSlug,
      }),
    // The real GHAS/merge-button settings-convergence step (issue #15):
    // pure API mutations, no files, no PR. Throws on an unexpected
    // (non-422) write failure, which `runSweep` records as that repo's
    // `failed` outcome. A 422 enabling Code Security returns a `failed`
    // setting instead of throwing, which `runSweep` records the same way.
    // Its per-setting result flows back into `SweepReport.ghasResults`.
    convergeGhas: (repo: string, privateCodeSecurity: PrivateCodeSecurity) =>
      convergeGhasSettings(settingsClient, org, repo, dryRun, privateCodeSecurity),
    // The real CodeQL default-setup convergence step (issue #16): drive
    // server-side default setup to `not-configured` (mutually exclusive
    // with the advanced workflow). Read-then-write, report-and-skip on a
    // 403/404 (feature/plan unavailable), except a 403 where Code Security
    // is set to enable, which fails the repo, after a few re-reads when
    // this pass turned Code Security on. Throws only on an unexpected
    // (auth/scope) failure.
    convergeDefaultSetup: (
      repo: string,
      codeSecurityEnabled: boolean,
      codeSecurityEnabledThisPass: boolean,
    ) =>
      convergeDefaultSetup(codeScanningClient, org, repo, dryRun, codeSecurityEnabled, {
        codeSecurityEnabledThisPass,
      }),
    // The real label-convergence step: read the label the PR-automation
    // workflows test, and create it on a 404. Throws on any other read
    // failure and on a failed create.
    convergeLabel: (repo: string) => convergeDoNotMergeLabel(labelsClient, org, repo, dryRun),
    // The real `protect-automerge-branches` ruleset convergence step: only
    // the converger, Dependabot and PR-automation Apps, the last being the
    // default identity's when the org config names none, may create or push
    // to the branches whose PRs merge unattended.
    convergeAutomergeRuleset: (repo: string) =>
      convergeProtectAutomergeBranches(
        rulesetsClient,
        org,
        repo,
        [convergerAppId, dependabotAppId, prAutomationAppId],
        dryRun,
      ),
    // The real stale-configuration deletion, run last over every managed
    // repo whose settings file and file list were read. It returns its errors
    // as warnings rather than throwing.
    deleteStaleConfigurations: (
      repo: string,
      defaultSetupConfirmed: boolean,
      previewedMerges: readonly PreviewedMerge[],
    ) =>
      deleteStaleConfigurations(codeScanningClient, org, repo, dryRun, defaultSetupConfirmed, {
        previewedMerges,
      }),
    // The real `protect-main` ruleset convergence step (issue #16). Runs
    // in the ordering-gated pass after the merge pass: create/converge
    // the ruleset (or delete-and-defer when an org ruleset governs).
    // Resolves the repo's default branch at call time and takes the App
    // bypass app_ids from the installations read before the sweep; a
    // `code_quality` 422 is retried without that rule. The repo's own
    // `required-checks` are required beside the standard ones.
    convergeRuleset: async (repo: string, repoConfig: RepoConfig) => {
      const { defaultBranch } = await contentsClient.getRepo(org, repo);
      return convergeProtectMainRuleset(
        rulesetsClient,
        org,
        repo,
        defaultBranch,
        appBypass,
        dryRun,
        repoConfig.requiredChecks,
      );
    },
    mergeClient,
    appSlug,
    ...(sweeperRepo !== undefined ? { sweeperRepo } : {}),
    sweeperUpdatePolicy: config.sweeperUpdatePolicy,
  });
}
