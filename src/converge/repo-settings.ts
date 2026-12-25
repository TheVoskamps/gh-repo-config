/**
 * Renders a repo's own settings ({@link RepoConfig}) into the payload
 * assets that carry a slot for them: a whole-line comment opening
 * `# <key> renders here`, whose exact text {@link SLOTS} holds. The assets
 * stay runnable as they are, and with no setting for a slot its asset ships
 * byte-for-byte.
 *
 * A slot is replaced by lines that each hold their values as quoted
 * literals and never span two lines, so a value can end neither the line
 * nor the heredoc its line sits in. A script's line also ends in
 * {@link settingTag}, which is how a self-test finds the lines to leave out
 * of the copy it tests.
 */
import { posix } from "node:path";
import { REPO_CONFIG_PATH, type RepoConfig } from "../config/repo-config.js";

/** The comment that ends every script line a setting renders. */
function settingTag(key: string): string {
  return `# ${key} in ${REPO_CONFIG_PATH}`;
}

/**
 * `value` as a double-quoted scalar YAML and Python read alike. Everything
 * outside printable ASCII is escaped, since YAML refuses some of it
 * unescaped and reads some as a line break.
 */
export function quoteScalar(value: string): string {
  return JSON.stringify(value).replace(/[^ -~]/gu, (char) => {
    const code = char.codePointAt(0)!.toString(16);
    return code.length > 4 ? `\\U${code.padStart(8, "0")}` : `\\u${code.padStart(4, "0")}`;
  });
}

/** `value` as one shell word on one line. It must hold no NUL, which no shell word can. */
function quoteShell(value: string): string {
  if (!/\p{Cc}/u.test(value)) {
    return `'${value.replaceAll("'", "'\\''")}'`;
  }
  // `$'…'` reads an octal escape as one byte, so each control character is
  // written as the bytes of its UTF-8 form.
  const escaped = value
    .replace(/[\\']/g, "\\$&")
    .replace(/\p{Cc}/gu, (char) =>
      [...Buffer.from(char)].map((byte) => `\\${byte.toString(8).padStart(3, "0")}`).join(""),
    );
  return `$'${escaped}'`;
}

/**
 * The git pathspecs that exclude the files CodeQL leaves out for one
 * `paths-ignore` pattern. In CodeQL `*` stops at a `/`, a `**` segment spans
 * any number of directories, and every other character is literal. The
 * whitespace around a pattern, one leading and one trailing `/`, and any
 * trailing `**` are dropped. Whatever the rest matches is left out with
 * everything below it, and a pattern with nothing left leaves out every file.
 *
 * None for a pattern that matches no tracked path. Git would resolve a `.`
 * or `..` segment rather than match it, and refuses one that leaves the
 * repo, which fails the whole listing.
 */
function codeqlPathspecs(pattern: string): string[] {
  const segments = pattern.trim().replace(/^\//, "").replace(/\/$/, "").split("/");
  while (segments.at(-1) === "**") {
    segments.pop();
  }
  const path = segments.join("/");
  if (path === "") {
    return [":(top,exclude,glob)**"];
  }
  if (path.includes("\0") || segments.some((s) => s === "" || s === "." || s === "..")) {
    return [];
  }
  const glob = path.replace(/[\\?[\]]/g, "\\$&");
  return [`:(top,exclude,glob)${glob}`, `:(top,exclude,glob)${glob}/**`];
}

/**
 * The listed roots as `os.path.relpath` prints a directory, each once. A root
 * that lies outside the repo or holds a NUL is dropped, since it names no
 * tracked directory. {@link quoteShell} relies on the NUL being gone.
 */
function normalizedRoots(roots: readonly string[]): string[] {
  return [
    ...new Set(
      roots
        .filter((root) => !root.includes("\0"))
        .map((root) => posix.normalize(root).replace(/(?<=.)\/$/s, ""))
        .filter((root) => !/^(\/|\.\.(\/|$))/.test(root)),
    ),
  ];
}

/** One place in an asset a setting renders into. */
interface Slot {
  /** The setting's key in the settings file. */
  readonly key: string;
  readonly field: keyof RepoConfig;
  /** The slot's whole line, without its indent. */
  readonly comment: string;
  /** How many times the asset carries the slot. */
  readonly count: number;
  /** The lines that replace the slot, without its indent. None keeps the slot. */
  readonly render: (values: readonly string[]) => readonly string[];
}

const CODEQL_KEY = "codeql-paths-ignore";
const PNPM_KEY = "allowed-nested-pnpm-roots";

/**
 * The slot a script's self-test carries. Its line points `variable`, which
 * holds the path of the script under test, at a copy without the lines the
 * setting rendered, so the fixtures meet the standard script whatever paths
 * the repo lists.
 */
function selfTestSlot(key: string, field: keyof RepoConfig, variable: string): Slot {
  const tag = settingTag(key);
  return {
    key,
    field,
    comment: `# ${key} renders here: test a copy of the script without it.`,
    count: 1,
    render: () => [
      `grep -vF '${tag}' "$${variable}" > "$TMP/script.sh"; ${variable}="$TMP/script.sh" ${tag}`,
    ],
  };
}

/** Every slot, by the asset that carries it. */
const SLOTS: Readonly<Record<string, readonly Slot[]>> = {
  "codeql-config.yml": [
    {
      key: CODEQL_KEY,
      field: "codeqlPathsIgnore",
      comment: `# ${CODEQL_KEY} renders here.`,
      count: 1,
      render: (patterns) => patterns.map((pattern) => `- ${quoteScalar(pattern)}`),
    },
  ],
  "codeql-language-present.sh": [
    {
      key: CODEQL_KEY,
      field: "codeqlPathsIgnore",
      comment: `# ${CODEQL_KEY} renders here: leave out the files it matches.`,
      count: 1,
      render: (patterns) => {
        const specs = [...new Set(patterns.flatMap(codeqlPathspecs))];
        return specs.length === 0
          ? []
          : [`set -- "$@" ${specs.map(quoteShell).join(" ")} ${settingTag(CODEQL_KEY)}`];
      },
    },
  ],
  "test-codeql-language-present.sh": [selfTestSlot(CODEQL_KEY, "codeqlPathsIgnore", "DETECT")],
  "dependency-pinned-gate.sh": [
    {
      // `git ls-files` C-quotes a path holding a non-ASCII character, a
      // double quote or a backslash, and `core.quotePath` changes which. Only
      // `-z` prints every path as it is, so `paths` holds that form, to
      // compare. `roots` keeps the quoted form, which is one line whatever the
      // path holds, to print.
      //
      // A path is bytes in no particular encoding, and bash reads and matches
      // by the locale's characters. `LC_ALL=C` makes every later line of the
      // function, the other slot's included, compare byte by byte.
      key: PNPM_KEY,
      field: "allowedNestedPnpmRoots",
      comment: `# ${PNPM_KEY} renders here: read each path unquoted too.`,
      count: 1,
      render: () =>
        [
          `local LC_ALL=C paths=() path allowed; roots=()`,
          `while IFS= read -r -d '' path <&3 && IFS= read -r line; do`,
          `  [[ "$path" =~ $EXCLUDE_RE ]] || { paths+=("$path"); roots+=("$line"); }`,
          `done 3< <(git ls-files -z '*pnpm-workspace.yaml') < <(git ls-files '*pnpm-workspace.yaml')`,
        ].map((line) => `${line} ${settingTag(PNPM_KEY)}`),
    },
    {
      // `dirname` in a command substitution loses a directory's trailing
      // newlines and reads a leading `-` as an option, so the two directories
      // are taken from `paths` again. As from `dirname`, the repo root is `.`.
      key: PNPM_KEY,
      field: "allowedNestedPnpmRoots",
      comment: `# ${PNPM_KEY} renders here: accept a listed root.`,
      count: 1,
      render: (values) => {
        const allowed = normalizedRoots(values).map((root) =>
          quoteShell(posix.join(root, "pnpm-workspace.yaml")),
        );
        return [
          `a="./\${paths[$i]}"; a="\${a%/*}"; a="\${a#./}"`,
          `b="./\${paths[$j]}"; b="\${b%/*}"; b="\${b#./}"`,
          `for allowed in ${allowed.join(" ")}; do [ "\${paths[$i]}" = "$allowed" ] && continue 2; done`,
        ].map((line) => `${line} ${settingTag(PNPM_KEY)}`);
      },
    },
    {
      // The manifest arrives as `git ls-files` prints it, C-quoted where its
      // path needs it, and its directory as `dirname` in a command
      // substitution gives it, wrong for a leading `-` or a trailing newline.
      // Both are taken from the path itself instead, so that the walks start
      // in the manifest's own directory and meet the listed root above it.
      //
      // Only a quoted path starts with `"`. Read one character per byte, it is
      // a Python string literal, whose escapes include every one git writes.
      //
      // `os.fsdecode` gives a listed root the form Python gives an argument's
      // bytes in any locale, so the two compare equal.
      key: PNPM_KEY,
      field: "allowedNestedPnpmRoots",
      comment: `# ${PNPM_KEY} renders here: list the roots, and read the manifest's path unquoted.`,
      count: 1,
      render: (values) => {
        const roots = normalizedRoots(values).map((root) => `${quoteScalar(root)},`);
        return [
          `allowed_roots = [os.fsdecode(r.encode()) for r in (${roots.join(" ")})]`,
          `if manifest.startswith('"'): import ast; manifest = os.fsdecode(` +
            `ast.literal_eval(os.fsencode(manifest).decode("latin-1")).encode("latin-1"))`,
          `dirpath = os.path.dirname(manifest) or "."`,
        ].map((line) => `${line}  ${settingTag(PNPM_KEY)}`);
      },
    },
    {
      key: PNPM_KEY,
      field: "allowedNestedPnpmRoots",
      comment: `# ${PNPM_KEY} renders here: walk no higher than a listed root.`,
      count: 2,
      render: () => [
        `if os.path.relpath(cur, abs_root) in allowed_roots ` +
          `and os.path.isfile(os.path.join(cur, "pnpm-workspace.yaml")): break  ${settingTag(PNPM_KEY)}`,
      ],
    },
    {
      // Sits between two string literals, so its line adds an expression to
      // them: empty unless the walk above ended at a listed root, which is
      // the nearest one at or above the manifest.
      key: PNPM_KEY,
      field: "allowedNestedPnpmRoots",
      comment: `# ${PNPM_KEY} renders here: name the listed root the walk ended at.`,
      count: 1,
      render: () => [
        `+ "".join(f"the allowed nested root {r}, short of " for r in sorted((r for r in ` +
          `allowed_roots if f"{dirpath}/".startswith(f"{r}/") ` +
          `and os.path.isfile(os.path.join(r, "pnpm-workspace.yaml"))), key=len)[-1:]) +  ${settingTag(PNPM_KEY)}`,
      ],
    },
  ],
  "test-dependency-pinned-gate.sh": [selfTestSlot(PNPM_KEY, "allowedNestedPnpmRoots", "GATE")],
};

/**
 * Render `config` into the slots of the asset named `asset`. `text` is that
 * asset with its placeholder tokens already resolved and checked, so that a
 * value holding a `__…__` run is never taken for one.
 *
 * @throws when a setting is present and the asset does not carry its slot
 *   as many times as {@link SLOTS} says: the setting would otherwise be
 *   dropped in silence.
 */
export function renderRepoSettings(asset: string, text: string, config: RepoConfig): string {
  let lines = text.split("\n");
  for (const { key, field, comment, count, render } of SLOTS[asset] ?? []) {
    const values = config[field];
    if (values === undefined) {
      continue;
    }
    const found = lines.filter((line) => line.trim() === comment).length;
    if (found !== count) {
      throw new Error(`${asset}: expected ${count} "${key}" slot(s) "${comment}", found ${found}`);
    }
    const rendered = render(values);
    if (rendered.length === 0) {
      continue;
    }
    lines = lines.flatMap((line) =>
      line.trim() === comment
        ? rendered.map((r) => line.slice(0, line.length - line.trimStart().length) + r)
        : [line],
    );
  }
  return lines.join("\n");
}
