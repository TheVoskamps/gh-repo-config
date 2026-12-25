/**
 * A managed repo's own settings file, {@link REPO_CONFIG_PATH}: optional,
 * owned by that repo, and only ever read here. The sweep renders its
 * settings into the repo's payload and `protect-main` ruleset, and stamps
 * the repo with the file's hash so that an edit makes the repo due.
 *
 * Every validation failure is a thrown `Error` naming the repo, the file
 * and, where one is at fault, the key. An unknown key fails too: a
 * misspelled setting that was ignored would leave the repo without the
 * check or exclusion it asked for, and nothing to say so.
 */
import { createHash } from "node:crypto";
import type { ContentsClient } from "../github/contents.js";

/**
 * Where a managed repo keeps its settings file, relative to the repo's root.
 * The sweep reads it on the default branch alone, so that a setting takes
 * effect only once it has landed there. Errors and the script lines a
 * setting renders name this same path, so that a maintainer who meets either
 * knows which file to change.
 */
export const REPO_CONFIG_PATH = ".github/gh-repo-config.json";

/**
 * The settings a repo's file carries. Each field is absent when its key is,
 * which leaves what the key governs at the standard payload. A present list
 * holds at least one string and no empty one.
 */
export interface RepoConfig {
  /** `codeql-paths-ignore`: patterns CodeQL leaves out beside the standard ones. */
  readonly codeqlPathsIgnore?: readonly string[];
  /**
   * `allowed-nested-pnpm-roots`: repo-relative directories whose own
   * `pnpm-workspace.yaml` may sit below another.
   */
  readonly allowedNestedPnpmRoots?: readonly string[];
  /** `dependabot-npm-directories`: the npm entry's whole `directories` list. */
  readonly dependabotNpmDirectories?: readonly string[];
  /** `required-checks`: check names `protect-main` requires beside the standard ones. */
  readonly requiredChecks?: readonly string[];
}

/**
 * One read of a repo's settings file. The settings and the hash travel
 * together because the hash is stamped on the repo as the content it was
 * converged to: a hash from a second read could name an edit that was never
 * rendered, and the repo would then not come due for it.
 */
export interface RepoConfigRead {
  /** The parsed settings, empty when the repo has no file. */
  readonly config: RepoConfig;
  /**
   * The first 8 lowercase hex digits of the SHA-256 of the bytes `config`
   * was parsed from, or `undefined` when the repo has no file.
   */
  readonly hash?: string;
}

/** Each key the file may carry, with the {@link RepoConfig} field it sets. */
const KEYS: Readonly<Record<string, keyof RepoConfig>> = {
  "codeql-paths-ignore": "codeqlPathsIgnore",
  "allowed-nested-pnpm-roots": "allowedNestedPnpmRoots",
  "dependabot-npm-directories": "dependabotNpmDirectories",
  "required-checks": "requiredChecks",
};

/** An unpaired surrogate, which no UTF-8 file can hold. */
const LONE_SURROGATE = /\p{Surrogate}/u;

/**
 * Parse a settings file's bytes.
 *
 * @param repo the repo as `owner/repo`, to name in an error.
 * @throws when the bytes are not UTF-8 JSON, the top level is not an
 *   object, a key is unknown, or a value is not a non-empty array of
 *   non-empty strings. A string holding an unpaired surrogate is refused
 *   too, since no rendered file could hold it as written.
 */
export function parseRepoConfig(bytes: Uint8Array, repo: string): RepoConfig {
  const where = `${repo}: ${REPO_CONFIG_PATH}`;
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (err) {
    throw new Error(`${where} is not valid JSON: ${err instanceof Error ? err.message : err}`);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`${where}: the top level must be an object`);
  }
  const config: { -readonly [K in keyof RepoConfig]: RepoConfig[K] } = {};
  for (const [key, value] of Object.entries(raw)) {
    const at = `${where} ${JSON.stringify(key)}`;
    if (!Object.hasOwn(KEYS, key)) {
      throw new Error(`${at}: unknown key; the known keys are ${Object.keys(KEYS).join(", ")}`);
    }
    if (
      !Array.isArray(value) ||
      value.length === 0 ||
      !value.every((item): item is string => typeof item === "string" && item !== "")
    ) {
      throw new Error(`${at}: must be a non-empty array of non-empty strings`);
    }
    if (value.some((item) => LONE_SURROGATE.test(item))) {
      throw new Error(`${at}: a string holds an unpaired surrogate`);
    }
    config[KEYS[key]] = value;
  }
  return config;
}

/**
 * Read and parse `owner/repo`'s settings file from its default branch. The
 * hash and the settings come from one read, so a repo stamped with the hash
 * was converged to exactly the content it names.
 *
 * @throws when {@link parseRepoConfig} does, or when the read fails for any
 *   reason but the file's absence.
 */
export async function readRepoConfig(
  client: ContentsClient,
  owner: string,
  repo: string,
): Promise<RepoConfigRead> {
  const bytes = await client.readFileBytes(owner, repo, REPO_CONFIG_PATH);
  if (bytes === undefined) {
    return { config: {} };
  }
  return {
    config: parseRepoConfig(bytes, `${owner}/${repo}`),
    hash: createHash("sha256").update(bytes).digest("hex").slice(0, 8),
  };
}
