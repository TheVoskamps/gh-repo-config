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
 * - Repo metadata (default branch): `GET /repos/{o}/{r}`.
 * - Branch head SHA, or a 404 for an absent branch:
 *   `GET /repos/{o}/{r}/git/ref/heads/{branch}`.
 * - Recursive tree read (existing path → blob or gitlink sha + mode):
 *   `GET /repos/{o}/{r}/git/trees/{sha}?recursive=1`.
 * - Blob content read (compare existing vs desired):
 *   `GET /repos/{o}/{r}/git/blobs/{sha}`.
 * - The work branch's commits the default branch lacks (tree, parents,
 *   message, author): `GET /repos/{o}/{r}/compare/{base}...{head}`.
 * - The commit an action's release tag names, or a 404 for an absent tag:
 *   `GET /repos/{o}/{r}/git/ref/tags/{tag}`, then
 *   `GET /repos/{o}/{r}/git/tags/{sha}` per annotated tag it points through.
 * - Create blob / tree / commit:
 *   `POST /repos/{o}/{r}/git/blobs|trees|commits`.
 * - Create / update the work-branch ref:
 *   `POST /repos/{o}/{r}/git/refs`, `PATCH /repos/{o}/{r}/git/refs/{ref}`.
 * - List / create PRs: `GET|POST /repos/{o}/{r}/pulls`.
 * - Close a PR, or replace its body: `PATCH /repos/{o}/{r}/pulls/{n}`.
 * - Single-file read by path, absent-tolerant (the community-file seed
 *   source in the org's `.github` repo, issue #90):
 *   `GET /repos/{o}/{r}/contents/{path}`.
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
  /** Executable regular file (verbatim scripts). */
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
}

interface RawRef {
  readonly object: { readonly sha: string };
}

/** A tag ref, or an annotated tag object, and the object it points at. */
interface RawTagTarget {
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

/** A commit's git author, as a commit records it. */
export interface CommitAuthor {
  readonly name: string;
  readonly email: string;
  /** ISO 8601 timestamp. */
  readonly date: string;
}

interface RawComparedCommit {
  readonly sha: string;
  readonly commit: {
    readonly message: string;
    readonly tree: { readonly sha: string };
    readonly author: CommitAuthor;
  };
  /** The GitHub account the author's email belongs to, `null` when none. */
  readonly author: { readonly login: string } | null;
  readonly parents: readonly { readonly sha: string }[];
}

interface RawComparison {
  readonly total_commits: number;
  readonly commits: readonly RawComparedCommit[];
}

/** One commit on a branch, as the write path classifies and replays it. */
export interface BranchCommit {
  readonly sha: string;
  readonly treeSha: string;
  readonly parentShas: readonly string[];
  readonly message: string;
  readonly author: CommitAuthor;
  /**
   * The login of the GitHub account GitHub attributes the commit's author
   * to, or `undefined` when it attributes it to none.
   */
  readonly authorLogin: string | undefined;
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

/** A GraphQL actor, such as a PR's author or the actor of a timeline event. */
interface RawGraphQlActor {
  readonly __typename: string;
  readonly login: string;
}

/** The response to {@link ContentsClient.findDraftPlacer}'s query. */
interface RawDraftPlacerResponse extends RawGraphQlResponse {
  readonly data?: {
    readonly node: {
      readonly author: RawGraphQlActor | null;
      readonly timelineItems: {
        readonly nodes: readonly { readonly actor: RawGraphQlActor | null }[];
      };
    } | null;
  };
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
   * The head of the PR's branch as this tick left it: the converger commit
   * holding this tick's files, or the last of the commits other authors
   * added on top of it. The merge pass merges the PR at no other head,
   * since the repo is stamped on that merge and another head can hold an
   * earlier config's files.
   */
  readonly headSha: string;
  /** `true` when an existing open PR's branch was updated in place. */
  readonly updated: boolean;
  /**
   * `true` when an existing open PR's branch already held this tick's
   * converger commit — same tree, parented on the current default-branch
   * head, with nothing but other authors' commits after it, none changing a
   * file that converger commit writes — so no commit was created and the
   * ref was left alone. Pushing an identical commit would restart the PR's
   * checks for nothing.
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

  /** Read the repo's default branch name. */
  async getDefaultBranch(owner: string, repo: string): Promise<string> {
    const res = await this.doFetch(`${this.apiBase}/repos/${owner}/${repo}`, {
      headers: this.headers(),
    });
    const body = await this.json<RawRepo>(res, `Failed to read repo ${owner}/${repo}`);
    return body.default_branch;
  }

  /**
   * Read a branch's head commit SHA.
   *
   * @throws when the branch does not exist.
   */
  async getBranchHeadSha(owner: string, repo: string, branch: string): Promise<string> {
    const sha = await this.findBranchHeadSha(owner, repo, branch);
    if (sha === undefined) {
      throw new Error(`Failed to read ref heads/${branch} for ${owner}/${repo}: 404 Not Found`);
    }
    return sha;
  }

  /** Read a branch's head commit SHA, or `undefined` when the branch does not exist. */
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
   * Read the commit a tag names, following an annotated tag through to its
   * target, or `undefined` when the repo has no such tag or the token cannot
   * see the repo, or the tag names no commit.
   */
  async findTagCommitSha(owner: string, repo: string, tag: string): Promise<string | undefined> {
    const res = await this.doFetch(`${this.apiBase}/repos/${owner}/${repo}/git/ref/tags/${tag}`, {
      headers: this.headers(),
    });
    if (res.status === 404) {
      return undefined;
    }
    let target = (
      await this.json<RawTagTarget>(res, `Failed to read ref tags/${tag} for ${owner}/${repo}`)
    ).object;
    while (target.type === "tag") {
      const tagRes = await this.doFetch(
        `${this.apiBase}/repos/${owner}/${repo}/git/tags/${target.sha}`,
        { headers: this.headers() },
      );
      target = (
        await this.json<RawTagTarget>(
          tagRes,
          `Failed to read tag object ${target.sha} for ${owner}/${repo}`,
        )
      ).object;
    }
    return target.type === "commit" ? target.sha : undefined;
  }

  /**
   * Read a commit's full recursive tree as a `path → {sha, mode}` map,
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
  async readTree(
    owner: string,
    repo: string,
    commitSha: string,
  ): Promise<Map<string, ExistingEntry>> {
    const res = await this.doFetch(
      `${this.apiBase}/repos/${owner}/${repo}/git/trees/${commitSha}?recursive=1`,
      { headers: this.headers() },
    );
    const body = await this.json<RawTree>(
      res,
      `Failed to read tree ${commitSha} for ${owner}/${repo}`,
    );
    if (body.truncated) {
      throw new Error(
        `Tree ${commitSha} for ${owner}/${repo} is truncated; cannot converge against a partial tree`,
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
   * Create a tree rooted at `baseTreeSha` with the given entries overlaid.
   * Each entry's `mode` is recorded on its tree entry (this is how scripts
   * get `100755`, which the contents API cannot do). An entry whose `sha`
   * is `null` removes its path, and one with {@link GITLINK_MODE} pins a
   * submodule. Returns the new tree SHA.
   */
  async createTree(
    owner: string,
    repo: string,
    baseTreeSha: string,
    entries: readonly { path: string; mode: string; sha: string | null }[],
  ): Promise<string> {
    const res = await this.doFetch(`${this.apiBase}/repos/${owner}/${repo}/git/trees`, {
      method: "POST",
      headers: { ...this.headers(), "content-type": "application/json" },
      body: JSON.stringify({
        base_tree: baseTreeSha,
        tree: entries.map((e) => ({
          path: e.path,
          mode: e.mode,
          type: e.mode === GITLINK_MODE ? "commit" : "blob",
          sha: e.sha,
        })),
      }),
    });
    const body = await this.json<RawCreated>(res, `Failed to create tree for ${owner}/${repo}`);
    return body.sha;
  }

  /**
   * List the commits reachable from `headSha` that `baseSha` does not
   * contain, each after every parent of its own among them, and a merge's
   * first parent's line before its other parents'. The order is walked
   * from `headSha` along the parent links, never taken from the
   * comparison's: GitHub does not promise that one follows ancestry, and a
   * replayed commit keeps an author date older than the commit it sits on.
   *
   * @throws when GitHub's comparison lists fewer commits than it counts,
   *   since a partial list would leave commits out of a replay.
   */
  async listBranchCommits(
    owner: string,
    repo: string,
    baseSha: string,
    headSha: string,
  ): Promise<BranchCommit[]> {
    const listed = await this.compareCommits(owner, repo, baseSha, headSha);
    const bySha = new Map(listed.map((c) => [c.sha, c]));
    const ordered: BranchCommit[] = [];
    const visited = new Set<string>();
    // An explicit stack rather than recursion, so a long branch cannot
    // overflow the call stack. A commit is emitted once every parent of its
    // own among the listed ones has been.
    const stack: { sha: string; expanded: boolean }[] = [{ sha: headSha, expanded: false }];
    for (let top = stack.pop(); top !== undefined; top = stack.pop()) {
      const commit = bySha.get(top.sha);
      if (commit === undefined) {
        continue;
      }
      if (top.expanded) {
        ordered.push(commit);
        continue;
      }
      if (visited.has(top.sha)) {
        continue;
      }
      visited.add(top.sha);
      stack.push({ sha: top.sha, expanded: true });
      for (const parent of [...commit.parentShas].reverse()) {
        if (!visited.has(parent)) {
          stack.push({ sha: parent, expanded: false });
        }
      }
    }
    return ordered;
  }

  /** The commits GitHub's comparison of `baseSha...headSha` lists, every page. */
  private async compareCommits(
    owner: string,
    repo: string,
    baseSha: string,
    headSha: string,
  ): Promise<BranchCommit[]> {
    const commits: BranchCommit[] = [];
    for (let page = 1; ; page++) {
      const res = await this.doFetch(
        `${this.apiBase}/repos/${owner}/${repo}/compare/${baseSha}...${headSha}?per_page=100&page=${page}`,
        { headers: this.headers() },
      );
      const body = await this.json<RawComparison>(
        res,
        `Failed to compare ${baseSha}...${headSha} for ${owner}/${repo}`,
      );
      for (const c of body.commits) {
        commits.push({
          sha: c.sha,
          treeSha: c.commit.tree.sha,
          parentShas: c.parents.map((p) => p.sha),
          message: c.commit.message,
          author: {
            name: c.commit.author.name,
            email: c.commit.author.email,
            date: c.commit.author.date,
          },
          authorLogin: c.author?.login,
        });
      }
      if (commits.length >= body.total_commits) {
        return commits;
      }
      if (body.commits.length === 0) {
        throw new Error(
          `Comparing ${baseSha}...${headSha} for ${owner}/${repo} listed ` +
            `${commits.length} of ${body.total_commits} commits`,
        );
      }
    }
  }

  /**
   * Create a commit with the given tree and parent; returns its SHA.
   *
   * @param author the git author to record, such as a replayed commit's
   *   original one. Absent, GitHub records the token's own identity.
   */
  async createCommit(
    owner: string,
    repo: string,
    message: string,
    treeSha: string,
    parentSha: string,
    author?: CommitAuthor,
  ): Promise<string> {
    const res = await this.doFetch(`${this.apiBase}/repos/${owner}/${repo}/git/commits`, {
      method: "POST",
      headers: { ...this.headers(), "content-type": "application/json" },
      body: JSON.stringify({
        message,
        tree: treeSha,
        parents: [parentSha],
        ...(author !== undefined ? { author } : {}),
      }),
    });
    const body = await this.json<RawCreated>(res, `Failed to create commit for ${owner}/${repo}`);
    return body.sha;
  }

  /**
   * Point the work branch at `commitSha`: create the ref, or force-update
   * it when it exists (the converger owns the branch, and resetting it is
   * the intended "reset onto the current default head" behavior).
   *
   * @param exists whether the branch exists, as the caller read it with
   *   {@link ContentsClient.findBranchHeadSha}.
   * @throws when GitHub refuses the write, with GitHub's own message for a
   *   refused create, such as a ruleset restricting branch creation.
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
      // GitHub answers 422 for every refused create, and only the message
      // says why.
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

  /**
   * The login of the account that made an open draft PR a draft: the actor
   * of its latest conversion to draft, or its author when it has none, since
   * it was then opened as one. GitHub records the conversion with the draft
   * state itself, so the answer cannot fall out of step with it. An App's
   * login is its REST form, `<slug>[bot]`, which GraphQL spells `<slug>`.
   * `undefined` when GitHub names no account, as for a deleted one. Throws
   * when the request fails, GraphQL reports an error, or `nodeId` names no
   * node.
   */
  async findDraftPlacer(
    owner: string,
    repo: string,
    number: number,
    nodeId: string,
  ): Promise<string | undefined> {
    const what = `Failed to read who drafted ${owner}/${repo}#${number}`;
    const actor = "{ __typename login }";
    const res = await this.doFetch(`${this.apiBase}/graphql`, {
      method: "POST",
      headers: { ...this.headers(), "content-type": "application/json" },
      body: JSON.stringify({
        query:
          `query($id: ID!) { node(id: $id) { ... on PullRequest { author ${actor} ` +
          `timelineItems(last: 1, itemTypes: [CONVERT_TO_DRAFT_EVENT]) ` +
          `{ nodes { ... on ConvertToDraftEvent { actor ${actor} } } } } } }`,
        variables: { id: nodeId },
      }),
    });
    const body = await this.json<RawDraftPlacerResponse>(res, what);
    if (body.errors && body.errors.length > 0) {
      throw new Error(`${what}: ${body.errors.map((e) => e.message).join("; ")}`);
    }
    const node = body.data?.node;
    if (!node) {
      throw new Error(`${what}: no such pull request`);
    }
    const placer =
      node.timelineItems.nodes.length > 0 ? node.timelineItems.nodes[0].actor : node.author;
    if (!placer) {
      return undefined;
    }
    return placer.__typename === "Bot" ? `${placer.login}[bot]` : placer.login;
  }
}
