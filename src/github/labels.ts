/**
 * The label convergence step: make sure a managed repo has the label the
 * PR-automation workflows read to leave a pull request alone. Those
 * workflows only test for the label and never create it.
 *
 * Zero runtime dependencies: built-in `fetch` (Node >=22), bearer-token
 * auth, injectable `fetch`/`apiBase` for tests.
 *
 * REST surface used:
 * - `GET /repos/{o}/{r}/labels/{name}` — 200 when the label exists, 404
 *   when it does not.
 * - `POST /repos/{o}/{r}/labels` — create it.
 */
import { DO_NOT_MERGE_LABEL } from "../converge/render.js";

/**
 * Only the token is required, and nothing here names a repo, so one client
 * serves every repo in a sweep. The overrides let a test run the real
 * client against a fake API.
 */
export interface LabelsClientOptions {
  /**
   * A bearer token with `Pull requests: write` (the converger App). The
   * labels endpoints accept that or `Issues: write`.
   */
  readonly token: string;
  /** Override the API base (for tests). Defaults to public GitHub. */
  readonly apiBase?: string;
  /** Injectable fetch (for tests). Defaults to global `fetch`. */
  readonly fetch?: typeof fetch;
}

/**
 * {@link LabelsClient.createLabel} sends this object unmapped as the
 * request's JSON body, so every property is named as the API names it.
 */
export interface NewLabel {
  readonly name: string;
  /** Six hex digits with no leading `#`, the form the API takes. */
  readonly color: string;
  readonly description: string;
}

/**
 * Can read and create a label but has no method to update or delete one,
 * so a caller cannot use it to overwrite a label a maintainer customized.
 */
export class LabelsClient {
  private readonly token: string;
  private readonly apiBase: string;
  private readonly doFetch: typeof fetch;

  constructor(options: LabelsClientOptions) {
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
   * Whether the repo has a label of this name. Only a 404 means it does
   * not; any other non-2xx throws, so a failed read never leads to a
   * create.
   */
  async labelExists(owner: string, repo: string, name: string): Promise<boolean> {
    const url = `${this.apiBase}/repos/${owner}/${repo}/labels/${encodeURIComponent(name)}`;
    const res = await this.doFetch(url, { headers: this.headers() });
    if (res.status === 404) {
      return false;
    }
    if (!res.ok) {
      throw new Error(
        `Failed to read label ${name} on ${owner}/${repo}: ${res.status} ${res.statusText}`,
      );
    }
    return true;
  }

  /**
   * Create the label. Any non-2xx throws, so a caller never reports as
   * created a label the API refused.
   */
  async createLabel(owner: string, repo: string, label: NewLabel): Promise<void> {
    const url = `${this.apiBase}/repos/${owner}/${repo}/labels`;
    const res = await this.doFetch(url, {
      method: "POST",
      headers: { ...this.headers(), "content-type": "application/json" },
      body: JSON.stringify(label),
    });
    if (!res.ok) {
      throw new Error(
        `Failed to create label ${label.name} on ${owner}/${repo}: ${res.status} ${res.statusText}`,
      );
    }
  }
}

/**
 * Describes a success only: {@link convergeDoNotMergeLabel} throws on a
 * failure, so there is no failed `outcome` for a caller to check. It
 * carries the label's name so a log line can say which label it is about.
 */
export interface LabelConvergeResult {
  readonly label: string;
  /**
   * `created` under a dry run means the real run would create it, so a dry
   * run shows which repos the real run would write to.
   */
  readonly outcome: "created" | "already-exists";
}

/**
 * Make sure the repo has {@link DO_NOT_MERGE_LABEL}. An existing label is
 * never written, so a color or description a maintainer chose survives.
 * Throws when the read or the create fails.
 *
 * @param dryRun when `true`, make the read alone and report the create the
 *   real run would make.
 */
export async function convergeDoNotMergeLabel(
  client: LabelsClient,
  owner: string,
  repo: string,
  dryRun: boolean,
): Promise<LabelConvergeResult> {
  const label = DO_NOT_MERGE_LABEL;
  if (await client.labelExists(owner, repo, label)) {
    return { label, outcome: "already-exists" };
  }
  if (!dryRun) {
    await client.createLabel(owner, repo, {
      name: label,
      color: "B60205",
      description: "Opts a pull request out of auto-merge and auto-rebase",
    });
  }
  return { label, outcome: "created" };
}
