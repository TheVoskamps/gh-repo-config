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
 * - **Whether the branch exists decides create versus update**: an open
 *   PR's branch exists, and with none open the branch is looked up rather
 *   than assumed absent. A branch with no open PR is what a closed PR
 *   leaves, and closing it rejected what it held: it is reset onto this
 *   run's commit alone and a new PR opened, and the result names each
 *   commit on it another author made.
 * - **Whole-file compare.** A file differs when its content differs OR
 *   (for a script) its content matches but its mode is not `100755`. The
 *   content compared and written is the desired file's with its `uses:`
 *   pins reconciled against the existing copy (`pin-reconcile.ts`), so a
 *   pin the repo holds newer, at its tag's commit, is kept.
 * - **No diff → no branch, no PR.** An already-converged repo gets no
 *   commit, and an open PR left on the work branch is closed: it was
 *   rendered from an earlier config, repo settings file, repo file list or
 *   release, and merging it would undo the state this tick found converged.
 * - **Seed-if-absent, on a public repo only, never overwrite.** A
 *   community/governance {@link DesiredFile} (one carrying
 *   `honoredLocations`) is written only when the target is public and has
 *   no copy at its own path nor at any honored basename-location; when
 *   the target already has its own (byte-identical or not) the file is
 *   skipped entirely, not compared for drift. Its seed content is the
 *   org's own, read from the org's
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
import { createHash } from "node:crypto";
import {
  buildDesiredFiles,
  DEPENDABOT_YML_PATH,
  renderDependabotFile,
  sweeperHumanApprovalPaths,
  sweeperPolicyReleasesHold,
  type DesiredFile,
  type DesiredFilesOptions,
} from "./files.js";
import { readOrgCommunityFiles } from "./community.js";
import { reconcilePins, type TagCommitLookup } from "./pin-reconcile.js";
import type { RepoContext } from "./render.js";
import {
  ContentsClient,
  FILE_MODE,
  GITLINK_MODE,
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
   * commit, because its current head holds other files or is not based on
   * the default branch's current head. That head's checks say nothing about
   * the commit the real run would merge. `draft` is the state a real run
   * would leave the PR in.
   */
  readonly outdatedPullRequest?: {
    readonly number: number;
    readonly url: string;
    readonly draft: boolean;
  };
  /**
   * Under `dryRun`, the PR a real run would open, present exactly when
   * something differed and no PR was open: the branch it would merge into,
   * and whether it would be opened as a draft. A dry run opens no PR for the
   * merge pass to list, so that pass previews this one from here.
   */
  readonly newPullRequest?: { readonly baseRef: string; readonly draft: boolean };
  /** `true` when nothing differed, so there is no PR to wait on. */
  readonly noop: boolean;
  /**
   * The open PR a no-op closed as obsolete, or under `dryRun` would
   * close. Absent when none was open, or when something differed.
   */
  readonly closedPullRequest?: { readonly number: number; readonly url: string };
  /**
   * Present exactly when something differed and {@link CONVERGE_BRANCH}
   * existed with no open PR, as a closed PR leaves it: the SHAs of the
   * commits on it the default branch lacks whose GitHub author is not
   * `<appSlug>[bot]`, which resetting the branch discarded, or under
   * `dryRun` would discard. Empty when every such commit is the App's. On a
   * branch sharing no history with the default branch, the commits named are
   * those its head reaches through no `<appSlug>[bot]` commit, so the
   * history the App's commits were based on is left out unless the head
   * also reaches it around them, as through a merge.
   */
  readonly discardedCommits?: readonly string[];
}

/**
 * What {@link buildDesiredFiles} takes, plus what only the writer needs.
 * Every field but `repoConfig` holds one value for all repos of an org, so a
 * sweep passes the same values for each repo it converges. `repoConfig` is the
 * repo's own, passed in rather than read here so that the hash the repo is
 * stamped with is that of the content these files were rendered from. Whatever
 * else differs per repo, such as its default branch, visibility and file
 * paths, the writer reads itself.
 */
export interface ConvergeOptions extends Omit<DesiredFilesOptions, "repoPaths"> {
  /**
   * The converger App's slug. A commit whose GitHub author is
   * `<appSlug>[bot]` is the converger's own, and is never named in
   * {@link ConvergeResult.discardedCommits}. Absent, every commit the
   * default branch lacks is named: on a branch sharing no history with it,
   * the branch's whole history.
   */
  readonly appSlug?: string;
}

/**
 * The clause a log line or error message appends to name
 * {@link ConvergeResult.discardedCommits}: the other authors' commits that
 * resetting {@link CONVERGE_BRANCH} discarded, or under `dryRun` would
 * discard. Empty when `shas` is absent or empty.
 */
export function describeDiscardedCommits(
  shas: readonly string[] | undefined,
  dryRun: boolean,
): string {
  if (shas === undefined || shas.length === 0) {
    return "";
  }
  const verb = dryRun ? "would be discarded" : "discarded";
  return `; other authors' commits ${verb} from the branch: ${shas.join(", ")}`;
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

/** A tree's entries that are files, leaving out the submodules. */
function fileEntries(tree: ReadonlyMap<string, ExistingEntry>): Map<string, ExistingEntry> {
  return new Map([...tree].filter(([, entry]) => entry.mode !== GITLINK_MODE));
}

/** The SHA git gives a blob holding `content`. */
function blobSha(content: string): string {
  const bytes = Buffer.from(content, "utf8");
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

/**
 * Whether a repo's default branch holds, byte for byte, the `dependabot.yml`
 * a converge would render for it now. It makes two requests, for the default
 * branch's name and for its file list, and reads no file: the list decides
 * which ecosystems render and carries the hash of the file in place.
 *
 * @param options as {@link convergeRepoFiles} takes them.
 * @returns `false` too when the file cannot be rendered, since the converge
 *   that then runs renders the same file and throws that error.
 * @throws when either read fails, or GitHub truncates the file list.
 */
export async function dependabotYmlIsCurrent(
  client: ContentsClient,
  owner: string,
  repo: string,
  options: ConvergeOptions = {},
): Promise<boolean> {
  const { defaultBranch } = await client.getRepo(owner, repo);
  const files = fileEntries(await client.readTree(owner, repo, `heads/${defaultBranch}`));
  let content: string;
  try {
    content = renderDependabotFile(
      { org: owner, repo, defaultBranch },
      { ...options, repoPaths: [...files.keys()] },
    );
  } catch {
    return false;
  }
  return files.get(DEPENDABOT_YML_PATH)?.sha === blobSha(content);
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
 * than stacked on an outdated base — the "update the existing branch"
 * path the issue calls for. An open PR's branch whose head already has
 * this tree and that single parent gets no commit and no ref update,
 * and its result carries `unchanged: true`.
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
 * @param options the per-org inputs and the repo's own settings, as
 *   {@link buildDesiredFiles} takes them, and the converger App's slug.
 *   When `communityFiles` is absent it is read here from the owner's
 *   `.github` repo ({@link readOrgCommunityFiles}); a sweep converging many
 *   repos of one org passes it in, read once, instead. Pass the org's
 *   content whatever the repo's visibility: on a repo that is not public,
 *   none of it is seeded.
 */
export async function convergeRepoFiles(
  client: ContentsClient,
  owner: string,
  repo: string,
  dryRun: boolean,
  options: ConvergeOptions = {},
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
  const { defaultBranch, isPublic } = await client.getRepo(owner, repo);
  const ctx: RepoContext = { org: owner, repo, defaultBranch };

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
  const existingBlobs = fileEntries(existingTree);
  const existingPaths = new Set(existingBlobs.keys());
  // The community files, such as an open-source license, are for public
  // repos only.
  const desired = buildDesiredFiles(ctx, {
    ...options,
    ...(isPublic ? {} : { communityFiles: {} }),
    repoPaths: [...existingPaths],
  });

  // Determine which desired files differ. Read the existing blob content
  // only for paths that exist (so a large tree with no matching paths
  // costs no blob reads). A file with an existing copy is compared, and
  // written, with its `uses:` pins reconciled against that copy's, so no
  // pin moves backwards.
  const tagCommit = memoizedTagCommitLookup(client);
  const changed: DesiredFile[] = [];
  for (const desiredFile of desired) {
    // Seed-if-absent community files (issue #18): skip entirely — never
    // compared for drift, never overwritten — once the target has its
    // own copy anywhere GitHub honors that file kind.
    if (desiredFile.honoredLocations && hasOwnCopy(desiredFile, existingPaths)) {
      continue;
    }
    const existing = existingBlobs.get(desiredFile.path);
    const existingContent = existing ? await client.readBlob(owner, repo, existing.sha) : undefined;
    const file =
      existingContent === undefined
        ? desiredFile
        : {
            ...desiredFile,
            content: await reconcilePins(desiredFile.content, existingContent, tagCommit),
          };
    if (fileDiffers(file, existing, existingContent)) {
      changed.push(file);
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

  const changedPaths = changed.map((f) => f.path);

  // Whether the work branch exists decides create versus update. An open
  // PR's branch exists. With none open, a closed PR can have left its
  // branch, and closing it rejected what the branch held. That branch is
  // read before anything is written, so a failed read leaves no object
  // behind.
  const leftoverCommits =
    prBeforeRead === undefined
      ? await leftoverBranchCommits(client, owner, repo, baseSha, options.appSlug)
      : undefined;

  // Create a blob per changed file, then one tree overlaying them on the
  // default-branch head's tree, then — unless an open PR's branch already
  // holds that tree on that base — a commit, then point the work branch
  // at it. The git-data flow lets each tree entry carry an explicit mode,
  // so scripts land 100755. A dry run creates none of them.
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
  // Under a policy that no longer reserves the anchor (`auto`, or `off`), a
  // draft on this branch is a hold the sweep itself placed and whose
  // justification is gone, and only the sweep can lift it — nothing else
  // ever marks a converger PR ready.
  const releaseHold = existingPr?.draft === true && sweeperPolicyReleasesHold(owner, repo, options);
  const draft = (existingPr?.draft === true || holdForHuman) && !releaseHold;

  // A PR opened since the first read owns its branch, which the reset then
  // treats as an open PR's.
  const discardedCommits = existingPr === undefined ? leftoverCommits : undefined;
  const discarded = discardedCommits !== undefined ? { discardedCommits } : {};

  if (treeSha === undefined) {
    if (existingPr === undefined) {
      return {
        changed: changedPaths,
        newPullRequest: { baseRef: defaultBranch, draft },
        noop: false,
        ...discarded,
      };
    }
    const { number, url } = existingPr;
    const headSha = await branchHeadHoldingTree(client, owner, repo, baseSha, (head) =>
      commitHoldsFiles(client, owner, repo, head, existingTree, changed),
    );
    return headSha === undefined
      ? { changed: changedPaths, noop: false, outdatedPullRequest: { number, url, draft } }
      : {
          changed: changedPaths,
          pullRequest: { number, url, headSha, updated: false, unchanged: true, draft },
          noop: false,
        };
  }

  // Reset the fixed work branch onto a new commit (force-update when a
  // prior-run branch is still around, whether or not a PR is open on it),
  // then open the PR unless one is already open for that branch (in which
  // case the branch update already carries the new files into the existing
  // PR). An open PR's branch that already holds this tree on this base is
  // left untouched.
  const heldSha =
    existingPr !== undefined
      ? await branchHeadHoldingTree(
          client,
          owner,
          repo,
          baseSha,
          (_, headTreeSha) => headTreeSha === treeSha,
        )
      : undefined;
  const unchanged = heldSha !== undefined;
  const headSha =
    heldSha ??
    (await client.createCommit(owner, repo, commitMessage(changedPaths), treeSha, baseSha));
  if (!unchanged) {
    await client.setBranchRef(
      owner,
      repo,
      CONVERGE_BRANCH,
      headSha,
      existingPr !== undefined || discardedCommits !== undefined,
    );
  }

  const body = pullRequestBody(changedPaths, holdForHuman);
  if (existingPr) {
    if (holdForHuman && !existingPr.draft) {
      await client.convertPullRequestToDraft(owner, repo, existingPr.number, existingPr.nodeId);
    }
    // The hold is lifted only here, once the branch holds this tick's tree
    // — by the reset above, or because it already did — because under
    // `off` that tree is what drops the anchor from the branch.
    if (releaseHold) {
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
      noop: false,
    };
  }

  // The reset above has already discarded the other authors' commits, so a
  // failure to open the PR rethrows with their SHAs in the message, which is
  // the only place the sweep's failure line can report them from.
  let created: { number: number; url: string };
  try {
    created = await client.createPullRequest(
      owner,
      repo,
      CONVERGE_BRANCH,
      defaultBranch,
      "Converge repo configuration",
      body,
      draft,
    );
  } catch (err) {
    const discardedClause = describeDiscardedCommits(discardedCommits, false);
    if (discardedClause === "") {
      throw err;
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`${msg}${discardedClause}`, { cause: err });
  }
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
    ...discarded,
  };
}

/**
 * When {@link CONVERGE_BRANCH} exists, the SHAs of its commits `baseSha`
 * lacks whose GitHub author is not `<appSlug>[bot]`; `undefined` when the
 * branch does not exist. `baseSha` lacks every commit of a branch sharing
 * no history with it, so from such a branch only the commits its head
 * reaches through no `<appSlug>[bot]` commit are taken: the ones people
 * added on top of the converger's own, however many there are and wherever
 * the history lists them.
 */
async function leftoverBranchCommits(
  client: ContentsClient,
  owner: string,
  repo: string,
  baseSha: string,
  appSlug: string | undefined,
): Promise<string[] | undefined> {
  const headSha = await client.findBranchHeadSha(owner, repo, CONVERGE_BRANCH);
  if (headSha === undefined) {
    return undefined;
  }
  const appLogin = appSlug === undefined ? undefined : `${appSlug}[bot]`;
  const commits = await client.listCommitsBetween(
    owner,
    repo,
    baseSha,
    headSha,
    (c) => appLogin !== undefined && c.authorLogin === appLogin,
  );
  return commits
    .filter((c) => c.authorLogin === undefined || c.authorLogin !== appLogin)
    .map((c) => c.sha);
}

/**
 * A {@link TagCommitLookup} through `client` that reads each action's tag
 * once, however many pin lines name it.
 */
function memoizedTagCommitLookup(client: ContentsClient): TagCommitLookup {
  const lookups = new Map<string, Promise<string | undefined>>();
  return (action, tag) => {
    const key = `${action}@${tag}`;
    let lookup = lookups.get(key);
    if (lookup === undefined) {
      const [actionOwner, actionRepo] = action.split("/");
      lookup = client.resolveTagCommit(actionOwner, actionRepo, tag);
      lookups.set(key, lookup);
    }
    return lookup;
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
 * {@link CONVERGE_BRANCH}'s head SHA when that head is already the commit
 * this tick would write, else `undefined`: its only parent is `baseSha`
 * and `holdsTree` accepts it. A default branch that moved since that commit
 * fails the parent test, so the branch is still reset onto the new head.
 *
 * @param holdsTree whether the head, given as its commit SHA and tree SHA,
 *   has the tree this tick would write.
 */
async function branchHeadHoldingTree(
  client: ContentsClient,
  owner: string,
  repo: string,
  baseSha: string,
  holdsTree: (headSha: string, treeSha: string) => boolean | Promise<boolean>,
): Promise<string | undefined> {
  const headSha = await client.getBranchHeadSha(owner, repo, CONVERGE_BRANCH);
  const head = await client.getCommit(owner, repo, headSha);
  const holds =
    head.parentShas.length === 1 &&
    head.parentShas[0] === baseSha &&
    (await holdsTree(headSha, head.treeSha));
  return holds ? headSha : undefined;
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
 * The PR body for a converge PR, listing the changed paths. An open PR
 * whose body is any other text has it replaced, hand edits included.
 *
 * @param heldForHuman append the note explaining the draft state, so
 *   the reviewer of a held PR learns why it is a draft without going to
 *   read the converger's source.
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
    "live. Under `sweeper-update-policy: manual` the converger keeps such\n" +
    "a PR a **draft** so that nothing can merge it unattended. Read the\n" +
    "diff, then mark it ready for review and merge it in one sitting: every\n" +
    "sweep re-applies the draft, so marking it ready and leaving it open\n" +
    "gets it drafted again on the next one.\n"
  );
}
