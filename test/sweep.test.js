import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  runSweep,
  runSweepFromEnv,
  readOrgConfig,
  formatStamp,
  convergeGhasSettings,
  convergeDefaultSetup,
  deleteStaleConfigurations,
  CodeScanningClient,
  CONVERGE_BRANCH,
  MergeClient,
  convergeDoNotMergeLabel,
  LabelsClient,
  DO_NOT_MERGE_LABEL,
  CODE_SECURITY_ENABLE_RETRY_DELAYS_MS,
  describeDefaultModeProvenanceFailure,
  describePrivateCodeSecurityProvenanceFailure,
  PartialStampError,
  CURRENT_VERSION,
  isBehind,
  buildDesiredFiles,
  DEFAULT_PR_AUTOMATION_IDENTITY,
  PR_AUTOMATION_REQUIRED_PERMISSIONS,
  SWEEPER_WORKFLOW_PATH,
} from "../dist/index.js";

// A minimal fake of OrgPropertiesClient — runSweep only calls
// assertRepoFileHashDefined, readDefaultMode, readPrivateCodeSecurityDefault, readAllRepoValues,
// clearVersion, and stampVersion. `defaultMode` is the raw property value
// the org carries; tests that care about provenance pass
// `defaultModeRead` instead, which is the full discriminated union
// readDefaultMode returns. `codeSecurityRead` is
// readPrivateCodeSecurityDefault's result.
function fakeClient({ defaultMode, defaultModeRead, codeSecurityRead, repos, stampVersionImpl }) {
  const stamped = [];
  return {
    stamped,
    assertRepoFileHashDefined: async () => {},
    readDefaultMode: async () => defaultModeRead ?? { provenance: "set", raw: defaultMode },
    readPrivateCodeSecurityDefault: async () =>
      codeSecurityRead ?? { provenance: "set", raw: "leave-as-is" },
    readAllRepoValues: async () => repos,
    clearVersion: async () => {},
    stampVersion:
      stampVersionImpl ??
      (async (names, version) => {
        stamped.push({ names: [...names], version });
      }),
  };
}

// The fixture "current version" every runSweep call below is driven
// with. Deliberately 9.9.9 — far ahead of anything this package will
// plausibly carry — so it can never coincide with the real
// CURRENT_VERSION read from package.json. That distinctness is
// load-bearing: runSweep's `version` parameter DEFAULTS to
// CURRENT_VERSION (src/sweep.ts), so while the fixture equalled the
// real value, an implementation that ignored the argument and read
// CURRENT_VERSION instead would have passed these tests unnoticed.
// Repo stamps written as "0.1.0" below are the behind case against
// this V; a repo stamped at V itself is the skip-current case.
const V = "9.9.9";

// The org config every sweep driven from the environment reads, naming the
// converger App `test-converger` and the Dependabot App `test-dependabot`.
const ORG_CONFIG_FILE = fileURLToPath(new URL("fixtures/org-config.json", import.meta.url));
const CURRENT_STAMP = formatStamp(
  CURRENT_VERSION,
  (await readOrgConfig(ORG_CONFIG_FILE)).configHash,
);

const SHIPPED_CODEQL_WORKFLOW = readFileSync(
  new URL("../assets/codeql.yml", import.meta.url),
  "utf8",
);

/**
 * The trees API's answer for a repo holding only the `dependabot.yml` a sweep
 * of `org/repo` on `ORG_CONFIG_FILE` renders for it, so that sweep finds the
 * file current.
 */
function currentTree(org, repo) {
  const path = ".github/dependabot.yml";
  const { content } = buildDesiredFiles({ org, repo, defaultBranch: "main" }).find(
    (f) => f.path === path,
  );
  const sha = createHash("sha1")
    .update(`blob ${Buffer.byteLength(content)}\0${content}`)
    .digest("hex");
  return { tree: [{ path, mode: "100644", type: "blob", sha }], truncated: false };
}

test("sweep converges behind managed repos, skips others, and stamps them", async () => {
  const client = fakeClient({
    defaultMode: "opt-out",
    repos: [
      { repo: "fixture-opt-in", mode: "opt-in", version: "0.1.0" },
      { repo: "fixture-opt-out", mode: "opt-out", version: "0.1.0" },
      { repo: "fixture-unset", mode: undefined, version: undefined },
      { repo: "fixture-current", mode: "opt-in", version: V },
    ],
  });

  const logs = [];
  const report = await runSweep(client, "TheVoskamps", V, {
    log: (m) => logs.push(m),
  });

  assert.deepEqual(report.converged, ["fixture-opt-in"]);
  assert.deepEqual(report.stamped, ["fixture-opt-in"]);
  assert.deepEqual(report.failed, []);
  assert.equal(report.skippedUnmanaged, 2); // opt-out + unset(default opt-out)
  assert.equal(report.skippedCurrent, 1); // fixture-current
  assert.equal(report.defaultMode, "opt-out");
  assert.deepEqual(client.stamped, [{ names: ["fixture-opt-in"], version: V }]);
  // The default no-op converge/convergeGhas stubs return nothing, so no
  // convergeResults/ghasResults entries are contributed.
  assert.deepEqual(report.convergeResults, []);
  assert.deepEqual(report.ghasResults, []);
});

test("a repo whose file list cannot be read is failed with nothing written, whatever its stamps, and tried again by the next sweep", async () => {
  const client = fakeClient({
    defaultMode: "opt-out",
    repos: [
      { repo: "fixture-due", mode: "opt-in", version: "0.1.0" },
      { repo: "fixture-current", mode: "opt-in", version: V },
      { repo: "fixture-good", mode: "opt-in", version: V },
      { repo: "fixture-opt-out", mode: "opt-out", version: "0.1.0" },
    ],
  });
  // Every step that touches a repo, and the merge pass, as [step, repo].
  const touched = [];
  client.clearVersion = async (repo) => void touched.push(["clear", repo]);
  const step = (name) => (repo) => void touched.push([name, repo]);
  const logs = [];
  const sweep = (check) =>
    runSweep(client, "TheVoskamps", V, {
      log: (m) => logs.push(m),
      dependabotYmlIsCurrent: check,
      converge: step("converge"),
      convergeGhas: step("ghas"),
      convergeDefaultSetup: step("default-setup"),
      convergeLabel: step("label"),
      convergeAutomergeRuleset: step("automerge-ruleset"),
      convergeRuleset: step("ruleset"),
      deleteStaleConfigurations: step("delete"),
      appSlug: "conv",
      mergeClient: {
        listOwnOpenPullRequests: async (_org, repo) => {
          touched.push(["merge", repo]);
          return [];
        },
      },
    });

  const checked = [];
  const report = await sweep((repo) => {
    checked.push(repo);
    if (repo !== "fixture-good") throw new Error(`Failed to read tree for ${repo}: 500`);
    return false;
  });
  assert.deepEqual(checked, ["fixture-due", "fixture-current", "fixture-good"]);
  assert.deepEqual(report.failed, ["fixture-due", "fixture-current"]);
  assert.deepEqual(report.stamped, ["fixture-good"]);
  assert.deepEqual(new Set(touched.map(([, repo]) => repo)), new Set(["fixture-good"]));
  for (const repo of report.failed) {
    const line = `  ${repo}: failed, not converging — file list failed: Failed to read tree for ${repo}: 500`;
    assert.ok(logs.includes(line), line);
  }

  const next = await sweep(() => true);
  assert.deepEqual(next.failed, []);
  assert.deepEqual(next.stamped, ["fixture-due"]);
  assert.equal(next.skippedCurrent, 2);
});

test("a config hash joins the stamp, and converges every managed repo not stamped with it", async () => {
  const client = fakeClient({
    defaultMode: "opt-out",
    repos: [
      { repo: "fixture-same-config", mode: "opt-in", version: `${V}+cfg.0123abcd` },
      { repo: "fixture-other-config", mode: "opt-in", version: `${V}+cfg.ffffffff` },
      { repo: "fixture-no-hash", mode: "opt-in", version: V },
      { repo: "fixture-opt-out", mode: "opt-out", version: V },
    ],
  });
  const logs = [];
  const report = await runSweep(client, "TheVoskamps", V, {
    log: (m) => logs.push(m),
    configHash: "0123abcd",
  });

  assert.equal(report.skippedCurrent, 1);
  assert.equal(report.skippedUnmanaged, 1);
  assert.deepEqual(client.stamped, [
    { names: ["fixture-other-config", "fixture-no-hash"], version: "9.9.9+cfg.0123abcd" },
  ]);
  assert.ok(logs.includes("Stamping 2 repo(s) with 9.9.9+cfg.0123abcd..."));
});

test("a converge step's returned ConvergeResult is surfaced in the sweep report, per repo", async () => {
  const client = fakeClient({
    defaultMode: "opt-out",
    repos: [
      { repo: "fixture-opened", mode: "opt-in", version: "0.1.0" },
      { repo: "fixture-updated", mode: "opt-in", version: "0.1.0" },
      { repo: "fixture-unchanged", mode: "opt-in", version: "0.1.0" },
      { repo: "fixture-noop", mode: "opt-in", version: "0.1.0" },
    ],
  });

  const logs = [];
  const report = await runSweep(client, "TheVoskamps", V, {
    log: (m) => logs.push(m),
    converge: (repo) => {
      if (repo === "fixture-opened") {
        return {
          changed: [".github/dependabot.yml"],
          pullRequest: {
            number: 12,
            url: "https://example/pr/12",
            updated: false,
          },
          noop: false,
        };
      }
      if (repo === "fixture-updated") {
        return {
          changed: [".github/dependabot.yml"],
          pullRequest: {
            number: 13,
            url: "https://example/pr/13",
            updated: true,
          },
          noop: false,
        };
      }
      if (repo === "fixture-unchanged") {
        return {
          changed: [".github/dependabot.yml"],
          pullRequest: {
            number: 14,
            url: "https://example/pr/14",
            updated: false,
            unchanged: true,
          },
          noop: false,
        };
      }
      // fixture-noop: no diff, no PR.
      return { changed: [], noop: true };
    },
  });

  assert.deepEqual(report.convergeResults.map((c) => c.repo).sort(), [
    "fixture-noop",
    "fixture-opened",
    "fixture-unchanged",
    "fixture-updated",
  ]);

  const byRepo = Object.fromEntries(report.convergeResults.map((c) => [c.repo, c.result]));
  assert.equal(byRepo["fixture-opened"].pullRequest.number, 12);
  assert.equal(byRepo["fixture-opened"].pullRequest.updated, false);
  assert.equal(byRepo["fixture-updated"].pullRequest.number, 13);
  assert.equal(byRepo["fixture-updated"].pullRequest.updated, true);
  assert.equal(byRepo["fixture-noop"].noop, true);
  assert.equal(byRepo["fixture-noop"].pullRequest, undefined);

  // The per-repo outcome is also logged, so a sweep run's console output
  // shows what convergence actually did per repo.
  assert.ok(logs.includes("  fixture-opened: PR #12 opened (https://example/pr/12)"));
  assert.ok(logs.includes("  fixture-updated: PR #13 updated (https://example/pr/13)"));
  assert.ok(logs.includes("  fixture-unchanged: PR #14 unchanged (https://example/pr/14)"));
  assert.ok(logs.some((l) => l.includes("fixture-noop") && l.includes("no diff, no PR")));
});

test("a convergeGhas step's returned GhasConvergeResult is surfaced in the sweep report, per repo", async () => {
  const client = fakeClient({
    defaultMode: "opt-out",
    repos: [
      { repo: "fixture-changed", mode: "opt-in", version: "0.1.0" },
      { repo: "fixture-noop", mode: "opt-in", version: "0.1.0" },
    ],
  });

  const logs = [];
  const report = await runSweep(client, "TheVoskamps", V, {
    log: (m) => logs.push(m),
    convergeGhas: (repo) => {
      if (repo === "fixture-changed") {
        return {
          results: [
            { setting: "vulnerability-alerts", outcome: "changed" },
            { setting: "merge-button-settings", outcome: "already-converged" },
          ],
          noop: false,
        };
      }
      return {
        results: [{ setting: "vulnerability-alerts", outcome: "already-converged" }],
        noop: true,
      };
    },
  });

  assert.deepEqual(report.ghasResults.map((r) => r.repo).sort(), [
    "fixture-changed",
    "fixture-noop",
  ]);
  const byRepo = Object.fromEntries(report.ghasResults.map((r) => [r.repo, r.result]));
  assert.equal(byRepo["fixture-changed"].noop, false);
  assert.equal(byRepo["fixture-noop"].noop, true);

  assert.ok(logs.some((l) => l.includes("fixture-changed") && l.includes("1 changed")));
  assert.ok(logs.some((l) => l.includes("fixture-noop") && l.includes("already converged")));

  // Both repos still converge and stamp normally.
  assert.deepEqual(report.converged.sort(), ["fixture-changed", "fixture-noop"]);
  assert.deepEqual(report.failed, []);
});

test("a convergeGhas failure marks the repo failed and not-stamped, independent of a successful file converge", async () => {
  const client = fakeClient({
    defaultMode: "opt-out",
    repos: [{ repo: "fixture-opt-in", mode: "opt-in", version: "0.1.0" }],
  });

  const report = await runSweep(client, "TheVoskamps", V, {
    log: () => {},
    converge: () => ({ changed: [".github/dependabot.yml"], noop: false }),
    convergeGhas: () => {
      throw new Error("boom-ghas");
    },
  });

  assert.deepEqual(report.converged, []);
  assert.deepEqual(report.stamped, []);
  assert.deepEqual(report.failed, ["fixture-opt-in"]);
  const result = report.results.find((r) => r.repo === "fixture-opt-in");
  assert.equal(result.action, "failed");
  assert.match(result.reason, /GHAS settings convergence failed/);
  assert.match(result.reason, /boom-ghas/);

  // The file convergence result still surfaced even though GHAS failed —
  // the two concerns are independent.
  assert.equal(report.convergeResults.length, 1);
  assert.equal(report.convergeResults[0].repo, "fixture-opt-in");
});

test("a file-converge failure marks the repo failed even when convergeGhas succeeds", async () => {
  const client = fakeClient({
    defaultMode: "opt-out",
    repos: [{ repo: "fixture-opt-in", mode: "opt-in", version: "0.1.0" }],
  });

  const report = await runSweep(client, "TheVoskamps", V, {
    log: () => {},
    converge: () => {
      throw new Error("boom-files");
    },
    convergeGhas: () => ({
      results: [{ setting: "vulnerability-alerts", outcome: "changed" }],
      noop: false,
    }),
  });

  assert.deepEqual(report.converged, []);
  assert.deepEqual(report.stamped, []);
  assert.deepEqual(report.failed, ["fixture-opt-in"]);
  const result = report.results.find((r) => r.repo === "fixture-opt-in");
  assert.match(result.reason, /convergence failed/);
  assert.match(result.reason, /boom-files/);

  // The GHAS result still surfaced even though file convergence failed.
  assert.equal(report.ghasResults.length, 1);
  assert.equal(report.ghasResults[0].repo, "fixture-opt-in");
});

/**
 * Sweep one due repo, the real label step running against a fake labels API
 * that answers the read with `readStatus` and the create with
 * `createStatus`, beside stubs of the other converge steps that record
 * which of them ran.
 */
async function labelSweep({ readStatus, createStatus = 201, dryRun = false }) {
  const client = fakeClient({
    defaultMode: "opt-out",
    repos: [{ repo: "fixture-due", mode: "opt-in", version: "0.1.0" }],
  });
  const requests = [];
  const labelsClient = new LabelsClient({
    token: "test-token",
    fetch: async (_url, init = {}) => {
      const method = init.method ?? "GET";
      requests.push(method);
      const status = method === "GET" ? readStatus : createStatus;
      return { ok: status < 300, status, statusText: "" };
    },
  });
  const ran = [];
  const logs = [];
  const report = await runSweep(client, "TheVoskamps", V, {
    dryRun,
    log: (m) => logs.push(m),
    converge: () => void ran.push("files"),
    convergeGhas: () => void ran.push("ghas"),
    convergeDefaultSetup: () => void ran.push("default-setup"),
    convergeLabel: (repo) => convergeDoNotMergeLabel(labelsClient, "TheVoskamps", repo, dryRun),
    convergeRuleset: () => void ran.push("ruleset"),
  });
  return { report, logs, ran, requests };
}

test("a created label is reported on the repo's log line and in the sweep report", async () => {
  const { report, logs, ran, requests } = await labelSweep({ readStatus: 404 });
  assert.deepEqual(requests, ["GET", "POST"]);
  assert.deepEqual(report.labelResults, [
    { repo: "fixture-due", result: { label: DO_NOT_MERGE_LABEL, outcome: "created" } },
  ]);
  assert.ok(logs.includes(`  fixture-due: label ${DO_NOT_MERGE_LABEL}: created`));
  assert.deepEqual(ran, ["files", "ghas", "default-setup", "ruleset"]);
  assert.deepEqual(report.stamped, ["fixture-due"]);
});

test("a label the repo already has is reported as such and not written", async () => {
  const { report, logs, requests } = await labelSweep({ readStatus: 200 });
  assert.deepEqual(requests, ["GET"]);
  assert.equal(report.labelResults[0].result.outcome, "already-exists");
  assert.ok(logs.includes(`  fixture-due: label ${DO_NOT_MERGE_LABEL}: already exists`));
  assert.deepEqual(report.stamped, ["fixture-due"]);
});

for (const [name, statuses, reason] of [
  ["read", { readStatus: 500 }, /label convergence failed: Failed to read label .*500/],
  [
    "create",
    { readStatus: 404, createStatus: 403 },
    /label convergence failed: Failed to create label .*403/,
  ],
]) {
  test(`a failed label ${name} fails the repo, unstamped and with no ruleset step, and the other steps still run`, async () => {
    const { report, ran } = await labelSweep(statuses);
    assert.deepEqual(report.failed, ["fixture-due"]);
    assert.match(report.results[0].reason, reason);
    assert.deepEqual(report.labelResults, []);
    assert.deepEqual(ran, ["files", "ghas", "default-setup"]);
    assert.deepEqual(report.converged, []);
    assert.deepEqual(report.stamped, []);
  });
}

test("the label step still runs, and its result surfaces, when every other converge step fails", async () => {
  const client = fakeClient({
    defaultMode: "opt-out",
    repos: [{ repo: "fixture-due", mode: "opt-in", version: "0.1.0" }],
  });
  const boom = () => {
    throw new Error("boom");
  };
  const report = await runSweep(client, "TheVoskamps", V, {
    log: () => {},
    converge: boom,
    convergeGhas: boom,
    convergeDefaultSetup: boom,
    convergeLabel: () => ({ label: DO_NOT_MERGE_LABEL, outcome: "created" }),
  });
  assert.equal(report.labelResults.length, 1);
  assert.deepEqual(report.failed, ["fixture-due"]);
});

test("a dry run reports the label it would create and writes nothing", async () => {
  const { report, logs, requests } = await labelSweep({ readStatus: 404, dryRun: true });
  assert.deepEqual(requests, ["GET"]);
  assert.equal(report.labelResults[0].result.outcome, "created");
  assert.ok(logs.includes(`  fixture-due: label ${DO_NOT_MERGE_LABEL}: would be created`));
  assert.deepEqual(report.failed, []);
});

/** Sweep one due repo, its converger PR opened and still waiting on a check. */
function sweepWithOpenPr(options) {
  const client = fakeClient({
    defaultMode: "opt-out",
    repos: [{ repo: "fixture-due", mode: "opt-in", version: "0.1.0" }],
  });
  const pr = { number: 1, headSha: "head", headRef: CONVERGE_BRANCH, baseRef: "main" };
  const mergeClient = {
    listOwnOpenPullRequests: async () => [pr],
    evaluateAndMerge: async () => ({ pr, outcome: "awaiting-checks", checks: [], reason: "red" }),
  };
  return runSweep(client, "TheVoskamps", V, {
    log: () => {},
    converge: () => ({
      changed: [".github/dependabot.yml"],
      pullRequest: { number: 1, url: "https://example/pr/1", headSha: "head", draft: false },
      noop: false,
    }),
    convergeRuleset: () => {
      throw new Error("protect-main must wait for the PR");
    },
    mergeClient,
    appSlug: "test-converger",
    ...options,
  });
}

test("protect-automerge-branches is converged while the repo's converger PR is still open", async () => {
  const report = await sweepWithOpenPr({
    convergeAutomergeRuleset: () => ({ outcome: "created" }),
  });
  assert.deepEqual(report.automergeRulesetResults, [
    { repo: "fixture-due", result: { outcome: "created" } },
  ]);
  assert.deepEqual(report.rulesetDeferred, ["fixture-due"]);
  assert.deepEqual(report.failed, []);
});

test("a protect-automerge-branches failure fails the repo, unstamped, and runs even when the other steps fail", async () => {
  const client = fakeClient({
    defaultMode: "opt-out",
    repos: [
      { repo: "fixture-due", mode: "opt-in", version: "0.1.0" },
      { repo: "fixture-other", mode: "opt-in", version: "0.1.0" },
    ],
  });
  const boom = () => {
    throw new Error("boom");
  };
  const convergeAutomergeRuleset = (repo) =>
    repo === "fixture-due" ? boom() : { outcome: "unchanged" };
  const report = await runSweep(client, "TheVoskamps", V, {
    log: () => {},
    convergeAutomergeRuleset,
  });
  assert.deepEqual(report.failed, ["fixture-due"]);
  assert.equal(
    report.results[0].reason,
    "protect-automerge-branches ruleset convergence failed: boom",
  );
  assert.deepEqual(report.stamped, ["fixture-other"]);

  const othersFail = await runSweep(client, "TheVoskamps", V, {
    log: () => {},
    converge: boom,
    convergeGhas: boom,
    convergeDefaultSetup: boom,
    convergeLabel: boom,
    convergeAutomergeRuleset: () => ({ outcome: "created" }),
  });
  assert.equal(othersFail.automergeRulesetResults.length, 2);
});

test("a declared default of opt-in converges the unset repo", async () => {
  const client = fakeClient({
    defaultMode: "opt-in",
    repos: [{ repo: "fixture-unset", mode: undefined, version: undefined }],
  });
  const report = await runSweep(client, "TheVoskamps", V, { log: () => {} });
  assert.deepEqual(report.converged, ["fixture-unset"]);
  assert.deepEqual(report.stamped, ["fixture-unset"]);
  assert.deepEqual(report.failed, []);
});

test("dry-run decides but does not stamp", async () => {
  const client = fakeClient({
    defaultMode: "opt-out",
    repos: [{ repo: "fixture-opt-in", mode: "opt-in", version: "0.1.0" }],
  });
  const report = await runSweep(client, "TheVoskamps", V, {
    dryRun: true,
    log: () => {},
  });
  assert.equal(report.dryRun, true);
  assert.deepEqual(report.converged, ["fixture-opt-in"]);
  assert.deepEqual(report.stamped, []); // nothing written, and not claimed
  assert.deepEqual(report.failed, []);
  assert.deepEqual(client.stamped, []); // nothing written
});

test("a converge-step failure is reported as failed, not skip-current, and not stamped", async () => {
  const client = fakeClient({
    defaultMode: "opt-out",
    repos: [{ repo: "fixture-opt-in", mode: "opt-in", version: "0.1.0" }],
  });
  const report = await runSweep(client, "TheVoskamps", V, {
    log: () => {},
    converge: () => {
      throw new Error("boom");
    },
  });
  assert.deepEqual(report.converged, []);
  assert.deepEqual(report.stamped, []);
  assert.deepEqual(report.failed, ["fixture-opt-in"]);
  assert.deepEqual(client.stamped, []);
  const result = report.results.find((r) => r.repo === "fixture-opt-in");
  assert.equal(result.action, "failed");
  assert.notEqual(result.action, "skip-current");
});

test("a mid-batch stampVersion failure reports partial progress instead of losing it", async () => {
  const repos = [
    { repo: "fixture-a", mode: "opt-in", version: "0.1.0" },
    { repo: "fixture-b", mode: "opt-in", version: "0.1.0" },
    { repo: "fixture-c", mode: "opt-in", version: "0.1.0" },
  ];
  const client = fakeClient({
    defaultMode: "opt-out",
    repos,
    // Simulate stampVersion having already written fixture-a in an
    // earlier (successful) batch before the batch containing fixture-b
    // failed, leaving fixture-c never attempted.
    stampVersionImpl: async () => {
      throw new PartialStampError(
        "simulated batch failure",
        ["fixture-a"],
        ["fixture-b"],
        ["fixture-c"],
      );
    },
  });

  const report = await runSweep(client, "TheVoskamps", V, { log: () => {} });

  // converged reflects convergence-step success for all three...
  assert.deepEqual(report.converged, ["fixture-a", "fixture-b", "fixture-c"]);
  // ...but stamped reflects only what was actually confirmed written.
  assert.deepEqual(report.stamped, ["fixture-a"]);
  // The repos whose stamp write didn't land are reported as failed, not
  // silently treated as converged/current.
  assert.deepEqual(report.failed, ["fixture-b", "fixture-c"]);
  const actions = Object.fromEntries(report.results.map((r) => [r.repo, r.action]));
  assert.equal(actions["fixture-a"], "converge");
  assert.equal(actions["fixture-b"], "failed");
  assert.equal(actions["fixture-c"], "failed");
});

test("runSweepFromEnv drives runSweep against the real CURRENT_VERSION", async () => {
  // Finding 3: prior tests only ever drove the sweep against the
  // hardcoded fixture version V they pass in themselves — which is
  // 9.9.9, chosen so it can never equal the real package.json version
  // the CLI uses in production — and never went through
  // runSweepFromEnv's env -> OrgPropertiesClient -> runSweep path
  // (runSweepFromEnv takes no version argument at all — it reads
  // CURRENT_VERSION itself). runSweepFromEnv builds its own client
  // from GH_REPO_CONFIG_ORG/GH_REPO_CONFIG_TOKEN and defaults to the
  // global `fetch`, so drive it for real by substituting global.fetch
  // for the duration of this test. This is therefore the only test in
  // the file whose outcome tracks package.json at all, and the only
  // one a version bump can legitimately affect.
  //
  // The guard below pins no version literal, so the test holds at
  // whatever version package.json carries. It asserts only what the
  // fixture data below needs to mean anything: that fixture-behind's
  // "0.0.1" stamp is behind the real version. isBehind throws
  // outright if CURRENT_VERSION is not parseable X.Y.Z, so an empty or
  // corrupted package.json version fails here too. The other side of
  // the pair, fixture-current, carries CURRENT_STAMP, built from
  // CURRENT_VERSION and the org config file's hash rather than a
  // literal, so it tracks the bump by construction.
  // `test/version.test.js` pins CURRENT_VERSION === pkg.version.
  assert.equal(isBehind("0.0.1", CURRENT_VERSION), true);

  const originalFetch = global.fetch;
  const calls = [];
  // The analyses the stale-configuration deletion has removed.
  const deletedAnalyses = new Set();
  global.fetch = async (url, init = {}) => {
    const method = init.method ?? "GET";
    calls.push({ url, method, body: init.body });
    if (url.includes("/properties/schema/")) {
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({ default_value: "opt-in" }),
      };
    }
    if (url.includes("/properties/values") && method === "GET") {
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => [
          {
            repository_name: "fixture-behind",
            properties: [
              { property_name: "gh-repo-config-mode", value: "opt-in" },
              { property_name: "gh-repo-config-version", value: "0.0.1" },
            ],
          },
          {
            repository_name: "fixture-current",
            properties: [
              { property_name: "gh-repo-config-mode", value: "opt-in" },
              {
                property_name: "gh-repo-config-version",
                value: CURRENT_STAMP,
              },
            ],
          },
        ],
      };
    }
    if (url.includes("/properties/values") && method === "PATCH") {
      return { ok: true, status: 200, statusText: "OK", json: async () => ({}) };
    }
    // The merge pass lists the converger's own open PRs per managed repo
    // (its list carries no `head=` filter, unlike the writer's
    // findOpenPullRequest which does). fixture-behind's converge step
    // opens PR #1 this tick; return it to the merge pass so it can merge
    // it, letting fixture-behind clear the #16 ordering gate (file
    // convergence reaches the default branch this tick) so its ruleset
    // step runs and it gets stamped. The writer's own head-filtered list
    // returns [] so a fresh PR is created (not treated as pre-existing).
    if (url.includes("/fixture-behind/pulls?state=open") && !url.includes("head=")) {
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => [
          {
            number: 1,
            user: { login: "test-converger[bot]", type: "Bot" },
            head: { sha: "newcommit", ref: "gh-repo-config/converge" },
            base: { ref: "main" },
          },
        ],
      };
    }
    if (url.includes("/pulls?state=open")) {
      return { ok: true, status: 200, statusText: "OK", json: async () => [] };
    }
    // Merge pass: no required checks on the base branch (empty rules), so
    // the PR is mergeable outright; the merge PUT succeeds.
    if (url.includes("/rules/branches/main")) {
      return { ok: true, status: 200, statusText: "OK", json: async () => [] };
    }
    if (url.match(/\/pulls\/1\/merge$/) && method === "PUT") {
      return { ok: true, status: 200, statusText: "OK", json: async () => ({ merged: true }) };
    }
    // CodeQL default-setup convergence (issue #16): read reports
    // `configured`, so the converger PATCHes it to not-configured.
    if (url.includes("/code-scanning/default-setup") && method === "GET") {
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({ state: "configured", languages: ["actions"] }),
      };
    }
    if (url.includes("/code-scanning/default-setup") && method === "PATCH") {
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({ state: "not-configured" }),
      };
    }
    // Stale-configuration deletion: the shipped CodeQL
    // workflow is on the default branch, and default setup left a
    // two-analysis `/language:actions` configuration beside a third-party
    // tool's category, which survives.
    if (url.includes("/fixture-behind/contents/.github/workflows/codeql.yml")) {
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({
          type: "file",
          encoding: "base64",
          content: Buffer.from(SHIPPED_CODEQL_WORKFLOW).toString("base64"),
        }),
      };
    }
    if (url.includes("/code-scanning/analyses?") && method === "GET") {
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () =>
          [
            { id: 11, category: "/language:actions", deletable: true },
            { id: 12, category: "other-tool", deletable: true },
            { id: 10, category: "/language:actions", deletable: false },
          ].filter((a) => !deletedAnalyses.has(a.id)),
      };
    }
    if (url.endsWith("/code-scanning/analyses/11?confirm_delete") && method === "DELETE") {
      deletedAnalyses.add(11);
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({
          next_analysis_url: null,
          confirm_delete_url: "https://api.github.com/x/code-scanning/analyses/10?confirm_delete",
        }),
      };
    }
    if (url.endsWith("/code-scanning/analyses/10?confirm_delete") && method === "DELETE") {
      deletedAnalyses.add(10);
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({ next_analysis_url: null, confirm_delete_url: null }),
      };
    }
    // Label convergence: the repo has no such label, so it is created.
    if (url.endsWith(`/fixture-behind/labels/${DO_NOT_MERGE_LABEL}`) && method === "GET") {
      return { ok: false, status: 404, statusText: "Not Found", json: async () => ({}) };
    }
    if (url.endsWith("/fixture-behind/labels") && method === "POST") {
      return { ok: true, status: 201, statusText: "Created", json: async () => ({}) };
    }
    // Org installations: resolve both the converger and AUTOMERGE App
    // slugs to app_ids for the ruleset bypass actors, with the
    // PR-automation App granted everything its preflight requires.
    if (url.includes("/installations")) {
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({
          installations: [
            { app_id: 4319606, app_slug: "test-converger" },
            {
              app_id: 3835765,
              app_slug: DEFAULT_PR_AUTOMATION_IDENTITY.appName,
              permissions: PR_AUTOMATION_REQUIRED_PERMISSIONS,
            },
          ],
        }),
      };
    }
    if (url.endsWith("/apps/test-dependabot")) {
      return { ok: true, status: 200, statusText: "OK", json: async () => ({ id: 7770001 }) };
    }
    // Ruleset convergence: no existing ruleset, and no org ruleset governs,
    // so the converger creates both of its own.
    if (url.includes("/rulesets") && method === "GET" && !url.match(/\/rulesets\/\d+/)) {
      return { ok: true, status: 200, statusText: "OK", json: async () => [] };
    }
    if (url.includes("/rulesets") && method === "POST") {
      return {
        ok: true,
        status: 201,
        statusText: "Created",
        json: async () => ({ id: 42, name: JSON.parse(init.body).name }),
      };
    }
    // The real GHAS/merge-button settings-convergence step (issue #15)
    // also runs for the `converge`-decision repo. Serve its read-then-
    // write path: everything reads as not-yet-converged so every write
    // endpoint gets exercised (vulnerability-alerts, automated-security-
    // fixes, secret scanning + push protection + delegated bypass, and
    // the merge-button settings), and each write succeeds.
    if (url.includes("/vulnerability-alerts") && method === "GET") {
      return { ok: false, status: 404, statusText: "Not Found", json: async () => ({}) };
    }
    if (url.includes("/vulnerability-alerts") && method === "PUT") {
      return { ok: true, status: 204, statusText: "No Content", json: async () => ({}) };
    }
    if (url.includes("/automated-security-fixes") && method === "GET") {
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({ enabled: false, paused: false }),
      };
    }
    if (url.includes("/automated-security-fixes") && method === "PUT") {
      return { ok: true, status: 200, statusText: "OK", json: async () => ({}) };
    }
    // The real converge step (issue #14) runs for the `converge`-decision
    // repo (fixture-behind). Serve the git-data read+write path so
    // convergence completes (opening a PR of the rendered files) and the
    // repo is stamped. An empty target tree makes every desired file
    // "changed", so the write path exercises blobs/tree/commit/ref/PR.
    // This same bare-repo-object route also serves RepoSettingsClient's
    // read (security_and_analysis + merge-button state) and its PATCH
    // writes (secret scanning, push-protection bypass, merge-button).
    // The community-file seed lookup (issue #90) reads the org's
    // `.github` repo once for the whole sweep; an org without one 404s
    // every path, which seeds nothing and is not a failure.
    // Neither managed repo carries a settings file, which 404s the same way.
    if (
      (url.includes("/repos/TheVoskamps/.github/contents/") ||
        url.endsWith("/contents/.github/gh-repo-config.json")) &&
      method === "GET"
    ) {
      return { ok: false, status: 404, statusText: "Not Found", json: async () => ({}) };
    }
    // The due check reads each managed repo's default branch and file list.
    if (url.endsWith("/fixture-current/git/trees/heads%2Fmain?recursive=1")) {
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => currentTree("TheVoskamps", "fixture-current"),
      };
    }
    if (/\/repos\/TheVoskamps\/fixture-(behind|current)$/.test(url) && method === "GET") {
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({ default_branch: "main" }),
      };
    }
    if (url.endsWith("/repos/TheVoskamps/fixture-behind") && method === "PATCH") {
      return { ok: true, status: 200, statusText: "OK", json: async () => ({}) };
    }
    if (url.includes("/git/ref/heads/main")) {
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({ object: { sha: "basecommit" } }),
      };
    }
    // No work branch yet, so the write path creates it.
    if (url.includes("/git/ref/heads/gh-repo-config/converge") && method === "GET") {
      return { ok: false, status: 404, statusText: "Not Found", json: async () => ({}) };
    }
    if (/\/fixture-behind\/git\/trees\/(basecommit|heads%2Fmain)\?/.test(url)) {
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({ tree: [], truncated: false }),
      };
    }
    if (url.includes("/git/blobs") && method === "POST") {
      return {
        ok: true,
        status: 201,
        statusText: "Created",
        json: async () => ({ sha: "newblob" }),
      };
    }
    if (url.includes("/git/trees") && method === "POST") {
      return {
        ok: true,
        status: 201,
        statusText: "Created",
        json: async () => ({ sha: "newtree" }),
      };
    }
    if (url.includes("/git/commits") && method === "POST") {
      return {
        ok: true,
        status: 201,
        statusText: "Created",
        json: async () => ({ sha: "newcommit" }),
      };
    }
    if (url.includes("/git/refs") && (method === "POST" || method === "PATCH")) {
      return { ok: true, status: 200, statusText: "OK", json: async () => ({}) };
    }
    if (url.includes("/pulls") && method === "POST") {
      return {
        ok: true,
        status: 201,
        statusText: "Created",
        json: async () => ({
          number: 1,
          html_url: "https://example/pr/1",
          head: { ref: "gh-repo-config/converge" },
        }),
      };
    }
    throw new Error(`unexpected fetch: ${method} ${url}`);
  };

  try {
    const report = await runSweepFromEnv({
      GH_REPO_CONFIG_ORG: "TheVoskamps",
      GH_REPO_CONFIG_TOKEN: "test-token",
      GH_REPO_CONFIG_APP_SLUG: "test-converger",
      GH_REPO_CONFIG_FILE: ORG_CONFIG_FILE,
    });

    assert.equal(report.version, CURRENT_VERSION);
    // fixture-behind converges (file PR #1 opened), the merge pass merges
    // PR #1 this tick, so it clears the #16 ordering gate and its ruleset
    // step runs — leaving it stamp-eligible. Nothing is deferred.
    assert.deepEqual(report.converged, ["fixture-behind"]);
    assert.deepEqual(report.stamped, ["fixture-behind"]);
    assert.deepEqual(report.rulesetDeferred, []);
    assert.deepEqual(report.failed, []);
    assert.equal(report.skippedCurrent, 1); // fixture-current, already at CURRENT_VERSION
    // The due check of a repo makes one read of its default branch's name and
    // one of its file list, and reads no blob.
    assert.deepEqual(
      calls
        .filter((c) => /\/fixture-current(\/git\/.*)?$/.test(c.url))
        .map((c) => [c.method, c.url.slice(c.url.indexOf("fixture-current"))]),
      [
        ["GET", "fixture-current"],
        ["GET", "fixture-current/git/trees/heads%2Fmain?recursive=1"],
      ],
    );
    assert.ok(calls.some((c) => c.method === "PATCH"));
    // The only org-level property writes are the two stamps: the version
    // cleared before the converge, then both written together. No schema
    // write, and no value write of any other property.
    const propertyWrites = calls.filter(
      (c) => c.url.includes("/properties/") && c.method !== "GET",
    );
    assert.ok(propertyWrites.every((c) => c.url.includes("/properties/values")));
    assert.deepEqual(
      propertyWrites.map((c) => JSON.parse(c.body).properties.map((p) => p.property_name)),
      [["gh-repo-config-version"], ["gh-repo-config-version", "gh-repo-config-repo-file-hash"]],
    );
    // Both schema defaults are read.
    assert.ok(calls.some((c) => c.url.endsWith("/properties/schema/gh-repo-config-mode")));
    assert.ok(
      calls.some((c) => c.url.endsWith("/properties/schema/gh-repo-config-private-code-security")),
    );
    // The PR-automation preflight and the ruleset bypass actors share
    // one installations read.
    assert.equal(calls.filter((c) => c.url.includes("/installations")).length, 1);
    // The merge pass merged fixture-behind's converger PR #1 this tick.
    assert.equal(report.merged.length, 1);
    assert.equal(report.merged[0].pr.number, 1);
    assert.deepEqual(report.awaitingChecks, []);

    // CodeQL default-setup was `configured` → driven to not-configured.
    assert.equal(report.defaultSetupResults.length, 1);
    assert.equal(report.defaultSetupResults[0].repo, "fixture-behind");
    assert.equal(report.defaultSetupResults[0].result.outcome, "changed");
    // Its stale configurations are deleted. fixture-current, stamped and so
    // not converged, is still read, and its default setup is `configured`.
    assert.deepEqual(report.staleConfigurationsResults, [
      { repo: "fixture-behind", result: { deleted: ["/language:actions"] } },
      {
        repo: "fixture-current",
        result: {
          deleted: [],
          skipped: "default setup is configured, and the deletion requires not-configured",
        },
      },
    ]);
    assert.ok(!calls.some((c) => c.method === "DELETE" && c.url.endsWith("/analyses/12")));

    // The label was absent, so it was created on the one due repo.
    assert.deepEqual(report.labelResults, [
      { repo: "fixture-behind", result: { label: DO_NOT_MERGE_LABEL, outcome: "created" } },
    ]);
    assert.equal(calls.filter((c) => c.method === "POST" && c.url.endsWith("/labels")).length, 1);

    // protect-main ruleset: no existing/org ruleset → created, with both
    // Apps resolved to bypass actors.
    assert.equal(report.rulesetResults.length, 1);
    assert.equal(report.rulesetResults[0].repo, "fixture-behind");
    assert.equal(report.rulesetResults[0].result.outcome, "created");
    assert.equal(report.rulesetResults[0].result.uninstalledApps, undefined);
    assert.deepEqual(report.automergeRulesetResults, [
      { repo: "fixture-behind", result: { outcome: "created" } },
    ]);

    // Finding: runSweepFromEnv's converge callback must not discard the
    // ConvergeResult — the real convergeRepoFiles() write path opened a
    // PR for fixture-behind (an empty target tree makes every desired
    // file "changed"), and that outcome must surface in the report.
    assert.equal(report.convergeResults.length, 1);
    assert.equal(report.convergeResults[0].repo, "fixture-behind");
    const convergeResult = report.convergeResults[0].result;
    assert.equal(convergeResult.noop, false);
    assert.ok(convergeResult.changed.length > 0);
    assert.equal(convergeResult.pullRequest.number, 1);
    assert.equal(convergeResult.pullRequest.url, "https://example/pr/1");
    assert.equal(convergeResult.pullRequest.updated, false);

    // The real convergeGhasSettings() write path also ran for
    // fixture-behind and its outcome surfaces in the report.
    assert.equal(report.ghasResults.length, 1);
    assert.equal(report.ghasResults[0].repo, "fixture-behind");
    const ghasResult = report.ghasResults[0].result;
    assert.equal(ghasResult.noop, false);
    assert.ok(ghasResult.results.some((r) => r.outcome === "changed"));
  } finally {
    global.fetch = originalFetch;
  }
});

test("runSweepFromEnv requires GH_REPO_CONFIG_APP_SLUG", async () => {
  await assert.rejects(
    () =>
      runSweepFromEnv({
        GH_REPO_CONFIG_ORG: "TheVoskamps",
        GH_REPO_CONFIG_TOKEN: "test-token",
      }),
    /GH_REPO_CONFIG_APP_SLUG is required/,
  );
});

/**
 * Run `runSweepFromEnv` against an org whose installations response is
 * `installations`, recording every call. Resolves to the sweep's
 * rejection as `error`, or `undefined` when it completed, together with
 * the recorded `calls`. Any call past the installations read throws from
 * the fake `fetch`, so it lands in `calls` and the returned `error`
 * names that call rather than a permission shortfall.
 */
async function sweepAgainstInstallations(installations, extraEnv = {}) {
  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? "GET" });
    if (url.includes("/installations")) {
      return { ok: true, status: 200, statusText: "OK", json: async () => ({ installations }) };
    }
    throw new Error(`the sweep went past the preflight: ${init.method ?? "GET"} ${url}`);
  };
  try {
    const outcome = await runSweepFromEnv({
      GH_REPO_CONFIG_ORG: "TheVoskamps",
      GH_REPO_CONFIG_TOKEN: "test-token",
      GH_REPO_CONFIG_APP_SLUG: "test-converger",
      GH_REPO_CONFIG_FILE: ORG_CONFIG_FILE,
      ...extraEnv,
    }).then(
      () => ({ error: undefined }),
      (error) => ({ error }),
    );
    return { ...outcome, calls };
  } finally {
    global.fetch = originalFetch;
  }
}

test("the PR-automation preflight fails the sweep before any repo is read or converged", async () => {
  const { issues: _absent, ...grant } = PR_AUTOMATION_REQUIRED_PERMISSIONS;
  const { error, calls } = await sweepAgainstInstallations([
    { app_id: 4319606, app_slug: "test-converger" },
    { app_id: 3835765, app_slug: DEFAULT_PR_AUTOMATION_IDENTITY.appName, permissions: grant },
  ]);
  assert.ok(error, "the sweep must throw");
  assert.match(error.message, /issues: none \(need write\)/);
  assert.match(
    error.message,
    new RegExp(`${DEFAULT_PR_AUTOMATION_IDENTITY.appName} on TheVoskamps`),
  );
  assert.deepEqual(
    calls.map((c) => c.url.replace(/\?.*/, "")),
    ["https://api.github.com/orgs/TheVoskamps/installations"],
  );
});

test("the PR-automation preflight fails the sweep when the App is not installed", async () => {
  const { error, calls } = await sweepAgainstInstallations([
    { app_id: 4319606, app_slug: "test-converger" },
  ]);
  assert.ok(error, "the sweep must throw");
  assert.match(
    error.message,
    new RegExp(`${DEFAULT_PR_AUTOMATION_IDENTITY.appName} is not installed on TheVoskamps`),
  );
  assert.equal(calls.length, 1);
});

test("the PR-automation preflight runs and fails under dry run", async () => {
  const { error, calls } = await sweepAgainstInstallations(
    [
      {
        app_id: 3835765,
        app_slug: DEFAULT_PR_AUTOMATION_IDENTITY.appName,
        permissions: { ...PR_AUTOMATION_REQUIRED_PERMISSIONS, contents: "read" },
      },
    ],
    { GH_REPO_CONFIG_DRY_RUN: "true" },
  );
  assert.ok(error, "the sweep must throw under dry run too");
  assert.match(error.message, /contents: read \(need write\)/);
  assert.equal(calls.length, 1);
});

test("the merge pass runs over every managed repo independent of the skip decision", async () => {
  const client = fakeClient({
    defaultMode: "opt-out",
    repos: [
      { repo: "fixture-current", mode: "opt-in", version: V }, // skip-current, but may still have an open PR
    ],
  });

  const mergeCalls = [];
  const mergeClient = {
    listOwnOpenPullRequests: async (org, repo, appSlug) => {
      mergeCalls.push({ org, repo, appSlug });
      return [
        {
          number: 7,
          headSha: "abc123",
          headRef: "converger/work",
          baseRef: "main",
          authorLogin: "test-converger[bot]",
          authorType: "Bot",
        },
      ];
    },
    evaluateAndMerge: async (org, repo, pr) => ({
      pr,
      outcome: "merged",
      checks: [{ context: "ci", state: "green" }],
      reason: "all required checks green, merged",
    }),
  };

  const report = await runSweep(client, "TheVoskamps", V, {
    log: () => {},
    mergeClient,
    appSlug: "test-converger",
  });

  assert.equal(report.skippedCurrent, 1);
  assert.deepEqual(mergeCalls, [
    { org: "TheVoskamps", repo: "fixture-current", appSlug: "test-converger" },
  ]);
  assert.equal(report.merged.length, 1);
  assert.equal(report.merged[0].pr.number, 7);
  assert.deepEqual(report.awaitingChecks, []);
});

test("the merge pass never probes an unmanaged (skip-unmanaged) repo", async () => {
  const client = fakeClient({
    defaultMode: "opt-out",
    repos: [
      { repo: "fixture-opt-out", mode: "opt-out", version: undefined }, // skip-unmanaged
      { repo: "fixture-opt-in", mode: "opt-in", version: V }, // skip-current, managed
    ],
  });

  const mergeCalls = [];
  const mergeClient = {
    listOwnOpenPullRequests: async (org, repo) => {
      mergeCalls.push(repo);
      return [];
    },
    evaluateAndMerge: async () => {
      throw new Error("should not be called — no PRs returned");
    },
  };

  const report = await runSweep(client, "TheVoskamps", V, {
    log: () => {},
    mergeClient,
    appSlug: "test-converger",
  });

  assert.equal(report.skippedUnmanaged, 1);
  // Scope is explicit in the iteration itself, not incidental to the
  // author filter: the unmanaged repo's name never even reaches
  // listOwnOpenPullRequests.
  assert.deepEqual(mergeCalls, ["fixture-opt-in"]);
});

test("the merge pass merges every currently-green converger PR on a repo, with no cap", async () => {
  const client = fakeClient({
    defaultMode: "opt-out",
    repos: [{ repo: "fixture-opt-in", mode: "opt-in", version: V }],
  });

  const openPrs = [1, 2, 3].map((number) => ({
    number,
    headSha: `sha${number}`,
    headRef: `converger/work-${number}`,
    baseRef: "main",
    authorLogin: "test-converger[bot]",
    authorType: "Bot",
  }));
  const evaluated = [];
  const mergeClient = {
    listOwnOpenPullRequests: async () => openPrs,
    evaluateAndMerge: async (org, repo, pr) => {
      evaluated.push(pr.number);
      return {
        pr,
        outcome: "merged",
        checks: [{ context: "ci", state: "green" }],
        reason: "all required checks green, merged",
      };
    },
  };

  const report = await runSweep(client, "TheVoskamps", V, {
    log: () => {},
    mergeClient,
    appSlug: "test-converger",
  });

  assert.deepEqual(evaluated, [1, 2, 3]);
  assert.deepEqual(
    report.merged.map((m) => m.pr.number),
    [1, 2, 3],
  );
  assert.deepEqual(report.awaitingChecks, []);
});

test("a blocked merge outcome is reported as awaitingChecks, not failed", async () => {
  const client = fakeClient({
    defaultMode: "opt-out",
    repos: [{ repo: "fixture-a", mode: "opt-in", version: V }],
  });

  const openPr = {
    number: 1,
    headSha: "sha1",
    headRef: "converger/work",
    baseRef: "main",
    authorLogin: "test-converger[bot]",
    authorType: "Bot",
  };
  const mergeClient = {
    listOwnOpenPullRequests: async () => [openPr],
    evaluateAndMerge: async () => ({
      pr: openPr,
      outcome: "blocked",
      checks: [{ context: "ci", state: "red" }],
      reason: "required check(s) red: ci",
    }),
  };

  const report = await runSweep(client, "TheVoskamps", V, {
    log: () => {},
    mergeClient,
    appSlug: "test-converger",
  });

  assert.deepEqual(report.merged, []);
  assert.equal(report.awaitingChecks.length, 1);
  assert.equal(report.awaitingChecks[0].outcome, "blocked");
  // Not a sweep failure — an open-awaiting-checks PR is not `failed`.
  assert.deepEqual(report.failed, []);
});

test("appSlug is required when mergeClient is supplied", async () => {
  const client = fakeClient({
    defaultMode: "opt-out",
    repos: [],
  });
  await assert.rejects(
    () =>
      runSweep(client, "TheVoskamps", V, {
        log: () => {},
        mergeClient: { listOwnOpenPullRequests: async () => [] },
      }),
    /appSlug is required/,
  );
});

test("an unexpected merge-pass error on one repo is isolated: it's recorded as failed, and other repos still get merged", async () => {
  const client = fakeClient({
    defaultMode: "opt-out",
    repos: [
      { repo: "fixture-a", mode: "opt-in", version: V },
      { repo: "fixture-b", mode: "opt-in", version: V },
      { repo: "fixture-c", mode: "opt-in", version: V },
    ],
  });

  const openPr = (n) => ({
    number: n,
    headSha: `sha${n}`,
    headRef: "converger/work",
    baseRef: "main",
    authorLogin: "test-converger[bot]",
    authorType: "Bot",
  });

  const listCalls = [];
  const mergeClient = {
    listOwnOpenPullRequests: async (org, repo) => {
      listCalls.push(repo);
      if (repo === "fixture-b") {
        // Simulate a transient GitHub error (e.g. a 500) while listing
        // fixture-b's PRs — this must not abort the merge pass for
        // fixture-c, which comes after it in iteration order.
        throw new Error("simulated 500 from list-PRs");
      }
      return [openPr(repo === "fixture-a" ? 1 : 3)];
    },
    evaluateAndMerge: async (org, repo, pr) => ({
      pr,
      outcome: "merged",
      checks: [{ context: "ci", state: "green" }],
      reason: "all required checks green, merged",
    }),
  };

  const logs = [];
  const report = await runSweep(client, "TheVoskamps", V, {
    log: (m) => logs.push(m),
    mergeClient,
    appSlug: "test-converger",
  });

  // All three repos were attempted — the error on fixture-b did not
  // short-circuit the loop before fixture-c was reached.
  assert.deepEqual(listCalls, ["fixture-a", "fixture-b", "fixture-c"]);

  // fixture-a and fixture-c still got their merge pass and are merged.
  assert.deepEqual(report.merged.map((m) => m.pr.number).sort(), [1, 3]);
  assert.deepEqual(report.awaitingChecks, []);

  // fixture-b is recorded as failed, not silently dropped.
  assert.deepEqual(report.failed, ["fixture-b"]);
  const fixtureBResult = report.results.find((r) => r.repo === "fixture-b");
  assert.equal(fixtureBResult.action, "failed");
  assert.match(fixtureBResult.reason, /merge pass failed/);
  assert.match(fixtureBResult.reason, /simulated 500 from list-PRs/);

  // fixture-a and fixture-c are not marked failed.
  assert.equal(report.results.find((r) => r.repo === "fixture-a").action, "skip-current");
  assert.equal(report.results.find((r) => r.repo === "fixture-c").action, "skip-current");

  assert.ok(logs.some((l) => l.includes("fixture-b: merge pass failed")));
});

test("dryRun is passed through to evaluateAndMerge so the merge pass never issues a merge", async () => {
  const client = fakeClient({
    defaultMode: "opt-out",
    repos: [{ repo: "fixture-a", mode: "opt-in", version: "0.1.0" }],
  });

  const dryRunFlags = [];
  const openPr = {
    number: 3,
    headSha: "sha3",
    headRef: "converger/work",
    baseRef: "main",
    authorLogin: "test-converger[bot]",
    authorType: "Bot",
  };
  const mergeClient = {
    listOwnOpenPullRequests: async () => [openPr],
    listChangedFiles: async () => [],
    evaluateAndMerge: async (org, repo, pr, dryRun) => {
      dryRunFlags.push(dryRun);
      return {
        pr,
        outcome: "merged",
        checks: [],
        reason: "[dry-run] all required checks green, would merge",
      };
    },
  };

  const report = await runSweep(client, "TheVoskamps", V, {
    dryRun: true,
    log: () => {},
    mergeClient,
    appSlug: "test-converger",
  });

  assert.deepEqual(dryRunFlags, [true]);
  assert.equal(report.merged.length, 1);
  assert.deepEqual(report.stamped, []); // dryRun symmetry with stamping
});

// An open PR of the converger's, as GitHub lists it, plus the `mergeable`
// and `workflow` that `cleanupOrg` settles it by.
const openPr = ({ number, branch, base = "main", draft = false, mergeable = true, workflow }) => ({
  number,
  user: { login: "test-converger[bot]", type: "Bot" },
  head: { sha: `head-${number}`, ref: branch },
  base: { ref: base },
  draft,
  mergeable,
  workflow,
});

// The PR on the converge's own work branch, which lands the shipped workflow.
const CONVERGE_PR = { number: 1, branch: CONVERGE_BRANCH, workflow: true };

// The number of the PR a converge opens.
const OPENED = 9;

// The stale `/language:*` CodeQL configuration cleanup, driven through the
// real default-setup step and deletion against an in-memory GitHub. Unless
// its entry in `repos` sets them otherwise, a repo is behind (`version`),
// has default setup `not-configured` (`defaultSetup`), and carries the
// shipped workflow (`workflow`). Each holds one `/language:go` analysis, 9.
// `workflow` can also be other content for the file, or `false` for none.
// `override` answers a request in place of that state, `sticky` keeps the
// analysis listed after its deletion, and `clearFails` rejects the clearing
// of the repo's old stamp. `prs` are the converger's open PRs, newest first,
// settled by the real merge client: merging one leaves its `workflow` on its
// `base`, or the file untouched when it has none, and one that is not
// `mergeable` is refused; a `mergeable` of `null` is one GitHub has yet to
// compute, which a merge call goes through on. The default branch requires the checks in
// `required`, which never report. `opens`, when given, are the fields of the
// PR the converge of a repo with none on its work branch opens.
// `convergeFails` has that converge throw. `stampError`, when given, is what
// the stamp write rejects with.
// The state outlives a sweep, stamps included, so `sweep` can run again.
function cleanupOrg(repos, { stampError } = {}) {
  const events = [];
  const logs = [];
  const state = new Map(
    repos.map((r) => [
      r.repo,
      {
        mode: "opt-in",
        version: "0.1.0",
        defaultSetup: "not-configured",
        workflow: true,
        listed: true,
        required: [],
        ...r,
        prs: (r.prs ?? []).map(openPr),
      },
    ]),
  );
  const answer = (status, body = {}) => ({
    ok: status < 300,
    status,
    statusText: String(status),
    json: async () => body,
    text: async () => JSON.stringify(body),
  });
  const doFetch = async (url, init = {}) => {
    const method = init.method ?? "GET";
    const [, repo, path] = /^https:\/\/api\/repos\/O\/([^/]+)(.*)$/.exec(url);
    const at = state.get(repo);
    const overridden = at.override?.(method, path);
    if (overridden !== undefined) return answer(...overridden);
    if (path === "") return answer(200, { default_branch: "main" });
    if (path.startsWith("/contents/.github/workflows/codeql.yml?ref=")) {
      const merge = /ref=merge-(\d+)$/.exec(path);
      const pr = merge && at.prs.find((p) => p.number === Number(merge[1]));
      const workflow = pr?.workflow ?? at.workflow;
      if (workflow === false) return answer(404);
      const text = workflow === true ? SHIPPED_CODEQL_WORKFLOW : workflow;
      const content = Buffer.from(text).toString("base64");
      return answer(200, { type: "file", encoding: "base64", content });
    }
    if (path.startsWith("/pulls?")) return answer(200, at.prs);
    if (path === "/rules/branches/main") {
      const required_status_checks = at.required.map((context) => ({ context }));
      return answer(200, [
        { type: "required_status_checks", parameters: { required_status_checks } },
      ]);
    }
    if (path.startsWith("/rules/branches/")) return answer(200, []);
    if (/^\/commits\/[^/]+\/check-runs/.test(path)) return answer(200, { check_runs: [] });
    if (/^\/commits\/[^/]+\/status$/.test(path)) return answer(200, { statuses: [] });
    const files = /^\/pulls\/(\d+)\/files\?/.exec(path);
    if (files) {
      const pr = at.prs.find((p) => p.number === Number(files[1]));
      const filename = pr.workflow === undefined ? "README.md" : ".github/workflows/codeql.yml";
      return answer(200, [{ filename }]);
    }
    const pull = /^\/pulls\/(\d+)(\/merge)?$/.exec(path);
    if (pull) {
      const pr = at.prs.find((p) => p.number === Number(pull[1]));
      if (!pull[2]) {
        return answer(200, {
          mergeable: pr.mergeable,
          merge_commit_sha: pr.mergeable ? `merge-${pr.number}` : null,
        });
      }
      if (pr.mergeable === false) return answer(405);
      events.push(`merge ${repo}`);
      at.prs = at.prs.filter((p) => p !== pr);
      if (pr.base.ref === "main" && pr.workflow !== undefined) {
        at.workflow = pr.workflow;
        // Every other PR changing the file was based on what this replaced.
        for (const other of at.prs) {
          if (other.base.ref === "main" && other.workflow !== undefined) other.mergeable = false;
        }
      }
      return answer(200, { merged: true });
    }
    if (path === "/code-scanning/default-setup") {
      if (method === "PATCH") at.defaultSetup = "not-configured";
      return answer(200, { state: at.defaultSetup });
    }
    if (path.startsWith("/code-scanning/analyses?")) {
      return answer(200, at.listed ? [{ id: 9, category: "/language:go", deletable: true }] : []);
    }
    if (path === "/code-scanning/analyses/9?confirm_delete" && method === "DELETE") {
      events.push(`delete ${repo}`);
      if (!at.sticky) at.listed = false;
      return answer(200, { next_analysis_url: null, confirm_delete_url: null });
    }
    throw new Error(`unexpected fetch: ${method} ${url}`);
  };
  const codeScanning = new CodeScanningClient({
    token: "t",
    apiBase: "https://api",
    fetch: doFetch,
  });
  const client = fakeClient({
    defaultMode: "opt-out",
    repos: [...state.values()],
    stampVersionImpl: async (names, version) => {
      if (stampError !== undefined) throw stampError;
      for (const name of names) {
        state.get(name).version = version;
        events.push(`stamp ${name}`);
      }
    },
  });
  client.clearVersion = async (repo) => {
    if (state.get(repo).clearFails) throw new Error("Failed to clear: 500");
    events.push(`clear ${repo}`);
  };
  const mergeClient = new MergeClient({
    token: "t",
    apiBase: "https://api",
    fetch: doFetch,
    sleep: async () => {},
  });
  // The converge's outcome in the shape `convergeRepoFiles` returns it.
  const converge = (at, dryRun) => {
    if (at.convergeFails) throw new Error("converge failed");
    const changed = [".github/workflows/codeql.yml"];
    let pr = at.prs.find((p) => p.head.ref === CONVERGE_BRANCH);
    if (pr === undefined && at.opens === undefined) return { noop: true, changed: [] };
    if (pr === undefined) {
      pr = openPr({ ...CONVERGE_PR, number: OPENED, ...at.opens });
      if (dryRun) {
        return { noop: false, changed, newPullRequest: { baseRef: "main", draft: pr.draft } };
      }
      at.prs.unshift(pr);
    }
    const { number, draft } = pr;
    return { noop: false, changed, pullRequest: { number, url: "u", headSha: pr.head.sha, draft } };
  };
  const sweep = (options = {}) => {
    const dryRun = options.dryRun ?? false;
    return runSweep(client, "O", V, {
      log: (line) => logs.push(line),
      mergeClient,
      appSlug: "test-converger",
      converge: (repo) => converge(state.get(repo), dryRun),
      convergeDefaultSetup: (repo) => convergeDefaultSetup(codeScanning, "O", repo, dryRun),
      deleteStaleConfigurations: (repo, confirmed, previewedMerges) =>
        deleteStaleConfigurations(codeScanning, "O", repo, dryRun, confirmed, { previewedMerges }),
      convergeRuleset: (repo) => {
        events.push(`ruleset ${repo}`);
      },
      ...options,
    });
  };
  return { events, logs, state, sweep };
}

const onList = (method, path) => path.startsWith("/code-scanning/analyses?");
const onDelete = (method) => method === "DELETE";
const onDefaultSetup = (verb) => (method, path) =>
  method === verb && path === "/code-scanning/default-setup";
const deletionsIn = (events) => events.filter((e) => e.startsWith("delete "));

for (const [name, matches] of [
  ["stale-analysis list", onList],
  ["stale-analysis delete", onDelete],
  ["default branch read", (method, path) => path === ""],
  ["workflow read", (method, path) => path.startsWith("/contents/")],
]) {
  test(`a non-ok status from the ${name} is a warning, and the repo is stamped`, async () => {
    const { logs, sweep } = cleanupOrg([
      {
        repo: "fixture-a",
        override: (...request) =>
          matches(...request) ? [400, { message: "Refused." }] : undefined,
      },
    ]);

    const report = await sweep();

    assert.deepEqual(report.stamped, ["fixture-a"]);
    assert.deepEqual(report.failed, []);
    const [{ repo, result }] = report.staleConfigurationsResults;
    assert.equal(repo, "fixture-a");
    assert.match(result.warning, /: 400 400: \{"message":"Refused\."\}$/);
    assert.ok(logs.some((l) => l.startsWith("  fixture-a: ") && l.includes(result.warning)));
  });

  test(`a failed request on the ${name} is a warning, and the repo is stamped`, async () => {
    const { sweep } = cleanupOrg([
      {
        repo: "fixture-a",
        override: (...request) => {
          if (matches(...request)) throw new TypeError("fetch failed");
        },
      },
    ]);

    const report = await sweep();

    assert.deepEqual(report.stamped, ["fixture-a"]);
    assert.deepEqual(report.failed, []);
    assert.deepEqual(report.staleConfigurationsResults, [
      { repo: "fixture-a", result: { deleted: [], warning: "fetch failed" } },
    ]);
  });
}

test("an analysis still deletable after its deletion is a warning naming it and its category, and the repo is stamped", async () => {
  const { logs, sweep } = cleanupOrg([{ repo: "fixture-a", sticky: true }]);

  const report = await sweep();

  const warning = "analysis 9 in /language:go is still deletable after its deletion";
  assert.deepEqual(report.stamped, ["fixture-a"]);
  assert.deepEqual(report.converged, ["fixture-a"]);
  assert.deepEqual(report.failed, []);
  assert.deepEqual(report.staleConfigurationsResults, [
    { repo: "fixture-a", result: { deleted: [], warning } },
  ]);
  assert.ok(logs.some((l) => l.startsWith("  fixture-a: ") && l.includes(warning)));
});

for (const status of [403, 404]) {
  for (const [name, matches, skipped] of [
    ["analyses list", onList, `code scanning analyses unavailable (${status})`],
    ["delete", onDelete, `code scanning analysis deletion unavailable (${status}) at /language:go`],
  ]) {
    test(`a ${status} from the ${name} is a skipped cleanup, and the repo is stamped`, async () => {
      const { sweep } = cleanupOrg([
        {
          repo: "fixture-a",
          override: (...request) => (matches(...request) ? [status] : undefined),
        },
      ]);

      const report = await sweep();

      assert.deepEqual(report.stamped, ["fixture-a"]);
      assert.deepEqual(report.failed, []);
      assert.deepEqual(report.staleConfigurationsResults, [
        { repo: "fixture-a", result: { deleted: [], skipped } },
      ]);
    });
  }
}

test("a repo whose codeql.yml merges in the merge pass has its stale configurations deleted in that sweep", async () => {
  const { events, sweep } = cleanupOrg([
    { repo: "fixture-a", prs: [CONVERGE_PR], workflow: false },
  ]);

  const report = await sweep();

  assert.deepEqual(events, [
    "clear fixture-a",
    "merge fixture-a",
    "ruleset fixture-a",
    "stamp fixture-a",
    "delete fixture-a",
  ]);
  assert.deepEqual(report.staleConfigurationsResults, [
    { repo: "fixture-a", result: { deleted: ["/language:go"] } },
  ]);
});

test("a cleanup error after a converger PR merges is a warning, and the repo is stamped", async () => {
  const { sweep } = cleanupOrg([
    {
      repo: "fixture-a",
      prs: [CONVERGE_PR],
      workflow: false,
      override: (...request) => (onList(...request) ? [500] : undefined),
    },
  ]);

  const report = await sweep();

  assert.equal(report.merged.length, 1);
  assert.deepEqual(report.stamped, ["fixture-a"]);
  assert.deepEqual(report.failed, []);
  assert.match(report.staleConfigurationsResults[0].result.warning, /500/);
});

test("a repo stamped current has its stale configurations deleted and its stamps left in place", async () => {
  const { events, state, sweep } = cleanupOrg([{ repo: "fixture-current", version: V }]);

  const report = await sweep();

  assert.equal(report.skippedCurrent, 1);
  // Neither a stamp write nor a clear.
  assert.deepEqual(events, ["delete fixture-current"]);
  assert.equal(state.get("fixture-current").version, V);
  assert.deepEqual(report.staleConfigurationsResults, [
    { repo: "fixture-current", result: { deleted: ["/language:go"] } },
  ]);
});

test("a cleanup that fails is attempted again by the next sweep, on the repo by then stamped", async () => {
  const { events, state, sweep } = cleanupOrg([
    { repo: "fixture-a", override: (...request) => (onDelete(...request) ? [400] : undefined) },
  ]);

  const first = await sweep();
  assert.match(first.staleConfigurationsResults[0].result.warning, /400/);
  assert.deepEqual(first.stamped, ["fixture-a"]);

  // Still failing: the warning recurs.
  const second = await sweep();
  assert.equal(second.skippedCurrent, 1);
  assert.match(second.staleConfigurationsResults[0].result.warning, /400/);
  assert.deepEqual(second.failed, []);

  delete state.get("fixture-a").override;
  const third = await sweep();
  assert.deepEqual(third.staleConfigurationsResults, [
    { repo: "fixture-a", result: { deleted: ["/language:go"] } },
  ]);
  assert.deepEqual(deletionsIn(events), ["delete fixture-a"]);
});

test("a stamped repo whose default setup is configured keeps its analyses", async () => {
  const { events, state, sweep } = cleanupOrg([
    { repo: "fixture-current", version: V, defaultSetup: "configured" },
  ]);

  const report = await sweep();

  assert.deepEqual(events, []);
  assert.equal(state.get("fixture-current").defaultSetup, "configured");
  assert.match(report.staleConfigurationsResults[0].result.skipped, /default setup is configured/);
  assert.equal(report.staleConfigurationsResults[0].result.warning, undefined);
});

for (const status of [403, 404]) {
  test(`a ${status} on a stamped repo's default-setup read is a skipped cleanup with no warning`, async () => {
    const { events, sweep } = cleanupOrg([
      {
        repo: "fixture-current",
        version: V,
        override: (...request) => (onDefaultSetup("GET")(...request) ? [status] : undefined),
      },
    ]);

    const report = await sweep();

    assert.deepEqual(events, []);
    assert.deepEqual(report.failed, []);
    assert.deepEqual(report.staleConfigurationsResults, [
      {
        repo: "fixture-current",
        result: { deleted: [], skipped: `code scanning unavailable (${status})` },
      },
    ]);
  });
}

test("a 500 on a stamped repo's default-setup read is a warning that does not fail it", async () => {
  const { events, sweep } = cleanupOrg([
    {
      repo: "fixture-current",
      version: V,
      override: (...request) => (onDefaultSetup("GET")(...request) ? [500] : undefined),
    },
  ]);

  const report = await sweep();

  assert.deepEqual(events, []);
  assert.deepEqual(report.failed, []);
  assert.match(report.staleConfigurationsResults[0].result.warning, /default-setup.*500/);
});

for (const verb of ["GET", "PATCH"]) {
  test(`a 500 on a due repo's default-setup ${verb} fails the repo, unstamped, and deletes nothing`, async () => {
    const { events, sweep } = cleanupOrg([
      {
        repo: "fixture-a",
        defaultSetup: "configured",
        override: (...request) => (onDefaultSetup(verb)(...request) ? [500] : undefined),
      },
    ]);

    const report = await sweep();

    assert.deepEqual(report.failed, ["fixture-a"]);
    assert.match(report.results[0].reason, /default-setup convergence failed: .*500/);
    assert.deepEqual(report.stamped, []);
    assert.deepEqual(deletionsIn(events), []);
  });
}

test("a repo without the shipped CodeQL workflow keeps its analyses, due or stamped", async () => {
  const { events, sweep } = cleanupOrg([
    { repo: "fixture-due", workflow: false },
    { repo: "fixture-current", version: V, workflow: false },
  ]);

  const report = await sweep();

  assert.deepEqual(deletionsIn(events), []);
  for (const { result } of report.staleConfigurationsResults) {
    assert.match(result.skipped, /codeql-required/);
  }
});

test("a dry run deletes nothing and names what it would delete, on due and stamped repos alike", async () => {
  const { events, logs, sweep } = cleanupOrg([
    { repo: "fixture-due" },
    // The real run would PATCH this one to not-configured before deleting.
    { repo: "fixture-configured", defaultSetup: "configured" },
    { repo: "fixture-current", version: V },
  ]);

  const report = await sweep({ dryRun: true });

  assert.deepEqual(deletionsIn(events), []);
  const names = ["fixture-due", "fixture-configured", "fixture-current"];
  assert.deepEqual(
    report.staleConfigurationsResults,
    names.map((repo) => ({ repo, result: { deleted: ["/language:go"] } })),
  );
  for (const name of names) {
    assert.ok(
      logs.includes(`  ${name}: stale CodeQL configurations would be deleted: /language:go`),
    );
  }
});

for (const [name, prField] of [
  ["left as it is", "pullRequest"],
  ["updated first", "outdatedPullRequest"],
]) {
  test(`a dry run names what the real run would delete once a converger PR, ${name}, lands the workflow`, async () => {
    const { events, sweep } = cleanupOrg([
      { repo: "fixture-due", prs: [CONVERGE_PR], workflow: false },
    ]);

    const dry = await sweep({
      dryRun: true,
      converge: () => ({
        noop: false,
        changed: [".github/workflows/codeql.yml"],
        [prField]: { number: 1, url: "u", draft: false },
      }),
    });

    assert.deepEqual(deletionsIn(events), []);
    assert.equal(dry.merged.length, 1);
    const named = [{ repo: "fixture-due", result: { deleted: ["/language:go"] } }];
    assert.deepEqual(dry.staleConfigurationsResults, named);
    assert.deepEqual((await sweep()).staleConfigurationsResults, named);
  });
}

const OTHER_PR = { number: 2, branch: "other" };
const CONFLICTING_PR = { ...OTHER_PR, mergeable: false };
const OLD_WORKFLOW = "jobs:\n  codeql-required:\n";
const UNLANDED = /codeql-required/;

// What a sweep reports of a repo from its merge pass on, in the terms a dry
// run and the real run share: a PR the real run opens has no number in a dry
// run, which reports it in `wouldOpen`.
function afterConverge({ events, logs }, report) {
  const listed = (attempts) =>
    attempts.filter((a) => a.pr.number !== OPENED).map((a) => [a.pr.number, a.outcome]);
  return {
    merged: listed(report.merged),
    left: listed(report.awaitingChecks),
    opened: [
      ...report.wouldOpen,
      ...[...report.merged, ...report.awaitingChecks].filter((a) => a.pr.number === OPENED),
    ].map(({ outcome, checks }) => ({ outcome, checks })),
    // A merge's reason alone tells the would-be merge from the real one.
    openedLines: logs
      .map((l) => /(?:the PR it would open|#9): (\S+ — .*)$/.exec(l)?.[1])
      .filter((l) => l !== undefined && !l.startsWith("merged")),
    rulesets: events.filter((e) => e.startsWith("ruleset ")),
    deferred: report.rulesetDeferred,
    deferredLines: logs.filter((l) => l.includes("ruleset deferred")),
    converged: report.converged,
    failed: report.failed,
    stale: report.staleConfigurationsResults,
  };
}

// `skipped` is the reason both runs give, or absent where both name the
// configuration.
for (const { name, skipped, ...repo } of [
  { name: "a PR the converge opens merges", workflow: false, opens: {} },
  {
    name: "a PR the converge opens waits for a required check",
    workflow: false,
    opens: {},
    required: ["ci"],
    skipped: UNLANDED,
  },
  {
    name: "a PR the converge opens is held as a draft",
    workflow: false,
    opens: { draft: true },
    skipped: UNLANDED,
  },
  {
    name: "a draft PR the converge opens on a branch with a required check is held",
    workflow: false,
    opens: { draft: true },
    required: ["ci"],
    skipped: UNLANDED,
  },
  {
    name: "a PR the converge opens waits for a required check, with the workflow already there",
    opens: {},
    required: ["ci"],
  },
  { name: "the converge's open PR merges", workflow: false, prs: [CONVERGE_PR] },
  {
    name: "the converge's open PR waits for a required check",
    workflow: false,
    prs: [CONVERGE_PR],
    required: ["ci"],
    skipped: UNLANDED,
  },
  {
    name: "the converge's open PR is a draft",
    workflow: false,
    prs: [{ ...CONVERGE_PR, draft: true }],
    skipped: UNLANDED,
  },
  {
    name: "the converge fails with its PR open",
    workflow: false,
    prs: [CONVERGE_PR],
    convergeFails: true,
    skipped: UNLANDED,
  },
  {
    name: "the converge fails and another PR lands the workflow",
    workflow: false,
    prs: [{ ...OTHER_PR, workflow: true }],
    convergeFails: true,
  },
  {
    name: "a PR the converge opens merges ahead of an older one removing the workflow",
    workflow: OLD_WORKFLOW,
    opens: {},
    prs: [{ ...OTHER_PR, workflow: false }],
  },
  {
    name: "a newer PR removing the workflow merges ahead of the converge's",
    workflow: OLD_WORKFLOW,
    prs: [{ ...OTHER_PR, workflow: false }, CONVERGE_PR],
    skipped: UNLANDED,
  },
  {
    name: "a stamped repo's work-branch PR is left open",
    version: V,
    workflow: false,
    prs: [CONVERGE_PR],
    skipped: UNLANDED,
  },
  {
    name: "a stamped repo's other PR lands the workflow",
    version: V,
    workflow: false,
    prs: [{ ...OTHER_PR, workflow: true }],
  },
  {
    name: "a stamped repo's other PR removes the workflow",
    version: V,
    prs: [{ ...OTHER_PR, workflow: false }],
    skipped: UNLANDED,
  },
  { name: "a stamped repo's other PR leaves the workflow alone", version: V, prs: [OTHER_PR] },
  {
    name: "a stamped repo's other PR conflicts",
    version: V,
    workflow: false,
    prs: [{ ...OTHER_PR, workflow: true, mergeable: false }],
    skipped: UNLANDED,
  },
  {
    name: "a stamped repo's other PR merges into another branch",
    version: V,
    workflow: false,
    prs: [{ ...OTHER_PR, workflow: true, base: "release" }],
    skipped: UNLANDED,
  },
  { name: "a due repo with no diff has another PR that conflicts", prs: [CONFLICTING_PR] },
  { name: "a due repo with no diff has another PR that merges", prs: [OTHER_PR] },
  {
    name: "a PR the converge opens merges beside one that conflicts",
    workflow: false,
    opens: {},
    prs: [CONFLICTING_PR],
  },
  {
    name: "a PR the converge opens merges, and an older one changing other files does too",
    workflow: false,
    opens: {},
    prs: [OTHER_PR],
  },
  {
    name: "a PR the converge opens merges, and an older one changing its file on another branch does too",
    workflow: false,
    opens: {},
    prs: [{ ...OTHER_PR, workflow: false, base: "release" }],
  },
  {
    name: "the converge's open PR merges beside one that conflicts",
    workflow: false,
    prs: [CONFLICTING_PR, CONVERGE_PR],
  },
  { name: "a due repo has default setup on", defaultSetup: "configured" },
  {
    name: "a stamped repo has default setup on",
    version: V,
    defaultSetup: "configured",
    skipped: /default setup is configured/,
  },
]) {
  test(`a dry run reports what the real sweep does from the merge pass on: ${name}`, async () => {
    const fixture = [{ repo: "fixture-a", ...repo }];
    const preview = cleanupOrg(fixture);
    const actual = cleanupOrg(fixture);

    const dry = await preview.sweep({ dryRun: true });
    const real = await actual.sweep();

    // The stub ruleset step is the one thing here that a dry run calls.
    assert.deepEqual(
      preview.events.filter((e) => e !== "ruleset fixture-a"),
      [],
    );
    assert.deepEqual(afterConverge(preview, dry), afterConverge(actual, real));
    assert.deepEqual(dry.converged, real.stamped);
    const [{ result }] = real.staleConfigurationsResults;
    assert.equal(result.warning, undefined);
    assert.deepEqual(result.deleted, skipped === undefined ? ["/language:go"] : []);
    if (skipped === undefined) assert.equal(result.skipped, undefined);
    else assert.match(result.skipped, skipped);
  });
}

test("a dry run that would open and merge a PR reports the ruleset and the stamp that follow", async () => {
  const { events, logs, sweep } = cleanupOrg([{ repo: "fixture-a", workflow: false, opens: {} }]);

  const report = await sweep({ dryRun: true });

  assert.deepEqual(events, ["ruleset fixture-a"]);
  assert.deepEqual(
    report.wouldOpen.map(({ repo, outcome }) => [repo, outcome]),
    [["fixture-a", "merged"]],
  );
  assert.deepEqual(report.rulesetDeferred, []);
  assert.deepEqual(report.converged, ["fixture-a"]);
  assert.ok(logs.some((l) => l.startsWith("  fixture-a: [dry-run] the PR it would open: merged")));
  assert.ok(logs.some((l) => l.startsWith("[dry-run] would stamp 1 repo(s)")));
});

// `ruleset` is what the dry run says of the ruleset and the stamp: "unknown"
// where they turn on the PR, else what holds whichever way it settles.
// `cleanup` is likewise `undefined` where the deletion turns on it.
for (const { name, ruleset, cleanup, left = [], unknown, ...repo } of [
  {
    name: "the converge's PR, which would land the workflow",
    workflow: false,
    prs: [{ ...CONVERGE_PR, mergeable: null }],
    unknown: [1],
    ruleset: "unknown",
  },
  {
    name: "the converge's PR, with the workflow already there",
    prs: [{ ...CONVERGE_PR, mergeable: null }],
    unknown: [1],
    ruleset: "unknown",
    cleanup: ["/language:go"],
  },
  {
    name: "another PR, on a repo with no diff",
    prs: [{ ...OTHER_PR, mergeable: null }],
    unknown: [2],
    ruleset: "unknown",
    cleanup: ["/language:go"],
  },
  {
    name: "another PR, beside a PR the converge opens and leaves a draft",
    opens: { draft: true },
    prs: [{ ...OTHER_PR, mergeable: null }],
    unknown: [2],
    ruleset: "deferred",
    cleanup: ["/language:go"],
  },
  {
    name: "a PR and an older one that changes the same file",
    prs: [
      { ...CONVERGE_PR, mergeable: null },
      { ...OTHER_PR, workflow: false },
    ],
    unknown: [1, 2],
    ruleset: "unknown",
  },
  {
    name: "a PR that an earlier merge changing the same file refuses anyway",
    workflow: false,
    opens: {},
    prs: [{ ...OTHER_PR, workflow: false, mergeable: null }],
    unknown: [],
    left: [2],
    ruleset: "converged",
    cleanup: ["/language:go"],
  },
  {
    name: "a stamped repo's PR",
    version: V,
    prs: [{ ...OTHER_PR, mergeable: null }],
    unknown: [2],
    cleanup: ["/language:go"],
  },
]) {
  test(`a dry run does not fail a repo while GitHub computes whether a PR merges: ${name}`, async () => {
    const { events, logs, sweep } = cleanupOrg([
      { repo: "fixture-a", ...repo },
      { repo: "fixture-b" },
    ]);

    const report = await sweep({ dryRun: true });

    assert.deepEqual(report.failed, []);
    const numbers = (attempts) => attempts.map((a) => a.pr.number);
    assert.deepEqual(numbers(report.merged), []);
    assert.deepEqual(numbers(report.awaitingChecks), left);
    assert.deepEqual(numbers(report.mergeUnknown), unknown);
    for (const number of unknown) {
      const line = logs.find((l) => l.startsWith(`  fixture-a#${number}: `));
      assert.match(line, /merge-unknown — .* whether the PR merges is not known yet/);
      assert.doesNotMatch(line, /would merge|conflict|rejected/);
    }
    const converged = ruleset === "converged" ? ["fixture-a", "fixture-b"] : ["fixture-b"];
    assert.deepEqual(report.converged, converged);
    assert.deepEqual(
      events,
      converged.map((r) => `ruleset ${r}`),
    );
    assert.deepEqual(report.rulesetUnknown, ruleset === "unknown" ? ["fixture-a"] : []);
    assert.deepEqual(report.rulesetDeferred, ruleset === "deferred" ? ["fixture-a"] : []);
    const [{ result }] = report.staleConfigurationsResults;
    assert.deepEqual(result.deleted, cleanup ?? []);
    if (cleanup !== undefined) assert.equal(result.warning, undefined);
    else assert.match(result.warning, /^whether O\/fixture-a#\d merges is not known yet/);
  });
}

test("a dry run defers the ruleset for a PR that would merge, not for one GitHub is computing the merge of", async () => {
  const { logs, sweep } = cleanupOrg([
    { repo: "fixture-a", prs: [{ ...CONVERGE_PR, mergeable: null }, OTHER_PR] },
  ]);

  const report = await sweep({ dryRun: true });

  assert.deepEqual(report.rulesetDeferred, ["fixture-a"]);
  assert.deepEqual(report.rulesetUnknown, []);
  assert.match(
    logs.find((l) => l.includes("ruleset deferred")),
    /another converger PR merged/,
  );
});

test("a dry run fails a repo whose read of whether a PR merges fails", async () => {
  const { sweep } = cleanupOrg([
    {
      repo: "fixture-a",
      prs: [OTHER_PR],
      override: (method, path) => (path === "/pulls/2" ? [502] : undefined),
    },
  ]);

  const report = await sweep({ dryRun: true });

  assert.deepEqual(report.failed, ["fixture-a"]);
  assert.deepEqual(report.mergeUnknown, []);
});

test("a stamp write that rejects still rejects the sweep, after the cleanup ran on due and stamped repos", async () => {
  const stampError = new TypeError("fetch failed");
  const { events, sweep } = cleanupOrg(
    [{ repo: "fixture-due" }, { repo: "fixture-current", version: V }],
    { stampError },
  );

  await assert.rejects(sweep(), (err) => err === stampError);

  assert.deepEqual(deletionsIn(events), ["delete fixture-due", "delete fixture-current"]);
});

test("the cleanup runs on every managed repo whose settings file and file list were read, and on no other", async () => {
  const { events, sweep } = cleanupOrg([
    { repo: "fixture-unmanaged", mode: "opt-out" },
    { repo: "fixture-unreadable" },
    { repo: "fixture-unlisted" },
    { repo: "fixture-converge-fails" },
    { repo: "fixture-clear-fails", clearFails: true },
  ]);

  const report = await sweep({
    readRepoConfig: (repo) => {
      if (repo === "fixture-unreadable") throw new Error("invalid JSON");
      return { config: {} };
    },
    dependabotYmlIsCurrent: (repo) => {
      if (repo === "fixture-unlisted") throw new Error("truncated");
      return true;
    },
    converge: (repo) => {
      if (repo === "fixture-converge-fails") throw new Error("boom");
    },
  });

  assert.deepEqual(deletionsIn(events), [
    "delete fixture-converge-fails",
    "delete fixture-clear-fails",
  ]);
  assert.deepEqual(report.stamped, []);
});

test("a deletion step that throws is a warning on that repo, and the next repo's still runs", async () => {
  const { sweep } = cleanupOrg([{ repo: "fixture-a" }, { repo: "fixture-b" }]);

  const report = await sweep({
    deleteStaleConfigurations: (repo) => {
      if (repo === "fixture-a") throw new Error("boom");
      return { deleted: [] };
    },
  });

  assert.deepEqual(report.failed, []);
  assert.deepEqual(report.stamped, ["fixture-a", "fixture-b"]);
  assert.deepEqual(report.staleConfigurationsResults, [
    { repo: "fixture-a", result: { deleted: [], warning: "boom" } },
    { repo: "fixture-b", result: { deleted: [] } },
  ]);
});

// The App reads every CLI sweep makes first, with every App name resolving
// and the PR-automation App granted everything its preflight requires.
const APP_ROUTES = [
  [
    /\/installations/,
    200,
    {
      installations: [
        { app_id: 2, app_slug: "test-converger" },
        {
          app_id: 1,
          app_slug: DEFAULT_PR_AUTOMATION_IDENTITY.appName,
          permissions: PR_AUTOMATION_REQUIRED_PERMISSIONS,
        },
      ],
    },
  ],
  [/\/apps\/test-dependabot$/, 200, { id: 3 }],
];

// Run the CLI's `sweep` against a server answering each GET from the first
// of `routes`, each `[pattern, status, body]`, whose pattern its URL matches.
// Returns what it prints from the closing summary on, and rejects on a
// non-zero exit.
async function cliSummary(routes, env = {}) {
  const server = createServer((request, response) => {
    const route =
      request.method === "GET" ? routes.find(([pattern]) => pattern.test(request.url)) : undefined;
    const [, status, body] = route ?? [
      undefined,
      418,
      { message: `unexpected ${request.method} ${request.url}` },
    ];
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [fileURLToPath(new URL("../bin/gh-repo-config.js", import.meta.url)), "sweep"],
      {
        env: {
          GH_REPO_CONFIG_ORG: "O",
          GH_REPO_CONFIG_TOKEN: "test-token",
          GH_REPO_CONFIG_APP_SLUG: "test-converger",
          GH_REPO_CONFIG_FILE: ORG_CONFIG_FILE,
          GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`,
          ...env,
        },
      },
    );
    return stdout.slice(stdout.indexOf("Sweep complete:"));
  } finally {
    server.close();
  }
}

// Answers the requests a sweep of one stamped repo makes, with a 500 on the
// analyses list. `routes` are matched ahead of the ones that do.
function currentRepoRoutes(routes = []) {
  return [
    ...routes,
    ...APP_ROUTES,
    [/\/properties\/schema\//, 200, { default_value: "opt-in" }],
    [
      /\/properties\/values/,
      200,
      [
        {
          repository_name: "fixture-current",
          properties: [{ property_name: "gh-repo-config-version", value: CURRENT_STAMP }],
        },
      ],
    ],
    [/\/contents\/\.github\/gh-repo-config\.json/, 404, {}],
    [/\/pulls\?/, 200, []],
    [/\/code-scanning\/default-setup$/, 200, { state: "not-configured" }],
    [
      /\/contents\/\.github\/workflows\/codeql\.yml/,
      200,
      { type: "file", content: SHIPPED_CODEQL_WORKFLOW },
    ],
    [/\/code-scanning\/analyses\?/, 500, { message: "Server trouble." }],
    [/\/repos\/O\/fixture-current$/, 200, { default_branch: "main" }],
    [/\/git\/trees\/heads%2Fmain\?/, 200, currentTree("O", "fixture-current")],
  ];
}

test("the CLI exits non-zero when a stamped repo's default branch or file list cannot be read in full, naming both", async () => {
  for (const [route, reason] of [
    [[/\/repos\/O\/fixture-current$/, 500, {}], /Failed to read repo O\/fixture-current: 500/],
    [[/\/git\/trees\//, 500, {}], /Failed to read tree heads\/main for O\/fixture-current: 500/],
    [
      [/\/git\/trees\//, 200, { tree: [], truncated: true }],
      /Tree heads\/main for O\/fixture-current is truncated/,
    ],
  ]) {
    // The server answers any request but these GETs with a 418, so a merge
    // pass or a write would show in the failure's reason.
    await assert.rejects(cliSummary(currentRepoRoutes([route])), (err) => {
      assert.equal(err.code, 1);
      const line = err.stdout
        .split("\n")
        .find((l) =>
          l.startsWith("  fixture-current: failed, not converging — file list failed: "),
        );
      assert.match(line, reason);
      return true;
    });
  }
});

test("the CLI names a repo with a cleanup warning in its summary, and exits zero", async () => {
  const summary = await cliSummary(currentRepoRoutes());
  assert.match(summary, /^Sweep complete: .* 0 failed, .* 1 stale CodeQL deletion warning\(s\)/);
  assert.match(
    summary,
    /^ {2}fixture-current: warning: .*: 500 .*: \{"message":"Server trouble\."\}$/m,
  );
});

// The CLI's dry-run summary of one due repo with an empty default branch that
// requires no checks. The dry run only reads, so the server refuses anything
// else. `routes` are matched ahead of the ones that describe that repo.
function cliDryRunSummary(routes = [], env = {}) {
  const all = [
    ...routes,
    ...APP_ROUTES,
    [/\/properties\/schema\//, 200, { default_value: "opt-in" }],
    [/\/properties\/values/, 200, [{ repository_name: "fixture-due", properties: [] }]],
    [/\/contents\//, 404, {}],
    [/\/pulls\?/, 200, []],
    [/\/rules\/branches\/main$/, 200, []],
    [/\/rulesets(\?|$)/, 200, []],
    [/\/git\/ref\/heads\/main$/, 200, { object: { sha: "base" } }],
    [/\/git\/ref\//, 404, {}],
    [/\/git\/trees\/(base|heads%2Fmain)\?/, 200, { tree: [], truncated: false }],
    [/\/code-scanning\/default-setup$/, 200, { state: "not-configured" }],
    [/\/code-scanning\/analyses\?/, 200, []],
    [/\/vulnerability-alerts$/, 404, {}],
    [/\/automated-security-fixes$/, 200, { enabled: false, paused: false }],
    [/\/labels\//, 404, {}],
    [/\/repos\/O\/fixture-due$/, 200, { default_branch: "main" }],
  ];
  return cliSummary(all, { GH_REPO_CONFIG_DRY_RUN: "true", ...env });
}

test("the CLI's dry-run summary counts the stamp and the merge that follow a PR the real run would open", async () => {
  const summary = await cliDryRunSummary();

  assert.match(summary, /^Sweep complete: 1 stamped, .* 0 failed, 1 PR\(s\) merged, 0 PR\(s\) /);
  assert.match(summary, / 0 ruleset\(s\) deferred, .*\(dry-run, no stamps or merges written\)$/m);
  assert.match(summary, /^ {2}fixture-due: protect-main ruleset created/m);
  assert.match(summary, /^ {2}fixture-due: protect-automerge-branches ruleset created$/m);
});

const REQUIRES_CI = [
  /\/rules\/branches\/main$/,
  200,
  [
    {
      type: "required_status_checks",
      parameters: { required_status_checks: [{ context: "ci" }] },
    },
  ],
];

test("the CLI's dry-run summary counts a PR the real run would open and leave waiting for a check", async () => {
  const summary = await cliDryRunSummary([REQUIRES_CI]);

  assert.match(
    summary,
    / 0 PR\(s\) merged, 1 PR\(s\) awaiting checks, 0 PR\(s\) held for a human, /,
  );
  assert.match(summary, / 1 ruleset\(s\) deferred, /);
  // The ruleset that waits for no PR is previewed all the same.
  assert.match(summary, /^ {2}fixture-due: protect-automerge-branches ruleset created$/m);
  assert.doesNotMatch(summary, /protect-main ruleset created/);
});

test("the CLI's dry-run summary counts a PR the real run would open and hold for a human", async () => {
  // The org config sets no sweeper-update-policy, which holds as `manual`.
  const summary = await cliDryRunSummary([REQUIRES_CI], {
    GH_REPO_CONFIG_SWEEPER_REPO: "O/fixture-due",
  });

  assert.match(
    summary,
    / 0 PR\(s\) merged, 0 PR\(s\) awaiting checks, 1 PR\(s\) held for a human, /,
  );
});

test("the CLI's dry run exits zero while GitHub computes whether a PR merges, and says that is not known", async () => {
  const pr = {
    number: 2,
    user: { login: "test-converger[bot]", type: "Bot" },
    head: { sha: "head-2", ref: "other" },
    base: { ref: "main" },
    draft: false,
  };
  const summary = await cliDryRunSummary([
    [/\/pulls\?state=open&per_page=100/, 200, [pr]],
    [/\/pulls\/2$/, 200, { mergeable: null, merge_commit_sha: null }],
    [/\/pulls\/2\/files/, 200, [{ filename: "UNRELATED.md" }]],
  ]);

  assert.match(summary, /^Sweep complete: 0 stamped, .* 0 failed, 1 PR\(s\) merged, 0 PR\(s\) /);
  assert.match(summary, / 1 PR\(s\) not yet known to merge or not, 0 ruleset\(s\) deferred, /);
  assert.match(summary, /^ {2}fixture-due: whether the protect-main ruleset .* not known yet/m);
});

// Issue #67: the default read reports provenance, so an operator can
// tell a genuinely declared default from an org whose control plane was
// never provisioned. Selection behavior is identical across all three
// cases. Issue #68 makes `defined-no-value` fail the CLI too: a
// `default_value` is accepted only on a required property, so a mode
// property carrying none is provisioning drift, not a steady state.

const PROVENANCE_CASES = [
  {
    name: "set",
    read: { provenance: "set", raw: "opt-out" },
    expectedProvenance: "set",
    failsCli: false,
  },
  {
    name: "defined-no-value",
    read: { provenance: "defined-no-value" },
    expectedProvenance: "defined-no-value",
    failsCli: true,
  },
  {
    name: "not-defined",
    read: { provenance: "not-defined" },
    expectedProvenance: "not-defined",
    failsCli: true,
  },
];

test("sweep reports default provenance without changing the resolved value", async () => {
  const headers = new Map();
  for (const testCase of PROVENANCE_CASES) {
    const client = fakeClient({
      defaultModeRead: testCase.read,
      repos: [{ repo: "fixture-unset", mode: undefined, version: undefined }],
    });
    const logs = [];
    const report = await runSweep(client, "TheVoskamps", V, {
      log: (m) => logs.push(m),
    });

    assert.equal(report.defaultModeProvenance, testCase.expectedProvenance);
    // The fail-safe collapse is untouched: every case resolves to
    // opt-out, under which an unset repo is unmanaged.
    assert.equal(report.defaultMode, "opt-out");
    assert.equal(report.skippedUnmanaged, 1);
    assert.deepEqual(report.converged, []);
    headers.set(testCase.name, logs[0]);
  }

  // Each provenance renders a header line distinct from the other two —
  // the whole point of the change.
  assert.equal(new Set(headers.values()).size, PROVENANCE_CASES.length);
});

test("the raw default_value is carried into the sweep header line", async () => {
  const client = fakeClient({
    defaultModeRead: { provenance: "set", raw: "optin" },
    repos: [{ repo: "fixture-unset", mode: undefined, version: undefined }],
  });
  const logs = [];
  const report = await runSweep(client, "TheVoskamps", V, {
    log: (m) => logs.push(m),
  });

  // A typo'd default still resolves to the fail-safe opt-out, but reads
  // as a typo in the log rather than as a clean opt-out.
  assert.equal(report.defaultMode, "opt-out");
  assert.match(logs[0], /optin/);
});

test("the declared default is named in the sweep header line", async () => {
  const client = fakeClient({
    defaultModeRead: { provenance: "set", raw: "opt-in" },
    repos: [{ repo: "fixture-unset", mode: undefined, version: undefined }],
  });
  const logs = [];
  const report = await runSweep(client, "TheVoskamps", V, {
    log: (m) => logs.push(m),
  });

  // A declared opt-in default manages the unset repo — the read-through
  // the sweep applies itself rather than assuming of the values API.
  assert.equal(report.defaultMode, "opt-in");
  assert.deepEqual(report.converged, ["fixture-unset"]);
  assert.match(logs[0], /gh-repo-config-mode default_value="opt-in"/);
});

test("both no-value provenances produce the CLI's non-zero-exit line", async () => {
  for (const testCase of PROVENANCE_CASES) {
    const client = fakeClient({
      defaultModeRead: testCase.read,
      repos: [{ repo: "fixture-unset", mode: undefined, version: undefined }],
    });
    const report = await runSweep(client, "TheVoskamps", V, { log: () => {} });
    const failure = describeDefaultModeProvenanceFailure(report);

    if (testCase.failsCli) {
      assert.ok(failure, `${testCase.name} should produce a failure line`);
      assert.match(failure, /gh-repo-config-mode/);
      assert.match(failure, /TheVoskamps/);
    } else {
      assert.equal(failure, undefined, `${testCase.name} should exit zero absent other failures`);
    }
    // The full tick still ran in every case — the fix is reporting and
    // exit status, not semantics.
    assert.equal(report.results.length, 1);
  }
});

// Code Security on private repos: the sweep resolves each repo's
// `gh-repo-config-private-code-security`, the real GHAS step enables Code
// Security under `enable`, and the real default-setup step that runs
// after it sees the result. One repo's GitHub state is shared by both
// fake clients: default setup reads 403 until Code Security is on, and
// for `enableLag` more reads after the enable, as GitHub can take a
// moment to apply it. `startEnabled` has Code Security on before the pass.
async function codeSecuritySweep({
  own,
  codeSecurityRead,
  isPrivate = true,
  enableStatus = 200,
  enableTakes = true,
  enableLag = 0,
  startEnabled = false,
  dryRun = false,
  convergeRuleset,
}) {
  const state = { codeSecurity: startEnabled, defaultSetup: "configured", lag: enableLag };
  const writes = [];
  const sleeps = [];
  let defaultSetupReads = 0;
  const settingsClient = {
    readSettings: async () => ({
      visibility: isPrivate ? "private" : "public",
      privateVulnerabilityReportingEnabled: isPrivate ? undefined : true,
      codeSecurity: state.codeSecurity ? "enabled" : "disabled",
      vulnerabilityAlertsEnabled: true,
      automatedSecurityFixesEnabled: true,
      secretScanning: "enabled",
      secretScanningPushProtection: "enabled",
      allowMergeCommit: true,
      allowSquashMerge: false,
      allowRebaseMerge: false,
      allowAutoMerge: true,
      deleteBranchOnMerge: true,
    }),
    enableSecretScanningDelegatedBypass: async () => ({ ok: true, status: 200 }),
    enableCodeSecurity: async () => {
      writes.push("code-security");
      const ok = enableStatus < 400;
      if (ok && enableTakes) state.codeSecurity = true;
      return { ok, status: enableStatus, statusText: String(enableStatus) };
    },
  };
  const codeScanningClient = {
    readDefaultSetup: async () => {
      defaultSetupReads++;
      if (!state.codeSecurity) return { kind: "unavailable", status: 403 };
      if (state.lag > 0) {
        state.lag--;
        return { kind: "unavailable", status: 403 };
      }
      return { kind: "read", status: { state: state.defaultSetup, languages: [] } };
    },
    setDefaultSetupNotConfigured: async () => {
      writes.push("default-setup");
      state.defaultSetup = "not-configured";
      return { ok: true, status: 200 };
    },
    readDefaultBranchFile: async () => ({ content: undefined, branch: "main" }),
  };
  const client = fakeClient({
    defaultMode: "opt-in",
    codeSecurityRead,
    repos: [{ repo: "fixture-repo", mode: undefined, version: "0.1.0", privateCodeSecurity: own }],
  });
  const report = await runSweep(client, "TheVoskamps", V, {
    log: () => {},
    dryRun,
    convergeGhas: (repo, privateCodeSecurity) =>
      convergeGhasSettings(settingsClient, "TheVoskamps", repo, dryRun, privateCodeSecurity),
    convergeDefaultSetup: (repo, codeSecurityEnabled, codeSecurityEnabledThisPass) =>
      convergeDefaultSetup(codeScanningClient, "TheVoskamps", repo, dryRun, codeSecurityEnabled, {
        codeSecurityEnabledThisPass,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      }),
    convergeRuleset,
  });
  const codeSecurity = report.ghasResults[0]?.result.results.find(
    (r) => r.setting === "code-security",
  );
  return {
    report,
    writes,
    client,
    codeSecurity,
    defaultSetup: report.defaultSetupResults[0],
    sleeps,
    defaultSetupReads,
  };
}

test("enable on a private repo turns Code Security on, then default setup converges to not-configured in the same sweep", async () => {
  const { report, writes, codeSecurity, defaultSetup } = await codeSecuritySweep({
    own: "enable",
  });
  assert.equal(codeSecurity.outcome, "changed");
  assert.deepEqual(writes, ["code-security", "default-setup"]);
  assert.equal(defaultSetup.result.outcome, "changed");
  assert.deepEqual(report.failed, []);
  assert.deepEqual(report.stamped, ["fixture-repo"]);
});

test("a dry run under enable reports code-security changed, writes nothing, and does not fail the repo", async () => {
  const { report, writes, codeSecurity, defaultSetup, sleeps, defaultSetupReads } =
    await codeSecuritySweep({
      own: "enable",
      dryRun: true,
    });
  assert.equal(codeSecurity.outcome, "changed");
  assert.deepEqual(writes, []);
  assert.equal(defaultSetup.result.outcome, "skipped");
  assert.deepEqual(report.failed, []);
  // A dry run never re-reads the 403.
  assert.deepEqual(sleeps, []);
  assert.equal(defaultSetupReads, 1);
});

test("a 422 enabling Code Security records the repo failed with the status, without throwing, and leaves it unstamped", async () => {
  const { report, client, codeSecurity } = await codeSecuritySweep({
    own: "enable",
    enableStatus: 422,
  });
  assert.equal(codeSecurity.outcome, "failed");
  assert.deepEqual(report.failed, ["fixture-repo"]);
  assert.match(report.results[0].reason, /code-security failed: .*422/);
  assert.deepEqual(report.stamped, []);
  assert.deepEqual(client.stamped, []);
});

test("a non-422 error enabling Code Security throws out of the GHAS step and fails the repo", async () => {
  const { report } = await codeSecuritySweep({ own: "enable", enableStatus: 500 });
  assert.deepEqual(report.failed, ["fixture-repo"]);
  assert.match(report.results[0].reason, /GHAS settings convergence failed: .*code-security: 500/);
});

test("enable with a default-setup read still returning 403 through every re-read records the repo failed and leaves it unstamped", async () => {
  const { report, defaultSetup, sleeps, defaultSetupReads } = await codeSecuritySweep({
    own: "enable",
    enableTakes: false,
  });
  assert.equal(defaultSetup.result.outcome, "failed");
  assert.deepEqual(report.failed, ["fixture-repo"]);
  assert.equal(
    report.results[0].reason,
    "code scanning unavailable (403) with Code Security set to enable",
  );
  assert.deepEqual(report.stamped, []);
  // The pass turned Code Security on, so the 403 was re-read after each wait.
  assert.deepEqual(sleeps, [...CODE_SECURITY_ENABLE_RETRY_DELAYS_MS]);
  assert.equal(defaultSetupReads, CODE_SECURITY_ENABLE_RETRY_DELAYS_MS.length + 1);
});

test("enable whose default-setup read returns 403 until GitHub applies the enable re-reads it and converges", async () => {
  const { report, writes, defaultSetup, sleeps, defaultSetupReads } = await codeSecuritySweep({
    own: "enable",
    enableLag: 2,
  });
  assert.equal(defaultSetup.result.outcome, "changed");
  assert.deepEqual(writes, ["code-security", "default-setup"]);
  assert.deepEqual(sleeps, CODE_SECURITY_ENABLE_RETRY_DELAYS_MS.slice(0, 2));
  assert.equal(defaultSetupReads, 3);
  assert.deepEqual(report.failed, []);
  assert.deepEqual(report.stamped, ["fixture-repo"]);
});

test("enable on a repo whose Code Security was already on fails a default-setup 403 without re-reading it", async () => {
  const { report, writes, codeSecurity, defaultSetup, sleeps, defaultSetupReads } =
    await codeSecuritySweep({
      own: "enable",
      startEnabled: true,
      enableLag: 1,
    });
  assert.equal(codeSecurity.outcome, "already-converged");
  assert.deepEqual(writes, []);
  assert.equal(defaultSetup.result.outcome, "failed");
  assert.deepEqual(sleeps, []);
  assert.equal(defaultSetupReads, 1);
  assert.deepEqual(report.failed, ["fixture-repo"]);
  assert.deepEqual(report.stamped, []);
});

test("leave-as-is on a private repo writes no Code Security, skips a default-setup 403, and stamps the repo", async () => {
  const { report, writes, codeSecurity, defaultSetup } = await codeSecuritySweep({
    own: "leave-as-is",
  });
  assert.deepEqual(writes, []);
  assert.equal(codeSecurity.outcome, "skipped");
  assert.equal(codeSecurity.reason, "gh-repo-config-private-code-security is leave-as-is");
  assert.equal(defaultSetup.result.outcome, "skipped");
  assert.deepEqual(report.failed, []);
  assert.deepEqual(report.stamped, ["fixture-repo"]);
});

test("a public repo gets no Code Security convergence, whatever the property holds", async () => {
  for (const own of ["enable", "leave-as-is", undefined]) {
    const { report, writes, codeSecurity } = await codeSecuritySweep({
      own,
      isPrivate: false,
      codeSecurityRead: { provenance: "set", raw: "enable" },
    });
    assert.deepEqual(writes, []);
    assert.equal(codeSecurity, undefined);
    assert.deepEqual(report.stamped, ["fixture-repo"]);
  }
});

test("a repo's own value overrides the schema default, and a repo with none takes the default", async () => {
  const overridden = await codeSecuritySweep({
    own: "leave-as-is",
    codeSecurityRead: { provenance: "set", raw: "enable" },
  });
  assert.equal(overridden.codeSecurity.outcome, "skipped");

  const inherited = await codeSecuritySweep({
    own: undefined,
    codeSecurityRead: { provenance: "set", raw: "enable" },
  });
  assert.equal(inherited.codeSecurity.outcome, "changed");
  assert.deepEqual(inherited.report.stamped, ["fixture-repo"]);

  const overriddenToEnable = await codeSecuritySweep({
    own: "enable",
    codeSecurityRead: { provenance: "set", raw: "leave-as-is" },
  });
  assert.equal(overriddenToEnable.codeSecurity.outcome, "changed");
});

for (const codeSecurityRead of [
  { provenance: "not-defined" },
  { provenance: "defined-no-value" },
]) {
  test(`with the Code Security property ${codeSecurityRead.provenance}, a private repo with no own value is left as is and unstamped, and the CLI line names the property and org`, async () => {
    const { report, writes, codeSecurity } = await codeSecuritySweep({
      own: undefined,
      codeSecurityRead,
    });
    assert.deepEqual(writes, []);
    assert.equal(codeSecurity.outcome, "skipped");
    assert.deepEqual(report.failed, []);
    assert.deepEqual(report.stamped, []);
    assert.deepEqual(report.codeSecurityUnstamped, ["fixture-repo"]);
    assert.equal(report.privateCodeSecurityProvenance, codeSecurityRead.provenance);
    const failure = describePrivateCodeSecurityProvenanceFailure(report);
    assert.match(failure, /gh-repo-config-private-code-security/);
    assert.match(failure, /TheVoskamps/);
    assert.match(failure, /fixture-repo/);
    assert.match(failure, /left as is and not stamped \(fixture-repo\)/);
    assert.match(
      failure,
      codeSecurityRead.provenance === "not-defined" ? /is not defined/ : /no default_value/,
    );
  });
}

test("with the Code Security property unprovisioned, a private repo with no own value still gets its protect-main ruleset converged, and only the stamp is withheld", async () => {
  const rulesetCalls = [];
  const { report } = await codeSecuritySweep({
    own: undefined,
    codeSecurityRead: { provenance: "not-defined" },
    convergeRuleset: async (repo) => {
      rulesetCalls.push(repo);
      return { outcome: "unchanged" };
    },
  });
  assert.deepEqual(rulesetCalls, ["fixture-repo"]);
  assert.deepEqual(report.rulesetDeferred, []);
  assert.deepEqual(report.failed, []);
  assert.deepEqual(report.stamped, []);
  assert.deepEqual(report.converged, []);
  assert.deepEqual(report.codeSecurityUnstamped, ["fixture-repo"]);
});

test("with the Code Security property unprovisioned, a private repo with its own value and a public repo still stamp", async () => {
  const own = await codeSecuritySweep({
    own: "leave-as-is",
    codeSecurityRead: { provenance: "not-defined" },
  });
  assert.deepEqual(own.report.stamped, ["fixture-repo"]);
  const publicRepo = await codeSecuritySweep({
    own: undefined,
    isPrivate: false,
    codeSecurityRead: { provenance: "not-defined" },
  });
  assert.deepEqual(publicRepo.report.stamped, ["fixture-repo"]);
  // The run still fails loudly either way, reporting the provisioning
  // failure alone, since no repo was withheld from the stamp.
  for (const { report } of [own, publicRepo]) {
    assert.deepEqual(report.codeSecurityUnstamped, []);
    const failure = describePrivateCodeSecurityProvenanceFailure(report);
    assert.match(failure, /gh-repo-config-private-code-security is not defined on TheVoskamps\./);
    assert.doesNotMatch(failure, /left as is|not stamped/);
  }
});

test("a provisioned Code Security default produces no CLI failure line", async () => {
  const { report } = await codeSecuritySweep({ own: undefined });
  assert.equal(describePrivateCodeSecurityProvenanceFailure(report), undefined);
});

// Issue #92: the merge pass reserves the sweeper workflow's path for a
// human on the sweeper repo under `manual`, and nowhere else. What the
// exclusion then DOES with that path is MergeClient's half
// (test/merge.test.js); these cases pin which repo gets it and when.
async function reservedPathsPerRepo(sweepOptions) {
  const client = fakeClient({
    defaultMode: "opt-out",
    repos: [
      { repo: "the-sweeper", mode: "opt-in", version: V },
      { repo: "an-ordinary-repo", mode: "opt-in", version: V },
    ],
  });
  const seen = {};
  const mergeClient = {
    listOwnOpenPullRequests: async () => [
      {
        number: 1,
        headSha: "sha1",
        headRef: "converger/work",
        baseRef: "main",
        authorLogin: "test-converger[bot]",
        authorType: "Bot",
      },
    ],
    evaluateAndMerge: async (org, repo, pr, dryRun, options) => {
      seen[repo] = [...(options?.humanApprovalPaths ?? [])];
      return { pr, outcome: "merged", checks: [], reason: "green" };
    },
  };
  await runSweep(client, "TheVoskamps", V, {
    log: () => {},
    mergeClient,
    appSlug: "test-converger",
    ...sweepOptions,
  });
  return seen;
}

test("under manual, only the sweeper repo's PRs reserve the sweeper workflow path (issue #92)", async () => {
  const seen = await reservedPathsPerRepo({
    sweeperRepo: "TheVoskamps/the-sweeper",
    sweeperUpdatePolicy: "manual",
  });
  assert.deepEqual(seen, {
    "the-sweeper": [SWEEPER_WORKFLOW_PATH],
    "an-ordinary-repo": [],
  });
});

test("an absent policy reserves the path exactly as manual does, matching the payload default (issue #92)", async () => {
  const seen = await reservedPathsPerRepo({
    sweeperRepo: "TheVoskamps/the-sweeper",
  });
  assert.deepEqual(seen["the-sweeper"], [SWEEPER_WORKFLOW_PATH]);
});

test("auto and off reserve nothing, and neither does a tick with no sweeper repo (issue #92)", async () => {
  for (const policy of ["auto", "off"]) {
    const seen = await reservedPathsPerRepo({
      sweeperRepo: "TheVoskamps/the-sweeper",
      sweeperUpdatePolicy: policy,
    });
    assert.deepEqual(seen, { "the-sweeper": [], "an-ordinary-repo": [] }, policy);
  }
  const noSweeper = await reservedPathsPerRepo({ sweeperUpdatePolicy: "manual" });
  assert.deepEqual(noSweeper, { "the-sweeper": [], "an-ordinary-repo": [] });
});
