/**
 * GitHub App permission checks: the one ordering of permission levels
 * and the one granted-vs-required comparison. A caller holds its own
 * required map and words its own failure; {@link findMissingPermissions}
 * only says which required entries a grant leaves unsatisfied.
 *
 * Also the PR-automation App preflight: the sweep refuses to
 * run when the App the fanned-out PR-automation workflows run as is not
 * installed on the org, or is installed without every permission those
 * workflows need. The converger cannot grant a permission itself, and
 * workflows that half-work go unnoticed: an App lacking `issues: write`
 * merges a PR carrying a closing keyword and leaves the issue open.
 *
 * And the App name checks, which stop the sweep on an org config naming an
 * App wrongly: its app_id would otherwise be missing from the bypass list
 * of a ruleset that locks out everyone else.
 */
import type { InstallationInfo } from "../github/rulesets.js";

/** A permission level an App can be granted, lowest first. */
export type PermissionLevel = "read" | "write" | "admin";

const LEVEL_RANK: Readonly<Record<PermissionLevel, number>> = {
  read: 1,
  write: 2,
  admin: 3,
};

/**
 * One entry of the shortfall {@link findMissingPermissions} returns. It
 * carries both levels rather than a message, so each caller words the
 * failure for its own App and operator.
 */
export interface MissingPermission {
  readonly permission: string;
  readonly required: PermissionLevel;
  /** The granted level as GitHub reported it, or `"none"` when absent. */
  readonly granted: string;
}

/**
 * The entries of `required` that `granted` does not satisfy, sorted by
 * permission name.
 *
 * Levels order `read < write < admin`, so a granted level at or above
 * the required one satisfies it. An absent key is reported as granted
 * `"none"`, and a granted level this ordering does not recognize never
 * satisfies (fail closed).
 */
export function findMissingPermissions(
  granted: Readonly<Record<string, string>>,
  required: Readonly<Record<string, PermissionLevel>>,
): MissingPermission[] {
  const missing: MissingPermission[] = [];
  for (const [permission, level] of Object.entries(required)) {
    const grantedLevel = Object.hasOwn(granted, permission) ? granted[permission] : undefined;
    const rank = Object.hasOwn(LEVEL_RANK, grantedLevel ?? "")
      ? LEVEL_RANK[grantedLevel as PermissionLevel]
      : 0;
    if (rank < LEVEL_RANK[level]) {
      missing.push({ permission, required: level, granted: grantedLevel ?? "none" });
    }
  }
  return missing.sort((a, b) =>
    a.permission < b.permission ? -1 : a.permission > b.permission ? 1 : 0,
  );
}

/**
 * The permissions the fanned-out PR-automation workflows
 * (`auto-enable-automerge.yml`, `auto-rebase-prs.yml`,
 * `tag-on-version-merge.yml`, `version-pr.yml`) need of the App they run as.
 */
export const PR_AUTOMATION_REQUIRED_PERMISSIONS: Readonly<Record<string, "read" | "write">> = {
  /** Resolving a check run's workflow when telling the install gate's check from others. */
  actions: "read",
  /** Reading a PR's check runs before merging it, closing it or regenerating its lockfiles. */
  checks: "read",
  /**
   * Pushing a rebased PR head, a Dependabot PR's changeset or the Version
   * PR's commit, deleting the branch of a PR `auto-rebase-prs.yml` closes,
   * merging, and creating a version's tag.
   */
  contents: "write",
  /**
   * Solely so that merging a PR carrying a closing keyword closes the
   * linked issue: the close runs under the merging token, and without
   * this grant the merge succeeds and the issue silently stays open.
   */
  issues: "write",
  /**
   * Every repository read, the repo's `gh-repo-config-tag-on-version-merge`
   * custom property value included.
   */
  metadata: "read",
  /**
   * Opening and updating the Version PR, enabling auto-merge on a PR,
   * merging it, and commenting on and closing one whose changes a rebase
   * finds on the base or a red or conflicting Dependabot one built from a
   * group.
   */
  pull_requests: "write",
  /**
   * Pushing a rebased PR head that changes a file under
   * `.github/workflows/`, which GitHub refuses from an App without it.
   */
  workflows: "write",
};

/**
 * Throw unless the PR-automation App is installed on the org with every
 * permission in {@link PR_AUTOMATION_REQUIRED_PERMISSIONS}. It sees org
 * installations only, so an App installed on a selected repository set
 * that omits a managed repo passes.
 *
 * @param installations the org's installations, keyed by App slug.
 * @param org the org being swept.
 * @param slug the PR-automation App's resolved slug.
 */
export function assertPrAutomationPermissions(
  installations: ReadonlyMap<string, InstallationInfo>,
  org: string,
  slug: string,
): void {
  const installation = installations.get(slug);
  if (!installation) {
    throw new Error(
      `The PR-automation App ${slug} is not installed on ${org}. Every managed ` +
        `repo gets workflows that run as this App, so install it on the ${org} ` +
        `organization with access to all repositories, then re-run the sweep.`,
    );
  }
  const missing = findMissingPermissions(
    installation.permissions,
    PR_AUTOMATION_REQUIRED_PERMISSIONS,
  );
  if (missing.length === 0) {
    return;
  }
  throw new Error(
    [
      `The PR-automation App ${slug} on ${org} lacks permissions its workflows need:`,
      ...missing.map((m) => `  ${m.permission}: ${m.granted} (need ${m.required})`),
      `An App's permissions change only through the GitHub web UI, under Settings > ` +
        `Developer settings > GitHub Apps > ${slug} > Permissions & events; no REST ` +
        `endpoint updates them.`,
      `Updated permissions stay inactive until every installing account approves them: ` +
        `after saving, an owner of ${org} must accept the new permission request from ` +
        `the installation's settings page. Until then the installation keeps its old ` +
        `grant and this check keeps failing.`,
    ].join("\n"),
  );
}

/**
 * Throw unless `converger-identity.app-name` is the slug of the App the
 * sweep runs as. Naming another App would shut the converger out of its own
 * branches once the ruleset covering them is converged.
 *
 * @param configured the org config's `converger-identity.app-name`.
 * @param appSlug the slug of the App whose token the sweep holds.
 */
export function assertConvergerIdentity(configured: string, appSlug: string): void {
  if (configured !== appSlug) {
    throw new Error(
      `org config "converger-identity.app-name" is ${JSON.stringify(configured)}, but the ` +
        `sweep runs as the App ${JSON.stringify(appSlug)}. Set it to that App's slug.`,
    );
  }
}

/**
 * `appId`, or a thrown error naming the config key whose App did not
 * resolve to one, so no ruleset is ever written with a bypass actor missing.
 *
 * @param key the org config key that named the App.
 * @param slug the slug that key resolved to.
 * @param lookup where the slug was looked up, as the error words it.
 */
export function requireAppId(
  appId: number | undefined,
  key: string,
  slug: string,
  lookup: string,
): number {
  if (appId === undefined) {
    throw new Error(
      `org config "${key}.app-name": ${JSON.stringify(slug)} does not resolve to an App ID, ` +
        `because it is not the slug of an App ${lookup}.`,
    );
  }
  return appId;
}
