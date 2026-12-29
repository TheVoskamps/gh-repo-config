import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  buildDesiredFiles,
  ContentsClient,
  parseRepoConfig,
  readAssetText,
  readRepoConfig,
  REPO_CONFIG_PATH,
  runSweep,
} from "../dist/index.js";

const CTX = { org: "Org", repo: "example", defaultBranch: "main" };
const V = "9.9.9"; // never the real CURRENT_VERSION

const parse = (value) => parseRepoConfig(Buffer.from(JSON.stringify(value)), "Org/r");
const hashOf = (text) => createHash("sha256").update(text).digest("hex").slice(0, 8);

// ---------------------------------------------------------------------
// Parse and read
// ---------------------------------------------------------------------

const KEYS = {
  "codeql-paths-ignore": "codeqlPathsIgnore",
  "allowed-nested-pnpm-roots": "allowedNestedPnpmRoots",
  "dependabot-npm-directories": "dependabotNpmDirectories",
  "required-checks": "requiredChecks",
};

test("each key parses on its own, and any subset together", () => {
  assert.deepEqual(parse({}), {});
  for (const [key, field] of Object.entries(KEYS)) {
    assert.deepEqual(parse({ [key]: ["a", "b"] }), { [field]: ["a", "b"] });
  }
  assert.deepEqual(
    parse(Object.fromEntries(Object.keys(KEYS).map((key) => [key, [key]]))),
    Object.fromEntries(Object.entries(KEYS).map(([key, field]) => [field, [key]])),
  );
});

test("an invalid file is an error naming the repo, the file and any key", () => {
  const raw = (bytes) => () => parseRepoConfig(Buffer.from(bytes), "Org/r");
  const at = "^Error: Org/r: \\.github/gh-repo-config\\.json";
  assert.throws(raw("{"), new RegExp(`${at} is not valid JSON`));
  assert.throws(raw(""), new RegExp(`${at} is not valid JSON`));
  assert.throws(raw([0x22, 0xff, 0x22]), new RegExp(`${at} is not valid JSON`));
  for (const top of ["[]", "null", '"x"', "1"]) {
    assert.throws(raw(top), new RegExp(`${at}: the top level must be an object`), top);
  }
  for (const key of ["require-checks", "__proto__", "toString"]) {
    assert.throws(raw(`{"${key}": ["ci"]}`), new RegExp(`${at} "${key}": unknown key`), key);
  }
  for (const key of Object.keys(KEYS)) {
    for (const value of [null, "ci", {}, [], [""], ["ci", 1], [["ci"]], true]) {
      assert.throws(
        () => parse({ [key]: value }),
        new RegExp(`${at} "${key}": must be a non-empty array of non-empty strings`),
        `${key}: ${JSON.stringify(value)}`,
      );
    }
  }
  assert.throws(
    raw('{"required-checks": ["\\ud800"]}'),
    new RegExp(`${at} "required-checks": a string holds an unpaired surrogate`),
  );
});

test("this repo's own settings file is valid", () => {
  const bytes = readFileSync(new URL(`../${REPO_CONFIG_PATH}`, import.meta.url));
  assert.deepEqual(parseRepoConfig(bytes, "TheVoskamps/gh-repo-config"), {
    requiredChecks: ["ci-required", "pin-shape-required"],
  });
});

/** A client whose one read answers `status` with `body`, recording its URLs. */
function contentsClient(status, body) {
  const urls = [];
  const fetch = async (url) => {
    urls.push(url);
    return { ok: status < 400, status, statusText: "Status", json: async () => body };
  };
  return { urls, client: new ContentsClient({ token: "t", fetch }) };
}

test("the file is read from the default branch, and hashed over its bytes", async () => {
  const text = '{ "required-checks": ["é"] }\n';
  const content = Buffer.from(text).toString("base64");
  const { client, urls } = contentsClient(200, { type: "file", encoding: "base64", content });
  assert.deepEqual(await readRepoConfig(client, "Org", "r"), {
    config: { requiredChecks: ["é"] },
    hash: hashOf(text),
  });
  // No `ref` parameter, which is how the contents API reads the default branch.
  assert.deepEqual(urls, [
    "https://api.github.com/repos/Org/r/contents/.github/gh-repo-config.json",
  ]);
});

test("a 404 reads as no file and no hash; every other failed read throws", async () => {
  const read = (status, body) => readRepoConfig(contentsClient(status, body).client, "Org", "r");
  assert.deepEqual(await read(404, {}), { config: {} });
  for (const status of [401, 403, 500]) {
    await assert.rejects(
      () => read(status, {}),
      new RegExp(`Failed to read \\.github/gh-repo-config\\.json from Org/r: ${status}`),
    );
  }
  await assert.rejects(() => read(200, []), /from Org\/r: not a file/);
  await assert.rejects(() => read(200, { type: "submodule" }), /from Org\/r: not a file/);
  // What the API returns for a file above 1 MB.
  await assert.rejects(
    () => read(200, { type: "file", encoding: "none", content: "" }),
    /from Org\/r: no inline content/,
  );
});

// ---------------------------------------------------------------------
// The rendered files
// ---------------------------------------------------------------------

/** The rendered content at `path` for a repo with `repoConfig`. */
function rendered(path, repoConfig) {
  return buildDesiredFiles(CTX, { repoConfig }).find((f) => f.path === path).content;
}

const CODEQL_CONFIG = ".github/codeql/codeql-config.yml";
const DETECT = ".github/scripts/codeql-language-present.sh";
const GATE = ".github/scripts/dependency-pinned-gate.sh";

/** Every settings string that could break out of a rendered literal. */
const HOSTILE = [
  `it's "quoted" \\ $(touch pwned) \`touch pwned\` $HOME ; exit 9 #`,
  "__GH_REPO__ __UNRESOLVED__",
  "line\nPY\nEOF\ttab\u007f\u0085\u2028\u0000end",
  `'"'"'; exit 9; '`,
  "é 😀",
];

/** The string a rendered double-quoted scalar holds, `\U` escapes included. */
const decodeScalar = (scalar) =>
  JSON.parse(
    scalar.replace(/\\(?:U([0-9a-f]{8})|.)/g, (all, code) =>
      code === undefined ? all : String.fromCodePoint(parseInt(code, 16)),
    ),
  );

/** Run `body` with a throwaway directory, removed afterwards. */
function withTempDir(body) {
  const dir = mkdtempSync(join(tmpdir(), "gh-repo-config-settings-"));
  try {
    return body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Write `files` (path to content) under `dir` and track them in a git repo there. */
function gitRepo(dir, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  execFileSync("git", ["init", "-q", dir]);
  execFileSync("git", ["-C", dir, "add", "-A"]);
}

/** Run `script` as a file with bash in `cwd`: its exit status and output. */
function runScript(script, cwd, arg, env = process.env) {
  return withTempDir((dir) => {
    const path = join(dir, "script.sh");
    writeFileSync(path, script);
    const { status, stdout, stderr } = spawnSync("bash", [path, arg], {
      cwd,
      env,
      encoding: "utf8",
    });
    return { status, stdout, stderr };
  });
}

test("a setting changes only the files its key governs, and an absent key none", () => {
  const changed = (repoConfig) => {
    const repoPaths = ["package.json"];
    const standard = buildDesiredFiles(CTX, { repoPaths });
    return buildDesiredFiles(CTX, { repoPaths, repoConfig })
      .filter((f, i) => {
        assert.equal(f.path, standard[i].path);
        return f.content !== standard[i].content;
      })
      .map((f) => f.path);
  };
  assert.deepEqual(changed({}), []);
  assert.deepEqual(changed({ requiredChecks: ["ci"] }), []);
  assert.deepEqual(changed({ codeqlPathsIgnore: ["ios/**"] }), [
    CODEQL_CONFIG,
    DETECT,
    ".github/scripts/test-codeql-language-present.sh",
  ]);
  assert.deepEqual(changed({ allowedNestedPnpmRoots: ["tools/deploy"] }), [
    GATE,
    ".github/scripts/test-dependency-pinned-gate.sh",
  ]);
  assert.deepEqual(changed({ dependabotNpmDirectories: ["/"] }), [".github/dependabot.yml"]);
});

test("codeql-paths-ignore entries follow every standard paths-ignore entry, as literal scalars", () => {
  const items = (text) =>
    text
      .slice(text.indexOf("\npaths-ignore:"))
      .split("\n")
      .filter((l) => l.startsWith("  - "))
      .map((l) => decodeScalar(l.slice("  - ".length)));
  const patterns = ["ios/**", ...HOSTILE];
  const standard = items(readAssetText("codeql-config.yml"));
  assert.ok(standard.length > 0);
  const text = rendered(CODEQL_CONFIG, { codeqlPathsIgnore: patterns });
  assert.deepEqual(items(text), [...standard, ...patterns]);
  assert.match(text, /^[ -~\n—]*$/, "no character YAML refuses or reads as a line break");
});

// One file per language, so the languages listed say which files counted.
const LANGUAGE_FILES = {
  swift: "ios/App/Main.swift",
  ruby: "packages/plugin/ios/tool.rb",
  go: "iosx/main.go",
  python: "odd[1]?/s p.py",
  rust: "lib.rs",
  csharp: "a/b/c/d.cs",
};

// Each pattern, and the languages CodeQL's paths-ignore leaves nothing of.
const CODEQL_PATTERNS = [
  ["ios", ["swift"]],
  ["/ios/", ["swift"]],
  ["ios/**", ["swift"]],
  ["ios/*", ["swift"]],
  ["ios/*.swift", []],
  ["**/ios", ["swift", "ruby"]],
  ["**/ios/**", ["swift", "ruby"]],
  ["packages/**/ios", ["ruby"]],
  ["packages/plugin/**/ios", ["ruby"]],
  ["*/ios", []],
  ["ios*", ["swift", "go"]],
  ["**/*.rs", ["rust"]],
  ["a/*/d.cs", []],
  ["a/**/d.cs", ["csharp"]],
  ["odd[1]?", ["python"]],
  ["odd[1]?/s p.py", ["python"]],
  ["odd1x", []],
  ["io?", []],
  ["!ios", []],
  ["IOS", []],
  // Git would resolve these to paths CodeQL's literal match never meets.
  ["./ios", []],
  ["../ios", []],
  ["../../outside/**", []],
  ["a/../ios", []],
  ["**", Object.keys(LANGUAGE_FILES)],
  ["/", Object.keys(LANGUAGE_FILES)],
];

test("codeql-language-present.sh leaves out exactly the files a paths-ignore pattern does", () => {
  withTempDir((dir) => {
    gitRepo(dir, Object.fromEntries(Object.values(LANGUAGE_FILES).map((path) => [path, "x\n"])));
    const present = (patterns) => {
      const run = runScript(rendered(DETECT, { codeqlPathsIgnore: patterns }), dir, "--list");
      assert.equal(run.status, 0, run.stderr);
      return run.stdout.trim().split("\n").sort();
    };
    const expected = (ignored) =>
      [...Object.keys(LANGUAGE_FILES).filter((l) => !ignored.includes(l)), "actions"].sort();
    for (const [pattern, ignored] of CODEQL_PATTERNS) {
      assert.deepEqual(present([pattern]), expected(ignored), pattern);
    }
    assert.deepEqual(present(["ios", "../ios", "lib.rs"]), expected(["swift", "rust"]));
    assert.deepEqual(present(HOSTILE), expected([]));
  });
});

test("a language stays present while one of its files is outside the ignored paths", () => {
  withTempDir((dir) => {
    const script = rendered(DETECT, { codeqlPathsIgnore: ["ios/**"] });
    gitRepo(dir, { "ios/a.swift": "x\n", "mac/b.swift": "x\n" });
    assert.equal(runScript(script, dir, "swift").stdout, "present\n");
    execFileSync("git", ["-C", dir, "rm", "-q", "-f", "mac/b.swift"]);
    assert.equal(runScript(script, dir, "swift").stdout, "absent\n");
  });
});

test("a hostile codeql-paths-ignore string still leaves out the file it names", () => {
  withTempDir((dir) => {
    const names = HOSTILE.map((s) => s.replaceAll("\0", "").trim());
    gitRepo(dir, Object.fromEntries(names.map((name) => [`${name}/x.py`, "x\n"])));
    const detect = (patterns) =>
      runScript(rendered(DETECT, { codeqlPathsIgnore: patterns }), dir, "python").stdout;
    assert.equal(detect(names), "absent\n");
    for (const name of names) {
      const rest = names.filter((other) => other !== name);
      assert.equal(detect(rest), "present\n", name);
    }
  });
});

const EXACT = JSON.stringify({ name: "x", dependencies: { "left-pad": "1.3.0" } });
const FLOATING = JSON.stringify({ name: "x", dependencies: { "left-pad": "^1.3.0" } });
const CATALOG = JSON.stringify({ name: "x", dependencies: { "left-pad": "catalog:" } });
const ROOT_WORKSPACE = "packages:\n  - '**'\ncatalog:\n  left-pad: 1.3.0\n";

/** The gate's npm verdict on `files`, with `roots` allowed and `core.quotePath` as given. */
function npmGate(files, roots, quotePath = true) {
  return withTempDir((dir) => {
    gitRepo(dir, files);
    execFileSync("git", ["-C", dir, "config", "core.quotePath", String(quotePath)]);
    const config = roots === undefined ? {} : { allowedNestedPnpmRoots: roots };
    const { status, stdout, stderr } = runScript(rendered(GATE, config), dir, "npm");
    assert.equal(stderr, "");
    return { status, stdout };
  });
}

test("the pinned gate accepts a nested pnpm root the repo lists and no other", () => {
  const files = {
    "pnpm-workspace.yaml": ROOT_WORKSPACE,
    "tools/deploy/pnpm-workspace.yaml": "packages: ['a']\n",
  };
  for (const roots of [["tools/deploy"], ["./tools//deploy/"], [...HOSTILE, "tools/deploy"]]) {
    assert.equal(npmGate(files, roots).status, 0, JSON.stringify(roots));
  }
  for (const roots of [undefined, ["tools"], ["tools/*"], ["tools/deploy/a"], HOSTILE]) {
    const { status, stdout } = npmGate(files, roots);
    assert.equal(status, 1, JSON.stringify(roots));
    assert.match(stdout, /pnpm-workspace\.yaml is an ancestor of tools\/deploy\/pnpm-workspace/);
  }
  // A further root below an allowed one is still nested.
  const deeper = { ...files, "tools/deploy/a/pnpm-workspace.yaml": "packages: ['b']\n" };
  const { status, stdout } = npmGate(deeper, ["tools/deploy"]);
  assert.equal(status, 1);
  assert.doesNotMatch(stdout, /is an ancestor of tools\/deploy\/pnpm-workspace/);
  assert.match(stdout, /is an ancestor of tools\/deploy\/a\/pnpm-workspace/);
});

test("the pinned gate accepts a listed root whose name git quotes", () => {
  const names = [
    "tools/déploy",
    'tools/"deploy"',
    "tools/back\\slash",
    "tools/a b",
    "tools/[ab]*?",
    "tools/line\n",
    " tools/deploy",
  ];
  const root = { "pnpm-workspace.yaml": ROOT_WORKSPACE };
  const nest = (dirs) =>
    Object.fromEntries(dirs.map((dir) => [`${dir}/pnpm-workspace.yaml`, "packages: ['a']\n"]));
  for (const name of [...names, ...HOSTILE.map((s) => s.replaceAll("\0", ""))]) {
    const files = { ...root, ...nest([name]) };
    assert.equal(npmGate(files, [name]).status, 0, name);
    assert.equal(npmGate(files, [name], false).status, 0, name);
    assert.equal(npmGate(files, ["tools/other"], false).status, 1, name);
    // A listed path outside the repo takes nothing from the others.
    assert.equal(npmGate(files, ["../out", "..", "/abs", name]).status, 0, name);
    assert.equal(npmGate(files, ["tools/other"]).status, 1, name);
  }
  const all = { ...root, ...nest(names) };
  assert.equal(npmGate(all, names).status, 0);
  for (const name of names) {
    const rest = names.filter((other) => other !== name);
    assert.equal(npmGate(all, rest).status, 1, name);
  }
});

test("the pinned gate accepts no path but a listed root's own pnpm-workspace.yaml", () => {
  const nested = "packages: ['a']\n";
  const root = { "pnpm-workspace.yaml": ROOT_WORKSPACE };
  // Each repo's files and the roots it lists. The gate refuses exactly one
  // nested path in each.
  const cases = [
    // A listed root may hold a directory of the workspace file's name.
    [{ ...root, "tools/deploy/pnpm-workspace.yaml/pnpm-workspace.yaml": nested }, ["tools/deploy"]],
    [
      { ...root, "tools/deploy/pnpm-workspace.yaml/x/pnpm-workspace.yaml": nested },
      ["tools/deploy"],
    ],
    // The gate lists every path that ends in the workspace file's name.
    [{ ...root, "tools/deploy/xpnpm-workspace.yaml": nested }, ["tools/deploy"]],
    // A listed name is no pattern.
    [{ ...root, "tools/deploy/pnpm-workspace.yaml": nested }, ["tools/*", "tools/deplo?"]],
    // The outer root is listed, and the one below it is not.
    ...["tools/déploy", "tools/line\n"].map((name) => [
      { [`tools/pnpm-workspace.yaml`]: nested, [`${name}/pnpm-workspace.yaml`]: nested },
      ["tools"],
    ]),
    ...["tools/déploy", "tools/line\n"].map((name) => [
      { [`${name}/pnpm-workspace.yaml`]: nested, [`${name}/a/pnpm-workspace.yaml`]: nested },
      [name],
    ]),
  ];
  for (const [files, roots] of cases) {
    for (const quotePath of [true, false]) {
      const { status, stdout } = npmGate(files, roots, quotePath);
      const label = `${JSON.stringify([Object.keys(files), roots])} ${quotePath}\n${stdout}`;
      assert.equal(status, 1, label);
      assert.equal(stdout.match(/is an ancestor of/g)?.length, 1, label);
    }
  }
});

test("the pinned gate compares a nested root's path byte by byte in every locale", () => {
  // Each repo's directories holding a pnpm-workspace.yaml, one character per
  // byte, and how many nested pairs the gate reports with `tools/é` listed.
  const cases = [
    // Neither a stray byte nor half of a character hides a nested root.
    [["tools", "tools/\xff"], 1],
    [["tools", "tools/\xc3"], 1],
    [["tools", "tools/\xc3\xa9\xff"], 1],
    [["a\xff", "a\xff/b"], 1],
    [["a", "a/\xffnode_modules/b"], 1],
    // The listed root is accepted, and a root below it is not.
    [["tools", "tools/\xc3\xa9"], 0],
    [["tools/\xc3\xa9", "tools/\xc3\xa9/\xff"], 1],
    // A path under an excluded directory is left out.
    [["a", "a/\xff/node_modules/b"], 0],
    [["a", "a/node_modules/\xff"], 0],
    [["a", "a/\xc3/cdk.out/\xff"], 0],
    // Directories that differ in one byte are not nested.
    [["a\xff", "a\xfe/b"], 0],
    [["a\xc3", "a\xc3\xa9/b"], 0],
  ];
  const script = rendered(GATE, { allowedNestedPnpmRoots: ["tools/é"] });
  for (const [dirs, count] of cases) {
    withTempDir((dir) => {
      gitRepo(dir, {});
      // Tracked in the index alone, since macOS creates no file whose name is
      // not valid UTF-8.
      const entry = (path) => `100644 ${"1".repeat(40)}\t${path}/pnpm-workspace.yaml\0`;
      execFileSync("git", ["-C", dir, "update-index", "-z", "--index-info"], {
        input: Buffer.from(dirs.map(entry).join(""), "latin1"),
      });
      for (const quotePath of ["true", "false"]) {
        execFileSync("git", ["-C", dir, "config", "core.quotePath", quotePath]);
        for (const locale of ["C.UTF-8", "en_US.UTF-8", "C"]) {
          const env = { ...process.env, LC_ALL: locale };
          const { status, stdout } = runScript(script, dir, "npm", env);
          const label = `${JSON.stringify(dirs)} ${quotePath} ${locale}\n${stdout}`;
          assert.equal(stdout.match(/is an ancestor of/g)?.length ?? 0, count, label);
          assert.equal(status, count === 0 ? 0 : 1, label);
        }
      }
    });
  }
});

test("the pinned gate judges a nested root whose path starts with a hyphen", () => {
  const files = {
    "-tools/pnpm-workspace.yaml": "packages: ['a']\n",
    "-tools/a/pnpm-workspace.yaml": "packages: ['a']\n",
  };
  withTempDir((dir) => {
    gitRepo(dir, files);
    const status = (roots) =>
      runScript(rendered(GATE, { allowedNestedPnpmRoots: roots }), dir, "npm").status;
    assert.equal(status(["-tools/a"]), 0);
    assert.equal(status(["-tools"]), 1);
  });
});

test("the pinned gate's other checks cover packages at and below an allowed root", () => {
  // The repo root covers every package, with a lockfile and a catalog.
  const outer = {
    "pnpm-workspace.yaml": ROOT_WORKSPACE,
    "package.json": EXACT,
    "pnpm-lock.yaml": "x\n",
  };
  const gate = (files) => npmGate({ ...outer, ...files }, ["tools/deploy"]);
  const inner = (workspace) => ({ "tools/deploy/pnpm-workspace.yaml": workspace });
  const lock = { "tools/deploy/pnpm-lock.yaml": "x\n" };
  const own = "packages:\n  - 'a'\ncatalog:\n  left-pad: 1.3.0\n";
  const ownNoCatalog = "packages:\n  - 'a'\n";

  // Served by the allowed root itself: at it, and below it.
  for (const at of ["tools/deploy", "tools/deploy/a"]) {
    const manifest = `${at}/package.json`;
    const run = (content, workspace, files = lock) =>
      gate({ ...inner(workspace), ...files, [manifest]: content });
    assert.equal(run(EXACT, own).status, 0, at);
    assert.equal(run(CATALOG, own).status, 0, at);

    const failures = [
      [run(FLOATING, own), "non-exact"],
      [run(CATALOG, ownNoCatalog), "unresolved catalog reference"],
      [run(EXACT, own, {}), "missing lockfile"],
    ];
    for (const [{ status, stdout }, kind] of failures) {
      assert.equal(status, 1, `${at}: ${kind}`);
      assert.ok(
        stdout.includes(`::error file=${manifest}::Pin check failed for ${manifest}: ${kind}\n`),
        `${at}: ${kind}\n${stdout}`,
      );
    }
  }

  // A package no workspace glob of the allowed root covers takes nothing
  // from above that root either.
  const uncovered = gate({ ...inner(own), ...lock, "tools/deploy/b/package.json": CATALOG });
  assert.match(
    uncovered.stdout,
    /b\/package\.json: unresolved catalog reference, missing lockfile/,
  );

  // Outside the allowed root, and at a listed directory that is no root, the
  // repo root still serves.
  assert.equal(gate({ "tools/other/package.json": CATALOG }).status, 0);
  assert.equal(gate({ "tools/deploy/package.json": CATALOG }).status, 0);
  const directory = { "tools/deploy/pnpm-workspace.yaml/x": "x\n" };
  assert.equal(gate({ ...directory, "tools/deploy/a/package.json": CATALOG }).status, 0);
});

test("a package takes nothing from above a listed root whatever its path holds", () => {
  const own = "packages:\n  - 'c'\ncatalog:\n  left-pad: 1.3.0\n";
  const names = [
    "-h",
    "--",
    "tools/-h",
    "tools/déploy",
    'tools/"deploy"',
    'tools/é"\\',
    "tools/back\\slash\\101",
    "tools/[ab]*?",
    "line\n",
    "tools/line\n\n",
    " tools/deploy ",
    ...HOSTILE.map((s) => s.replaceAll("\0", "")),
  ];
  for (const name of names) {
    // `c` is a member of the listed root's workspace, and `d\n` is not.
    for (const at of [name, `${name}/c`, `${name}/d\n`]) {
      for (const quotePath of [true, false]) {
        withTempDir((dir) => {
          gitRepo(dir, {
            "pnpm-workspace.yaml": ROOT_WORKSPACE,
            "pnpm-lock.yaml": "x\n",
            [`${name}/pnpm-workspace.yaml`]: "packages:\n  - 'c'\n",
            [`${at}/package.json`]: CATALOG,
          });
          execFileSync("git", ["-C", dir, "config", "core.quotePath", String(quotePath)]);
          const script = rendered(GATE, { allowedNestedPnpmRoots: [name] });
          const run = () => runScript(script, dir, "npm");
          const label = `${JSON.stringify(at)} ${quotePath}`;

          const above = run();
          assert.equal(above.status, 1, label);
          assert.match(
            above.stdout,
            /: unresolved catalog reference, missing lockfile\n/,
            `${label}\n${above.stdout}`,
          );

          // The listed root's own catalog and lockfile serve its packages.
          writeFileSync(join(dir, name, "pnpm-workspace.yaml"), own);
          writeFileSync(join(dir, name, "pnpm-lock.yaml"), "x\n");
          const { status, stdout } = run();
          assert.equal(status, at.endsWith("/d\n") ? 1 : 0, `${label}\n${stdout}`);
        });
      }
    }
  }
});

test("an unresolved catalog reference names where the search for a root ended", () => {
  const files = {
    "package.json": CATALOG,
    "tools/deploy/pnpm-workspace.yaml": "packages: ['a']\n",
    "tools/deploy/b/package.json": CATALOG,
    "tools/deploy/b/c/pnpm-workspace.yaml": "packages: ['a']\n",
    "tools/deploy/b/c/d/package.json": CATALOG,
    "tools/deployed/package.json": CATALOG,
    "tools/empty/package.json": CATALOG,
  };
  const searches = (roots) =>
    [...npmGate(files, roots).stdout.matchAll(/consulted the path from (.*)\)$/gm)]
      .map((m) => m[1])
      .sort();
  const toRepoRoot = [
    ". up to the repo root",
    "tools/deploy/b up to the repo root",
    "tools/deploy/b/c/d up to the repo root",
    "tools/deployed up to the repo root",
    "tools/empty up to the repo root",
  ];
  assert.deepEqual(searches(undefined), toRepoRoot);
  assert.deepEqual(searches([".", "tools", "tools/empty", ...HOSTILE]), toRepoRoot);
  assert.deepEqual(searches(["tools/deploy/b/c", "./tools//deploy/", "tools/empty"]), [
    ". up to the repo root",
    "tools/deploy/b up to the allowed nested root tools/deploy, short of the repo root",
    "tools/deploy/b/c/d up to the allowed nested root tools/deploy/b/c, short of the repo root",
    "tools/deployed up to the repo root",
    "tools/empty up to the repo root",
  ]);
});

// Without settings the scripts and their self-tests ship as the assets are,
// which CI runs directly.
test("the shipped self-tests pass beside scripts rendered with settings that cover their fixtures", () => {
  const gateFixtures = readAssetText("test-dependency-pinned-gate.sh");
  const nested = [...gateFixtures.matchAll(/\$R\/(\S+)\/pnpm-workspace\.yaml/g)].map((m) => m[1]);
  assert.ok(nested.length > 0);
  const repoConfig = {
    codeqlPathsIgnore: ["**", ...HOSTILE],
    allowedNestedPnpmRoots: [...nested, ...HOSTILE],
  };
  withTempDir((dir) => {
    for (const file of buildDesiredFiles(CTX, { repoConfig })) {
      if (!file.path.endsWith(".sh")) continue;
      writeFileSync(join(dir, file.path.split("/").pop()), file.content);
    }
    for (const name of ["codeql-language-present", "dependency-pinned-gate"]) {
      const run = spawnSync("bash", [join(dir, `test-${name}.sh`)], { encoding: "utf8" });
      assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
      assert.match(run.stdout, / passed, 0 failed/);
      assert.equal(run.stderr, "");
    }
  });
});

test("no rendered workflow, script or action reads the settings file", () => {
  const repoConfig = { codeqlPathsIgnore: ["a"], allowedNestedPnpmRoots: ["b"] };
  for (const { path, content } of buildDesiredFiles(CTX, {
    repoConfig,
    sweeperRepo: "Org/other",
  })) {
    // The path may appear only in a comment, or on a line holding `grep`: a
    // self-test greps for the comment that ends each line a setting renders.
    const code = content.split("\n").map((line) => line.replace(/(^|\s)#.*$/, ""));
    const named = code.filter((line) => line.includes(REPO_CONFIG_PATH) && !line.includes("grep"));
    assert.deepEqual(named, [], path);
  }
});

// ---------------------------------------------------------------------
// The sweep
// ---------------------------------------------------------------------

/**
 * Set up a sweep of `repos`, each `{ repo, mode, stamped, file }`: `mode`
 * defaults to `opt-in`, `stamped` is its settings stamp, and `file` is its
 * settings file's text, absent for none, or an `Error` its read throws.
 * Every repo's version stamp is current. The returned `run` sweeps and
 * resolves to the report; the other fields record what it read and wrote.
 */
async function sweep(repos, { defined = true, dryRun = false } = {}) {
  const log = { reads: [], cleared: [], converged: {}, rulesets: {}, stamps: {}, listed: [] };
  const other = [];
  const client = {
    assertRepoFileHashDefined: async () => {
      if (!defined) throw new Error("gh-repo-config-repo-file-hash is not defined on Org");
    },
    readDefaultMode: async () => ({ provenance: "set", raw: "opt-out" }),
    readPrivateCodeSecurityDefault: async () => ({ provenance: "set", raw: "leave-as-is" }),
    readAllRepoValues: async () =>
      repos.map((r) => ({
        repo: r.repo,
        mode: "mode" in r ? r.mode : "opt-in",
        version: V,
        repoFileHash: r.stamped,
      })),
    clearVersion: async (repo) => void log.cleared.push(repo),
    stampVersion: async (names, _version, hashes) => {
      for (const name of names) log.stamps[name] = hashes.get(name) ?? null;
    },
  };
  const run = () =>
    runSweep(client, "Org", V, {
      dryRun,
      log: () => {},
      readRepoConfig: (repo) => {
        log.reads.push(repo);
        const { file } = repos.find((r) => r.repo === repo);
        if (file instanceof Error) throw file;
        return file === undefined
          ? { config: {} }
          : { config: parseRepoConfig(Buffer.from(file), `Org/${repo}`), hash: hashOf(file) };
      },
      converge: (repo, config) => void (log.converged[repo] = config),
      convergeGhas: (repo) => void other.push(repo),
      convergeDefaultSetup: (repo) => void other.push(repo),
      convergeLabel: (repo) => void other.push(repo),
      convergeRuleset: (repo, config) => void (log.rulesets[repo] = config),
      appSlug: "conv",
      mergeClient: {
        listOwnOpenPullRequests: async (_org, repo) => {
          log.listed.push(repo);
          return [];
        },
      },
    });
  return { ...log, other, run };
}

const CI = '{"required-checks": ["ci"]}';
const E2E = '{"required-checks": ["e2e"]}';

test("adding, editing or deleting one repo's file makes that repo alone due, and stamps what it rendered", async () => {
  const s = await sweep([
    { repo: "added", file: CI },
    { repo: "edited", stamped: hashOf(CI), file: E2E },
    { repo: "deleted", stamped: hashOf(CI) },
    { repo: "same", stamped: hashOf(CI), file: CI },
    { repo: "none" },
  ]);
  const report = await s.run();
  const settings = {
    added: { requiredChecks: ["ci"] },
    edited: { requiredChecks: ["e2e"] },
    deleted: {},
  };
  assert.deepEqual(s.converged, settings);
  assert.deepEqual(s.rulesets, settings);
  assert.deepEqual(s.stamps, { added: hashOf(CI), edited: hashOf(E2E), deleted: null });
  assert.equal(report.skippedCurrent, 2);
  // One read per repo serves the decision, the converge and the stamp.
  assert.deepEqual(s.reads, ["added", "edited", "deleted", "same", "none"]);
});

test("a repo whose file is invalid or unreadable is failed with nothing written, and the others are swept", async () => {
  const s = await sweep([
    { repo: "bad-json", file: "{" },
    { repo: "bad-key", stamped: hashOf(CI), file: '{"required": ["ci"]}' },
    { repo: "unreadable", file: new Error("Failed to read it: 500") },
    { repo: "good", file: CI },
  ]);
  const report = await s.run();
  assert.deepEqual(report.failed, ["bad-json", "bad-key", "unreadable"]);
  const reason = (repo) => report.results.find((r) => r.repo === repo).reason;
  assert.match(reason("bad-json"), /Org\/bad-json: \.github\/gh-repo-config\.json is not valid/);
  assert.match(reason("bad-key"), /Org\/bad-key: \.github\/gh-repo-config\.json "required"/);
  assert.match(reason("unreadable"), /Failed to read it: 500/);
  assert.deepEqual(s.cleared, ["good"]);
  assert.deepEqual(Object.keys(s.converged), ["good"]);
  assert.deepEqual(s.other, ["good", "good", "good"]);
  assert.deepEqual(Object.keys(s.rulesets), ["good"]);
  assert.deepEqual(s.stamps, { good: hashOf(CI) });
  assert.deepEqual(s.listed, ["good"], "no merge pass on a failed repo");
});

test("an unmanaged repo's settings file is never read", async () => {
  const s = await sweep([
    { repo: "out", mode: "opt-out", file: "{" },
    { repo: "unset", mode: undefined, file: "{" },
  ]);
  const report = await s.run();
  assert.deepEqual(s.reads, []);
  assert.equal(report.skippedUnmanaged, 2);
});

test("with the hash property undefined on the org the sweep throws before any read or write, dry run included", async () => {
  for (const dryRun of [false, true]) {
    const s = await sweep([{ repo: "added", file: CI }], { defined: false, dryRun });
    await assert.rejects(s.run, /gh-repo-config-repo-file-hash is not defined on Org/);
    assert.deepEqual(s.reads, []);
    assert.deepEqual(s.cleared, []);
    assert.deepEqual(s.converged, {});
    assert.deepEqual(s.stamps, {});
  }
});
