/**
 * The per-org config file (issue #91): the seam that lets one released
 * converger tarball serve every managed org without forking.
 *
 * Each org runs the sweep from its own private sweeper repo, which
 * carries this file as org-owned content the converger never converges.
 * The sweep reads its path from `GH_REPO_CONFIG_FILE` and feeds the
 * parsed render values into the pipeline through `OrgRenderOptions`'s
 * fields. The resolved PR-automation identity's `appName` is also the
 * slug the sweep ensures as a bypass actor of the rulesets it converges
 * (`src/sweep.ts`), so the org's own App reaches the rulesets and the
 * rendered workflows from this one source.
 *
 * The format is JSON, not YAML, because the release tarball is
 * dependency-free and runs under bare `node bin/gh-repo-config.js
 * sweep`: no YAML parser exists at runtime and none is added. The
 * sweeper workflow (`assets/sweeper-sweep.yml`, issue #92) must also
 * read the version pin out of this same file in bash before the tarball
 * exists, and `jq` is on every runner where YAML tooling is not.
 *
 * Every validation failure is a thrown `Error` naming the offending key
 * and what was expected. The sweep runs this parse before its first API
 * call, so a malformed pin or policy fails the tick outright rather than
 * being silently ignored — a silently-ignored pin is worse than a failed
 * tick.
 *
 * Editing this file re-converges every managed repo on the next sweep,
 * with no converger release: each repo's `gh-repo-config-version` stamp
 * carries a hash of the file's raw bytes ({@link OrgConfig.configHash}),
 * and a repo whose stamp holds another hash, or none, is converged
 * whatever version it is stamped at. The hash covers the bytes, not the
 * parsed values, so a whitespace edit re-converges too; a repo whose
 * rendered files do not change gets no PR.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  assertAdditionalDependabotGroups,
  assertDependabotCooldownExclude,
  assertDependabotIgnore,
  assertNamedDependabotGroups,
  DEFAULT_NAMED_DEPENDABOT_GROUPS,
  dependabotRegistryEcosystems,
  type DependabotRegistries,
  type NamedDependabotGroups,
  type PrAutomationIdentity,
  REPO_CONTEXT_TOKENS,
  UNRESOLVED_TOKEN_PATTERN,
  unresolvedTokenWitness,
} from "../converge/render.js";

/**
 * The `sweeper-update-policy` values. Controls how the sweeper repo
 * takes updates to its own copy of the sweeper workflow (issue #92):
 * `off` drops that workflow from the payload set, `manual` renders it
 * but reserves the resulting PR for a human, and `auto` merges it like
 * any other converger PR. This module only parses, validates, and
 * exposes the value; `src/converge/files.ts` and `src/sweep.ts` are the
 * two halves that act on it.
 */
export const SWEEPER_UPDATE_POLICIES = ["manual", "auto", "off"] as const;

/** One of {@link SWEEPER_UPDATE_POLICIES}. */
export type SweeperUpdatePolicy = (typeof SWEEPER_UPDATE_POLICIES)[number];

/**
 * The `sweeper-update-policy` applied when the key is absent. `manual`
 * is the conservative middle: the sweeper is told about an update but
 * does not take it on its own.
 */
export const DEFAULT_SWEEPER_UPDATE_POLICY: SweeperUpdatePolicy = "manual";

/**
 * An App the org config names by slug alone. The App ID a ruleset bypass
 * needs is left out because the sweep looks it up from the slug, so the
 * config cannot pair a slug with another App's ID.
 */
export interface AppIdentity {
  /** The App's slug, unchecked against GitHub: the parse makes no API call. */
  readonly appName: string;
}

/**
 * The resolved per-org configuration. Every render input is optional —
 * absent means the baked default applies — while `sweeperUpdatePolicy`
 * always carries a value: the default is applied at the parse, so a
 * consumer reading an `OrgConfig` never has to. The converger's and
 * Dependabot's identities are required, since no default could name an
 * org's own converger App.
 */
export interface OrgConfig {
  /** The App the org's sweep runs as. */
  readonly convergerIdentity: AppIdentity;
  /** The App that opens Dependabot's pull requests, which no org installs. */
  readonly dependabotIdentity: AppIdentity;
  /**
   * A **full replacement** of `DEFAULT_NAMED_DEPENDABOT_GROUPS`, never a
   * merge: an org that sets `named-dependabot-groups` gets exactly that
   * map, and `{}` renders no named groups at all. No name, as configured,
   * is one a catch-all group uses, since a repeated name would be a
   * duplicate key in the rendered `groups:` map. A per-repo token in a name
   * can still render as another group's name, which the render rejects.
   */
  readonly namedDependabotGroups?: NamedDependabotGroups;
  /**
   * Groups added ahead of the effective named groups, which they never
   * replace. They come first because Dependabot puts a dependency in the
   * first group it matches. No name, as configured, is one a named or
   * catch-all group uses, since a repeated name would be a duplicate key
   * in the rendered `groups:` map. A per-repo token in a name can still
   * render as another group's name, which the render rejects.
   */
  readonly additionalDependabotGroups?: NamedDependabotGroups;
  /**
   * The org's private Dependabot registries, each a flat definition
   * carrying a `type` that `DEPENDABOT_REGISTRY_ECOSYSTEMS` maps, every
   * field value a non-empty string or a boolean.
   */
  readonly dependabotRegistries?: DependabotRegistries;
  /**
   * Dependency-name patterns Dependabot never updates, none listed
   * twice and none appearing verbatim in the effective named groups or
   * the additional ones.
   */
  readonly dependabotIgnore?: readonly string[];
  /**
   * Dependency-name patterns the Dependabot cooldown does not delay. The
   * cooldown otherwise delays every dependency, the packages an org
   * publishes itself included. None is listed twice, since a repeat
   * excludes nothing more and so is a mistake in the config, and there are
   * no more than Dependabot accepts.
   */
  readonly dependabotCooldownExclude?: readonly string[];
  /**
   * The org's own PR-automation App. Every sub-key is required together
   * with the rest — mixing one org's App with another's secret names is
   * a footgun, not a default.
   */
  readonly prAutomationIdentity?: PrAutomationIdentity;
  /**
   * The cron entries `auto-rebase-prs.yml`'s `schedule:` renders, in
   * order, replacing the template's default entries. Each is a cron
   * expression GitHub Actions accepts, since one it rejects would disable
   * the rendered workflow.
   */
  readonly autoRebaseSchedule?: readonly string[];
  /**
   * The cron entries the sweeper repo's own `sweep.yml` renders under
   * `schedule:`, in order, replacing the asset's default entry. Checked
   * exactly as {@link OrgConfig.autoRebaseSchedule} is, under every
   * `sweeper-update-policy`, `off` included.
   */
  readonly sweepSchedule?: readonly string[];
  /**
   * A converger release tag of the form `vX.Y.Z`, leading `v` included.
   * Absent means latest. Its primary consumer is the sweeper workflow
   * (`assets/sweeper-sweep.yml`), which reads this key with `jq` and
   * downloads that tarball; the converger enforces it a second time as
   * defense-in-depth via {@link assertVersionPinSatisfied}.
   */
  readonly versionPin?: string;
  readonly sweeperUpdatePolicy: SweeperUpdatePolicy;
  /**
   * The first 8 lowercase hex digits of the SHA-256 of the config file's
   * raw bytes. No key sets it: {@link readOrgConfig} computes it from the
   * same read it parses, and it is absent from a bare {@link parseOrgConfig}.
   */
  readonly configHash?: string;
}

/**
 * Where an unknown-key warning goes. The parse calls this the moment it
 * finds the key, rather than returning the warnings at the end, because
 * a validation failure elsewhere in the same file throws before any
 * return value exists — an unknown key alongside, say, a partial
 * `pr-automation-identity` would otherwise be reported nowhere.
 */
export type OrgConfigWarningSink = (warning: string) => void;

/** The sink a caller gets when it names none: one line per warning on stderr. */
const warnOnStderr: OrgConfigWarningSink = (warning) => {
  console.error(warning);
};

/** Top-level keys this converger version understands. */
const KNOWN_KEYS = [
  "named-dependabot-groups",
  "additional-dependabot-groups",
  "dependabot-registries",
  "dependabot-ignore",
  "dependabot-cooldown-exclude",
  "converger-identity",
  "dependabot-identity",
  "pr-automation-identity",
  "auto-rebase-schedule",
  "sweep-schedule",
  "version-pin",
  "sweeper-update-policy",
] as const;

/**
 * Each identity key's sub-keys. All of them are required whenever the
 * object is present.
 */
const IDENTITY_KEYS = {
  "converger-identity": ["app-name"],
  "dependabot-identity": ["app-name"],
  "pr-automation-identity": [
    "app-name",
    "app-client-id-secret",
    "app-private-key-secret",
    "bot-slug",
  ],
} as const;

/** A release tag: `v` then a bare `MAJOR.MINOR.PATCH` core. */
const VERSION_PIN_PATTERN = /^v\d+\.\d+\.\d+$/;

/**
 * The values one cron field takes: the numbers `min` through `max`, and
 * the lowercase short names GitHub accepts in their place, the first of
 * which stands for `min`.
 */
interface CronField {
  readonly min: number;
  readonly max: number;
  readonly names?: readonly string[];
}

/**
 * The five fields of a cron entry, in order, as GitHub documents them for
 * the `schedule` event. Day of the week stops at 6: GitHub rejects the 7
 * that other crons read as Sunday.
 */
const CRON_FIELDS: readonly CronField[] = [
  { min: 0, max: 59 },
  { min: 0, max: 23 },
  { min: 1, max: 31 },
  {
    min: 1,
    max: 12,
    names: ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"],
  },
  { min: 0, max: 6, names: ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] },
];

/** `owner/repo`: exactly one slash, non-empty halves, no whitespace. */
const SWEEPER_REPO_PATTERN = /^[^/\s]+\/[^/\s]+$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate the group map under `key`. Every groups key parses through
 * here, so all of them take the same shape.
 */
function parseGroups(
  key: "named-dependabot-groups" | "additional-dependabot-groups",
  raw: unknown,
): NamedDependabotGroups {
  if (!isPlainObject(raw)) {
    throw new Error(`org config "${key}": must be an object mapping group name to a pattern array`);
  }
  return Object.fromEntries(
    Object.entries(raw).map(([name, patterns]) => [
      name,
      parsePatterns(`${key}.${name}`, patterns),
    ]),
  );
}

/** Validate the non-empty array of non-empty patterns under `key`. */
function parsePatterns(key: string, raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`org config "${key}": must be a non-empty array of patterns`);
  }
  for (const pattern of raw) {
    if (typeof pattern !== "string" || pattern.length === 0) {
      throw new Error(`org config "${key}": every pattern must be a non-empty string`);
    }
  }
  return [...(raw as string[])];
}

function parseNamedGroups(raw: unknown): NamedDependabotGroups {
  const groups = parseGroups("named-dependabot-groups", raw);
  assertNamedDependabotGroups(groups);
  return groups;
}

function parseAdditionalGroups(
  raw: unknown,
  namedGroups: NamedDependabotGroups,
): NamedDependabotGroups {
  const groups = parseGroups("additional-dependabot-groups", raw);
  assertAdditionalDependabotGroups(groups, namedGroups);
  return groups;
}

function parseIgnore(
  raw: unknown,
  namedGroups: NamedDependabotGroups,
  additionalGroups: NamedDependabotGroups | undefined,
): string[] {
  const patterns = parsePatterns("dependabot-ignore", raw);
  assertDependabotIgnore(patterns, namedGroups, additionalGroups);
  return patterns;
}

function parseCooldownExclude(raw: unknown): string[] {
  const patterns = parsePatterns("dependabot-cooldown-exclude", raw);
  assertDependabotCooldownExclude(patterns);
  return patterns;
}

function parseRegistries(raw: unknown): DependabotRegistries {
  if (!isPlainObject(raw)) {
    throw new Error(
      'org config "dependabot-registries": must be an object mapping registry name to its definition',
    );
  }
  if (Object.hasOwn(raw, "")) {
    throw new Error('org config "dependabot-registries": every registry name must be non-empty');
  }
  return Object.fromEntries(
    Object.entries(raw).map(([name, definition]) => [name, parseRegistry(name, definition)]),
  );
}

function parseRegistry(name: string, definition: unknown): Record<string, string | boolean> {
  const key = `dependabot-registries.${name}`;
  if (!isPlainObject(definition)) {
    throw new Error(`org config "${key}": must be an object carrying type`);
  }
  if (!Object.hasOwn(definition, "type")) {
    throw new Error(`org config "${key}": required field type is missing`);
  }
  if (dependabotRegistryEcosystems(definition.type) === undefined) {
    throw new Error(
      `org config "${key}.type": unsupported registry type ${JSON.stringify(definition.type)}`,
    );
  }
  for (const [field, value] of Object.entries(definition)) {
    if (typeof value !== "boolean" && (typeof value !== "string" || value.length === 0)) {
      throw new Error(`org config "${key}.${field}": must be a non-empty string or a boolean`);
    }
  }
  return { ...(definition as Record<string, string | boolean>) };
}

/**
 * Report every key this converger version does not understand, at the
 * top level and inside each identity object.
 *
 * This runs as its own pass before any value is validated, so an
 * unknown key is reported even when another key's malformed value then
 * fails the whole parse.
 */
function warnUnknownKeys(parsed: Record<string, unknown>, onWarning: OrgConfigWarningSink): void {
  for (const key of Object.keys(parsed)) {
    if (!(KNOWN_KEYS as readonly string[]).includes(key)) {
      onWarning(`org config: unknown key "${key}" (ignored)`);
    }
  }
  for (const [identityKey, subKeys] of Object.entries(IDENTITY_KEYS)) {
    const identity = parsed[identityKey];
    if (!isPlainObject(identity)) {
      continue;
    }
    for (const key of Object.keys(identity)) {
      if (!(subKeys as readonly string[]).includes(key)) {
        onWarning(`org config: unknown key "${identityKey}.${key}" (ignored)`);
      }
    }
  }
}

/** Validate the required App identity under `key`, absent or not. */
function parseAppIdentity(
  key: "converger-identity" | "dependabot-identity",
  raw: unknown,
): AppIdentity {
  if (!isPlainObject(raw)) {
    throw new Error(`org config "${key}": required, must be an object carrying app-name`);
  }
  const appName = raw["app-name"];
  if (typeof appName !== "string" || appName.length === 0) {
    throw new Error(`org config "${key}.app-name": required, must be a non-empty string`);
  }
  return { appName };
}

function parseIdentity(raw: unknown): PrAutomationIdentity {
  if (!isPlainObject(raw)) {
    throw new Error(
      'org config "pr-automation-identity": must be an object carrying app-name, app-client-id-secret, app-private-key-secret, and bot-slug',
    );
  }
  return {
    appName: requireIdentityString(raw, "app-name"),
    appClientIdSecret: requireIdentityString(raw, "app-client-id-secret"),
    appPrivateKeySecret: requireIdentityString(raw, "app-private-key-secret"),
    botSlug: requireIdentityString(raw, "bot-slug"),
  };
}

function requireIdentityString(raw: Record<string, unknown>, key: string): string {
  const value = raw[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(
      `org config "pr-automation-identity.${key}": required, must be a non-empty string`,
    );
  }
  // An identity value is spliced into the PR-automation templates before
  // their per-repo tokens resolve, so a `__…__` run it renders for some
  // repo would fail that repo's unresolved-token assertion at sweep time
  // rather than here.
  const witness = unresolvedTokenWitness(value);
  if (witness !== undefined) {
    const { ctx, tokens } = witness;
    throw new Error(
      `org config "pr-automation-identity.${key}": must render no ${UNRESOLVED_TOKEN_PATTERN.source} run for any org name without an underscore and any repo and branch name without such a run, resolving only ${Object.values(REPO_CONTEXT_TOKENS).join(", ")}; for org ${JSON.stringify(ctx.org)}, repo ${JSON.stringify(ctx.repo)} and branch ${JSON.stringify(ctx.defaultBranch)} it renders ${tokens.join(", ")}`,
    );
  }
  return value;
}

/** The number a cron value or short name stands for, or `NaN` when the field has no such value. */
function cronValue(text: string, { min, max, names = [] }: CronField): number {
  const named = names.indexOf(text.toLowerCase());
  if (named !== -1) {
    return min + named;
  }
  const value = /^\d+$/.test(text) ? Number(text) : NaN;
  return value >= min && value <= max ? value : NaN;
}

/**
 * Whether `item`, one member of a field's comma-separated list, is `*`, a
 * value, or an ascending range, each with an optional `/step`. A step is
 * any positive integer, even one past the field's maximum: GitHub runs a
 * workflow whose minute field steps by 60 once an hour.
 */
function isCronItem(item: string, field: CronField): boolean {
  const [, range, step] = /^([^/]+)(?:\/(\d+))?$/.exec(item) ?? [];
  if (range === undefined || (step !== undefined && Number(step) === 0)) {
    return false;
  }
  if (range === "*") {
    return true;
  }
  const [first, last = first, ...rest] = range.split("-").map((text) => cronValue(text, field));
  return rest.length === 0 && first <= last;
}

/**
 * Whether GitHub Actions accepts `entry` as a `schedule` cron. One it
 * rejects makes the whole workflow file invalid, its other triggers
 * included, so a sweeper workflow carrying one could not run to converge
 * the correction. A date that never occurs, such as February 31st, is
 * accepted, as GitHub accepts it.
 */
function isGitHubCron(entry: string): boolean {
  const fields = entry.split(" ");
  return (
    fields.length === CRON_FIELDS.length &&
    CRON_FIELDS.every((field, i) => fields[i].split(",").every((item) => isCronItem(item, field)))
  );
}

/**
 * Validate the cron list under `key`. Every schedule key parses through
 * here, so all of them accept and reject exactly the same entries.
 */
function parseSchedule(key: "auto-rebase-schedule" | "sweep-schedule", raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(
      `org config "${key}": must be a non-empty array of cron strings, got ${JSON.stringify(raw)}`,
    );
  }
  for (const entry of raw) {
    if (typeof entry !== "string" || !isGitHubCron(entry)) {
      throw new Error(
        `org config "${key}": every entry must be five cron fields GitHub Actions accepts, separated by single spaces, got ${JSON.stringify(entry)}`,
      );
    }
  }
  return [...(raw as string[])];
}

function parseVersionPin(raw: unknown): string {
  if (typeof raw !== "string" || !VERSION_PIN_PATTERN.test(raw)) {
    throw new Error(
      `org config "version-pin": must be a release tag of the form vX.Y.Z, got ${JSON.stringify(raw)}`,
    );
  }
  return raw;
}

function parsePolicy(raw: unknown): SweeperUpdatePolicy {
  if (typeof raw !== "string" || !(SWEEPER_UPDATE_POLICIES as readonly string[]).includes(raw)) {
    throw new Error(
      `org config "sweeper-update-policy": must be one of ${SWEEPER_UPDATE_POLICIES.join(", ")}, got ${JSON.stringify(raw)}`,
    );
  }
  return raw as SweeperUpdatePolicy;
}

/**
 * Parse and validate an org config file's text.
 *
 * @param text the file's contents, expected to be a JSON object.
 * @param onWarning where each unknown key's warning goes; defaults to
 *   stderr, so a caller that names no sink still cannot lose one.
 * @returns the resolved config.
 * @throws Error naming the offending key when any value fails its key's
 *   check — a wrong shape, a `dependabot-ignore` pattern repeated or
 *   found in an effective named group or an additional one, a
 *   `dependabot-cooldown-exclude` pattern repeated or one too many, a
 *   `named-dependabot-groups` or `additional-dependabot-groups` name
 *   another rendered group uses, a
 *   schedule entry GitHub Actions rejects, or a `pr-automation-identity`
 *   value that can render a `__…__` run — when `converger-identity` or
 *   `dependabot-identity` is absent, or when the text is not a JSON
 *   object.
 */
export function parseOrgConfig(
  text: string,
  onWarning: OrgConfigWarningSink = warnOnStderr,
): OrgConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(
      `org config: invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error("org config: the top level must be a JSON object");
  }

  warnUnknownKeys(parsed, onWarning);

  const namedDependabotGroups =
    "named-dependabot-groups" in parsed
      ? parseNamedGroups(parsed["named-dependabot-groups"])
      : undefined;
  const effectiveNamedGroups = namedDependabotGroups ?? DEFAULT_NAMED_DEPENDABOT_GROUPS;
  const additionalDependabotGroups =
    "additional-dependabot-groups" in parsed
      ? parseAdditionalGroups(parsed["additional-dependabot-groups"], effectiveNamedGroups)
      : undefined;
  const config: OrgConfig = {
    ...(namedDependabotGroups !== undefined ? { namedDependabotGroups } : {}),
    ...(additionalDependabotGroups !== undefined ? { additionalDependabotGroups } : {}),
    ...("dependabot-ignore" in parsed
      ? {
          dependabotIgnore: parseIgnore(
            parsed["dependabot-ignore"],
            effectiveNamedGroups,
            additionalDependabotGroups,
          ),
        }
      : {}),
    ...("dependabot-cooldown-exclude" in parsed
      ? {
          dependabotCooldownExclude: parseCooldownExclude(parsed["dependabot-cooldown-exclude"]),
        }
      : {}),
    ...("dependabot-registries" in parsed
      ? { dependabotRegistries: parseRegistries(parsed["dependabot-registries"]) }
      : {}),
    ...("pr-automation-identity" in parsed
      ? { prAutomationIdentity: parseIdentity(parsed["pr-automation-identity"]) }
      : {}),
    ...("auto-rebase-schedule" in parsed
      ? {
          autoRebaseSchedule: parseSchedule("auto-rebase-schedule", parsed["auto-rebase-schedule"]),
        }
      : {}),
    ...("sweep-schedule" in parsed
      ? { sweepSchedule: parseSchedule("sweep-schedule", parsed["sweep-schedule"]) }
      : {}),
    ...("version-pin" in parsed ? { versionPin: parseVersionPin(parsed["version-pin"]) } : {}),
    sweeperUpdatePolicy:
      "sweeper-update-policy" in parsed
        ? parsePolicy(parsed["sweeper-update-policy"])
        : DEFAULT_SWEEPER_UPDATE_POLICY,
    convergerIdentity: parseAppIdentity("converger-identity", parsed["converger-identity"]),
    dependabotIdentity: parseAppIdentity("dependabot-identity", parsed["dependabot-identity"]),
  };
  return config;
}

/**
 * Read an org config file, parse it, and hash its raw bytes into
 * {@link OrgConfig.configHash}. A missing or unreadable file is a hard
 * error, since no sweep runs without a config.
 *
 * @param path the file path `GH_REPO_CONFIG_FILE` named.
 * @param onWarning where each unknown key's warning goes; defaults to
 *   stderr, as in {@link parseOrgConfig}.
 */
export async function readOrgConfig(
  path: string,
  onWarning: OrgConfigWarningSink = warnOnStderr,
): Promise<OrgConfig> {
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (err) {
    throw new Error(
      `org config file ${path} could not be read: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return {
    ...parseOrgConfig(bytes.toString("utf8"), onWarning),
    configHash: createHash("sha256").update(bytes).digest("hex").slice(0, 8),
  };
}

/**
 * Enforce a `version-pin` against the running converger's own version.
 *
 * The pin's primary consumer is the sweeper workflow
 * (`assets/sweeper-sweep.yml`), which reads it with `jq` and downloads
 * that tarball. This check is defense-in-depth: a workflow that failed
 * to honor the pin cannot then run the wrong converger version against
 * the org's repos.
 *
 * @param pin the configured pin (`vX.Y.Z`), or `undefined` for no pin.
 * @param currentVersion the running converger's version, bare (no `v`).
 * @throws Error naming both values when they disagree.
 */
export function assertVersionPinSatisfied(pin: string | undefined, currentVersion: string): void {
  if (pin === undefined) {
    return;
  }
  const pinned = pin.slice(1);
  if (pinned !== currentVersion) {
    throw new Error(`org config "version-pin" is ${pin} but this converger is ${currentVersion}`);
  }
}

/**
 * Validate the sweeper repo the invoking workflow named in
 * `GH_REPO_CONFIG_SWEEPER_REPO`.
 *
 * The sweeper repo's identity reaches the sweep via environment rather
 * than the config file: the workflow passes its own
 * `$GITHUB_REPOSITORY`, so the converger learns which repo is the
 * sweeper without an org Actions variable (which would need a scope the
 * converger App does not hold) and the identity cannot drift.
 *
 * @param raw the env value. `undefined` or empty — the shape an unset
 *   Actions expression renders as — means no repo is the sweeper.
 * @throws Error when present but not `owner/repo`.
 */
export function parseSweeperRepo(raw: string | undefined): string | undefined {
  if (raw === undefined || raw === "") {
    return undefined;
  }
  if (!SWEEPER_REPO_PATTERN.test(raw)) {
    throw new Error(`GH_REPO_CONFIG_SWEEPER_REPO must be owner/repo, got ${JSON.stringify(raw)}`);
  }
  return raw;
}
