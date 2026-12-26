import { test } from "node:test";
import assert from "node:assert/strict";
import { runSweep } from "../dist/index.js";

// The #16 ordering gate: the protect-main ruleset step runs (and the repo
// is stamped) only once the repo's file convergence has reached the
// default branch this tick — file convergence was a no-op (nothing to
// merge) OR the PR it wrote merged this tick. When that PR has not merged,
// or another converger-authored PR merged this tick, the ruleset is
// deferred and the repo is not stamped.

function fakeClient({ repos }) {
  const stamped = [];
  return {
    stamped,
    assertRepoFileHashDefined: async () => {},
    readDefaultMode: async () => ({ provenance: "set", raw: "opt-in" }),
    readPrivateCodeSecurityDefault: async () => ({ provenance: "set", raw: "leave-as-is" }),
    readAllRepoValues: async () => repos,
    clearVersion: async () => {},
    stampVersion: async (names, version) => {
      stamped.push({ names: [...names], version });
    },
  };
}

// Fixture "current version", 9.9.9 by the same convention
// test/sweep.test.js's V follows (see its definition for the full
// rationale): never equal to the real CURRENT_VERSION that runSweep's
// `version` parameter defaults to, so no assertion here can pass
// merely because the fixture happens to match package.json.
const V = "9.9.9";

function openPr(number, repo) {
  return {
    number,
    headSha: `sha-${repo}`,
    headRef: "gh-repo-config/converge",
    baseRef: "main",
    authorLogin: "conv[bot]",
    authorType: "Bot",
  };
}

test("ordering gate: a repo whose file PR merged this tick has its ruleset run and is stamped", async () => {
  const client = fakeClient({ repos: [{ repo: "merged-repo", mode: "opt-in", version: "0.1.0" }] });
  const rulesetCalls = [];
  const report = await runSweep(client, "O", V, {
    log: () => {},
    converge: () => ({
      changed: [".github/workflows/codeql.yml"],
      pullRequest: { number: 3, url: "u", updated: false },
      noop: false,
    }),
    convergeRuleset: (repo) => {
      rulesetCalls.push(repo);
      return { outcome: "created" };
    },
    mergeClient: {
      listOwnOpenPullRequests: async () => [openPr(3, "merged-repo")],
      evaluateAndMerge: async (o, r, pr) => ({
        pr,
        outcome: "merged",
        checks: [],
        reason: "merged",
      }),
    },
    appSlug: "conv",
  });

  assert.deepEqual(rulesetCalls, ["merged-repo"], "ruleset step ran after the merge");
  assert.deepEqual(report.rulesetDeferred, []);
  assert.deepEqual(report.converged, ["merged-repo"]);
  assert.deepEqual(report.stamped, ["merged-repo"]);
  assert.equal(report.rulesetResults.length, 1);
  assert.equal(report.rulesetResults[0].result.outcome, "created");
});

test("ordering gate: a repo whose file PR did NOT merge this tick is deferred and NOT stamped", async () => {
  const client = fakeClient({
    repos: [{ repo: "pending-repo", mode: "opt-in", version: "0.1.0" }],
  });
  const rulesetCalls = [];
  const report = await runSweep(client, "O", V, {
    log: () => {},
    // File converge opened a PR (noop: false) — it exists but has not
    // reached the default branch.
    converge: () => ({
      changed: [".github/workflows/codeql.yml"],
      pullRequest: { number: 3, url: "u", updated: false },
      noop: false,
    }),
    convergeRuleset: (repo) => {
      rulesetCalls.push(repo);
      return { outcome: "created" };
    },
    mergeClient: {
      listOwnOpenPullRequests: async () => [openPr(3, "pending-repo")],
      // Checks pending → not merged this tick.
      evaluateAndMerge: async (o, r, pr) => ({
        pr,
        outcome: "pending",
        checks: [{ context: "codeql-required", state: "pending" }],
        reason: "required check(s) pending",
      }),
    },
    appSlug: "conv",
  });

  // The ruleset step must NOT run for a repo whose producing workflows
  // are not yet on the default branch (the phantom-check guard).
  assert.deepEqual(rulesetCalls, [], "ruleset step did not run");
  assert.deepEqual(report.rulesetDeferred, ["pending-repo"]);
  assert.deepEqual(report.converged, [], "not stamp-eligible this tick");
  assert.deepEqual(report.stamped, []);
  assert.deepEqual(client.stamped, [], "stampVersion never called");
  // Deferral is not a failure — the next tick retries.
  assert.deepEqual(report.failed, []);
  assert.equal(report.rulesetResults.length, 0);
});

test("ordering gate: a no-op file convergence (nothing to merge) still runs the ruleset and stamps", async () => {
  const client = fakeClient({ repos: [{ repo: "noop-repo", mode: "opt-in", version: "0.1.0" }] });
  const rulesetCalls = [];
  const report = await runSweep(client, "O", V, {
    log: () => {},
    // Already-converged files: no diff, no PR.
    converge: () => ({ changed: [], noop: true }),
    convergeRuleset: (repo) => {
      rulesetCalls.push(repo);
      return { outcome: "unchanged" };
    },
    mergeClient: {
      listOwnOpenPullRequests: async () => [],
      evaluateAndMerge: async () => {
        throw new Error("no PRs to evaluate");
      },
    },
    appSlug: "conv",
  });

  assert.deepEqual(rulesetCalls, ["noop-repo"], "ruleset ran despite no file PR");
  assert.deepEqual(report.rulesetDeferred, []);
  assert.deepEqual(report.stamped, ["noop-repo"]);
});

test("ordering gate: a ruleset step failure marks the repo failed and skips stamping", async () => {
  const client = fakeClient({ repos: [{ repo: "bad-ruleset", mode: "opt-in", version: "0.1.0" }] });
  const report = await runSweep(client, "O", V, {
    log: () => {},
    converge: () => ({ changed: [], noop: true }),
    convergeRuleset: () => {
      throw new Error("administration write denied");
    },
    mergeClient: {
      listOwnOpenPullRequests: async () => [],
      evaluateAndMerge: async () => {
        throw new Error("unused");
      },
    },
    appSlug: "conv",
  });

  assert.deepEqual(report.failed, ["bad-ruleset"]);
  assert.deepEqual(report.stamped, []);
  assert.deepEqual(report.converged, []);
});

for (const withRuleset of [true, false]) {
  test(`a due repo whose merge pass throws is failed and not stamped, ${withRuleset ? "with" : "without"} a ruleset step`, async () => {
    const client = fakeClient({
      repos: [
        { repo: "list-throws", mode: "opt-in", version: "0.1.0" },
        { repo: "evaluate-throws", mode: "opt-in", version: "0.1.0" },
        { repo: "current-throws", mode: "opt-in", version: V },
        { repo: "healthy", mode: "opt-in", version: "0.1.0" },
      ],
    });
    const rulesetCalls = [];
    const staleCalls = [];
    const report = await runSweep(client, "O", V, {
      log: () => {},
      converge: () => ({
        changed: [".github/workflows/codeql.yml"],
        pullRequest: { number: 3, url: "u" },
        noop: false,
      }),
      convergeDefaultSetup: () => ({ outcome: "already-converged" }),
      deleteStaleConfigurations: (repo) => {
        staleCalls.push(repo);
      },
      ...(withRuleset
        ? {
            convergeRuleset: (repo) => {
              rulesetCalls.push(repo);
              return { outcome: "unchanged" };
            },
          }
        : {}),
      mergeClient: {
        listOwnOpenPullRequests: async (o, repo) => {
          if (repo === "list-throws" || repo === "current-throws") {
            throw new Error("HTTP 502 listing PRs");
          }
          return repo === "healthy" ? [openPr(3, repo)] : [openPr(3, repo), openPr(4, repo)];
        },
        // evaluate-throws merges its first PR before the second one throws.
        evaluateAndMerge: async (o, repo, pr) => {
          if (repo === "evaluate-throws" && pr.number === 4) {
            throw new Error("HTTP 502 reading checks");
          }
          return { pr, outcome: "merged", checks: [], reason: "merged" };
        },
      },
      appSlug: "conv",
    });

    assert.deepEqual(report.failed, ["list-throws", "evaluate-throws", "current-throws"]);
    assert.deepEqual(report.converged, ["healthy"]);
    assert.deepEqual(report.stamped, ["healthy"]);
    assert.deepEqual(client.stamped, [{ names: ["healthy"], version: V }]);
    // The stale-configuration deletion runs whatever the merge pass did.
    assert.deepEqual(staleCalls, ["list-throws", "evaluate-throws", "current-throws", "healthy"]);
    assert.deepEqual(rulesetCalls, withRuleset ? ["healthy"] : []);
  });
}

test("ordering gate: a repo where a PR other than its file PR merged is deferred and NOT stamped", async () => {
  const filePr = {
    changed: [".github/workflows/codeql.yml"],
    pullRequest: { number: 3, url: "u" },
    noop: false,
  };
  // PR 4 is the App's own, on another branch. What file convergence did,
  // and the PRs the merge pass merges:
  const cases = {
    "file-pr-pending": { result: filePr, merges: [4] },
    "both-merged": { result: filePr, merges: [3, 4] },
    "file-noop": { result: { changed: [], noop: true }, merges: [4] },
  };
  const names = Object.keys(cases);
  const client = fakeClient({
    repos: names.map((repo) => ({ repo, mode: "opt-in", version: "0.1.0" })),
  });
  const rulesetCalls = [];
  const report = await runSweep(client, "O", V, {
    log: () => {},
    converge: (repo) => cases[repo].result,
    convergeRuleset: (repo) => {
      rulesetCalls.push(repo);
    },
    mergeClient: {
      listOwnOpenPullRequests: async (o, repo) => [
        ...(cases[repo].result.noop ? [] : [openPr(3, repo)]),
        { ...openPr(4, repo), headRef: "other-branch" },
      ],
      evaluateAndMerge: async (o, repo, pr) => {
        const outcome = cases[repo].merges.includes(pr.number) ? "merged" : "pending";
        return { pr, outcome, checks: [], reason: outcome };
      },
    },
    appSlug: "conv",
  });

  assert.deepEqual(rulesetCalls, []);
  assert.deepEqual(report.rulesetDeferred, names);
  assert.deepEqual(report.stamped, []);
  assert.deepEqual(client.stamped, []);
  assert.deepEqual(report.failed, []);
});

test("without a ruleset step injected, stamping keeps pre-#16 behavior (no ordering gate)", async () => {
  const client = fakeClient({ repos: [{ repo: "legacy", mode: "opt-in", version: "0.1.0" }] });
  const report = await runSweep(client, "O", V, {
    log: () => {},
    // A file PR was opened but not merged — yet with no ruleset step,
    // an unmerged PR does not withhold the stamp.
    converge: () => ({
      changed: [".github/dependabot.yml"],
      pullRequest: { number: 1, url: "u", updated: false },
      noop: false,
    }),
  });
  assert.deepEqual(report.stamped, ["legacy"]);
  assert.deepEqual(report.rulesetDeferred, []);
  assert.deepEqual(report.rulesetResults, []);
});
