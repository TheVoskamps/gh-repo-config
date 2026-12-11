import { test } from "node:test";
import assert from "node:assert/strict";
import { buildDesiredFiles, reconcilePins } from "../dist/index.js";

const OLD = "1".repeat(40);
const MID = "2".repeat(40);
const NEW = "3".repeat(40);
const IMPOSTER = "4".repeat(40);

// A workflow step pinning `action` at `sha` with comment `comment`.
function step(action, sha, comment = "") {
  return `      - uses: ${action}@${sha}${comment}\n`;
}

function workflow(...steps) {
  return "jobs:\n  build:\n    steps:\n" + steps.join("");
}

// A tag reader under which every release tag names the commit `commits`
// maps `<repository>@<tag>` to, by default the SHA each test pins that
// release at. Records each read.
function tags(commits = {}) {
  const reads = [];
  const read = async (repository, tag) => {
    reads.push(`${repository}@${tag}`);
    return commits[`${repository}@${tag}`];
  };
  read.reads = reads;
  return read;
}

// The tag commits the tests below pin their releases at.
const RELEASES = tags({
  "actions/checkout@v7.0.1": NEW,
  "actions/checkout@v7.1.0": NEW,
  "actions/checkout@v9.0.0": NEW,
  "actions/checkout@v99.0.0": NEW,
  "github/codeql-action@v4.1.0": NEW,
  "aws-actions/configure-aws-credentials@v99.0.0": NEW,
});

test("a desired pin older than the existing pin takes the existing SHA and version comment", async () => {
  const desired = workflow(step("actions/checkout", OLD, " # v6.0.1"));
  const existing = workflow(step("actions/checkout", NEW, " # v7.0.1"));
  assert.equal(await reconcilePins(desired, existing, RELEASES), existing);
});

test("an existing pin whose SHA is not its release tag's commit is replaced by the payload's", async () => {
  const desired = workflow(step("actions/checkout", OLD, " # v6.0.1"));
  for (const [label, commits] of [
    ["the tag names another commit", { "actions/checkout@v7.0.1": NEW }],
    ["there is no such tag", {}],
  ]) {
    const existing = workflow(step("actions/checkout", IMPOSTER, " # v7.0.1"));
    const reader = tags(commits);
    assert.equal(await reconcilePins(desired, existing, reader), desired, label);
    assert.deepEqual(reader.reads, ["actions/checkout@v7.0.1"], label);
  }
});

test("a release tag is read once per action repository and version, and never for a pin that is not newer", async () => {
  const desired = workflow(
    step("github/codeql-action/init", OLD, " # v4.0.0"),
    step("github/codeql-action/analyze", OLD, " # v4.0.0"),
    step("actions/setup-node", NEW, " # v6.0.0"),
  );
  const existing = workflow(
    step("github/codeql-action/init", NEW, " # v4.1.0"),
    step("github/codeql-action/analyze", IMPOSTER, " # v4.1.0"),
    step("actions/setup-node", OLD, " # v5.0.0"),
  );
  const reader = tags({ "github/codeql-action@v4.1.0": NEW });
  assert.equal(
    await reconcilePins(desired, existing, reader),
    workflow(
      step("github/codeql-action/init", NEW, " # v4.1.0"),
      step("github/codeql-action/analyze", OLD, " # v4.0.0"),
      step("actions/setup-node", NEW, " # v6.0.0"),
    ),
  );
  assert.deepEqual(reader.reads, ["github/codeql-action@v4.1.0"]);
});

test("a desired pin newer than or equal to the existing pin is written as the payload has it", async () => {
  for (const [label, existingSha, existingVersion] of [
    ["newer", OLD, "v6.9.9"],
    ["equal", NEW, "v7.0.1"],
    ["equal version, other SHA", OLD, "v7.0.1"],
  ]) {
    const desired = workflow(step("actions/checkout", NEW, " # v7.0.1"));
    const existing = workflow(step("actions/checkout", existingSha, ` # ${existingVersion}`));
    assert.equal(await reconcilePins(desired, existing, RELEASES), desired, label);
  }
});

test("a pin line without a full vX.Y.Z comment, on either side, is written from the payload", async () => {
  for (const [label, desiredComment, existingComment] of [
    ["no desired comment", "", " # v9.0.0"],
    ["short desired version", " # v6", " # v9.0.0"],
    ["no existing comment", " # v6.0.1", ""],
    ["short existing version", " # v6.0.1", " # v9"],
    ["prerelease existing version", " # v6.0.1", " # v9.0.0-rc.1"],
  ]) {
    const desired = workflow(step("actions/checkout", OLD, desiredComment));
    const existing = workflow(step("actions/checkout", NEW, existingComment));
    assert.equal(await reconcilePins(desired, existing, RELEASES), desired, label);
  }
});

test("a desired pin whose action and subpath the existing file does not pin is written from the payload", async () => {
  const desired = workflow(step("actions/setup-node", OLD, " # v6.0.0"));
  const existing = workflow(step("actions/checkout", NEW, " # v9.0.0"));
  assert.equal(await reconcilePins(desired, existing, RELEASES), desired);
  assert.equal(await reconcilePins(desired, undefined, RELEASES), desired);
});

test("every desired occurrence older than the existing file's highest pin takes that pin", async () => {
  const desired = workflow(
    step("actions/checkout", OLD, " # v6.0.1"),
    step("actions/checkout", MID, " # v7.0.0"),
  );
  const existing = workflow(
    step("actions/checkout", MID, " # v7.0.0"),
    step("actions/checkout", NEW, " # v7.1.0"),
    step("actions/checkout", OLD, " # v6.0.1"),
  );
  assert.equal(
    await reconcilePins(desired, existing, RELEASES),
    workflow(
      step("actions/checkout", NEW, " # v7.1.0"),
      step("actions/checkout", NEW, " # v7.1.0"),
    ),
  );
});

test("github/codeql-action/init and github/codeql-action/analyze are reconciled independently", async () => {
  const desired = workflow(
    step("github/codeql-action/init", OLD, " # v4.0.0"),
    step("github/codeql-action/analyze", OLD, " # v4.0.0"),
  );
  const existing = workflow(
    step("github/codeql-action/init", NEW, " # v4.1.0"),
    step("github/codeql-action/analyze", OLD, " # v4.0.0"),
  );
  assert.equal(
    await reconcilePins(desired, existing, RELEASES),
    workflow(
      step("github/codeql-action/init", NEW, " # v4.1.0"),
      step("github/codeql-action/analyze", OLD, " # v4.0.0"),
    ),
  );
});

test("the composite action under .github/actions/ has its pins reconciled, and a file with no pin line comes out byte-identical", async () => {
  const desired = buildDesiredFiles(
    { org: "O", repo: "r", defaultBranch: "main" },
    { communityFiles: {} },
  );
  const action = desired.find((f) => f.path === ".github/actions/codeartifact-auth/action.yml");
  const pin = /uses: (aws-actions\/configure-aws-credentials)@([0-9a-f]{40}) # (v\d+\.\d+\.\d+)/;
  const [line, name, sha, version] = pin.exec(action.content);
  const newer = `uses: ${name}@${NEW} # v99.0.0`;
  assert.notEqual(sha, NEW);
  assert.notEqual(version, "v99.0.0");
  const existing = action.content.replace(line, newer);
  assert.equal(await reconcilePins(action.content, existing, RELEASES), existing);

  const noPins = desired.find((f) => !/uses:/.test(f.content));
  const other = workflow(step("actions/checkout", NEW, " # v99.0.0"));
  assert.equal(await reconcilePins(noPins.content, other, RELEASES), noPins.content);
});
