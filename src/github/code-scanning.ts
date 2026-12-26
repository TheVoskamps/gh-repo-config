/**
 * A thin GitHub REST client for the CodeQL **default-setup** state and
 * the CodeQL analyses on a repo's default branch. The converger ships an
 * *advanced* CodeQL workflow (`.github/workflows/codeql.yml`), and
 * default setup + an advanced workflow are mutually exclusive — a live
 * default setup suppresses the advanced workflow's results. So the
 * converger drives default setup to `not-configured` on every managed
 * repo.
 *
 * Zero runtime dependencies, mirroring {@link OrgPropertiesClient} in
 * `./properties.js` / {@link MergeClient} in `./merge.js` /
 * {@link RepoSettingsClient} in `./settings.js`: built-in `fetch`
 * (Node >=22), bearer-token auth, injectable `fetch`/`apiBase` for tests.
 *
 * REST surface used:
 * - `GET  /repos/{o}/{r}/code-scanning/default-setup` — read the current
 *   default-setup state (`{ state, languages, ... }`).
 * - `PATCH /repos/{o}/{r}/code-scanning/default-setup` — set the state
 *   (`{ state: "not-configured" }`).
 * - `GET  /repos/{o}/{r}/code-scanning/analyses` — list one ref's CodeQL
 *   analyses, newest first, with each one's `deletable` flag, to find
 *   stale configurations.
 * - `DELETE /repos/{o}/{r}/code-scanning/analyses/{id}` — delete one
 *   analysis; a deletion the client starts always carries `confirm_delete`.
 * - `GET  /repos/{o}/{r}` and `GET /repos/{o}/{r}/contents/{path}` — read
 *   the default branch's name and the CodeQL workflow on it, which gates
 *   the stale-configuration deletion.
 * - `GET  /repos/{o}/{r}/pulls/{number}` — read whether an open PR merges
 *   cleanly and the commit GitHub test-merged it as, so a dry run can read
 *   the CodeQL workflow that merge would leave.
 */

/** Config for {@link CodeScanningClient}. */
export interface CodeScanningClientOptions {
  /** A bearer token with code-scanning write (the converger App). */
  readonly token: string;
  /** Override the API base (for tests). Defaults to public GitHub. */
  readonly apiBase?: string;
  /** Injectable fetch (for tests). Defaults to global `fetch`. */
  readonly fetch?: typeof fetch;
}

/**
 * The CodeQL default-setup state GitHub reports. `configured` means a
 * server-side default scan is active (the state the converger drives
 * *off*); `not-configured` is the target. Any other/unknown string is
 * surfaced verbatim so a future state does not silently read as one of
 * these two. `unknown` is the client's own value for a response that
 * carries no state.
 */
export type DefaultSetupState = "configured" | "not-configured" | string;

/** A read of the current default-setup state. */
export interface DefaultSetupStatus {
  readonly state: DefaultSetupState;
  /** Languages the default scan covers, when reported (empty otherwise). */
  readonly languages: readonly string[];
}

interface RawDefaultSetup {
  readonly state?: string;
  readonly languages?: readonly string[] | null;
}

/**
 * The read outcome, distinguishing an unavailable feature/plan (a 403 or
 * 404) from a real read.
 */
export type DefaultSetupReadResult =
  | { readonly kind: "read"; readonly status: DefaultSetupStatus }
  /**
   * The endpoint returned a 403/404 — code scanning is not available on
   * this repo/plan. Not thrown; the default-setup convergence and the
   * stale-configuration deletion each report-and-skip the repo, except
   * that the convergence fails a 403 on a repo whose Code Security it
   * expects on.
   */
  | { readonly kind: "unavailable"; readonly status: number };

/** One CodeQL analysis, as the analyses list reports it. */
export interface CodeScanningAnalysis {
  readonly id: number;
  /** The analysis category; empty when GitHub reports none. */
  readonly category: string;
  /** GitHub's `deletable` flag: a deletion can start from this analysis. */
  readonly deletable: boolean;
}

interface RawAnalysis {
  readonly id: number;
  readonly category?: string | null;
  readonly deletable?: boolean | null;
}

/** A list of analyses, or a 403/404 (code scanning unavailable). */
export type AnalysesListResult =
  | { readonly kind: "listed"; readonly analyses: readonly CodeScanningAnalysis[] }
  | { readonly kind: "unavailable"; readonly status: number };

/**
 * One analysis deletion. `next` is the URL that deletes the next analysis
 * in the chain — the response's `confirm_delete_url`, else its
 * `next_analysis_url` — and is absent when the response carries neither.
 */
export type AnalysisDeleteResult =
  | { readonly kind: "deleted"; readonly next?: string }
  | { readonly kind: "unavailable"; readonly status: number };

interface RawAnalysisDelete {
  readonly next_analysis_url?: string | null;
  readonly confirm_delete_url?: string | null;
}

/**
 * One file read from a repo's default branch: the branch's name, and the
 * file's content, absent when the path holds no regular file there.
 */
export interface DefaultBranchFile {
  readonly branch: string;
  readonly content?: string;
}

/**
 * One file as merging an open PR would leave it on the PR's base branch.
 * `computing` means GitHub has not worked out yet whether the PR merges, and
 * `conflicting` that it does not, so a merge call would be refused. `content`
 * is absent when the path would hold no regular file.
 */
export type MergedFileResult =
  | { readonly kind: "computing" }
  | { readonly kind: "conflicting" }
  | { readonly kind: "read"; readonly content?: string };

interface RawRepo {
  readonly default_branch: string;
}

interface RawPullMergeability {
  readonly mergeable: boolean | null;
  readonly merge_commit_sha: string | null;
}

interface RawContentsFile {
  readonly type: string;
  readonly content?: string;
  readonly encoding?: string;
}

/** The analyses list's largest page size. */
const ANALYSES_PAGE_SIZE = 100;

/**
 * Reads and converges one repo's CodeQL default-setup state, and lists
 * and deletes its CodeQL analyses.
 */
export class CodeScanningClient {
  private readonly token: string;
  private readonly apiBase: string;
  private readonly doFetch: typeof fetch;

  constructor(options: CodeScanningClientOptions) {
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

  /**
   * Read the current default-setup state. A 403/404 (feature/plan
   * unavailable) is reported as `unavailable` rather than thrown, so each
   * caller decides whether it skips the repo or fails it. Any other non-ok
   * status is a real failure and throws with GitHub's response body
   * (auth/scope errors must not be silently swallowed). A response with no
   * `state` reads as `unknown`, never as `not-configured`, which is what
   * permits deleting analyses.
   */
  async readDefaultSetup(owner: string, repo: string): Promise<DefaultSetupReadResult> {
    const url = `${this.apiBase}/repos/${owner}/${repo}/code-scanning/default-setup`;
    const res = await this.doFetch(url, { headers: this.headers() });
    if (res.status === 403 || res.status === 404) {
      return { kind: "unavailable", status: res.status };
    }
    if (!res.ok) {
      throw new Error(
        `Failed to read code-scanning default-setup for ${owner}/${repo}: ${res.status} ${res.statusText}: ${await res.text()}`,
      );
    }
    const body = (await res.json()) as RawDefaultSetup;
    return {
      kind: "read",
      status: {
        state: body.state ?? "unknown",
        languages: body.languages ?? [],
      },
    };
  }

  /**
   * `PATCH .../code-scanning/default-setup` with `state: not-configured`.
   * Returns the raw response so the caller can treat a 403/404
   * (entitlement / availability) as report-and-skip rather than a thrown
   * error, and distinguish it from a real (auth/scope) failure.
   */
  async setDefaultSetupNotConfigured(owner: string, repo: string): Promise<Response> {
    const url = `${this.apiBase}/repos/${owner}/${repo}/code-scanning/default-setup`;
    return this.doFetch(url, {
      method: "PATCH",
      headers: { ...this.headers(), "content-type": "application/json" },
      body: JSON.stringify({ state: "not-configured" }),
    });
  }

  /**
   * Read the repo's default branch and the file at `path` on it. A 404 on
   * the file, or a path that is not a regular file, leaves `content`
   * absent; any other non-ok status throws with GitHub's response body.
   */
  async readDefaultBranchFile(
    owner: string,
    repo: string,
    path: string,
  ): Promise<DefaultBranchFile> {
    const repoRes = await this.doFetch(`${this.apiBase}/repos/${owner}/${repo}`, {
      headers: this.headers(),
    });
    if (!repoRes.ok) {
      throw new Error(
        `Failed to read repo ${owner}/${repo}: ${repoRes.status} ${repoRes.statusText}: ${await repoRes.text()}`,
      );
    }
    const branch = ((await repoRes.json()) as RawRepo).default_branch;
    const content = await this.readFileAt(owner, repo, path, branch);
    return content === undefined ? { branch } : { branch, content };
  }

  /**
   * Read the file at `path` as merging the open PR `number` now would leave
   * it, from the commit GitHub test-merged the PR as. Any non-ok status but a
   * 404 on the file throws with GitHub's response body.
   */
  async readFileAfterMerge(
    owner: string,
    repo: string,
    number: number,
    path: string,
  ): Promise<MergedFileResult> {
    const res = await this.doFetch(`${this.apiBase}/repos/${owner}/${repo}/pulls/${number}`, {
      headers: this.headers(),
    });
    if (!res.ok) {
      throw new Error(
        `Failed to read ${owner}/${repo}#${number}: ${res.status} ${res.statusText}: ${await res.text()}`,
      );
    }
    const pr = (await res.json()) as RawPullMergeability;
    if (pr.mergeable === false) {
      return { kind: "conflicting" };
    }
    if (pr.mergeable === null || pr.merge_commit_sha === null) {
      return { kind: "computing" };
    }
    const content = await this.readFileAt(owner, repo, path, pr.merge_commit_sha);
    return content === undefined ? { kind: "read" } : { kind: "read", content };
  }

  /**
   * Read the file at `path` on `ref`, a branch or commit SHA. `undefined` on
   * a 404 or when the path is not a regular file; any other non-ok status
   * throws with GitHub's response body.
   */
  private async readFileAt(
    owner: string,
    repo: string,
    path: string,
    ref: string,
  ): Promise<string | undefined> {
    const url = `${this.apiBase}/repos/${owner}/${repo}/contents/${path}?ref=${encodeURIComponent(ref)}`;
    const res = await this.doFetch(url, { headers: this.headers() });
    if (res.status === 404) {
      return undefined;
    }
    if (!res.ok) {
      throw new Error(
        `Failed to read ${path} from ${owner}/${repo}@${ref}: ${res.status} ${res.statusText}: ${await res.text()}`,
      );
    }
    // A directory at that path returns an array.
    const body = (await res.json()) as RawContentsFile | readonly RawContentsFile[];
    if (Array.isArray(body)) {
      return undefined;
    }
    const file = body as RawContentsFile;
    if (file.type !== "file" || file.content === undefined) {
      return undefined;
    }
    return file.encoding === "base64"
      ? Buffer.from(file.content, "base64").toString("utf8")
      : file.content;
  }

  /**
   * List every CodeQL analysis on `branch`, newest first, reading every
   * page. A 403/404 is `unavailable`; any other non-ok status throws
   * with GitHub's response body.
   */
  async listCodeqlAnalyses(
    owner: string,
    repo: string,
    branch: string,
  ): Promise<AnalysesListResult> {
    const ref = encodeURIComponent(`refs/heads/${branch}`);
    const analyses: CodeScanningAnalysis[] = [];
    for (let page = 1; ; page++) {
      const url =
        `${this.apiBase}/repos/${owner}/${repo}/code-scanning/analyses` +
        `?tool_name=CodeQL&ref=${ref}&per_page=${ANALYSES_PAGE_SIZE}&page=${page}`;
      const res = await this.doFetch(url, { headers: this.headers() });
      if (res.status === 403 || res.status === 404) {
        return { kind: "unavailable", status: res.status };
      }
      if (!res.ok) {
        throw new Error(
          `Failed to list code-scanning analyses for ${owner}/${repo}: ${res.status} ${res.statusText}: ${await res.text()}`,
        );
      }
      const body = (await res.json()) as readonly RawAnalysis[];
      for (const raw of body) {
        analyses.push({
          id: raw.id,
          category: raw.category ?? "",
          deletable: raw.deletable === true,
        });
      }
      if (body.length < ANALYSES_PAGE_SIZE) {
        return { kind: "listed", analyses };
      }
    }
  }

  /**
   * Delete one analysis with `confirm_delete`, which GitHub requires when
   * it counts the analysis as the last of its type, and which then deletes
   * the configuration with it. A 403/404 is `unavailable`; any other
   * non-ok status throws.
   */
  async deleteAnalysis(
    owner: string,
    repo: string,
    analysisId: number,
  ): Promise<AnalysisDeleteResult> {
    return this.deleteAnalysisAt(
      `${this.apiBase}/repos/${owner}/${repo}/code-scanning/analyses/${analysisId}?confirm_delete`,
    );
  }

  /**
   * Delete the analysis a previous deletion's `next` URL names. A 403/404
   * is `unavailable`; any other non-ok status throws with GitHub's
   * response body, which carries the reason for a refusal.
   */
  async deleteAnalysisAt(url: string): Promise<AnalysisDeleteResult> {
    const res = await this.doFetch(url, { method: "DELETE", headers: this.headers() });
    if (res.status === 403 || res.status === 404) {
      return { kind: "unavailable", status: res.status };
    }
    if (!res.ok) {
      throw new Error(
        `Failed to delete code-scanning analysis ${url}: ${res.status} ${res.statusText}: ${await res.text()}`,
      );
    }
    const body = (await res.json()) as RawAnalysisDelete;
    const next = body.confirm_delete_url ?? body.next_analysis_url ?? undefined;
    return next === undefined ? { kind: "deleted" } : { kind: "deleted", next };
  }
}
