import { test } from "node:test";
import assert from "node:assert/strict";
import { buildDesiredFiles, reconcilePins } from "../dist/index.js";

const OLD = "1".repeat(40);
const MID = "2".repeat(40);
const NEW = "3".repeat(40);

// A workflow step pinning `action` at `sha` with comment `comment`.
function step(action, sha, comment = "") {
  return `      - uses: ${action}@${sha}${comment}\n`;
}

function workflow(...steps) {
  return "jobs:\n  build:\n    steps:\n" + steps.join("");
}

test("a desired pin older than the existing pin takes the existing SHA and version comment", () => {
  const desired = workflow(step("actions/checkout", OLD, " # v6.0.1"));
  const existing = workflow(step("actions/checkout", NEW, " # v7.0.1"));
  assert.equal(reconcilePins(desired, existing), existing);
});

test("a desired pin newer than or equal to the existing pin is written as the payload has it", () => {
  for (const [label, existingSha, existingVersion] of [
    ["newer", OLD, "v6.9.9"],
    ["equal", NEW, "v7.0.1"],
    ["equal version, other SHA", OLD, "v7.0.1"],
  ]) {
    const desired = workflow(step("actions/checkout", NEW, " # v7.0.1"));
    const existing = workflow(step("actions/checkout", existingSha, ` # ${existingVersion}`));
    assert.equal(reconcilePins(desired, existing), desired, label);
  }
});

test("a pin line without a full vX.Y.Z comment, on either side, is written from the payload", () => {
  for (const [label, desiredComment, existingComment] of [
    ["no desired comment", "", " # v9.0.0"],
    ["short desired version", " # v6", " # v9.0.0"],
    ["no existing comment", " # v6.0.1", ""],
    ["short existing version", " # v6.0.1", " # v9"],
    ["prerelease existing version", " # v6.0.1", " # v9.0.0-rc.1"],
  ]) {
    const desired = workflow(step("actions/checkout", OLD, desiredComment));
    const existing = workflow(step("actions/checkout", NEW, existingComment));
    assert.equal(reconcilePins(desired, existing), desired, label);
  }
});

test("a desired pin whose action and subpath the existing file does not pin is written from the payload", () => {
  const desired = workflow(step("actions/setup-node", OLD, " # v6.0.0"));
  const existing = workflow(step("actions/checkout", NEW, " # v9.0.0"));
  assert.equal(reconcilePins(desired, existing), desired);
  assert.equal(reconcilePins(desired, undefined), desired);
});

test("every desired occurrence older than the existing file's highest pin takes that pin", () => {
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
    reconcilePins(desired, existing),
    workflow(
      step("actions/checkout", NEW, " # v7.1.0"),
      step("actions/checkout", NEW, " # v7.1.0"),
    ),
  );
});

test("github/codeql-action/init and github/codeql-action/analyze are reconciled independently", () => {
  const desired = workflow(
    step("github/codeql-action/init", OLD, " # v4.0.0"),
    step("github/codeql-action/analyze", OLD, " # v4.0.0"),
  );
  const existing = workflow(
    step("github/codeql-action/init", NEW, " # v4.1.0"),
    step("github/codeql-action/analyze", OLD, " # v4.0.0"),
  );
  assert.equal(
    reconcilePins(desired, existing),
    workflow(
      step("github/codeql-action/init", NEW, " # v4.1.0"),
      step("github/codeql-action/analyze", OLD, " # v4.0.0"),
    ),
  );
});

test("the composite action under .github/actions/ has its pins reconciled, and a file with no pin line comes out byte-identical", () => {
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
  assert.equal(reconcilePins(action.content, existing), existing);

  const noPins = desired.find((f) => !/uses:/.test(f.content));
  const other = workflow(step("actions/checkout", NEW, " # v99.0.0"));
  assert.equal(reconcilePins(noPins.content, other), noPins.content);
});
