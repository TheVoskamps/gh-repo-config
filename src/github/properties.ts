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
 * - Read a property's schema (for its org-level default value, or to learn
 *   whether the org defines it): `GET /orgs/{org}/properties/schema/{name}`.
 * - Write values in batches of up to 30 repos:
 *   `PATCH /orgs/{org}/properties/values`.
 */

/** Names of the org custom properties the sweep reads and writes, in one place. */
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
   * Per-repo stamp of the settings file the last full converge applied: the
   * hash `readRepoConfig` gives, unset when the repo had no file. Written
   * only together with {@link PROPERTY_NAMES.version}.
   */
  repoFileHash: "gh-repo-config-repo-file-hash",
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
  /** `gh-repo-config-repo-file-hash`, or `undefined` when unset. */
  readonly repoFileHash: string | undefined;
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
 * `repoFileHash`, `privateCodeSecurity`); each fallback default is read separately from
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

  /**
   * Check that the org defines `gh-repo-config-repo-file-hash`. A stamp
   * naming an undefined property is rejected, so without this check the
   * sweep would converge every due repo and then stamp none of them.
   *
   * @throws naming the property and the org when it is not defined, or when
   *   the schema read fails.
   */
  async assertRepoFileHashDefined(): Promise<void> {
    if ((await this.readSchema(PROPERTY_NAMES.repoFileHash)) === undefined) {
      throw new Error(
        `Org custom property ${PROPERTY_NAMES.repoFileHash} is not defined on ${this.org}. ` +
          `Define it as a string property, then re-run.`,
      );
    }
  }

  /** Read a property's schema, or `undefined` when the org does not define it. */
  private async readSchema(name: string): Promise<{ default_value?: string | null } | undefined> {
    const url = `${this.apiBase}/orgs/${this.org}/properties/schema/${name}`;
    const res = await this.doFetch(url, { headers: this.headers() });
    if (res.status === 404) {
      return undefined;
    }
    if (!res.ok) {
      throw new Error(
        `Failed to read ${name} schema on ${this.org}: ${res.status} ${res.statusText}`,
      );
    }
    return (await res.json()) as { default_value?: string | null };
  }

  private async readSchemaDefault(name: string): Promise<DefaultModeRead> {
    const schema = await this.readSchema(name);
    if (schema === undefined) {
      return { provenance: "not-defined" };
    }
    const raw = schema.default_value;
    return typeof raw === "string"
      ? { provenance: "set", raw }
      : { provenance: "defined-no-value" };
  }

  /**
   * Read the {@link PROPERTY_NAMES} values of every repo in one paginated
   * sweep of `GET /orgs/{org}/properties/values`. Repos with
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
      repoFileHash: find(PROPERTY_NAMES.repoFileHash),
      privateCodeSecurity: find(PROPERTY_NAMES.privateCodeSecurity),
    };
  }

  /**
   * Stamp a set of repos with one `gh-repo-config-version` value and each
   * repo's own `gh-repo-config-repo-file-hash`, both in the same write, so
   * no repo is left holding one stamp without the other. One write gives
   * every repo in it the same values, so repos are grouped by hash, then
   * batched at GitHub's 30-repos-per-call limit for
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
   * @param repoFileHashes the settings-file hash of each repo that has a
   *   file. A repo absent from it has the property unset.
   */
  async stampVersion(
    repoNames: readonly string[],
    version: string,
    repoFileHashes: ReadonlyMap<string, string> = new Map(),
  ): Promise<void> {
    const byHash = new Map<string | null, string[]>();
    for (const repo of repoNames) {
      const hash = repoFileHashes.get(repo) ?? null;
      byHash.set(hash, [...(byHash.get(hash) ?? []), repo]);
    }
    const batches: { hash: string | null; repos: string[] }[] = [];
    for (const [hash, repos] of byHash) {
      for (let i = 0; i < repos.length; i += MAX_REPOS_PER_BATCH) {
        batches.push({ hash, repos: repos.slice(i, i + MAX_REPOS_PER_BATCH) });
      }
    }
    const stamped: string[] = [];
    for (const [i, { hash, repos }] of batches.entries()) {
      const res = await this.patchValues(repos, {
        [PROPERTY_NAMES.version]: version,
        [PROPERTY_NAMES.repoFileHash]: hash,
      });
      if (!res.ok) {
        throw new PartialStampError(
          `Failed to stamp ${repos.length} repo(s) with ${PROPERTY_NAMES.version}=${version}, ` +
            `${PROPERTY_NAMES.repoFileHash}=${hash ?? "(unset)"}: ${res.status} ${res.statusText}`,
          stamped,
          repos,
          batches.slice(i + 1).flatMap((batch) => batch.repos),
        );
      }
      stamped.push(...repos);
    }
  }

  /**
   * Unset one repo's `gh-repo-config-version`, which makes the repo due on
   * every sweep until {@link stampVersion} stamps it again. The sweep calls
   * it before the first write of a converge, so a converge that does not
   * finish cannot leave the repo holding an earlier config's stamp. The
   * settings-file hash stays: a repo with no version stamp is due whatever
   * that hash says.
   *
   * @throws when the write fails; the old stamp may then still stand.
   */
  async clearVersion(repoName: string): Promise<void> {
    const res = await this.patchValues([repoName], { [PROPERTY_NAMES.version]: null });
    if (!res.ok) {
      throw new Error(
        `Failed to clear ${PROPERTY_NAMES.version} on ${repoName}: ${res.status} ${res.statusText}`,
      );
    }
  }

  /** Write one batch's property values, by name; the API reads `null` as unset. */
  private patchValues(
    repoNames: readonly string[],
    values: Readonly<Record<string, string | null>>,
  ): Promise<Response> {
    return this.doFetch(`${this.apiBase}/orgs/${this.org}/properties/values`, {
      method: "PATCH",
      headers: { ...this.headers(), "content-type": "application/json" },
      body: JSON.stringify({
        repository_names: repoNames,
        properties: Object.entries(values).map(([property_name, value]) => ({
          property_name,
          value,
        })),
      }),
    });
  }
}
