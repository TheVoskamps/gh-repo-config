/**
 * The per-repo sweep verdict: combine the selection precedence
 * (managed-or-not) with the version and config-hash skip check into a
 * single decision the sweep acts on (issue #13, slice 2).
 *
 * This is the whole control plane of the walking skeleton, expressed as a
 * pure function so the sweep's I/O (reading properties, stub-converging,
 * stamping) is trivially testable around it.
 */
import {
  normalizeDefaultMode,
  normalizeMode,
  resolveManaged,
  type DefaultMode,
} from "../config/selection.js";
import { isBehind } from "../version-compare.js";

/**
 * What the sweep should do with a single repo, or (for `failed`) what it
 * ended up doing after an attempted convergence didn't succeed.
 *
 * {@link decideRepo} only ever returns the first three — `failed` is not
 * a selection or skip verdict, it is a post-hoc outcome the sweep
 * itself assigns in {@link SweepRepoResult} when a `converge` decision's
 * convergence step throws. It is part of this shared union (rather than
 * a separate sweep-only type) so callers that switch over
 * `SweepRepoResult.action` get exhaustiveness checking against the same
 * type `decideRepo` produces.
 */
export type RepoAction =
  /** Not managed (excluded by selection) — the sweep leaves it alone. */
  | "skip-unmanaged"
  /**
   * Managed, but already at/ahead of the current version and stamped with
   * the current config hash, when there is one — no work.
   */
  | "skip-current"
  /**
   * Managed, and either behind or not stamped with the current config
   * hash, when there is one — converge and re-stamp.
   */
  | "converge"
  /**
   * Managed and due, convergence was attempted, and it threw. Distinct
   * from `skip-current` (which means "already up to date") — a `failed`
   * repo is *not* stamped and *not* up to date; it must be retried on the
   * next sweep and must not be silently reported as a success.
   */
  | "failed";

/** The raw custom-property values read for one repo, before normalization. */
export interface RepoProperties {
  /** `gh-repo-config-mode` — per-repo `opt-in`/`opt-out`/unset. */
  readonly mode: string | undefined | null;
  /** `gh-repo-config-version` — the stamp, as {@link formatStamp} writes it. */
  readonly version: string | undefined | null;
}

/** The decision for one repo, with the reason for logging/reporting. */
export interface RepoDecision {
  readonly action: RepoAction;
  /** Human-readable justification, surfaced in the sweep log. */
  readonly reason: string;
}

/**
 * The `gh-repo-config-version` value a converged repo is stamped with:
 * `<version>+cfg.<configHash>`, or the bare version when the sweep runs
 * with no org config file. The hash sits in semver build metadata, which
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
 * the schema default, the converger's current version, and the org config
 * file's hash.
 *
 * Applies the precedence table in order: resolve managed-or-not first (a
 * repo's own value beats the schema default), then, only for managed
 * repos, apply the skip: a repo is current when its stamp's version is
 * not behind and its stamp's config hash is `configHash`.
 *
 * A differing hash converges a repo stamped by a newer converger too: the
 * config edit that moves `version-pin` back to an older release must
 * reach every managed repo when that release runs.
 *
 * @param configHash the current org config file's hash. Absent means the
 *   sweep runs with no config file, and the version alone decides.
 */
export function decideRepo(
  props: RepoProperties,
  defaultMode: DefaultMode,
  currentVersion: string,
  configHash?: string,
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
): RepoDecision {
  return decideRepo(props, normalizeDefaultMode(rawDefaultMode), currentVersion, configHash);
}
