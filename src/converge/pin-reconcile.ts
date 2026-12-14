/**
 * Keeps the sweep from moving a `uses:` pin backwards. A repo's own
 * Dependabot moves its pins forward as releases appear, and `assets/`
 * follows later, so the payload can pin an action at an older release
 * than the repo already holds. Each desired file is reconciled against
 * the repo's copy of it on the default branch before the two are
 * compared, so such a repo is left on its newer pin.
 *
 * A pin line is `uses: <action>[/<subpath>]@<sha> # vX.Y.Z`, with a full
 * three-part version. A desired pin line takes the SHA and version comment
 * of the highest-versioned pin the existing file holds for the same action
 * and subpath, when that version is higher than the desired one and its SHA
 * is the commit the action repository's `vX.Y.Z` tag resolves to. The
 * version comment is only the repo's say-so; the tag is what ties the SHA
 * to it. Every other line, and every line of a file with no pin line, is
 * left as the payload has it.
 */

/** A pin line's parts, as {@link PIN_LINE} captures them. */
interface Pin {
  /** Everything before the action: indent, list dash, `uses:` and spacing. */
  readonly lead: string;
  /** The action repository, `<owner>/<repo>`. */
  readonly action: string;
  /** The path inside the action repository, with its leading `/`, or empty. */
  readonly subpath: string;
  readonly sha: string;
  /** The spacing and `#` between the SHA and the version. */
  readonly separator: string;
  /** The version comment's major, minor and patch, as numbers so they compare numerically. */
  readonly version: readonly [number, number, number];
  /** Whitespace after the version, a CRLF file's `\r` included. */
  readonly trailing: string;
}

/** A pin line. {@link parsePin} reads its capture groups by position. */
const PIN_LINE =
  /^(\s*(?:-\s+)?uses:\s+)([\w.-]+\/[\w.-]+)((?:\/[^\s@]+)?)@([0-9a-f]{40})(\s+#\s*)v(\d+)\.(\d+)\.(\d+)(\s*)$/;

/**
 * Resolves `tag` in the action repository `action` (`<owner>/<repo>`) to
 * the commit it names, peeling an annotated tag, or `undefined` when the
 * tag does not exist. Throws on any other failure.
 */
export type TagCommitLookup = (action: string, tag: string) => Promise<string | undefined>;

/** `line`'s parts, or `undefined` when it is not a pin line. */
function parsePin(line: string): Pin | undefined {
  const m = PIN_LINE.exec(line);
  if (!m) {
    return undefined;
  }
  return {
    lead: m[1],
    action: m[2],
    subpath: m[3],
    sha: m[4],
    separator: m[5],
    version: [Number(m[6]), Number(m[7]), Number(m[8])],
    trailing: m[9],
  };
}

/** Negative, zero or positive as `a` is older than, equal to or newer than `b`. */
function compareVersions(a: Pin["version"], b: Pin["version"]): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/** The tag `pin`'s version comment names in the action repository, `vX.Y.Z`. */
function versionTag(pin: Pin): string {
  return `v${pin.version.join(".")}`;
}

/**
 * Reconcile `desired`'s pin lines against `existing`, the repo's current
 * copy of the same file, as the module comment states.
 *
 * @throws whatever `tagCommit` throws, so a failed lookup never writes a
 *   downgrade.
 */
export async function reconcilePins(
  desired: string,
  existing: string,
  tagCommit: TagCommitLookup,
): Promise<string> {
  // The highest-versioned existing pin per action and subpath.
  const newest = new Map<string, Pin>();
  for (const line of existing.split("\n")) {
    const pin = parsePin(line);
    if (pin === undefined) {
      continue;
    }
    const key = pin.action + pin.subpath;
    const held = newest.get(key);
    if (held === undefined || compareVersions(pin.version, held.version) > 0) {
      newest.set(key, pin);
    }
  }
  if (newest.size === 0) {
    return desired;
  }

  const lines = desired.split("\n");
  for (const [i, line] of lines.entries()) {
    const pin = parsePin(line);
    const held = pin && newest.get(pin.action + pin.subpath);
    if (
      pin === undefined ||
      held === undefined ||
      compareVersions(held.version, pin.version) <= 0
    ) {
      continue;
    }
    if ((await tagCommit(held.action, versionTag(held))) === held.sha) {
      lines[i] =
        `${pin.lead}${pin.action}${pin.subpath}@${held.sha}` +
        `${pin.separator}${versionTag(held)}${pin.trailing}`;
    }
  }
  return lines.join("\n");
}
