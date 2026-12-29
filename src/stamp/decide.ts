/**
 * The per-repo sweep verdict: combine the selection precedence
 * (managed-or-not) with the version, config-hash, settings-hash and
 * `dependabot.yml` skip check into a single decision the sweep acts on.
 *
 * The decision is a pure function, so it is testable without the sweep's
 * I/O (reading properties, converging, stamping).
 */
import {
  normalizeDefaultMode,
  normalizeMode,
  resolveManaged,
  type DefaultMode,
} from "../config/selection.js";
import { isBehind } from "../version-compare.js";

/**
 * What the sweep should do with a single repo, or (for `failed`) that its
 * work on the repo didn't succeed.
 *
 * {@link decideRepo} never returns `failed`, which is not a selection or
 * skip verdict: it is a post-hoc outcome the sweep itself assigns in
 * {@link SweepRepoResult} when any step of its work on a managed repo
 * fails. It is part of this shared union (rather than a separate
 * sweep-only type) so callers that switch over `SweepRepoResult.action`
 * get exhaustiveness checking against the same type `decideRepo`
 * produces.
 */
export type RepoAction =
  /** Not managed (excluded by selection) — the sweep leaves it alone. */
  | "skip-unmanaged"
  /**
   * Managed, but already at/ahead of the current version, stamped with the
   * current config hash, when there is one, and with the hash of the repo's
   * own settings file, or none when it has no file, and holding the
   * `dependabot.yml` the sweep would render — no work.
   */
  | "skip-current"
  /**
   * Managed, and behind, not stamped with the current config hash, when
   * there is one, stamped for another state of the repo's own settings
   * file, or not holding the `dependabot.yml` the sweep would render —
   * converge and re-stamp.
   */
  | "converge"
  /**
   * Managed, and a step of the sweep's work on it failed. That includes
   * the reads of the repo's settings file, default branch and file list, and
   * the clearing of the old stamp, after any of which no convergence is
   * attempted. Distinct from `skip-current` (which means "already up
   * to date") — a `failed` repo must be retried on the next sweep and must
   * not be silently reported as a success.
   */
  | "failed";

/** The raw custom-property values read for one repo, before normalization. */
export interface RepoProperties {
  /** `gh-repo-config-mode` — per-repo `opt-in`/`opt-out`/unset. */
  readonly mode: string | undefined | null;
  /** `gh-repo-config-version` — the stamp, as {@link formatStamp} writes it. */
  readonly version: string | undefined | null;
  /** `gh-repo-config-repo-file-hash`: the settings-file stamp, unset for no file. */
  readonly repoFileHash?: string | undefined | null;
}

/** The decision for one repo, with the reason for logging/reporting. */
export interface RepoDecision {
  readonly action: RepoAction;
  /** Human-readable justification, surfaced in the sweep log. */
  readonly reason: string;
}

/**
 * The `gh-repo-config-version` value a converged repo is stamped with:
 * `<version>+cfg.<configHash>`, or the bare version when no hash is
 * given. The hash sits in semver build metadata, which
 * the version comparison ignores, so a converger that knows nothing of
 * it still reads the stamp's version.
 *
 * @param configHash 8 lowercase hex digits, as `OrgConfig.configHash`
 *   holds. {@link decideRepo} reads no other shape back out of a stamp, so
 *   a repo stamped with one would be converged on every sweep.
 */
export function formatStamp(version: string, configHash?: string): string {
  return configHash === undefined ? version : `${version}+cfg.${configHash}`;
}

/** The config hash a {@link formatStamp} value carries, or `undefined` for none. */
function stampConfigHash(stamp: string | undefined | null): string | undefined {
  return /\+cfg\.([0-9a-f]{8})$/.exec(stamp?.trim() ?? "")?.[1];
}

/**
 * Decide what to do with one repo given its raw custom-property values,
 * the schema default, the converger's current version, the org config
 * file's hash, the hash of the repo's own settings file, and whether its
 * `dependabot.yml` is the one the sweep would render.
 *
 * Applies the precedence table in order: resolve managed-or-not first (a
 * repo's own value beats the schema default), then, only for managed
 * repos, apply the skip: a repo is current when its stamp's version is
 * not behind, its stamp's config hash is `configHash`, its settings
 * stamp is `repoFileHash`, and `dependabotYmlCurrent` holds.
 *
 * A differing hash converges a repo stamped by a newer converger too: the
 * config edit that moves `version-pin` back to an older release must
 * reach every managed repo when that release runs.
 *
 * @param configHash the current org config file's hash. Absent means no
 *   config hash is asked for.
 * @param repoFileHash the hash of the repo's settings file as it now is.
 *   Absent means the repo has none, so a repo stamped with one is due.
 * @param dependabotYmlCurrent whether the repo's default branch holds the
 *   `dependabot.yml` the sweep would render. `false` makes a managed repo
 *   due whatever its stamps say. Absent reads as `true`, so the stamps
 *   alone decide.
 */
export function decideRepo(
  props: RepoProperties,
  defaultMode: DefaultMode,
  currentVersion: string,
  configHash?: string,
  repoFileHash?: string,
  dependabotYmlCurrent = true,
): RepoDecision {
  const mode = normalizeMode(props.mode);
  const managed = resolveManaged(mode, defaultMode);

  if (!managed) {
    const why = mode === "opt-out" ? "mode=opt-out" : `mode=unset, default=${defaultMode}`;
    return { action: "skip-unmanaged", reason: `not managed (${why})` };
  }

  const stamp = props.version ?? "(unset)";
  if (isBehind(props.version, currentVersion)) {
    return { action: "converge", reason: `managed, stamp ${stamp} behind ${currentVersion}` };
  }

  if (configHash !== undefined && stampConfigHash(props.version) !== configHash) {
    return {
      action: "converge",
      reason: `managed, stamp ${stamp} does not carry the current config hash ${configHash}`,
    };
  }

  const stampedFileHash = props.repoFileHash ?? undefined;
  if (stampedFileHash !== repoFileHash) {
    return {
      action: "converge",
      reason:
        `managed, settings file hash ${repoFileHash ?? "(no file)"} ` +
        `differs from the stamped ${stampedFileHash ?? "(unset)"}`,
    };
  }

  if (!dependabotYmlCurrent) {
    return {
      action: "converge",
      reason: "managed, .github/dependabot.yml is not the one the sweep would render",
    };
  }

  return {
    action: "skip-current",
    reason: `managed, stamp ${stamp} is current (${formatStamp(currentVersion, configHash)})`,
  };
}

/**
 * Convenience wrapper that also normalizes the default from the raw
 * `gh-repo-config-mode` schema `default_value`.
 */
export function decideRepoFromRaw(
  props: RepoProperties,
  rawDefaultMode: string | undefined | null,
  currentVersion: string,
  configHash?: string,
  repoFileHash?: string,
  dependabotYmlCurrent?: boolean,
): RepoDecision {
  return decideRepo(
    props,
    normalizeDefaultMode(rawDefaultMode),
    currentVersion,
    configHash,
    repoFileHash,
    dependabotYmlCurrent,
  );
}
