/**
 * Keep a target repo's newer action pins when the converger writes a file
 * over its copy.
 *
 * A repo's own Dependabot moves its `uses:` pins forward as releases
 * appear, and the payload under `assets/` follows later, so the payload can
 * pin an action at an older release than the repo already runs. Writing the
 * payload's pin would move the repo backwards, and the merge pass would
 * merge that unreviewed. {@link reconcilePins} keeps the repo's newer pin
 * instead, but only when its SHA is that release's own commit: the version
 * comment is the repo's say-so, and nothing else ties the SHA to it.
 */
import { isBehind } from "../version-compare.js";

/**
 * A pin line: `uses: <action>[/<subpath>]@<sha> # vX.Y.Z`, the version a
 * full three-part one. The groups are the text before the action, the
 * action with its subpath, the SHA, the text between the SHA and the
 * version, the version, and the trailing whitespace.
 */
const PIN_LINE = /^(\s*(?:-\s+)?uses:\s+)([^\s@]+)@([0-9a-f]{40})(\s+#\s+)(v\d+\.\d+\.\d+)(\s*)$/;

/** A pin line's action, with its subpath, and the pin it names. */
interface Pin {
  readonly action: string;
  readonly sha: string;
  /** The version comment's version, `vX.Y.Z`. */
  readonly version: string;
}

/** The pin `line` names, or `undefined` when it is no pin line. */
function parsePin(line: string): Pin | undefined {
  const match = PIN_LINE.exec(line);
  return match ? { action: match[2], sha: match[3], version: match[5] } : undefined;
}

/**
 * Reads the commit SHA a release tag of an action's repository names, or
 * `undefined` when there is no such tag to read.
 *
 * @param repository the action's `<owner>/<repo>`, without its subpath.
 * @param tag the release tag, `vX.Y.Z`.
 */
export type TagCommitReader = (repository: string, tag: string) => Promise<string | undefined>;

/**
 * Reconcile the pin lines of a desired file against the target repo's
 * existing copy of it.
 *
 * For each pin line in `desired`, the existing file's pin lines for the
 * same action and subpath are collected, and the highest version among them
 * is the comparison point; `github/codeql-action/init` and
 * `github/codeql-action/analyze` are separate keys. When that version is
 * newer than the desired line's, and its SHA is the commit the action's tag
 * for that version names, the line takes the comparison point's SHA and
 * version comment. Every other line, and every line of a file with no
 * existing copy, is returned as `desired` has it, byte for byte.
 *
 * @param desired the payload's rendered content.
 * @param existing the target repo's content at the same path, or
 *   `undefined` when it has none.
 * @param tagCommit reads a release tag's commit. Called only for a
 *   comparison point newer than a desired line, and once per action
 *   repository and version.
 * @returns the content to compare against `existing` and to write.
 */
export async function reconcilePins(
  desired: string,
  existing: string | undefined,
  tagCommit: TagCommitReader,
): Promise<string> {
  if (existing === undefined) {
    return desired;
  }
  const newest = new Map<string, Pin>();
  for (const line of existing.split("\n")) {
    const pin = parsePin(line);
    const held = pin && newest.get(pin.action);
    if (pin && (held === undefined || isBehind(held.version, pin.version))) {
      newest.set(pin.action, pin);
    }
  }
  if (newest.size === 0) {
    return desired;
  }
  const tagCommits = new Map<string, Promise<string | undefined>>();
  // Whether `pin`'s SHA is the commit its action's tag for its version names.
  const isReleaseCommit = async (pin: Pin): Promise<boolean> => {
    const repository = pin.action.split("/").slice(0, 2).join("/");
    const key = `${repository}@${pin.version}`;
    let read = tagCommits.get(key);
    if (read === undefined) {
      read = tagCommit(repository, pin.version);
      tagCommits.set(key, read);
    }
    return (await read) === pin.sha;
  };
  const lines: string[] = [];
  for (const line of desired.split("\n")) {
    const match = PIN_LINE.exec(line);
    const held = match ? newest.get(match[2]) : undefined;
    if (
      !match ||
      held === undefined ||
      !isBehind(match[5], held.version) ||
      !(await isReleaseCommit(held))
    ) {
      lines.push(line);
      continue;
    }
    lines.push(`${match[1]}${match[2]}@${held.sha}${match[4]}${held.version}${match[6]}`);
  }
  return lines.join("\n");
}
