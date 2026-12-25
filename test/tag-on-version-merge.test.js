import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDesiredFiles } from "../dist/index.js";

const WORKFLOW = buildDesiredFiles({
  org: "TheVoskamps",
  repo: "example",
  defaultBranch: "trunk",
}).find((f) => f.path === ".github/workflows/tag-on-version-merge.yml").content;

const COMPARE = "Compare version before and after the push";
const MINT = "Mint App installation token";
const TAG = "Create the tag when the repo asks for it";

/** Each step's text by name, in file order. */
const STEPS = new Map(
  WORKFLOW.split(/^ {6}- name: /m)
    .slice(1)
    .map((s) => [s.slice(0, s.indexOf("\n")), s]),
);

/** A step's `run: |` script, dedented; comments after the step stay out. */
const runScript = (name) => {
  const lines = STEPS.get(name).split("\n");
  const body = [];
  for (const line of lines.slice(lines.indexOf("        run: |") + 1)) {
    if (line !== "" && !line.startsWith(" ".repeat(10))) break;
    body.push(line.slice(10));
  }
  return body.join("\n");
};

// Stands in for `gh`: appends its arguments to calls.log, and answers a
// package.json read from <ref>.json (a 404 without one, a 500 while api-down
// is present), a property read from properties.json, and a tag creation from
// whether tag-exists is present.
const FAKE_GH = `#!/usr/bin/env bash
args="$*"
printf '%s\\n' "$args" >>"$FAKE_DIR/calls.log"
case "$args" in
  *contents/package.json*)
    ref="\${args##*ref=}"
    if [ -f "$FAKE_DIR/api-down" ]; then echo "gh: Server Error (HTTP 500)" >&2; exit 1; fi
    if [ ! -f "$FAKE_DIR/$ref.json" ]; then echo "gh: Not Found (HTTP 404)" >&2; exit 1; fi
    cat "$FAKE_DIR/$ref.json" ;;
  *properties/values*)
    jq -r "\${args##*--jq }" "$FAKE_DIR/properties.json" ;;
  *git/refs*)
    if [ -f "$FAKE_DIR/tag-exists" ]; then echo "gh: Reference already exists (HTTP 422)" >&2; exit 1; fi ;;
  *) exit 64 ;;
esac
`;

/** Run a step's script against `files`, keyed by name in the fake's directory. */
function runStep(name, files, env) {
  const dir = mkdtempSync(join(tmpdir(), "tag-on-version-merge-"));
  try {
    writeFileSync(join(dir, "gh"), FAKE_GH);
    chmodSync(join(dir, "gh"), 0o755);
    for (const [file, content] of Object.entries(files)) {
      writeFileSync(join(dir, file), content);
    }
    const { status, stderr } = spawnSync("bash", ["-c", runScript(name)], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        FAKE_DIR: dir,
        RUNNER_TEMP: dir,
        GITHUB_OUTPUT: join(dir, "output"),
        REPO: "TheVoskamps/example",
        ...env,
      },
    });
    const read = (file) =>
      existsSync(join(dir, file)) ? readFileSync(join(dir, file), "utf8") : "";
    return { status, stderr, output: read("output"), calls: read("calls.log") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const compare = (files) => runStep(COMPARE, files, { BEFORE: "aaa", AFTER: "bbb" });
const tag = (properties, files = {}) =>
  runStep(
    TAG,
    { "properties.json": JSON.stringify(properties), ...files },
    { SHA: "bbb", VERSION: "9.9.9" },
  );
const FLAG = "gh-repo-config-tag-on-version-merge";

test("the workflow runs on a default-branch push of the root package.json alone", () => {
  const on = WORKFLOW.slice(WORKFLOW.indexOf("\non:\n"), WORKFLOW.indexOf("\npermissions:"));
  assert.deepEqual(on.match(/^ {2}[a-z_]+:$/gm), ["  push:"]);
  assert.match(on, /^ {4}branches: \[trunk\]\n {4}paths: \[package\.json\]$/m);
});

test("only a changed version reaches the mint and the tag, which runs on the App's token", () => {
  assert.deepEqual([...STEPS.keys()], [COMPARE, MINT, TAG]);
  for (const name of [MINT, TAG]) {
    assert.match(STEPS.get(name), /^ {8}if: steps\.version\.outputs\.version != ''$/m, name);
  }
  assert.match(STEPS.get(TAG), /^ {10}GH_TOKEN: \$\{\{ steps\.app-token\.outputs\.token \}\}$/m);
  assert.match(STEPS.get(TAG), /^ {10}SHA: \$\{\{ github\.sha \}\}$/m);
});

test("the compare step outputs the version only when the push changed it", () => {
  const v = (version) => JSON.stringify({ name: "example", version });
  const cases = [
    ["changed", { "aaa.json": v("9.9.8"), "bbb.json": v("9.9.9") }, "version=9.9.9\n"],
    ["unchanged", { "aaa.json": v("9.9.9"), "bbb.json": v("9.9.9") }, ""],
    ["package.json added", { "bbb.json": v("9.9.9") }, "version=9.9.9\n"],
    ["package.json deleted", { "aaa.json": v("9.9.9") }, ""],
    ["version removed", { "aaa.json": v("9.9.9"), "bbb.json": "{}" }, ""],
  ];
  for (const [label, files, expected] of cases) {
    const { status, stderr, output } = compare(files);
    assert.equal(status, 0, `${label}: ${stderr}`);
    assert.equal(output, expected, label);
  }
});

test("a package.json read that fails for any reason but absence fails the run", () => {
  const { status, output } = compare({ "api-down": "" });
  assert.notEqual(status, 0);
  assert.equal(output, "");
});

test("the tag step creates v<version> on the pushed commit when the property is true", () => {
  const { status, stderr, calls } = tag([
    { property_name: "gh-repo-config-mode", value: "opt-in" },
    { property_name: FLAG, value: "true" },
  ]);
  assert.equal(status, 0, stderr);
  assert.deepEqual(calls.trimEnd().split("\n").slice(1), [
    "api --method POST repos/TheVoskamps/example/git/refs -f ref=refs/tags/v9.9.9 -f sha=bbb",
  ]);
});

test("the tag step succeeds without tagging when the property is false or unset", () => {
  for (const properties of [
    [],
    [{ property_name: FLAG, value: "false" }],
    [{ property_name: FLAG, value: null }],
    [{ property_name: "another-property", value: "true" }],
  ]) {
    const { status, stderr, calls } = tag(properties);
    assert.equal(status, 0, stderr);
    assert.doesNotMatch(calls, /git\/refs/, JSON.stringify(properties));
  }
});

test("a tag that already exists fails the run after one creation attempt", () => {
  const { status, stderr, calls } = tag([{ property_name: FLAG, value: "true" }], {
    "tag-exists": "",
  });
  assert.notEqual(status, 0);
  assert.match(stderr, /Reference already exists/);
  assert.equal(calls.match(/git\/refs/g).length, 1);
});
