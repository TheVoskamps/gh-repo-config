/**
 * A thin GitHub REST client for the converger's file-write path (issue
 * #14): read a target repo's default branch and current file state, and
 * commit changed files onto a work branch via the **git-data API**
 * (blobs → tree → commit → ref), then open (or update) a single PR.
 *
 * Zero runtime dependencies, mirroring {@link OrgPropertiesClient} in
 * `./properties.js` and {@link MergeClient} in `./merge.js`: built-in
 * `fetch` (Node >=22), bearer-token auth, injectable `fetch`/`apiBase`
 * for tests.
 *
 * Why the git-data API rather than the contents API: the contents API
 * (`PUT /repos/{o}/{r}/contents/{path}`) cannot set a blob's file mode,
 * so scripts committed through it land `100644` — not executable. The
 * gate/guard `.sh` scripts must ship `100755`. The git-data flow lets
 * the tree entry carry an explicit mode, so scripts land executable.
 *
 * REST surface used:
 * - Repo metadata (default branch, visibility): `GET /repos/{o}/{r}`.
 * - Branch head SHA, or whether the branch exists:
 *   `GET /repos/{o}/{r}/git/ref/heads/{branch}`.
 * - A tag's commit in an action repository, peeling an annotated tag:
 *   `GET /repos/{o}/{r}/git/ref/tags/{tag}`, `GET /repos/{o}/{r}/git/tags/{sha}`.
 * - A branch's commits the default branch lacks, with their GitHub
 *   authors: `GET /repos/{o}/{r}/compare/{base}...{head}`, or
 *   `GET /repos/{o}/{r}/commits?sha={head}` when the two share no history.
 * - Recursive tree read (existing path → blob or gitlink sha + mode):
 *   `GET /repos/{o}/{r}/git/trees/{sha}?recursive=1`.
 * - Blob content read (compare existing vs desired):
 *   `GET /repos/{o}/{r}/git/blobs/{sha}`.
 * - Commit read (tree + parents of the work branch's head):
 *   `GET /repos/{o}/{r}/git/commits/{sha}`.
 * - Create blob / tree / commit:
 *   `POST /repos/{o}/{r}/git/blobs|trees|commits`.
 * - Create / update the work-branch ref:
 *   `POST /repos/{o}/{r}/git/refs`, `PATCH /repos/{o}/{r}/git/refs/{ref}`.
 * - List / create PRs: `GET|POST /repos/{o}/{r}/pulls`.
 * - Close a PR, or replace its body: `PATCH /repos/{o}/{r}/pulls/{n}`.
 * - Single-file read by path, absent-tolerant (the community-file seed
 *   source in the org's `.github` repo, and a managed repo's own settings
 *   file): `GET /repos/{o}/{r}/contents/{path}`.
 *
 * Two operations have no REST surface at all and are the module's only
 * GraphQL calls: flipping an already-open PR's draft state either way
 * (issue #92). `PATCH /repos/{o}/{r}/pulls/{n}` cannot set `draft` — the
 * flag is writable at creation only — so ready-to-draft goes through the
 * `convertPullRequestToDraft` mutation and draft-to-ready through
 * `markPullRequestReadyForReview`. Both are still bare `fetch` against
 * the same host, so the zero-dependency shape is unchanged.
 */

/** The file modes the converger writes. */
export const FILE_MODE = {
  /** Non-executable regular file (rendered YAML). */
  regular: "100644",
  /** Executable regular file (scripts). */
  executable: "100755",
} as const;

/** One tree entry the git-data commit writes. */
export interface TreeFile {
  /** Repo-relative path (POSIX separators). */
  readonly path: string;
  /** Full file content. */
  readonly content: string;
  /** The git file mode to record on the tree entry. */
  readonly mode: string;
}

/**
 * The mode of a gitlink, the tree entry that pins a submodule. Its SHA names
 * a commit in the submodule's repo, so there is no blob to read for it.
 */
export const GITLINK_MODE = "160000";

/** A target repo's current state of one path (from the recursive tree). */
export interface ExistingEntry {
  /** The blob SHA, or the pinned commit's for a gitlink. */
  readonly sha: string;
  /** The tree-entry mode (e.g. `100644` / `100755`, or {@link GITLINK_MODE}). */
  readonly mode: string;
}

interface RawRepo {
  readonly default_branch: string;
  readonly visibility?: string;
}

/**
 * The facts about a repo that decide what the converger writes to it and
 * where. They travel together because GitHub reports both on the one repo
 * object, so a caller needing both makes one request.
 */
export interface RepoInfo {
  readonly defaultBranch: string;
  /**
   * `true` only when GitHub reports the visibility `public`. A private or
   * internal repo, and one whose visibility is missing or not recognized,
   * all read as `false`, so what is meant for public repos alone never
   * reaches a repo not known to be one.
   */
  readonly isPublic: boolean;
}

interface RawRef {
  readonly object: { readonly sha: string };
}

/** A tag ref, or an annotated tag object: both name the object they point at. */
interface RawTagRef {
  readonly object: { readonly sha: string; readonly type: string };
}

interface RawTreeEntry {
  readonly path: string;
  readonly mode: string;
  readonly type: string;
  readonly sha: string;
}

interface RawTree {
  readonly tree: readonly RawTreeEntry[];
  readonly truncated: boolean;
}

interface RawBlob {
  readonly content: string;
  readonly encoding: string;
}

interface RawCreated {
  readonly sha: string;
}

interface RawCommit {
  readonly tree: { readonly sha: string };
  readonly parents: readonly { readonly sha: string }[];
}

/** A commit's tree and parents, as the write path compares them. */
export interface CommitInfo {
  readonly treeSha: string;
  readonly parentShas: readonly string[];
}

interface RawCompare {
  readonly total_commits: number;
  readonly commits: readonly {
    readonly sha: string;
    readonly author: { readonly login: string } | null;
  }[];
}

/** A commit-list entry: a compare entry, plus the commit's parents. */
type RawListedCommit = RawCompare["commits"][number] & {
  readonly parents: readonly { readonly sha: string }[];
};

/** A commit on a branch, as the compare API attributes it. */
export interface BranchCommit {
  readonly sha: string;
  /**
   * The login of the GitHub account the commit's author is attributed to,
   * or `undefined` when GitHub attributes it to none.
   */
  readonly authorLogin?: string;
}

/** A compare or commit-list entry as a {@link BranchCommit}. */
function toBranchCommit(c: RawCompare["commits"][number]): BranchCommit {
  return c.author ? { sha: c.sha, authorLogin: c.author.login } : { sha: c.sha };
}

/**
 * Whether a compare's 404 is GitHub's "No common ancestor" answer, rather
 * than a missing repo, commit, or token access.
 */
async function isNoCommonAncestor(res: Response): Promise<boolean> {
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return false;
  }
  const message = (body as { message?: unknown } | null)?.message;
  return typeof message === "string" && /no common ancestor/i.test(message);
}

interface RawContentsFile {
  readonly type: string;
  readonly content?: string;
  readonly encoding?: string;
}

interface RawPull {
  readonly number: number;
  readonly node_id: string;
  readonly html_url: string;
  readonly draft?: boolean;
  readonly body?: string | null;
  /** Present on a single-PR response only, never on a list entry. */
  readonly merged?: boolean;
  readonly head: { readonly ref: string };
}

interface RawGraphQlResponse {
  readonly errors?: readonly { readonly message: string }[];
}

/** Config for {@link ContentsClient}. */
export interface ContentsClientOptions {
  /** A bearer token with `contents: write` + `pull_requests: write`. */
  readonly token: string;
  /** Override the API base (for tests). Defaults to public GitHub. */
  readonly apiBase?: string;
  /** Injectable fetch (for tests). Defaults to global `fetch`. */
  readonly fetch?: typeof fetch;
}

/** Result of opening or updating the converger's PR on a repo. */
export interface PullRequestResult {
  readonly number: number;
  readonly url: string;
  /**
   * The commit holding this tick's files at the head of the PR's branch.
   * The merge pass merges the PR at no other head, since the repo is
   * stamped on that merge and another head can hold an earlier config's
   * files.
   */
  readonly headSha: string;
  /** `true` when an existing open PR's branch was updated in place. */
  readonly updated: boolean;
  /**
   * `true` when an existing open PR's branch already held this tick's
   * commit content — same tree, parented on the current default-branch
   * head — so no commit was created and the ref was left alone. Pushing
   * an identical commit would restart the PR's checks for nothing.
   */
  readonly unchanged: boolean;
  /**
   * `true` when the PR is a draft and so cannot merge (issue #92: the
   * sweeper repo's trust anchor under `sweeper-update-policy: manual`).
   */
  readonly draft: boolean;
}

/** An open PR on the converger's work branch, as the write path needs it. */
export interface OpenPullRequestRef {
  readonly number: number;
  readonly url: string;
  /**
   * The PR's GraphQL node ID. Carried because flipping an open PR's
   * draft state has no REST surface — see
   * {@link ContentsClient.convertPullRequestToDraft} and
   * {@link ContentsClient.markPullRequestReadyForReview}.
   */
  readonly nodeId: string;
  /** `true` when the PR is already a draft. */
  readonly draft: boolean;
  /** The PR's description, empty when it has none. */
  readonly body: string;
}

/**
 * Reads a repo's file state and commits changed files via the git-data
 * API. All methods are individually testable with an injected `fetch`.
 */
export class ContentsClient {
  private readonly token: string;
  private readonly apiBase: string;
  private readonly doFetch: typeof fetch;

  constructor(options: ContentsClientOptions) {
    this.token = options.token;
    this.apiBase = options.apiBase ?? "https://api.github.com";
    this.doFetch = options.fetch ?? fetch;
  }

  private headers(): Record<string, string> {
    return {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${this.token}`,
      "x-github-api-version": "2022-11-28",
    };
  }

  private async json<T>(res: Response, what: string): Promise<T> {
    if (!res.ok) {
      throw new Error(`${what}: ${res.status} ${res.statusText}`);
    }
    return (await res.json()) as T;
  }

  /**
   * Read the repo's {@link RepoInfo} from GitHub on every call, uncached,
   * since a repo's default branch and visibility can change between
   * converges. Any failed read throws, a 404 included: without a default
   * branch there is nothing to converge against.
   */
  async getRepo(owner: string, repo: string): Promise<RepoInfo> {
    const res = await this.doFetch(`${this.apiBase}/repos/${owner}/${repo}`, {
      headers: this.headers(),
    });
    const body = await this.json<RawRepo>(res, `Failed to read repo ${owner}/${repo}`);
    return { defaultBranch: body.default_branch, isPublic: body.visibility === "public" };
  }

  /** Read a branch's head commit SHA. */
  async getBranchHeadSha(owner: string, repo: string, branch: string): Promise<string> {
    const res = await this.doFetch(
      `${this.apiBase}/repos/${owner}/${repo}/git/ref/heads/${branch}`,
      { headers: this.headers() },
    );
    const body = await this.json<RawRef>(
      res,
      `Failed to read ref heads/${branch} for ${owner}/${repo}`,
    );
    return body.object.sha;
  }

  /**
   * {@link ContentsClient.getBranchHeadSha} for a branch that may be absent: a 404 reads as
   * `undefined` rather than throwing, since a missing branch is an expected
   * state for a caller asking whether one exists, such as the converger
   * checking for a branch a closed PR left behind. Any other failure throws.
   */
  async findBranchHeadSha(
    owner: string,
    repo: string,
    branch: string,
  ): Promise<string | undefined> {
    const res = await this.doFetch(
      `${this.apiBase}/repos/${owner}/${repo}/git/ref/heads/${branch}`,
      { headers: this.headers() },
    );
    if (res.status === 404) {
      return undefined;
    }
    const body = await this.json<RawRef>(
      res,
      `Failed to read ref heads/${branch} for ${owner}/${repo}`,
    );
    return body.object.sha;
  }

  /**
   * Resolve a tag to the object it names, peeling annotated tags down to
   * the commit, or `undefined` when the repo has no such tag. A repo the
   * token cannot see reads as one without the tag. Any other failure
   * throws.
   */
  async resolveTagCommit(owner: string, repo: string, tag: string): Promise<string | undefined> {
    const res = await this.doFetch(`${this.apiBase}/repos/${owner}/${repo}/git/ref/tags/${tag}`, {
      headers: this.headers(),
    });
    if (res.status === 404) {
      return undefined;
    }
    let { object } = await this.json<RawTagRef>(
      res,
      `Failed to read ref tags/${tag} for ${owner}/${repo}`,
    );
    while (object.type === "tag") {
      const tagRes = await this.doFetch(
        `${this.apiBase}/repos/${owner}/${repo}/git/tags/${object.sha}`,
        { headers: this.headers() },
      );
      ({ object } = await this.json<RawTagRef>(
        tagRes,
        `Failed to read tag object ${object.sha} for ${owner}/${repo}`,
      ));
    }
    return object.sha;
  }

  /**
   * List the commits `headSha` reaches that `baseSha` does not, oldest
   * first, each with the GitHub account its author is attributed to.
   *
   * The compare API answers 404 "No common ancestor" when the two share no
   * history, as a branch left over from before a default-branch rewrite
   * does. Every commit `headSha` reaches is then one `baseSha` lacks, most
   * of them the rewritten-away history the branch was based on, so only the
   * ones above that history are listed: see
   * {@link ContentsClient.listCommitsAbove}, which `isBoundary` is passed
   * to. A 404 with any other message throws.
   *
   * @param isBoundary in that case, whether a commit is one the listing
   *   neither lists nor walks past. Absent, no commit is.
   */
  async listCommitsBetween(
    owner: string,
    repo: string,
    baseSha: string,
    headSha: string,
    isBoundary: (commit: BranchCommit) => boolean = () => false,
  ): Promise<BranchCommit[]> {
    const commits: BranchCommit[] = [];
    for (let page = 1; ; page++) {
      const res = await this.doFetch(
        `${this.apiBase}/repos/${owner}/${repo}/compare/${baseSha}...${headSha}?per_page=100&page=${page}`,
        { headers: this.headers() },
      );
      if (page === 1 && res.status === 404 && (await isNoCommonAncestor(res))) {
        return this.listCommitsAbove(owner, repo, headSha, isBoundary);
      }
      const body = await this.json<RawCompare>(
        res,
        `Failed to compare ${headSha} with ${baseSha} for ${owner}/${repo}`,
      );
      for (const c of body.commits) {
        commits.push(toBranchCommit(c));
      }
      if (body.commits.length === 0 || commits.length >= body.total_commits) {
        return commits;
      }
    }
  }

  /**
   * List the commits `headSha` reaches through no commit `isBoundary`
   * accepts — every commit of its history that no accepted commit reaches,
   * plus any an accepted commit reaches that `headSha` also reaches by a
   * path around every accepted one — oldest first, each with the GitHub
   * account its author is attributed to. The accepted commits are not
   * listed.
   *
   * Membership is decided by walking parents from `headSha`, over pages of
   * its history read until every commit the walk reaches has been read, so
   * the read is as long as that walk needs: the whole history when no
   * commit is accepted. A history that runs out before the walk is done
   * throws rather than leave a reached commit unlisted.
   */
  private async listCommitsAbove(
    owner: string,
    repo: string,
    headSha: string,
    isBoundary: (commit: BranchCommit) => boolean,
  ): Promise<BranchCommit[]> {
    const read = new Map<string, { commit: BranchCommit; parents: string[]; index: number }>();
    const walked = new Set<string>();
    const unread = new Set([headSha]);
    const above: { commit: BranchCommit; index: number }[] = [];
    for (let page = 1; unread.size > 0; page++) {
      const res = await this.doFetch(
        `${this.apiBase}/repos/${owner}/${repo}/commits?sha=${headSha}&per_page=100&page=${page}`,
        { headers: this.headers() },
      );
      const body = await this.json<RawListedCommit[]>(
        res,
        `Failed to list the commits of ${headSha} for ${owner}/${repo}`,
      );
      if (body.length === 0) {
        throw new Error(
          `The history of ${headSha} for ${owner}/${repo} ended without ${[...unread].join(", ")}`,
        );
      }
      for (const c of body) {
        read.set(c.sha, {
          commit: toBranchCommit(c),
          parents: c.parents.map((p) => p.sha),
          index: read.size,
        });
      }
      const stack = [...unread].filter((sha) => read.has(sha));
      while (stack.length > 0) {
        const sha = stack.pop()!;
        const entry = read.get(sha);
        if (entry === undefined) {
          unread.add(sha);
          continue;
        }
        unread.delete(sha);
        if (walked.has(sha)) {
          continue;
        }
        walked.add(sha);
        if (isBoundary(entry.commit)) {
          continue;
        }
        above.push(entry);
        stack.push(...entry.parents.filter((p) => !walked.has(p)));
      }
    }
    // The history is listed newest first.
    return above.sort((a, b) => b.index - a.index).map((e) => e.commit);
  }

  /**
   * Read the full recursive tree of a commit, given as its SHA or as a ref
   * such as `heads/main`, as a `path → {sha, mode}` map,
   * for every entry but the directories: blobs, and submodule gitlinks
   * ({@link GITLINK_MODE}). Used to compare the target's current file
   * state (content via the blob SHA, mode via the tree entry) against the
   * desired files, and one commit's tree against another's, which can
   * differ in a gitlink alone.
   *
   * A `truncated` tree (>100k entries or >7MB) throws rather than
   * silently comparing against a partial view — a converger must not
   * decide "no change" from an incomplete tree.
   */
  async readTree(owner: string, repo: string, commit: string): Promise<Map<string, ExistingEntry>> {
    const res = await this.doFetch(
      `${this.apiBase}/repos/${owner}/${repo}/git/trees/${encodeURIComponent(commit)}?recursive=1`,
      { headers: this.headers() },
    );
    const body = await this.json<RawTree>(
      res,
      `Failed to read tree ${commit} for ${owner}/${repo}`,
    );
    if (body.truncated) {
      throw new Error(
        `Tree ${commit} for ${owner}/${repo} is truncated; cannot converge against a partial tree`,
      );
    }
    const map = new Map<string, ExistingEntry>();
    for (const entry of body.tree) {
      if (entry.type !== "tree") {
        map.set(entry.path, { sha: entry.sha, mode: entry.mode });
      }
    }
    return map;
  }

  /**
   * Read one file's content by path from a repo's default branch, or
   * `undefined` when there is nothing there to read: the repo does not
   * exist (or is not visible to the token), the path is absent, or the
   * path is not a regular file. All three are one outcome for the
   * caller — "no such file" — which is what the community-file seed
   * lookup (issue #90) needs: an org without a `.github` repo and an org
   * whose `.github` repo lacks one file both mean "nothing to seed".
   * Any other non-2xx status still throws.
   *
   * Uses the contents API rather than the tree/blob reads the write
   * path uses because a single request answers "present, and here is
   * the content" or "absent" per file, with no ref/tree round-trips and
   * no distinct handling for an empty repo.
   */
  async readFileIfPresent(owner: string, repo: string, path: string): Promise<string | undefined> {
    const res = await this.doFetch(`${this.apiBase}/repos/${owner}/${repo}/contents/${path}`, {
      headers: this.headers(),
    });
    if (res.status === 404) {
      return undefined;
    }
    const body = await this.json<RawContentsFile | RawContentsFile[]>(
      res,
      `Failed to read ${path} from ${owner}/${repo}`,
    );
    // A directory at that path returns an array; anything but a regular
    // file with inline content is "not a file to seed".
    if (Array.isArray(body) || body.type !== "file" || body.content === undefined) {
      return undefined;
    }
    if (body.encoding === "base64") {
      return Buffer.from(body.content, "base64").toString("utf8");
    }
    return body.content;
  }

  /**
   * Read one file's raw bytes by path from a repo's default branch, or
   * `undefined` on a 404. Unlike {@link ContentsClient.readFileIfPresent},
   * nothing else reads as absence: a path that is not a file, and a file
   * the API returns without inline content, as it does above 1 MB, both
   * throw, so a caller never mistakes a file it could not read for none.
   */
  async readFileBytes(owner: string, repo: string, path: string): Promise<Buffer | undefined> {
    const res = await this.doFetch(`${this.apiBase}/repos/${owner}/${repo}/contents/${path}`, {
      headers: this.headers(),
    });
    if (res.status === 404) {
      return undefined;
    }
    const what = `Failed to read ${path} from ${owner}/${repo}`;
    const body = await this.json<RawContentsFile | RawContentsFile[]>(res, what);
    if (Array.isArray(body) || body.type !== "file") {
      throw new Error(`${what}: not a file`);
    }
    if (body.encoding !== "base64" || body.content === undefined) {
      throw new Error(`${what}: no inline content (encoding ${JSON.stringify(body.encoding)})`);
    }
    return Buffer.from(body.content, "base64");
  }

  /** Read a blob's content as a UTF-8 string. */
  async readBlob(owner: string, repo: string, sha: string): Promise<string> {
    const res = await this.doFetch(`${this.apiBase}/repos/${owner}/${repo}/git/blobs/${sha}`, {
      headers: this.headers(),
    });
    const body = await this.json<RawBlob>(res, `Failed to read blob ${sha} for ${owner}/${repo}`);
    if (body.encoding === "base64") {
      return Buffer.from(body.content, "base64").toString("utf8");
    }
    return body.content;
  }

  /** Create a blob from UTF-8 content; returns its SHA. */
  async createBlob(owner: string, repo: string, content: string): Promise<string> {
    const res = await this.doFetch(`${this.apiBase}/repos/${owner}/${repo}/git/blobs`, {
      method: "POST",
      headers: { ...this.headers(), "content-type": "application/json" },
      body: JSON.stringify({
        content: Buffer.from(content, "utf8").toString("base64"),
        encoding: "base64",
      }),
    });
    const body = await this.json<RawCreated>(res, `Failed to create blob for ${owner}/${repo}`);
    return body.sha;
  }

  /**
   * Create a tree rooted at `baseTreeSha` with the given file entries
   * overlaid. Each entry's `mode` is recorded on its tree entry (this is
   * how scripts get `100755`, which the contents API cannot do).
   * Returns the new tree SHA.
   */
  async createTree(
    owner: string,
    repo: string,
    baseTreeSha: string,
    entries: readonly { path: string; mode: string; sha: string }[],
  ): Promise<string> {
    const res = await this.doFetch(`${this.apiBase}/repos/${owner}/${repo}/git/trees`, {
      method: "POST",
      headers: { ...this.headers(), "content-type": "application/json" },
      body: JSON.stringify({
        base_tree: baseTreeSha,
        tree: entries.map((e) => ({
          path: e.path,
          mode: e.mode,
          type: "blob",
          sha: e.sha,
        })),
      }),
    });
    const body = await this.json<RawCreated>(res, `Failed to create tree for ${owner}/${repo}`);
    return body.sha;
  }

  /**
   * Read a commit's tree SHA and parent SHAs. The write path compares
   * them against the commit it is about to create, since a commit with
   * the same tree and parents carries nothing the existing one does not.
   */
  async getCommit(owner: string, repo: string, sha: string): Promise<CommitInfo> {
    const res = await this.doFetch(`${this.apiBase}/repos/${owner}/${repo}/git/commits/${sha}`, {
      headers: this.headers(),
    });
    const body = await this.json<RawCommit>(
      res,
      `Failed to read commit ${sha} for ${owner}/${repo}`,
    );
    return {
      treeSha: body.tree.sha,
      parentShas: body.parents.map((p) => p.sha),
    };
  }

  /** Create a commit with the given tree and parent; returns its SHA. */
  async createCommit(
    owner: string,
    repo: string,
    message: string,
    treeSha: string,
    parentSha: string,
  ): Promise<string> {
    const res = await this.doFetch(`${this.apiBase}/repos/${owner}/${repo}/git/commits`, {
      method: "POST",
      headers: { ...this.headers(), "content-type": "application/json" },
      body: JSON.stringify({
        message,
        tree: treeSha,
        parents: [parentSha],
      }),
    });
    const body = await this.json<RawCreated>(res, `Failed to create commit for ${owner}/${repo}`);
    return body.sha;
  }

  /**
   * Point the work branch at `commitSha`: create the ref, or force-update
   * the existing one (the converger owns the branch, and updating a stale
   * prior-run branch is the intended "reset onto the current default head"
   * behavior).
   *
   * @param exists the caller's own reading of whether the branch exists:
   *   `true` force-updates the ref and `false` creates it, with no fallback
   *   between the two. A branch that appeared after that reading holds
   *   commits the caller never examined, so a create against it fails
   *   rather than force-updating over them.
   * @throws when GitHub refuses either, such as a create of a branch that
   *   exists or one a ruleset restricts, with GitHub's own message for a
   *   refused create.
   */
  async setBranchRef(
    owner: string,
    repo: string,
    branch: string,
    commitSha: string,
    exists: boolean,
  ): Promise<void> {
    if (!exists) {
      const res = await this.doFetch(`${this.apiBase}/repos/${owner}/${repo}/git/refs`, {
        method: "POST",
        headers: { ...this.headers(), "content-type": "application/json" },
        body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: commitSha }),
      });
      const what = `Failed to create ref heads/${branch} for ${owner}/${repo}`;
      if (res.status === 422) {
        throw new Error(`${what}: 422 ${res.statusText} — ${await res.text()}`);
      }
      await this.json<unknown>(res, what);
      return;
    }
    const res = await this.doFetch(
      `${this.apiBase}/repos/${owner}/${repo}/git/refs/heads/${branch}`,
      {
        method: "PATCH",
        headers: { ...this.headers(), "content-type": "application/json" },
        body: JSON.stringify({ sha: commitSha, force: true }),
      },
    );
    await this.json<unknown>(res, `Failed to update ref heads/${branch} for ${owner}/${repo}`);
  }

  /**
   * Find an open PR from `branch` into `base`, or `undefined` when none
   * is open. Used to decide "update the existing converger PR's branch"
   * vs "open a new PR", and to find the PR a tick with no diff closes.
   *
   * @param base the repo's default branch. A PR from the same branch into
   *   any other one, such as a former default branch, never puts files on
   *   the default branch, so it is not the PR a repo is stamped on.
   */
  async findOpenPullRequest(
    owner: string,
    repo: string,
    branch: string,
    base: string,
  ): Promise<OpenPullRequestRef | undefined> {
    const res = await this.doFetch(
      `${this.apiBase}/repos/${owner}/${repo}/pulls?state=open&head=${owner}:${branch}&base=${encodeURIComponent(base)}&per_page=100`,
      { headers: this.headers() },
    );
    const body = await this.json<RawPull[]>(res, `Failed to list PRs for ${owner}/${repo}`);
    const match = body.find((p) => p.head.ref === branch);
    if (!match) {
      return undefined;
    }
    return {
      number: match.number,
      url: match.html_url,
      nodeId: match.node_id,
      draft: match.draft === true,
      body: match.body ?? "",
    };
  }

  /**
   * Open a PR from `branch` into `base`; returns the created PR.
   *
   * @param draft open it as a draft (issue #92). A draft PR cannot be
   *   merged by anything — not the sweep's own REST merge, not GitHub's
   *   native auto-merge, which refuses to be enabled on one — so this is
   *   what holds the sweeper repo's trust anchor for a human without
   *   depending on a ruleset or a workflow's cooperation.
   */
  async createPullRequest(
    owner: string,
    repo: string,
    branch: string,
    base: string,
    title: string,
    body: string,
    draft: boolean,
  ): Promise<{ number: number; url: string }> {
    const res = await this.doFetch(`${this.apiBase}/repos/${owner}/${repo}/pulls`, {
      method: "POST",
      headers: { ...this.headers(), "content-type": "application/json" },
      body: JSON.stringify({ title, head: branch, base, body, draft }),
    });
    const created = await this.json<RawPull>(res, `Failed to create PR for ${owner}/${repo}`);
    return { number: created.number, url: created.html_url };
  }

  /** Update a PR's `fields`; returns the PR as GitHub then reports it. */
  private async patchPullRequest(
    owner: string,
    repo: string,
    number: number,
    fields: { readonly state: "closed" } | { readonly body: string },
    what: string,
  ): Promise<RawPull> {
    const res = await this.doFetch(`${this.apiBase}/repos/${owner}/${repo}/pulls/${number}`, {
      method: "PATCH",
      headers: { ...this.headers(), "content-type": "application/json" },
      body: JSON.stringify(fields),
    });
    return this.json<RawPull>(res, what);
  }

  /**
   * Close an open PR without merging it, leaving its branch in place.
   *
   * @returns `false` when the PR turns out to be merged already, as GitHub's
   *   native auto-merge can do at any moment: its files are then on the
   *   default branch, so whatever the caller read there before is out of
   *   date.
   */
  async closePullRequest(owner: string, repo: string, number: number): Promise<boolean> {
    const closed = await this.patchPullRequest(
      owner,
      repo,
      number,
      { state: "closed" },
      `Failed to close ${owner}/${repo}#${number}`,
    );
    return closed.merged !== true;
  }

  /**
   * Replace a PR's description, which GitHub leaves as it was when the PR's
   * branch moves to a commit changing other files.
   */
  async updatePullRequestBody(
    owner: string,
    repo: string,
    number: number,
    body: string,
  ): Promise<void> {
    await this.patchPullRequest(
      owner,
      repo,
      number,
      { body },
      `Failed to update the body of ${owner}/${repo}#${number}`,
    );
  }

  /**
   * Run one of the two draft-state mutations against a PR node ID.
   *
   * A GraphQL error arrives as HTTP 200 with an `errors` array, so both
   * the status and that array are checked; either throws, carrying
   * `what` as the message prefix.
   */
  private async pullRequestDraftMutation(
    mutation: string,
    nodeId: string,
    what: string,
  ): Promise<void> {
    const res = await this.doFetch(`${this.apiBase}/graphql`, {
      method: "POST",
      headers: { ...this.headers(), "content-type": "application/json" },
      body: JSON.stringify({
        query: `mutation($id: ID!) { ${mutation}(input: { pullRequestId: $id }) { pullRequest { isDraft } } }`,
        variables: { id: nodeId },
      }),
    });
    const body = await this.json<RawGraphQlResponse>(res, what);
    if (body.errors && body.errors.length > 0) {
      throw new Error(`${what}: ${body.errors.map((e) => e.message).join("; ")}`);
    }
  }

  /**
   * Convert an already-open, ready-for-review PR back to a draft (issue
   * #92), addressed by its GraphQL node ID.
   *
   * This is GraphQL because there is no REST equivalent: `draft` is
   * writable only on the create call, and
   * `PATCH /repos/{o}/{r}/pulls/{n}` silently carries no such field. The
   * mutation is what lets an open PR that is not yet a draft — opened
   * before the anchor appeared in it, opened by an earlier converger
   * version, or marked ready by a maintainer — still be held on any tick
   * whose changed paths touch the anchor, whether or not that tick lands
   * a commit on its branch.
   */
  async convertPullRequestToDraft(
    owner: string,
    repo: string,
    number: number,
    nodeId: string,
  ): Promise<void> {
    await this.pullRequestDraftMutation(
      "convertPullRequestToDraft",
      nodeId,
      `Failed to convert ${owner}/${repo}#${number} to a draft`,
    );
  }

  /**
   * Mark an already-open draft PR ready for review (issue #92), the
   * mirror of {@link ContentsClient.convertPullRequestToDraft} and
   * GraphQL-only for the same reason.
   *
   * It is what lets a hold placed under `sweeper-update-policy: manual`
   * be released when the org switches that policy to one that no longer
   * reserves the anchor path — `auto` or `off`; without it the drafted
   * PR stays a draft forever and can never merge.
   */
  async markPullRequestReadyForReview(
    owner: string,
    repo: string,
    number: number,
    nodeId: string,
  ): Promise<void> {
    await this.pullRequestDraftMutation(
      "markPullRequestReadyForReview",
      nodeId,
      `Failed to mark ${owner}/${repo}#${number} ready for review`,
    );
  }
}
