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
 *   checks and holds off the merge pass for nothing. Commits other authors
 *   added on an open PR's branch are kept: left in place on top of a
 *   converger commit left alone, or replayed onto the new one. Each is
 *   replayed when it applies, as {@link planReplay} defines it, and
 *   otherwise dropped and named, save a merge of commits the default
 *   branch already holds, which carries nothing and is dropped unnamed. A
 *   branch whose PR was closed without merging is reset the same way,
 *   keeping none of its commits, and a new PR opened on it.
 * - **Whole-file compare.** A file differs when its content differs OR
 *   (for a script) its content matches but its mode is not `100755`. The
 *   content compared and written is the desired content with every
 *   `uses:` pin the target holds at a newer release, at that release's own
 *   commit, kept at the target's pin ({@link reconcilePins}), so the sweep
 *   never moves a pin backwards.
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
 *   changed paths include that workflow, or that leaves a branch head
 *   differing from the default branch at it, whether or not the tick lands
 *   a commit on its branch. Draft state is the hold itself: nothing merges
 *   a draft PR, so the reservation does not rest on a ruleset that a
 *   first-tick sweeper repo does not have yet, nor on any workflow's
 *   cooperation.
 *   The hold is re-asserted on every tick with a diff, so marking such
 *   a PR ready without merging it holds only until the next one.
 *   Under a policy that stops reserving that path — `auto` or `off` —
 *   the release runs instead: a draft PR on that same branch is marked
 *   ready, since nothing else would ever lift a hold the org has
 *   stopped asking for.
 * - **A PR keeping an unreviewed commit is a draft.** On any repo, a PR
 *   whose branch keeps another author's commit whose GitHub author is not
 *   an App the repo's `protect-main` ruleset lists as a bypass actor is held
 *   the same way, since the sweep's merge bypasses that ruleset's reviews.
 *   This author test is the second lock beside the `protect-converge`
 *   ruleset, which lets only the repository admin role and those Apps push
 *   to the branch at all. A draft the sweep placed for this hold, whose
 *   description carries a marker the sweep writes only then, is marked ready
 *   on the first tick with a diff that keeps no such commit and has no other
 *   hold; a PR that was already a draft when such a commit arrived is left a
 *   draft.
 */
import {
  buildDesiredFiles,
  sweeperHumanApprovalPaths,
  sweeperPolicyReleasesHold,
  type DesiredFile,
  type DesiredFilesOptions,
} from "./files.js";
import { readOrgCommunityFiles } from "./community.js";
import { reconcilePins } from "./pin-reconcile.js";
import type { RepoContext } from "./render.js";
import {
  ContentsClient,
  FILE_MODE,
  GITLINK_MODE,
  type BranchCommit,
  type ExistingEntry,
  type PullRequestResult,
} from "../github/contents.js";

/** The fixed work-branch name the converger owns on every target repo. */
export const CONVERGE_BRANCH = "gh-repo-config/converge";

/**
 * How many times one {@link convergeRepoFiles} call reads and compares a
 * repo. One auto-merge needs a second attempt. A PR list that keeps showing
 * a merged PR as open would otherwise need them without end.
 */
const MAX_CONVERGE_ATTEMPTS = 3;

/** Outcome of converging one repo's files. */
export interface ConvergeResult {
  /** Paths of the files that differed from the default branch's (may be empty). */
  readonly changed: readonly string[];
  /**
   * The PR that carries the changes, or `undefined` when nothing
   * differed (no branch, no PR). Under `dryRun`, present only when an open
   * PR already carries them on the default branch's current head, so a real
   * run would leave its branch alone; `draft` is then the state a real run
   * would leave the PR in.
   */
  readonly pullRequest?: PullRequestResult;
  /**
   * Why {@link pullRequest}'s description could not be updated. Absent when
   * it was updated or needed no update. The PR's branch and draft state are
   * this tick's either way, so the PR can still merge.
   */
  readonly bodyUpdateError?: string;
  /**
   * Under `dryRun`, the open PR whose branch a real run would move to a new
   * converger commit, because the branch does not hold a converger commit
   * with this tick's files on the default branch's current head, followed by
   * nothing but other authors' commits that leave those files as it has
   * them. The branch head's checks say nothing about the commit the real
   * run would merge. `draft` is the state a real run would leave the PR in.
   */
  readonly outdatedPullRequest?: {
    readonly number: number;
    readonly url: string;
    readonly draft: boolean;
  };
  /**
   * The SHAs of the commits other authors added to the PR's branch that
   * could not be replayed onto this tick's converger commit, and so are no
   * longer on the branch, in the branch's order; under `dryRun`, the ones a
   * real run would drop, beside {@link outdatedPullRequest}. Absent when none
   * was dropped. A merge commit whose merged parents the default branch
   * already holds is dropped without being named here: the new base holds
   * what it merged.
   */
  readonly droppedCommits?: readonly string[];
  /**
   * The SHAs of the commits other authors added that the PR's branch keeps,
   * or under `dryRun` would keep, and whose GitHub author is not an App the
   * repo's `protect-main` ruleset lists as a bypass actor, in the branch's
   * order: as they stand on the branch, or under `dryRun` as the authors
   * pushed them.
   * Absent when there is none. The sweep merges through the converger App's
   * bypass of that ruleset's reviews, so such a PR is held for a person:
   * {@link pullRequest} or {@link outdatedPullRequest} is a draft.
   */
  readonly unreviewedCommits?: readonly string[];
  /** `true` when nothing differed, so there is no PR to wait on. */
  readonly noop: boolean;
  /**
   * The open PR a no-op closed as obsolete, or under `dryRun` would
   * close. Absent when none was open, or when something differed.
   */
  readonly closedPullRequest?: { readonly number: number; readonly url: string };
}

/** What {@link convergeRepoFiles} takes beyond the repo it converges. */
export interface ConvergeOptions extends DesiredFilesOptions {
  /**
   * The converger App's slug. A commit on {@link CONVERGE_BRANCH} is the
   * converger's own only when GitHub attributes its author to
   * `<appSlug>[bot]`, the identity the merge pass matches the converger's
   * PRs by; every other commit is another author's, kept on an open PR's
   * branch as {@link convergeRepoFiles} describes.
   */
  readonly appSlug: string;
  /**
   * Reads the `<slug>[bot]` logins of the Apps the repo's `protect-main`
   * ruleset lists as bypass actors. Called only when another author's commit
   * is kept on the PR's branch, to tell whether it may merge unattended.
   */
  readonly bypassAppLogins: () => Promise<ReadonlySet<string>>;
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
  existing: ExistingEntry | undefined,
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
 * recursive tree (every blob path in it, not just `desired.path`), which
 * is why the caller passes the blobs' key set rather than a single
 * `existing` lookup.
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
 * it closes the PR an earlier tick left open on that branch, if any.
 *
 * The commit's base is always the **current default-branch head**, so a
 * stale prior-run branch is reset onto the latest default head rather
 * than stacked on an outdated base. An open PR's branch whose converger
 * commit already has this tree and that single parent, with nothing but
 * other authors' commits after it that leave this tree's changed files as
 * it has them, gets no commit and no ref update, and its result carries
 * `unchanged: true`.
 *
 * Commits other authors added to an open PR's branch are kept: when the
 * branch moves to a new converger commit, each is replayed on top of it in
 * its original order, with its original author and message. A commit that
 * changes a file the converger commit writes, or no longer applies, is
 * dropped and named in {@link ConvergeResult.droppedCommits}, save a merge
 * of commits the default branch already holds, which is dropped unnamed;
 * the PR is not held for it. A kept commit whose author is no App on the
 * repo's `protect-main` bypass list holds the PR for a person, and is
 * named in {@link ConvergeResult.unreviewedCommits}.
 *
 * An open PR that merges or closes while the files are compared and the
 * tree is built, or that merges before a tick with no diff closes it,
 * starts the converge over, on the default branch as that left it. When
 * that happens on each of {@link MAX_CONVERGE_ATTEMPTS} attempts, it throws
 * an error naming the PR, so the repo stays due and a later sweep retries it.
 *
 * @param client the git-data/PR client (already authenticated).
 * @param owner the target repo's owner (org/user).
 * @param repo the target repo's name (without owner).
 * @param dryRun when `true`, decide and report diffs without writing.
 * @param options the converger App's slug, the reader of the repo's
 *   `protect-main` bypass Apps, and the per-org inputs
 *   {@link buildDesiredFiles} takes. When `communityFiles` is absent it is
 *   read here from the owner's `.github` repo ({@link readOrgCommunityFiles});
 *   a sweep converging many repos of one org passes it in, read once,
 *   instead.
 */
export async function convergeRepoFiles(
  client: ContentsClient,
  owner: string,
  repo: string,
  dryRun: boolean,
  options: ConvergeOptions,
): Promise<ConvergeResult> {
  const communityFiles = options.communityFiles ?? (await readOrgCommunityFiles(client, owner));
  for (let attempt = 1; ; attempt++) {
    const outcome = await attemptConverge(client, owner, repo, dryRun, {
      ...options,
      communityFiles,
    });
    if (!("gonePullRequest" in outcome)) {
      return outcome;
    }
    if (attempt === MAX_CONVERGE_ATTEMPTS) {
      throw new Error(
        `Gave up converging ${owner}/${repo} after ${attempt} attempts: ` +
          `${owner}/${repo}#${outcome.gonePullRequest} was listed as open, then found not to be`,
      );
    }
  }
}

/**
 * One attempt of {@link convergeRepoFiles}. Returns the number of the PR it
 * read as open, as `gonePullRequest`, when that PR merged or closed before
 * the attempt could act on it: what the attempt compared may be out of date,
 * and it has not moved the work branch or opened a PR.
 */
async function attemptConverge(
  client: ContentsClient,
  owner: string,
  repo: string,
  dryRun: boolean,
  options: ConvergeOptions,
): Promise<ConvergeResult | { readonly gonePullRequest: number }> {
  const defaultBranch = await client.getDefaultBranch(owner, repo);
  const ctx: RepoContext = { org: owner, repo, defaultBranch };
  const desired = buildDesiredFiles(ctx, options);

  // The open PR is read before the default branch. GitHub's native
  // auto-merge can merge it at any moment, and in the other order a merge
  // between the two reads would leave no open PR to find and a tree read
  // that predates the merge, so a no-op decided on files no longer there.
  const prBeforeRead = await client.findOpenPullRequest(
    owner,
    repo,
    CONVERGE_BRANCH,
    defaultBranch,
  );
  const baseSha = await client.getBranchHeadSha(owner, repo, defaultBranch);
  const existingTree = await client.readTree(owner, repo, baseSha);
  // A submodule at a desired file's path is not a copy of that file.
  const existingBlobs = new Map(
    [...existingTree].filter(([, entry]) => entry.mode !== GITLINK_MODE),
  );
  const existingPaths = new Set(existingBlobs.keys());

  // Determine which desired files differ. Read the existing blob content
  // only for paths that exist (so a large tree with no matching paths
  // costs no blob reads). A release tag's commit is read once per
  // converge, however many of the files pin that release.
  const tagCommits = new Map<string, Promise<string | undefined>>();
  const tagCommit = (repository: string, tag: string): Promise<string | undefined> => {
    const key = `${repository}@${tag}`;
    let read = tagCommits.get(key);
    if (read === undefined) {
      const [actionOwner, actionRepo] = repository.split("/");
      read = client.findTagCommitSha(actionOwner, actionRepo, tag);
      tagCommits.set(key, read);
    }
    return read;
  };
  const changed: DesiredFile[] = [];
  for (const file of desired) {
    // Seed-if-absent community files (issue #18): skip entirely — never
    // compared for drift, never overwritten — once the target has its
    // own copy anywhere GitHub honors that file kind.
    if (file.honoredLocations && hasOwnCopy(file, existingPaths)) {
      continue;
    }
    const existing = existingBlobs.get(file.path);
    const existingContent = existing ? await client.readBlob(owner, repo, existing.sha) : undefined;
    // A pin the repo holds at a newer release than the payload, at that
    // release's commit, stays, so a file that differs only in such pins is
    // not written at all.
    const reconciled = {
      ...file,
      content: await reconcilePins(file.content, existingContent, tagCommit),
    };
    if (fileDiffers(reconciled, existing, existingContent)) {
      changed.push(reconciled);
    }
  }

  if (changed.length === 0) {
    if (prBeforeRead === undefined) {
      return { changed: [], noop: true };
    }
    // A PR that merged before the close may have put its files on the default
    // branch after the read above, so the no-op may no longer hold.
    if (!dryRun && !(await client.closePullRequest(owner, repo, prBeforeRead.number))) {
      return { gonePullRequest: prBeforeRead.number };
    }
    return {
      changed: [],
      noop: true,
      closedPullRequest: { number: prBeforeRead.number, url: prBeforeRead.url },
    };
  }

  // Create a blob per changed file, then one tree overlaying them on the
  // default-branch head's tree, then — unless an open PR's branch already
  // holds that tree on that base — a commit with the other authors' commits
  // replayed on it, then point the work branch at the last of them. The
  // git-data flow lets each tree entry carry an explicit mode, so scripts
  // land 100755. A dry run creates none of them.
  const changedPaths = changed.map((f) => f.path);
  const treeSha = dryRun
    ? undefined
    : await createConvergedTree(client, owner, repo, baseSha, changed);

  // The reads and creates above take long enough for GitHub's native
  // auto-merge to merge the PR meanwhile. The diff then predates the merge:
  // a file the merged PR changed and this diff leaves out would stay as
  // that PR left it. So the PR is read again, and one that is gone starts
  // the converge over.
  const existingPr = await client.findOpenPullRequest(owner, repo, CONVERGE_BRANCH, defaultBranch);
  if (prBeforeRead !== undefined && existingPr?.number !== prBeforeRead.number) {
    return { gonePullRequest: prBeforeRead.number };
  }

  // The paths the branch's head changes decide the hold: this tick's changed
  // paths, and every path at which the head the tick leaves on the branch, or
  // that a dry run predicts, differs from the default branch's head, however
  // another author's commit put it there, a merge included. This tick's are
  // diffed against the DEFAULT branch, so the anchor is in every tick's
  // changed set for as long as the PR is unmerged, and the hold is therefore
  // re-asserted each tick, an unchanged branch included: a maintainer who
  // marks the held PR ready and then waits has it drafted again on the next
  // one. Landing it means marking it ready and merging it in one sitting. The
  // failure direction is deliberate — more holding, never an unattended
  // merge.
  const reserved = sweeperHumanApprovalPaths(owner, repo, options);
  const touchesReserved = (paths: readonly string[]): boolean =>
    paths.some((p) => reserved.includes(p));
  // A draft on this branch that nothing holds this tick is a hold the sweep
  // itself placed and whose justification is gone, under a policy that no
  // longer reserves the anchor (`auto`, or `off`), or when its description
  // carries the marker the sweep writes only on a draft it placed for an
  // unreviewed commit. Only the sweep can lift it — nothing else ever marks
  // a converger PR ready.
  const placedUnreviewedDraft =
    existingPr?.draft === true && existingPr.body.includes(UNREVIEWED_DRAFT_MARKER);
  const releasesHold = (holdForHuman: boolean): boolean =>
    existingPr?.draft === true &&
    !holdForHuman &&
    (sweeperPolicyReleasesHold(owner, repo, options) || placedUnreviewedDraft);
  const draftFor = (holdForHuman: boolean): boolean =>
    holdForHuman || (existingPr?.draft === true && !releasesHold(holdForHuman));

  const convergerLogin = `${options.appSlug}[bot]`;
  const isConvergers = (commit: BranchCommit): boolean => commit.authorLogin === convergerLogin;
  // The commits among `kept`, other authors' commits the branch keeps, whose
  // GitHub author is no App on the repo's `protect-main` bypass list. The
  // merge pass merges through the converger App's bypass of that ruleset's
  // reviews, so any of them holds the PR for a person, who merges it under
  // those reviews. The bypass list is read only when a commit is kept.
  const unreviewedAmong = async (kept: readonly BranchCommit[]): Promise<BranchCommit[]> => {
    if (kept.length === 0) {
      return [];
    }
    const bypassLogins = await options.bypassAppLogins();
    return kept.filter((c) => c.authorLogin === undefined || !bypassLogins.has(c.authorLogin));
  };
  const unreviewedField = (
    unreviewed: readonly BranchCommit[],
  ): { unreviewedCommits?: readonly string[] } =>
    unreviewed.length > 0 ? { unreviewedCommits: unreviewed.map((c) => c.sha) } : {};
  const droppedField = (
    droppedCommits: readonly string[],
  ): { droppedCommits?: readonly string[] } =>
    droppedCommits.length > 0 ? { droppedCommits } : {};
  const readTree = (sha: string): Promise<ReadonlyMap<string, ExistingEntry>> =>
    client.readTree(owner, repo, sha);
  // Whether a branch head left as it stands, on top of `commits`, differs
  // from the default branch's head at a reserved path. Its tree is read only
  // on a repo that reserves any, and only when another author's commit is
  // among `commits`: the converger's commit alone differs only at this
  // tick's changed paths.
  const headTouchesReserved = async (
    headSha: string,
    commits: readonly BranchCommit[],
  ): Promise<boolean> =>
    reserved.length > 0 &&
    !commits.every(isConvergers) &&
    touchesReserved(pathsBetween(existingTree, await client.readTree(owner, repo, headSha)));
  // The plan for replaying the other authors' commits among `commits` onto a
  // new converger commit.
  const planFor = (commits: readonly BranchCommit[]): Promise<ReplayPlan> =>
    planReplay(
      client,
      owner,
      repo,
      existingTree,
      changed,
      commits.filter((c) => !isConvergers(c)),
      new Set(commits.map((c) => c.sha)),
    );

  if (treeSha === undefined) {
    if (existingPr === undefined) {
      return { changed: changedPaths, noop: false };
    }
    const { number, url } = existingPr;
    const branchHead = await client.findBranchHeadSha(owner, repo, CONVERGE_BRANCH);
    const branchCommits =
      branchHead === undefined
        ? []
        : await client.listBranchCommits(owner, repo, baseSha, branchHead);
    const held =
      branchHead !== undefined &&
      (await branchHoldsTree(
        branchCommits,
        baseSha,
        isConvergers,
        (commit) => commitHoldsFiles(client, owner, repo, commit.sha, existingTree, changed),
        changedPaths,
        readTree,
      ));
    // The head a real run would leave: the branch as it stands, or a new
    // converger commit with the commits that would apply replayed on it.
    let othersHold: boolean;
    let kept: readonly BranchCommit[];
    let droppedCommits: readonly string[] = [];
    if (held) {
      othersHold = await headTouchesReserved(branchHead, branchCommits);
      kept = branchCommits.slice(1);
    } else {
      const plan = await planFor(branchCommits);
      othersHold = touchesReserved(plan.pathsOffBase);
      kept = plan.steps.map((s) => s.commit);
      droppedCommits = plan.droppedCommits;
    }
    const unreviewed = await unreviewedAmong(kept);
    const draft = draftFor(touchesReserved(changedPaths) || othersHold || unreviewed.length > 0);
    return branchHead === undefined || !held
      ? {
          changed: changedPaths,
          noop: false,
          outdatedPullRequest: { number, url, draft },
          ...droppedField(droppedCommits),
          ...unreviewedField(unreviewed),
        }
      : {
          changed: changedPaths,
          pullRequest: { number, url, headSha: branchHead, updated: false, unchanged: true, draft },
          ...unreviewedField(unreviewed),
          noop: false,
        };
  }

  // Reset the fixed work branch onto a new commit, replaying onto it each
  // commit another author added to an open PR's branch that still applies,
  // as `planReplay` defines it, then open the PR unless one is already open
  // for that branch (in which case the branch update already carries the
  // new files into the existing PR). Whether the
  // branch exists decides create versus force-update, not whether a PR is
  // open: a PR closed without merging leaves its branch behind, and its
  // commits are not kept. An open PR's branch whose converger commit already
  // holds this tree on this base is left untouched.
  const branchHead = await client.findBranchHeadSha(owner, repo, CONVERGE_BRANCH);
  const branchCommits =
    existingPr !== undefined && branchHead !== undefined
      ? await client.listBranchCommits(owner, repo, baseSha, branchHead)
      : [];
  const unchanged = await branchHoldsTree(
    branchCommits,
    baseSha,
    isConvergers,
    (commit) => commit.treeSha === treeSha,
    changedPaths,
    readTree,
  );
  let headSha: string;
  let droppedCommits: readonly string[] = [];
  let othersHold: boolean;
  // Other authors' commits on the head this tick leaves, as they stand there.
  let kept: readonly BranchCommit[];
  if (unchanged && branchHead !== undefined) {
    headSha = branchHead;
    othersHold = await headTouchesReserved(branchHead, branchCommits);
    kept = branchCommits.slice(1);
  } else {
    const convergerSha = await client.createCommit(
      owner,
      repo,
      commitMessage(changedPaths),
      treeSha,
      baseSha,
    );
    const plan = await planFor(branchCommits);
    kept = await replayCommits(client, owner, repo, convergerSha, plan);
    headSha = kept.at(-1)?.sha ?? convergerSha;
    droppedCommits = plan.droppedCommits;
    othersHold = touchesReserved(plan.pathsOffBase);
    await client.setBranchRef(owner, repo, CONVERGE_BRANCH, headSha, branchHead !== undefined);
  }
  const anchorHold = touchesReserved(changedPaths) || othersHold;
  const unreviewed = await unreviewedAmong(kept);
  const holdForHuman = anchorHold || unreviewed.length > 0;
  const draft = draftFor(holdForHuman);
  // The marker records that the sweep itself drafted the PR for an
  // unreviewed commit: it is written when this tick opens the PR as a draft
  // or converts it for one, and kept while that draft stays held. A PR
  // already a draft when the commit arrived, such as one a maintainer drafted
  // by hand, never gets it, so the sweep never lifts that draft.
  const marksUnreviewedDraft =
    holdForHuman &&
    ((unreviewed.length > 0 && existingPr?.draft !== true) || placedUnreviewedDraft);

  const body = pullRequestBody(
    changedPaths,
    anchorHold,
    unreviewed.length > 0,
    marksUnreviewedDraft,
  );
  if (existingPr) {
    if (holdForHuman && !existingPr.draft) {
      await client.convertPullRequestToDraft(owner, repo, existingPr.number, existingPr.nodeId);
    }
    // The hold is lifted only here, once the branch holds this tick's
    // converger commit — by the reset above, or because it already did —
    // because under `off` that commit's tree is what drops the anchor from
    // the branch.
    if (releasesHold(holdForHuman)) {
      await client.markPullRequestReadyForReview(owner, repo, existingPr.number, existingPr.nodeId);
    }
    // Compared rather than tied to the branch moving: a policy change alters
    // the body on an unchanged branch, and an update that failed is retried
    // by the next converge that finds the PR open. It comes after the hold,
    // so its failure never leaves the anchor unheld, and that failure is
    // returned rather than thrown, since the files do not depend on it.
    let bodyUpdateError: string | undefined;
    if (existingPr.body !== body) {
      try {
        await client.updatePullRequestBody(owner, repo, existingPr.number, body);
      } catch (err) {
        bodyUpdateError = err instanceof Error ? err.message : String(err);
      }
    }
    return {
      changed: changedPaths,
      pullRequest: {
        number: existingPr.number,
        url: existingPr.url,
        headSha,
        updated: !unchanged,
        unchanged,
        draft,
      },
      ...(bodyUpdateError !== undefined ? { bodyUpdateError } : {}),
      ...droppedField(droppedCommits),
      ...unreviewedField(unreviewed),
      noop: false,
    };
  }

  const created = await client.createPullRequest(
    owner,
    repo,
    CONVERGE_BRANCH,
    defaultBranch,
    "Converge repo configuration",
    body,
    draft,
  );
  return {
    changed: changedPaths,
    pullRequest: {
      ...created,
      headSha,
      updated: false,
      unchanged: false,
      draft,
    },
    noop: false,
  };
}

/** The git file mode a desired file is written with. */
function fileMode(file: DesiredFile): string {
  return file.executable ? FILE_MODE.executable : FILE_MODE.regular;
}

/** Create `files`' blobs and their tree over `baseSha`'s; returns its SHA. */
async function createConvergedTree(
  client: ContentsClient,
  owner: string,
  repo: string,
  baseSha: string,
  files: readonly DesiredFile[],
): Promise<string> {
  const entries: { path: string; mode: string; sha: string }[] = [];
  for (const file of files) {
    const sha = await client.createBlob(owner, repo, file.content);
    entries.push({ path: file.path, mode: fileMode(file), sha });
  }
  return client.createTree(owner, repo, baseSha, entries);
}

/**
 * Whether {@link CONVERGE_BRANCH} already holds the converger commit this
 * tick would write, with nothing after it that this tick would not keep:
 * the first of `commits` is the converger's, its only parent is `baseSha`,
 * `holdsTree` accepts it, every commit after it is another author's, and
 * none of those holds anything at `changedPaths` but what the converger
 * commit holds there. A default branch that moved since that commit fails
 * the parent test, and another author's commit that changes a file this tick
 * writes fails the last, so either way the branch is moved to a new
 * converger commit.
 *
 * @param commits the branch's commits the default branch's head lacks, each
 *   after its parents, as {@link ContentsClient.listBranchCommits} lists them.
 * @param holdsTree whether a commit has the tree this tick would write.
 * @param changedPaths the paths this tick's converger commit writes.
 * @param readTree reads a commit's tree.
 */
async function branchHoldsTree(
  commits: readonly BranchCommit[],
  baseSha: string,
  isConvergers: (commit: BranchCommit) => boolean,
  holdsTree: (commit: BranchCommit) => boolean | Promise<boolean>,
  changedPaths: readonly string[],
  readTree: (sha: string) => Promise<ReadonlyMap<string, ExistingEntry>>,
): Promise<boolean> {
  const [first, ...rest] = commits;
  if (
    first === undefined ||
    !isConvergers(first) ||
    first.parentShas.length !== 1 ||
    first.parentShas[0] !== baseSha ||
    rest.some(isConvergers) ||
    !(await holdsTree(first))
  ) {
    return false;
  }
  if (rest.length === 0) {
    return true;
  }
  const convergerTree = await readTree(first.sha);
  for (const commit of rest) {
    const tree = await readTree(commit.sha);
    if (changedPaths.some((path) => !sameEntry(convergerTree.get(path), tree.get(path)))) {
      return false;
    }
  }
  return true;
}

/** Whether two tree entries name the same content at the same mode, or are both absent. */
function sameEntry(a: ExistingEntry | undefined, b: ExistingEntry | undefined): boolean {
  return a?.sha === b?.sha && a?.mode === b?.mode;
}

/** The paths whose entries differ between two trees. */
function pathsBetween(
  before: ReadonlyMap<string, ExistingEntry>,
  after: ReadonlyMap<string, ExistingEntry>,
): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].filter(
    (path) => !sameEntry(before.get(path), after.get(path)),
  );
}

/** How {@link planReplay} would replay other authors' commits onto a converger commit. */
interface ReplayPlan {
  /** The commits that apply, in the branch's order, each with the tree entries it lays down. */
  readonly steps: readonly {
    readonly commit: BranchCommit;
    readonly entries: readonly { path: string; mode: string; sha: string | null }[];
  }[];
  /** The commits that do not apply and are named as dropped, in the branch's order. */
  readonly droppedCommits: readonly string[];
  /** The paths the replayed commits leave differing from the default branch head's tree. */
  readonly pathsOffBase: readonly string[];
}

/**
 * Plan the replay of `commits` onto the converger commit that lays
 * `changed` over `baseTree`, in order, without writing anything, so a dry
 * run predicts the very head a real run builds.
 *
 * A non-merge commit is replayed by laying the files it changed over the
 * tree it lands on, and applies only when it changes none of `changed`'s
 * files, which the converger wins, and each file it changes holds there
 * exactly what it held in the commit's parent. A merge commit is never
 * replayed: one whose merged parents are all reachable from the default
 * branch's head is dropped silently, since the new base holds what it
 * merged. Every other commit that does not apply is dropped and named in
 * `droppedCommits`, and the commits after it are still replayed.
 *
 * @param baseTree the default branch head's tree.
 * @param branchShas every commit on the branch that the default branch's
 *   head lacks. A parent of a branch commit that is not among them is
 *   reachable from that head.
 */
async function planReplay(
  client: ContentsClient,
  owner: string,
  repo: string,
  baseTree: ReadonlyMap<string, ExistingEntry>,
  changed: readonly DesiredFile[],
  commits: readonly BranchCommit[],
  branchShas: ReadonlySet<string>,
): Promise<ReplayPlan> {
  const steps: ReplayPlan["steps"][number][] = [];
  const droppedCommits: string[] = [];
  // The tree the next commit lands on, but at `changed`'s paths, which no
  // replayed commit touches and the converger commit's tree holds instead.
  const landing = new Map(baseTree);
  const convergerPaths = new Set(changed.map((f) => f.path));
  const trees = new Map<string, Map<string, ExistingEntry>>();
  const treeOf = async (sha: string): Promise<Map<string, ExistingEntry>> => {
    const tree = trees.get(sha) ?? (await client.readTree(owner, repo, sha));
    trees.set(sha, tree);
    return tree;
  };
  const landsOn = (path: string, entry: ExistingEntry | undefined): boolean =>
    !convergerPaths.has(path) && sameEntry(landing.get(path), entry);
  for (const commit of commits) {
    if (commit.parentShas.length > 1) {
      if (commit.parentShas.slice(1).some((sha) => branchShas.has(sha))) {
        droppedCommits.push(commit.sha);
      }
      continue;
    }
    const before =
      commit.parentShas.length === 0
        ? new Map<string, ExistingEntry>()
        : await treeOf(commit.parentShas[0]);
    const after = await treeOf(commit.sha);
    const paths = pathsBetween(before, after);
    if (!paths.every((path) => landsOn(path, before.get(path)))) {
      droppedCommits.push(commit.sha);
      continue;
    }
    steps.push({
      commit,
      entries: paths.map((path) => {
        const entry = after.get(path);
        return entry
          ? { path, mode: entry.mode, sha: entry.sha }
          : { path, mode: before.get(path)?.mode ?? FILE_MODE.regular, sha: null };
      }),
    });
    for (const path of paths) {
      const entry = after.get(path);
      if (entry) {
        landing.set(path, entry);
      } else {
        landing.delete(path);
      }
    }
  }
  return { steps, droppedCommits, pathsOffBase: pathsBetween(baseTree, landing) };
}

/**
 * Write `plan`'s commits onto `ontoSha`, each as a new commit with the
 * original's author and message, and return the commits written, oldest
 * first. Each keeps the original's `authorLogin`, since GitHub attributes
 * the author by the email the replay keeps.
 */
async function replayCommits(
  client: ContentsClient,
  owner: string,
  repo: string,
  ontoSha: string,
  plan: ReplayPlan,
): Promise<BranchCommit[]> {
  const replayed: BranchCommit[] = [];
  let headSha = ontoSha;
  for (const { commit, entries } of plan.steps) {
    const treeSha = await client.createTree(owner, repo, headSha, entries);
    const sha = await client.createCommit(
      owner,
      repo,
      commit.message,
      treeSha,
      headSha,
      commit.author,
    );
    replayed.push({ ...commit, sha, treeSha, parentShas: [headSha] });
    headSha = sha;
  }
  return replayed;
}

/**
 * Whether a commit's files and submodule gitlinks are exactly `baseTree`
 * overlaid with `changed`. This is how a dry run, which creates no tree to
 * compare SHAs with, tells a branch already holding this tick's files.
 */
async function commitHoldsFiles(
  client: ContentsClient,
  owner: string,
  repo: string,
  commitSha: string,
  baseTree: ReadonlyMap<string, ExistingEntry>,
  changed: readonly DesiredFile[],
): Promise<boolean> {
  const tree = await client.readTree(owner, repo, commitSha);
  const changedPaths = new Set(changed.map((f) => f.path));
  const kept = [...baseTree].filter(([path]) => !changedPaths.has(path));
  if (
    tree.size !== kept.length + changed.length ||
    kept.some(([path, { sha, mode }]) => {
      const entry = tree.get(path);
      return entry?.sha !== sha || entry.mode !== mode;
    })
  ) {
    return false;
  }
  for (const file of changed) {
    const blob = tree.get(file.path);
    if (
      blob?.mode !== fileMode(file) ||
      (await client.readBlob(owner, repo, blob.sha)) !== file.content
    ) {
      return false;
    }
  }
  return true;
}

/** The commit message for a converge commit, listing the changed paths. */
function commitMessage(paths: readonly string[]): string {
  return "Converge repo configuration\n\n" + paths.map((p) => `- ${p}`).join("\n") + "\n";
}

/**
 * The marker a PR's body carries while it is a draft the sweep placed for an
 * unreviewed commit. The sweep lifts such a draft once nothing holds it.
 */
const UNREVIEWED_DRAFT_MARKER = "<!-- gh-repo-config: unreviewed-commit draft -->";

/**
 * The note a held PR's body carries while another author's commit that no
 * `protect-main` bypass App wrote holds it.
 */
const UNREVIEWED_HOLD_NOTE =
  "\nThis PR carries commits by authors that are not Apps on this repo's\n" +
  "`protect-main` bypass list. The sweep merges through the converger App's\n" +
  "bypass of that ruleset's reviews, so it keeps such a PR a **draft** and\n" +
  "never merges it. Review those commits, then mark the PR ready for review\n" +
  "and merge it under `protect-main`'s reviews in one sitting: every sweep\n" +
  "that converges this repo while such a commit is kept re-applies the draft.\n";

/**
 * The PR body for a converge PR, listing the changed paths. An open PR
 * whose body is any other text has it replaced, hand edits included.
 *
 * `anchorHold` and `unreviewedHold` each append a note explaining the draft
 * state, so the reviewer of a held PR learns why it is a draft without going
 * to read the converger's source.
 *
 * @param anchorHold the PR is held because it changes the sweeper repo's
 *   trust anchor.
 * @param unreviewedHold the PR is held because it keeps another author's
 *   commit that no `protect-main` bypass App wrote.
 * @param unreviewedDraft the PR is a draft the sweep placed for such a
 *   commit, recorded by {@link UNREVIEWED_DRAFT_MARKER}.
 */
function pullRequestBody(
  paths: readonly string[],
  anchorHold: boolean,
  unreviewedHold: boolean,
  unreviewedDraft: boolean,
): string {
  let body =
    "Automated repo-configuration convergence by the gh-repo-config sweep.\n\n" +
    "Changed files:\n\n" +
    paths.map((p) => `- \`${p}\``).join("\n") +
    "\n";
  if (anchorHold) {
    body +=
      "\nThis PR changes this repo's own sweeper workflow — the org's trust\n" +
      "anchor, where the release attestation verify and the version pin\n" +
      "live. Under `sweeper-update-policy: manual` the converger keeps such\n" +
      "a PR a **draft** so that nothing can merge it unattended. Read the\n" +
      "diff, then mark it ready for review and merge it in one sitting: every\n" +
      "sweep re-applies the draft, so marking it ready and leaving it open\n" +
      "gets it drafted again on the next one.\n";
  }
  if (unreviewedHold) {
    body += UNREVIEWED_HOLD_NOTE;
  }
  if (unreviewedDraft) {
    body += `\n${UNREVIEWED_DRAFT_MARKER}\n`;
  }
  return body;
}
