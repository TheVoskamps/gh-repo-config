/**
 * A thin GitHub REST client for the org custom properties the sweep's
 * control plane reads and writes (issue #13, slice 2).
 *
 * Zero runtime dependencies: it uses the built-in `fetch` (Node >=22) so
 * the release asset stays dependency-free. Authentication is by a bearer
 * token — an *installation* access token minted from the converger org
 * App in CI, or a user token when driven interactively. The client does
 * not mint tokens itself; the caller supplies one (the workflow mints it
 * via `actions/create-github-app-token` and passes it through the
 * environment).
 *
 * Custom-property REST shape:
 * - Read all repos' values (paginated): `GET /orgs/{org}/properties/values`.
 * - Read a property's schema (for its org-level default value):
 *   `GET /orgs/{org}/properties/schema/{name}`.
 * - Write values in batches of up to 30 repos:
 *   `PATCH /orgs/{org}/properties/values`.
 */

/** Names of the org custom properties the sweep reads, in one place. */
export const PROPERTY_NAMES = {
  /**
   * Selection, at both levels: a repo's own `opt-in`/`opt-out`/unset
   * value, and — in this same property's schema — the `default_value` an
   * unset repo falls back to.
   */
  mode: "gh-repo-config-mode",
  /**
   * Per-repo stamp of the release and the org config hash last applied in
   * full. Unset on a repo never converged, and while a converge of it is
   * unfinished.
   */
  version: "gh-repo-config-version",
  /**
   * Whether the sweep enables Code Security on a private repo, at both
   * levels like {@link PROPERTY_NAMES.mode}: a repo's own `enable` or
   * `leave-as-is`, and the schema `default_value` an unset repo falls
   * back to. The converger reads it and never writes it.
   */
  privateCodeSecurity: "gh-repo-config-private-code-security",
} as const;

/** GitHub's batch-write cap for `PATCH /orgs/{org}/properties/values`. */
export const MAX_REPOS_PER_BATCH = 30;

/**
 * Thrown by {@link OrgPropertiesClient.stampVersion} when a batch write
 * fails partway through a multi-batch stamp. `stamped` carries the repo
 * names from the batches that *did* succeed before the failing one, so
 * the caller can report accurate partial progress instead of losing
 * track of which repos were actually written.
 */
export class PartialStampError extends Error {
  /** Repo names successfully stamped before the failing batch. */
  readonly stamped: readonly string[];
  /** Repo names in the batch that failed (not stamped). */
  readonly failedBatch: readonly string[];
  /** Repo names never attempted because an earlier batch failed first. */
  readonly notAttempted: readonly string[];

  constructor(
    message: string,
    stamped: readonly string[],
    failedBatch: readonly string[],
    notAttempted: readonly string[],
  ) {
    super(message);
    this.name = "PartialStampError";
    this.stamped = stamped;
    this.failedBatch = failedBatch;
    this.notAttempted = notAttempted;
  }
}

/** The property values resolved for one repo. */
export interface RepoPropertyValues {
  /** Repo name (without owner), as returned by the values endpoint. */
  readonly repo: string;
  /** `gh-repo-config-mode`, or `undefined` when unset. */
  readonly mode: string | undefined;
  /** `gh-repo-config-version`, or `undefined` when unset. */
  readonly version: string | undefined;
  /** `gh-repo-config-private-code-security`, or `undefined` when unset. */
  readonly privateCodeSecurity: string | undefined;
}

/**
 * Where a property schema's `default_value` came from, as distinct from
 * the value the sweep resolves it to. The sweep reads it for
 * `gh-repo-config-mode` and `gh-repo-config-private-code-security`.
 *
 * `normalizeDefaultMode` collapses a missing, empty, or unrecognized
 * value to the fail-safe `opt-out`, so a genuine `opt-out` default and an
 * org whose control plane was never provisioned resolve identically. That
 * collapse is deliberate for *selection*, but it once masked a real
 * outage: the selection custom properties had never been created on the
 * org, and every scheduled sweep reported "all repos unmanaged" —
 * indistinguishable from a correctly-configured org with nobody opted in.
 * Provenance is what the sweep reports so an operator can tell the two
 * apart.
 *
 * Both `defined-no-value` and `not-defined` are anomalous under the
 * required-with-default provisioning contract (issue #68): GitHub accepts
 * a schema `default_value` only on a `required: true` property, so a
 * property carrying no default was not provisioned as the contract
 * requires.
 */
export type DefaultModeProvenance = "set" | "defined-no-value" | "not-defined";

/**
 * The result of reading a property schema's default: the provenance,
 * plus the raw (unvalidated) `default_value` when there is one.
 *
 * `raw` is deliberately not normalized here. An unrecognized value such
 * as `"optin"` still lands in the `set` arm and still normalizes to
 * `opt-out`, but the sweep's log carries the raw string, so a typo'd
 * default is visible rather than reading as a clean `opt-out`.
 */
export type DefaultModeRead =
  | { readonly provenance: "set"; readonly raw: string }
  | { readonly provenance: "defined-no-value" }
  | { readonly provenance: "not-defined" };

interface RawPropertyValue {
  readonly property_name: string;
  readonly value: string | string[] | null;
}

interface RawRepoValues {
  readonly repository_name: string;
  readonly properties: readonly RawPropertyValue[];
}

/** Config for {@link OrgPropertiesClient}. */
export interface OrgPropertiesClientOptions {
  /** The org login (e.g. `TheVoskamps`). */
  readonly org: string;
  /** A bearer token with `organization_custom_properties` access. */
  readonly token: string;
  /** Override the API base (for tests). Defaults to public GitHub. */
  readonly apiBase?: string;
  /** Injectable fetch (for tests). Defaults to global `fetch`. */
  readonly fetch?: typeof fetch;
}

/**
 * Reads and writes the org custom properties that drive the sweep.
 *
 * The read path collapses the API's per-property array into the per-repo
 * values the control plane cares about (`mode`, `version`,
 * `privateCodeSecurity`); each fallback default is read separately from
 * its property's schema.
 */
export class OrgPropertiesClient {
  private readonly org: string;
  private readonly token: string;
  private readonly apiBase: string;
  private readonly doFetch: typeof fetch;

  constructor(options: OrgPropertiesClientOptions) {
    this.org = options.org;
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
   * Read the `gh-repo-config-mode` schema's `default_value` — the value
   * every repo with no value of its own falls back to — reporting
   * {@link DefaultModeProvenance} alongside the raw value rather than
   * collapsing both no-value cases to `undefined`.
   *
   * The read-through is applied in the sweep's own code rather than
   * assumed of the API, so a repo whose own value read returns the
   * inherited default resolves to the same verdict an unset repo does.
   *
   * Callers normalize `set`'s `raw` and nothing else through
   * `normalizeDefaultMode`, so the provenance never decides selection on
   * its own: both no-value arms feed the same fail-safe collapse and
   * therefore resolve alike, and only a `set` arm's `raw` moves the
   * verdict. Those two arms additionally fail the run loudly (see
   * `describeDefaultModeProvenanceFailure`).
   */
  async readDefaultMode(): Promise<DefaultModeRead> {
    return this.readSchemaDefault(PROPERTY_NAMES.mode);
  }

  /**
   * Read the `gh-repo-config-private-code-security` schema's
   * `default_value`, in the same shape {@link readDefaultMode} returns.
   * Both no-value arms fail the run loudly (see
   * `describePrivateCodeSecurityProvenanceFailure`).
   */
  async readPrivateCodeSecurityDefault(): Promise<DefaultModeRead> {
    return this.readSchemaDefault(PROPERTY_NAMES.privateCodeSecurity);
  }

  private async readSchemaDefault(name: string): Promise<DefaultModeRead> {
    const url = `${this.apiBase}/orgs/${this.org}/properties/schema/${name}`;
    const res = await this.doFetch(url, { headers: this.headers() });
    if (res.status === 404) {
      return { provenance: "not-defined" };
    }
    if (!res.ok) {
      throw new Error(`Failed to read ${name} schema: ${res.status} ${res.statusText}`);
    }
    const body = (await res.json()) as { default_value?: string | null };
    const raw = body.default_value;
    return typeof raw === "string"
      ? { provenance: "set", raw }
      : { provenance: "defined-no-value" };
  }

  /**
   * Read every repo's `mode`, `version` and `privateCodeSecurity` values in
   * one paginated sweep of `GET /orgs/{org}/properties/values`. Repos with
   * none of them set still appear (the values endpoint lists all repos),
   * so the sweep sees brand-new/unstamped repos too.
   */
  async readAllRepoValues(): Promise<RepoPropertyValues[]> {
    const perPage = 100;
    const results: RepoPropertyValues[] = [];
    for (let page = 1; ; page++) {
      const url = `${this.apiBase}/orgs/${this.org}/properties/values?per_page=${perPage}&page=${page}`;
      const res = await this.doFetch(url, { headers: this.headers() });
      if (!res.ok) {
        throw new Error(
          `Failed to read org property values (page ${page}): ${res.status} ${res.statusText}`,
        );
      }
      const batch = (await res.json()) as RawRepoValues[];
      for (const repo of batch) {
        results.push(this.projectRepoValues(repo));
      }
      if (batch.length < perPage) {
        break;
      }
    }
    return results;
  }

  private projectRepoValues(raw: RawRepoValues): RepoPropertyValues {
    const find = (name: string): string | undefined => {
      const entry = raw.properties.find((p) => p.property_name === name);
      const value = entry?.value;
      // The values endpoint uses `null` for an unset property, and the
      // selection properties are single-select strings — never arrays —
      // so any array shape is treated as unset defensively.
      return typeof value === "string" ? value : undefined;
    };
    return {
      repo: raw.repository_name,
      mode: find(PROPERTY_NAMES.mode),
      version: find(PROPERTY_NAMES.version),
      privateCodeSecurity: find(PROPERTY_NAMES.privateCodeSecurity),
    };
  }

  /**
   * Stamp a set of repos with a `gh-repo-config-version` value, batching
   * at GitHub's 30-repos-per-call limit for
   * `PATCH /orgs/{org}/properties/values`.
   *
   * A mid-batch failure does not lose track of the batches that already
   * succeeded: if any batch's `PATCH` fails, this throws a
   * {@link PartialStampError} carrying the repo names already stamped by
   * prior batches, the names in the failing batch, and the names never
   * attempted — rather than a plain `Error` that discards which repos
   * were actually written.
   *
   * @param repoNames repo names (without owner) to stamp.
   * @param version   the value to write to `gh-repo-config-version`.
   */
  async stampVersion(repoNames: readonly string[], version: string): Promise<void> {
    const stamped: string[] = [];
    for (let i = 0; i < repoNames.length; i += MAX_REPOS_PER_BATCH) {
      const chunk = repoNames.slice(i, i + MAX_REPOS_PER_BATCH);
      const res = await this.patchVersion(chunk, version);
      if (!res.ok) {
        const notAttempted = repoNames.slice(i + chunk.length);
        throw new PartialStampError(
          `Failed to stamp ${chunk.length} repo(s) with ${PROPERTY_NAMES.version}=${version}: ${res.status} ${res.statusText}`,
          stamped,
          chunk,
          notAttempted,
        );
      }
      stamped.push(...chunk);
    }
  }

  /**
   * Unset one repo's `gh-repo-config-version`, which makes the repo due on
   * every sweep until {@link stampVersion} stamps it again. The sweep calls
   * it before the first write of a converge, so a converge that does not
   * finish cannot leave the repo holding an earlier config's stamp.
   *
   * @throws when the write fails; the old stamp may then still stand.
   */
  async clearVersion(repoName: string): Promise<void> {
    const res = await this.patchVersion([repoName], null);
    if (!res.ok) {
      throw new Error(
        `Failed to clear ${PROPERTY_NAMES.version} on ${repoName}: ${res.status} ${res.statusText}`,
      );
    }
  }

  /** Write one batch's `gh-repo-config-version`; the API reads `null` as unset. */
  private patchVersion(repoNames: readonly string[], value: string | null): Promise<Response> {
    return this.doFetch(`${this.apiBase}/orgs/${this.org}/properties/values`, {
      method: "PATCH",
      headers: { ...this.headers(), "content-type": "application/json" },
      body: JSON.stringify({
        repository_names: repoNames,
        properties: [{ property_name: PROPERTY_NAMES.version, value }],
      }),
    });
  }
}
