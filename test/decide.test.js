import { test } from "node:test";
import assert from "node:assert/strict";
import { decideRepo, decideRepoFromRaw, formatStamp } from "../dist/index.js";

// Fixture "current version" the decision is taken against, 9.9.9 by
// the same convention test/sweep.test.js's V follows: never equal to
// the real CURRENT_VERSION, so no assertion here can pass merely
// because the fixture happens to match package.json. Unlike runSweep,
// decideRepo/decideRepoFromRaw take the version as a required
// argument with no CURRENT_VERSION default, so here the distinctness
// is convention rather than a live hole being closed.
const V = "9.9.9";

test("opt-out is skip-unmanaged even when behind", () => {
  const d = decideRepo({ mode: "opt-out", version: "0.1.0" }, "opt-in", V);
  assert.equal(d.action, "skip-unmanaged");
});

test("unset under an opt-out default is skip-unmanaged", () => {
  const d = decideRepo({ mode: undefined, version: undefined }, "opt-out", V);
  assert.equal(d.action, "skip-unmanaged");
});

test("opt-in + missing stamp converges", () => {
  const d = decideRepo({ mode: "opt-in", version: undefined }, "opt-out", V);
  assert.equal(d.action, "converge");
});

test("opt-in + behind stamp converges", () => {
  const d = decideRepo({ mode: "opt-in", version: "0.1.0" }, "opt-out", V);
  assert.equal(d.action, "converge");
});

test("opt-in + current stamp is skip-current", () => {
  const d = decideRepo({ mode: "opt-in", version: V }, "opt-out", V);
  assert.equal(d.action, "skip-current");
});

test("unset under an opt-in default + behind converges", () => {
  const d = decideRepo({ mode: undefined, version: "0.1.0" }, "opt-in", V);
  assert.equal(d.action, "converge");
});

test("unset under an opt-in default + current is skip-current", () => {
  const d = decideRepo({ mode: undefined, version: V }, "opt-in", V);
  assert.equal(d.action, "skip-current");
});

test("a repo still carrying the retired 'process' token follows the default", () => {
  // The token is not recognized, so it collapses to unset — under an
  // opt-out default that means unmanaged, which is the fail-safe read of
  // a value the new vocabulary has no meaning for.
  assert.equal(
    decideRepo({ mode: "process", version: "0.1.0" }, "opt-out", V).action,
    "skip-unmanaged",
  );
  assert.equal(decideRepo({ mode: "process", version: "0.1.0" }, "opt-in", V).action, "converge");
});

test("decideRepoFromRaw normalizes a garbage default to opt-out", () => {
  const d = decideRepoFromRaw({ mode: undefined, version: undefined }, "garbage", V);
  assert.equal(d.action, "skip-unmanaged");
});

const HASH = "0123abcd";

test("formatStamp appends the config hash as build metadata, and is the bare version without one", () => {
  assert.equal(formatStamp(V, HASH), "9.9.9+cfg.0123abcd");
  assert.equal(formatStamp(V), "9.9.9");
});

test("a current version converges unless the stamp carries the current config hash", () => {
  const action = (version) => decideRepo({ mode: "opt-in", version }, "opt-out", V, HASH).action;
  assert.equal(action(formatStamp(V, HASH)), "skip-current");
  assert.equal(action(formatStamp(V, "ffffffff")), "converge");
  assert.equal(action(V), "converge", "a stamp with no hash differs from any hash");
  assert.equal(action(`${V}+cfg.${HASH}0`), "converge", "a malformed hash is no match");
  // A newer converger's stamp follows the same rule.
  assert.equal(action(formatStamp("10.0.0", HASH)), "skip-current");
  assert.equal(action(formatStamp("10.0.0", "ffffffff")), "converge");
});

test("a matching config hash does not hide a behind version", () => {
  const d = decideRepo({ mode: "opt-in", version: formatStamp("0.1.0", HASH) }, "opt-out", V, HASH);
  assert.equal(d.action, "converge");
});

test("with no config hash the version alone decides, whatever hash the stamp carries", () => {
  const action = (version) => decideRepo({ mode: "opt-in", version }, "opt-out", V).action;
  assert.equal(action(formatStamp(V, HASH)), "skip-current");
  assert.equal(action(formatStamp("0.1.0", HASH)), "converge");
});

test("a differing config hash leaves an unmanaged repo alone", () => {
  const d = decideRepo({ mode: "opt-out", version: V }, "opt-in", V, HASH);
  assert.equal(d.action, "skip-unmanaged");
});

test("decideRepoFromRaw passes the config hash through", () => {
  const action = (hash) =>
    decideRepoFromRaw({ mode: "opt-in", version: formatStamp(V, HASH) }, "opt-out", V, hash).action;
  assert.equal(action(HASH), "skip-current");
  assert.equal(action("ffffffff"), "converge");
});

test("a repo is due when its settings file's hash differs from the stamped one, file and stamp present or not", () => {
  const decide = (stamped, current) =>
    decideRepo(
      { mode: "opt-in", version: V, repoFileHash: stamped },
      "opt-out",
      V,
      undefined,
      current,
    );
  assert.equal(decide(HASH, HASH).action, "skip-current");
  assert.equal(decide(undefined, undefined).action, "skip-current");
  assert.equal(decide(null, undefined).action, "skip-current", "an unset property reads as null");
  assert.equal(decide("ffffffff", HASH).action, "converge", "edited");
  assert.equal(decide(undefined, HASH).action, "converge", "added");
  assert.equal(decide(HASH, undefined).action, "converge", "deleted");
  assert.match(
    decide(undefined, HASH).reason,
    /settings file hash 0123abcd differs from the stamped \(unset\)/,
  );
  assert.match(
    decide(HASH, undefined).reason,
    /hash \(no file\) differs from the stamped 0123abcd/,
  );
});

test("a managed repo with current stamps is due when its dependabot.yml is not the rendered one", () => {
  for (const [mode, current, action] of [
    ["opt-in", true, "skip-current"],
    ["opt-in", false, "converge"],
    ["opt-out", false, "skip-unmanaged"],
  ]) {
    const props = { mode, version: formatStamp(V, HASH), repoFileHash: HASH };
    const args = [V, HASH, HASH, current];
    assert.equal(decideRepo(props, "opt-in", ...args).action, action);
    assert.equal(decideRepoFromRaw(props, "opt-in", ...args).action, action);
  }
});

test("a differing settings hash leaves an unmanaged repo alone, and decideRepoFromRaw passes it through", () => {
  const props = { version: V, repoFileHash: HASH };
  const action = (mode, current) =>
    decideRepoFromRaw({ ...props, mode }, "opt-out", V, undefined, current).action;
  assert.equal(action("opt-out", "ffffffff"), "skip-unmanaged");
  assert.equal(action("opt-in", "ffffffff"), "converge");
  assert.equal(action("opt-in", HASH), "skip-current");
});
