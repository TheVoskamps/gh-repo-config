import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  buildDesiredFiles,
  convergeRepoFiles,
  FILE_MODE,
  formatStamp,
  runSweep,
} from "../dist/index.js";

// Sequences of org-config edits, run through the real sweep and file
// converge step against one in-memory repo. What they pin: a repo carries
// a config's stamp only while its default branch holds that config's
// files.

const ORG = "O";
const REPO = "fixture-repo";
const V = "9.9.9";

// `A` and `C` are different file bytes that render the same payload.
const CONFIGS = {
  A: { hash: "aaaaaaaa", options: { communityFiles: {} } },
  B: { hash: "bbbbbbbb", options: { communityFiles: {}, autoRebaseSchedule: ["7 7 * * *"] } },
  C: { hash: "cccccccc", options: { communityFiles: {} } },
  D: { hash: "dddddddd", options: { communityFiles: {}, autoRebaseSchedule: ["8 8 * * *"] } },
};

// Blob contents by SHA. Every repo below shares them, content-addressed.
const blobs = new Map();
function blobSha(content) {
  const sha = createHash("sha256").update(content).digest("hex");
  blobs.set(sha, content);
  return sha;
}

function desiredTree({ options }) {
  return new Map(
    buildDesiredFiles({ org: ORG, repo: REPO, defaultBranch: "main" }, options).map((f) => [
      f.path,
      { sha: blobSha(f.content), mode: f.executable ? FILE_MODE.executable : FILE_MODE.regular },
    ]),
  );
}
const TREES = Object.fromEntries(Object.entries(CONFIGS).map(([k, c]) => [k, desiredTree(c)]));

/**
 * One repo, converged to and stamped with config `A`. A tree's SHA is its
 * sorted entries, and a commit's a counter.
 */
function fakeRepo() {
  const commits = new Map([["c0", { tree: TREES.A, parentShas: [] }]]);
  const treesBySha = new Map();
  const state = { stamp: formatStamp(V, CONFIGS.A.hash), main: "c0", branch: undefined, pr: null };
  let prCount = 0;
  let failing;

  const treeSha = (tree) => JSON.stringify([...tree].sort(([a], [b]) => (a < b ? -1 : 1)));
  // Every write goes through here, so a tick can make any one kind fail.
  const write = (name, effect) => {
    if (failing === name) throw new Error(`simulated ${name} failure`);
    return effect();
  };

  const contents = {
    getDefaultBranch: async () => "main",
    getBranchHeadSha: async (o, r, branch) => (branch === "main" ? state.main : state.branch),
    readTree: async (o, r, sha) => commits.get(sha).tree,
    readBlob: async (o, r, sha) => blobs.get(sha),
    createBlob: async (o, r, content) => blobSha(content),
    createTree: async (o, r, baseSha, entries) => {
      const tree = new Map(commits.get(baseSha).tree);
      for (const { path, mode, sha } of entries) tree.set(path, { sha, mode });
      treesBySha.set(treeSha(tree), tree);
      return treeSha(tree);
    },
    getCommit: async (o, r, sha) => ({
      treeSha: treeSha(commits.get(sha).tree),
      parentShas: commits.get(sha).parentShas,
    }),
    createCommit: async (o, r, message, tree, parent) => {
      const sha = `c${commits.size}`;
      commits.set(sha, { tree: treesBySha.get(tree), parentShas: [parent] });
      return sha;
    },
    setBranchRef: async (o, r, branch, sha) =>
      write("setBranchRef", () => {
        state.branch = sha;
      }),
    findOpenPullRequest: async () =>
      state.pr ? { number: state.pr, url: "u", nodeId: "n", draft: false } : undefined,
    createPullRequest: async () =>
      write("createPullRequest", () => {
        state.pr = ++prCount;
        return { number: state.pr, url: "u" };
      }),
    closePullRequest: async () =>
      write("closePullRequest", () => {
        state.pr = null;
      }),
  };

  const properties = {
    readDefaultMode: async () => ({ provenance: "set", raw: "opt-in" }),
    readPrivateCodeSecurityDefault: async () => ({ provenance: "set", raw: "leave-as-is" }),
    readAllRepoValues: async () => [{ repo: REPO, mode: "opt-in", version: state.stamp }],
    clearVersion: async () =>
      write("clearVersion", () => {
        state.stamp = undefined;
      }),
    stampVersion: async (names, stamp) =>
      write("stampVersion", () => {
        state.stamp = stamp;
      }),
  };

  /** Run one sweep. `green` is whether an open PR's checks have passed. */
  async function tick(configName, { green = false, fail, dryRun = false, listedHead } = {}) {
    const { hash, options } = CONFIGS[configName];
    failing = fail;
    const mergeClient = {
      listOwnOpenPullRequests: async () =>
        state.pr ? [{ number: state.pr, headSha: listedHead ?? state.branch }] : [],
      evaluateAndMerge: async (o, r, pr) => {
        if (!green) return { pr, outcome: "pending", checks: [], reason: "pending" };
        if (!dryRun) {
          write("merge", () => {
            const sha = `c${commits.size}`;
            commits.set(sha, {
              tree: commits.get(pr.headSha).tree,
              parentShas: [state.main, pr.headSha],
            });
            state.main = sha;
            state.pr = null;
          });
        }
        return { pr, outcome: "merged", checks: [], reason: "merged" };
      },
    };
    return runSweep(properties, ORG, V, {
      log: () => {},
      configHash: hash,
      dryRun,
      converge: () => convergeRepoFiles(contents, ORG, REPO, dryRun, options),
      convergeRuleset: () => ({ outcome: "unchanged" }),
      mergeClient,
      appSlug: "conv",
    }).catch((err) => {
      // A stamp write failing outright rejects the whole sweep.
      if (fail !== "stampVersion") throw err;
    });
  }

  /** The names of the configs whose files the default branch holds. */
  const holds = () =>
    Object.keys(CONFIGS).filter((k) => treeSha(TREES[k]) === treeSha(commits.get(state.main).tree));
  /** The config the stamp names, or `undefined` for a cleared stamp. */
  const stampedWith = () =>
    Object.keys(CONFIGS).find((k) => state.stamp === formatStamp(V, CONFIGS[k].hash));

  return { state, tick, holds, stampedWith };
}

test("a config reverted while its PR is open has the PR closed, and the repo re-stamped", async () => {
  const repo = fakeRepo();
  await repo.tick("B");
  assert.equal(repo.state.pr, 1, "B's PR is open, its checks pending");
  assert.equal(repo.state.stamp, undefined, "A's stamp went before B's first write");

  const report = await repo.tick("A", { green: true });
  assert.deepEqual(report.convergeResults[0].result.closedPullRequest, { number: 1, url: "u" });
  assert.deepEqual(report.merged, []);
  assert.equal(repo.state.pr, null);
  assert.deepEqual(repo.holds(), ["A", "C"]);
  assert.equal(repo.stampedWith(), "A");
});

test("a config edited to one that renders the default branch's files closes the obsolete PR", async () => {
  const repo = fakeRepo();
  await repo.tick("B");
  await repo.tick("C", { green: true });
  assert.equal(repo.state.pr, null);
  assert.deepEqual(repo.holds(), ["A", "C"]);
  assert.equal(repo.stampedWith(), "C");
});

test("a repo whose stamp cannot be cleared is not converged, and is reported failed", async () => {
  const repo = fakeRepo();
  const before = { ...repo.state };
  const report = await repo.tick("B", { green: true, fail: "clearVersion" });
  assert.deepEqual(report.failed, [REPO]);
  assert.match(report.results[0].reason, /stamp clear failed: simulated clearVersion failure/);
  assert.deepEqual(report.convergeResults, []);
  assert.deepEqual(repo.state, before);
});

test("a dry run clears no stamp and closes no PR, and does not report the obsolete PR as merged", async () => {
  const stamped = fakeRepo();
  const before = { ...stamped.state };
  await stamped.tick("B", { green: true, dryRun: true });
  assert.deepEqual(stamped.state, before);

  const open = fakeRepo();
  await open.tick("B");
  const withPr = { ...open.state };
  const report = await open.tick("A", { green: true, dryRun: true });
  assert.deepEqual(open.state, withPr);
  assert.deepEqual(report.convergeResults[0].result.closedPullRequest, { number: 1, url: "u" });
  assert.deepEqual(report.merged, []);
});

test("a PR still listed at the head this sweep replaced is not merged", async () => {
  const repo = fakeRepo();
  await repo.tick("B");
  const staleHead = repo.state.branch;
  const report = await repo.tick("D", { green: true, listedHead: staleHead });
  assert.notEqual(repo.state.branch, staleHead);
  assert.deepEqual(report.merged, []);
  assert.equal(report.awaitingChecks[0].outcome, "awaiting-retry");
  assert.equal(repo.state.stamp, undefined);
  await repo.tick("D", { green: true });
  assert.deepEqual(repo.holds(), ["D"]);
  assert.equal(repo.stampedWith(), "D");
});

test("no sequence of config edits, reverts and failed writes leaves a stamp over another config's files", async () => {
  const faults = [
    undefined,
    "clearVersion",
    "setBranchRef",
    "createPullRequest",
    "closePullRequest",
    "merge",
    "stampVersion",
  ];
  const ticks = (configs) =>
    configs.flatMap((config) =>
      [false, true].flatMap((green) => faults.map((fail) => ({ config, green, fail }))),
    );
  for (const first of ticks(["B"])) {
    for (const second of ticks(["A", "B", "C"])) {
      const repo = fakeRepo();
      const label = JSON.stringify([first, second]);
      const run = async ({ config, ...options }) => {
        await repo.tick(config, options);
        const stamped = repo.stampedWith();
        assert.ok(stamped === undefined || repo.holds().includes(stamped), label);
      };
      await run(first);
      await run(second);
      // Back to A with nothing failing, the repo settles on A.
      await run({ config: "A", green: true });
      assert.equal(repo.stampedWith(), "A", label);
      assert.equal(repo.state.pr, null, label);
    }
  }
});
