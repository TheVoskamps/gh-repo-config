/**
 * The per-repo file-convergence write path (issue #14): compare the
 * desired files against the target repo's current state, and — only when
 * something differs — commit the changed files onto a fixed work branch
 * via the git-data API and open (or update) a single PR to the default
 * branch.
 *
 * Invariants enforced here (from the issue):
 *
 * - **Never push to the default branch.** All writes land on the fixed
 *   {@link CONVERGE_BRANCH}; changes reach the default branch only by
 *   merging the PR (which is issue #24's job, not this one's).
 * - **One branch + PR per repo per sweep run**, shared by all
 *   file-rendering concerns. A prior run's still-open branch is *reset*
 *   onto the current default-branch head with the newly rendered files
 *   (force-update the ref) rather than opening a second PR — unless it
 *   already holds exactly that tree on exactly that parent, in which
 *   case it is left alone, since an identical re-push restarts the PR's
 *   checks and holds off the merge pass for nothing.
 * - **Whole-file compare.** A file differs when its content differs OR
 *   (for a script) its content matches but its mode is not `100755`.
 * - **No diff → no branch, no PR.** An already-converged repo gets no
 *   commit, and an open PR left on the work branch is closed: it was
 *   rendered from an earlier config or release, and merging it would undo
 *   the state this tick found converged.
 * - **Seed-if-absent, never overwrite (issue #18).** A community/
 *   governance {@link DesiredFile} (one carrying `honoredLocations`) is
 *   written only when the target has no copy at its own path nor at any
 *   honored basename-location; when the target already has its own
 *   (byte-identical or not) the file is skipped entirely, not compared
 *   for drift. Its seed content is the org's own, read from the org's
 *   `.github` repo (issue #90, `community.ts`) — supplied by the caller
 *   or, failing that, looked up here.
 * - **A PR touching a human-approval path is a draft (issue #92).** On
 *   the sweeper repo under `sweeper-update-policy: manual`, a PR that
 *   changes the org's trust-anchor workflow is opened as a draft, and an
 *   already-open non-draft PR is converted to one on any tick whose
 *   changed paths include that workflow, whether or not the tick lands a
 *   commit on its branch. Draft state is the hold itself: nothing merges a draft
 *   PR, so the reservation does not rest on a ruleset that a first-tick
 *   sweeper repo does not have yet, nor on any workflow's cooperation.
 *   The hold is re-asserted on every tick with a diff, so marking such
 *   a PR ready without merging it holds only until the next one.
 *   Under a policy that stops reserving that path — `auto` or `off` —
 *   the release runs instead: a draft PR on that same branch is marked
 *   ready, since nothing else would ever lift a hold the org has
 *   stopped asking for.
 */
import {
  buildDesiredFiles,
  sweeperHumanApprovalPaths,
  sweeperPolicyReleasesHold,
  type DesiredFile,
  type DesiredFilesOptions,
} from "./files.js";
import { readOrgCommunityFiles } from "./community.js";
import type { RepoContext } from "./render.js";
import {
  ContentsClient,
  FILE_MODE,
  type ExistingBlob,
  type PullRequestResult,
} from "../github/contents.js";

/** The fixed work-branch name the converger owns on every target repo. */
export const CONVERGE_BRANCH = "gh-repo-config/converge";

/** Outcome of converging one repo's files. */
export interface ConvergeResult {
  /** Files that differed from the target and were written (may be empty). */
  readonly changed: readonly string[];
  /**
   * The PR that carries the changes, or `undefined` when nothing
   * differed (no branch, no PR) or under `dryRun`.
   */
  readonly pullRequest?: PullRequestResult;
  /** `true` when nothing differed, so there is no PR to wait on. */
  readonly noop: boolean;
  /**
   * The open PR a no-op closed as obsolete, or under `dryRun` would
   * close. Absent when none was open, or when something differed.
   */
  readonly closedPullRequest?: { readonly number: number; readonly url: string };
}

/**
 * Decide whether a desired file differs from the target's current state.
 *
 * A file differs when it is absent, its content differs, or — for an
 * executable script — its content matches but the target's mode is not
 * `100755` (a right-content-wrong-mode file counts as differing, so a
 * script committed non-executable by some other path is corrected).
 */
function fileDiffers(
  desired: DesiredFile,
  existing: ExistingBlob | undefined,
  existingContent: string | undefined,
): boolean {
  if (!existing || existingContent === undefined) {
    return true;
  }
  if (existingContent !== desired.content) {
    return true;
  }
  if (desired.executable && existing.mode !== FILE_MODE.executable) {
    return true;
  }
  return false;
}

/**
 * Decide whether a seed-if-absent community file ({@link DesiredFile}
 * carrying `honoredLocations`) already has its own copy in the target —
 * at its own {@link DesiredFile.path} or at any of
 * {@link DesiredFile.honoredLocations} — and so must be skipped
 * entirely (issue #18: never overwrite, byte-different or not).
 *
 * The check is a case-sensitive path match against the target's full
 * recursive tree (every path the tree read returned, not just blobs
 * matching `desired.path`), which is why the caller passes the tree's
 * key set rather than a single `existing` lookup.
 */
function hasOwnCopy(desired: DesiredFile, existingPaths: ReadonlySet<string>): boolean {
  if (existingPaths.has(desired.path)) {
    return true;
  }
  return (desired.honoredLocations ?? []).some((p) => existingPaths.has(p));
}

/**
 * Converge one repo's files. Reads the target's default branch and
 * current tree, compares against the desired file set, and (when
 * anything differs and not `dryRun`) commits the changed files onto
 * {@link CONVERGE_BRANCH} and opens/updates the PR. When nothing differs,
 * it closes the PR an earlier tick left open on that branch, if any, and
 * throws when that PR merged first.
 *
 * The commit's base is always the **current default-branch head**, so a
 * stale prior-run branch is reset onto the latest default head rather
 * than stacked on an outdated base — the "update the existing branch"
 * path the issue calls for. An open PR's branch whose head already has
 * this tree and that single parent gets no commit and no ref update,
 * and its result carries `unchanged: true`.
 *
 * @param client the git-data/PR client (already authenticated).
 * @param owner the target repo's owner (org/user).
 * @param repo the target repo's name (without owner).
 * @param dryRun when `true`, decide and report diffs without writing.
 * @param options the per-org inputs {@link buildDesiredFiles} takes.
 *   When `communityFiles` is absent it is read here from the owner's
 *   `.github` repo ({@link readOrgCommunityFiles}); a sweep converging
 *   many repos of one org passes it in, read once, instead.
 */
export async function convergeRepoFiles(
  client: ContentsClient,
  owner: string,
  repo: string,
  dryRun: boolean,
  options: DesiredFilesOptions = {},
): Promise<ConvergeResult> {
  const defaultBranch = await client.getDefaultBranch(owner, repo);
  const ctx: RepoContext = { org: owner, repo, defaultBranch };
  const communityFiles = options.communityFiles ?? (await readOrgCommunityFiles(client, owner));
  const desired = buildDesiredFiles(ctx, { ...options, communityFiles });

  // The open PR is read before the default branch. GitHub's native
  // auto-merge can merge it at any moment, and in the other order a merge
  // between the two reads would leave no open PR to find and a tree read
  // that predates the merge, so a no-op decided on files no longer there.
  const existingPr = await client.findOpenPullRequest(owner, repo, CONVERGE_BRANCH);
  const baseSha = await client.getBranchHeadSha(owner, repo, defaultBranch);
  const existingTree = await client.readTree(owner, repo, baseSha);
  const existingPaths = new Set(existingTree.keys());

  // Determine which desired files differ. Read the existing blob content
  // only for paths that exist (so a large tree with no matching paths
  // costs no blob reads).
  const changed: DesiredFile[] = [];
  for (const file of desired) {
    // Seed-if-absent community files (issue #18): skip entirely — never
    // compared for drift, never overwritten — once the target has its
    // own copy anywhere GitHub honors that file kind.
    if (file.honoredLocations && hasOwnCopy(file, existingPaths)) {
      continue;
    }
    const existing = existingTree.get(file.path);
    const existingContent = existing ? await client.readBlob(owner, repo, existing.sha) : undefined;
    if (fileDiffers(file, existing, existingContent)) {
      changed.push(file);
    }
  }

  if (changed.length === 0) {
    if (existingPr === undefined) {
      return { changed: [], noop: true };
    }
    if (!dryRun) {
      await client.closePullRequest(owner, repo, existingPr.number);
    }
    return {
      changed: [],
      noop: true,
      closedPullRequest: { number: existingPr.number, url: existingPr.url },
    };
  }

  const changedPaths = changed.map((f) => f.path);
  if (dryRun) {
    return { changed: changedPaths, noop: false };
  }

  // Create a blob per changed file, then one tree overlaying them on the
  // default-branch head's tree, then — unless an open PR's branch already
  // holds that tree on that base — a commit, then point the work branch
  // at it. The git-data flow lets each tree entry carry an explicit mode,
  // so scripts land 100755.
  const entries: { path: string; mode: string; sha: string }[] = [];
  for (const file of changed) {
    const sha = await client.createBlob(owner, repo, file.content);
    entries.push({
      path: file.path,
      mode: file.executable ? FILE_MODE.executable : FILE_MODE.regular,
      sha,
    });
  }
  const treeSha = await client.createTree(owner, repo, baseSha, entries);

  // This tick's changed paths decide the hold. They are diffed against
  // the DEFAULT branch, so the anchor is in every tick's changed set for
  // as long as the PR is unmerged, and the hold is therefore re-asserted
  // each tick, an unchanged branch included: a maintainer who marks the
  // held PR ready and then waits has it drafted again on the next one.
  // Landing it means marking it ready and merging it in one sitting. The
  // failure direction is deliberate — more holding, never an unattended
  // merge.
  const reserved = sweeperHumanApprovalPaths(owner, repo, options);
  const holdForHuman = changedPaths.some((p) => reserved.includes(p));

  // Reset the fixed work branch onto a new commit (force-update when a
  // prior-run branch is still around), then open the PR unless one is
  // already open for that branch (in which case the branch update
  // already carries the new files into the existing PR). An open PR's
  // branch that already holds this tree on this base is left untouched.
  const heldSha =
    existingPr !== undefined
      ? await branchHeadHoldingTree(client, owner, repo, treeSha, baseSha)
      : undefined;
  const unchanged = heldSha !== undefined;
  const headSha =
    heldSha ??
    (await client.createCommit(owner, repo, commitMessage(changedPaths), treeSha, baseSha));
  if (!unchanged) {
    await client.setBranchRef(owner, repo, CONVERGE_BRANCH, headSha, existingPr !== undefined);
  }

  if (existingPr) {
    // Under a policy that no longer reserves the anchor (`auto`, or
    // `off`), a draft on this branch is a hold the sweep itself placed
    // and whose justification is gone, and only the sweep can lift it —
    // nothing else ever marks a converger PR ready. It is lifted here,
    // once the branch holds this tick's tree — by the reset above, or
    // because it already did — because under `off` that tree is what
    // drops the anchor from the branch.
    const releaseHold = existingPr.draft && sweeperPolicyReleasesHold(owner, repo, options);
    if (holdForHuman && !existingPr.draft) {
      await client.convertPullRequestToDraft(owner, repo, existingPr.number, existingPr.nodeId);
    }
    if (releaseHold) {
      await client.markPullRequestReadyForReview(owner, repo, existingPr.number, existingPr.nodeId);
    }
    return {
      changed: changedPaths,
      pullRequest: {
        number: existingPr.number,
        url: existingPr.url,
        headSha,
        updated: !unchanged,
        unchanged,
        draft: (existingPr.draft || holdForHuman) && !releaseHold,
      },
      noop: false,
    };
  }

  const created = await client.createPullRequest(
    owner,
    repo,
    CONVERGE_BRANCH,
    defaultBranch,
    "Converge repo configuration",
    pullRequestBody(changedPaths, holdForHuman),
    holdForHuman,
  );
  return {
    changed: changedPaths,
    pullRequest: {
      ...created,
      headSha,
      updated: false,
      unchanged: false,
      draft: holdForHuman,
    },
    noop: false,
  };
}

/**
 * {@link CONVERGE_BRANCH}'s head SHA when that head is already the commit
 * this tick would write, else `undefined`: its tree is `treeSha` and its
 * only parent is `baseSha`. A default branch that moved since that commit
 * fails the parent test, so the branch is still reset onto the new head.
 */
async function branchHeadHoldingTree(
  client: ContentsClient,
  owner: string,
  repo: string,
  treeSha: string,
  baseSha: string,
): Promise<string | undefined> {
  const headSha = await client.getBranchHeadSha(owner, repo, CONVERGE_BRANCH);
  const head = await client.getCommit(owner, repo, headSha);
  const holds =
    head.treeSha === treeSha && head.parentShas.length === 1 && head.parentShas[0] === baseSha;
  return holds ? headSha : undefined;
}

/** The commit message for a converge commit, listing the changed paths. */
function commitMessage(paths: readonly string[]): string {
  return "Converge repo configuration\n\n" + paths.map((p) => `- ${p}`).join("\n") + "\n";
}

/**
 * The PR body for a converge PR, listing the changed paths.
 *
 * Only the create path renders a body: a converger PR's body is never
 * rewritten on a later tick, so a PR converted to a draft mid-life
 * keeps whatever body it opened with.
 *
 * @param heldForHuman append the note explaining the draft state, so
 *   the reviewer of a PR OPENED as a draft learns why it is one
 *   without going to read the converger's source. The standing
 *   explanation, which covers the mid-life conversion too, is
 *   `assets/sweeper-sweep.yml`'s own header on the sweeper repo.
 */
function pullRequestBody(paths: readonly string[], heldForHuman: boolean): string {
  const body =
    "Automated repo-configuration convergence by the gh-repo-config sweep.\n\n" +
    "Changed files:\n\n" +
    paths.map((p) => `- \`${p}\``).join("\n") +
    "\n";
  if (!heldForHuman) {
    return body;
  }
  return (
    body +
    "\nThis PR changes this repo's own sweeper workflow — the org's trust\n" +
    "anchor, where the release attestation verify and the version pin\n" +
    "live. Under `sweeper-update-policy: manual` the converger opens such\n" +
    "a PR as a **draft** so that nothing can merge it unattended. Read the\n" +
    "diff, then mark it ready for review and merge it in one sitting: every\n" +
    "sweep re-applies the draft, so marking it ready and leaving it open\n" +
    "gets it drafted again on the next one.\n"
  );
}
