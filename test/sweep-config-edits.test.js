import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  buildDesiredFiles,
  CONVERGE_BRANCH,
  convergeRepoFiles,
  describeConvergeResult,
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

// `A` and `C` are different file bytes that render the same payload. `B`
// and `D` change one file of it, and `E` another.
const CONFIGS = {
  A: { hash: "aaaaaaaa", options: { communityFiles: {} } },
  B: { hash: "bbbbbbbb", options: { communityFiles: {}, autoRebaseSchedule: ["7 7 * * *"] } },
  C: { hash: "cccccccc", options: { communityFiles: {} } },
  D: { hash: "dddddddd", options: { communityFiles: {}, autoRebaseSchedule: ["8 8 * * *"] } },
  E: { hash: "eeeeeeee", options: { communityFiles: {}, dependabotIgnore: ["left-pad"] } },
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
  let interrupt;
  let requests = 0;

  const treeSha = (tree) => JSON.stringify([...tree].sort(([a], [b]) => (a < b ? -1 : 1)));

  /**
   * Merge the open PR at `head` the way git does: the files `head` changed
   * against its parent land on the default branch. Returns `false`, merging
   * nothing, when the default branch changed one of them too.
   */
  const mergePr = (head) => {
    const { tree: headTree, parentShas } = commits.get(head);
    const base = commits.get(parentShas[0]).tree;
    const main = commits.get(state.main).tree;
    const differs = (a, b) => a?.sha !== b?.sha || a?.mode !== b?.mode;
    const changed = [...headTree].filter(([path, blob]) => differs(blob, base.get(path)));
    if (changed.some(([path]) => differs(main.get(path), base.get(path)))) return false;
    const sha = `c${commits.size}`;
    commits.set(sha, { tree: new Map([...main, ...changed]), parentShas: [state.main, head] });
    state.main = sha;
    state.pr = null;
    return true;
  };
  // Every write goes through here, so a tick can make any one kind fail.
  const write = (name, effect) => {
    if (failing === name) throw new Error(`simulated ${name} failure`);
    return effect();
  };

  const contentsMethods = {
    getDefaultBranch: async () => "main",
    getBranchHeadSha: async (o, r, branch) => {
      const sha = branch === "main" ? state.main : state.branch;
      if (sha === undefined) throw new Error(`no ref heads/${branch}`);
      return sha;
    },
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
    setBranchRef: async (o, r, branch, sha, exists) =>
      write("setBranchRef", () => {
        if (exists && state.branch === undefined) throw new Error(`no ref heads/${branch}`);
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
        if (state.pr === null) throw new Error("it merged first");
        state.pr = null;
      }),
  };
  // A tick's `interrupt` runs just before the file converge step's request
  // number `interrupt.at`.
  const contents = Object.fromEntries(
    Object.entries(contentsMethods).map(([name, method]) => [
      name,
      async (...args) => {
        requests += 1;
        if (requests === interrupt?.at) interrupt.run();
        return method(...args);
      },
    ]),
  );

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
  async function tick(
    configName,
    { green = false, fail, dryRun = false, listedHead, interrupt: tickInterrupt } = {},
  ) {
    const { hash, options } = CONFIGS[configName];
    failing = fail;
    interrupt = tickInterrupt;
    requests = 0;
    const mergeClient = {
      listOwnOpenPullRequests: async () =>
        state.pr
          ? [
              {
                number: state.pr,
                headSha: listedHead ?? state.branch,
                headRef: CONVERGE_BRANCH,
                baseRef: "main",
              },
            ]
          : [],
      evaluateAndMerge: async (o, r, pr) => {
        if (!green) return { pr, outcome: "pending", checks: [], reason: "pending" };
        const merges = dryRun || write("merge", () => mergePr(pr.headSha));
        const outcome = merges ? "merged" : "awaiting-retry";
        return { pr, outcome, checks: [], reason: outcome };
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

  /** GitHub's native auto-merge merging the open PR, if there is one. */
  const autoMerge = ({ deleteBranch }) => {
    if (state.pr === null || !mergePr(state.branch)) return;
    if (deleteBranch) state.branch = undefined;
  };

  return { state, tick, holds, stampedWith, autoMerge, requestCount: () => requests };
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

test("a PR the sweep failed to close or replace is left open, not merged", async () => {
  for (const [config, fail] of [
    ["A", "closePullRequest"],
    ["D", "setBranchRef"],
    ["D", "clearVersion"],
  ]) {
    const repo = fakeRepo();
    await repo.tick("B");
    // A stamp to clear: B's own tick already cleared A's.
    if (fail === "clearVersion") repo.state.stamp = formatStamp(V, CONFIGS.C.hash);
    const before = { ...repo.state };
    const report = await repo.tick(config, { green: true, fail });
    assert.deepEqual(report.failed, [REPO], fail);
    assert.deepEqual(report.merged, [], fail);
    assert.deepEqual(
      report.awaitingChecks.map((a) => [a.pr.number, a.outcome]),
      [[1, "awaiting-retry"]],
      fail,
    );
    assert.deepEqual(repo.state, before, fail);
  }
});

test("a dry run reports an open PR it would update as awaiting its checks, and one it would not as merged", async () => {
  for (const [config, updated] of [
    ["D", true],
    ["E", true],
    ["B", false],
  ]) {
    const repo = fakeRepo();
    await repo.tick("B");
    const before = { ...repo.state };
    const report = await repo.tick(config, { green: true, dryRun: true });
    const { result } = report.convergeResults[0];
    assert.deepEqual(repo.state, before, config);
    assert.deepEqual(report.failed, [], config);
    assert.deepEqual(
      report.awaitingChecks.map((a) => [a.pr.number, a.outcome]),
      updated ? [[1, "pending"]] : [],
      config,
    );
    assert.deepEqual(
      report.merged.map((a) => a.pr.number),
      updated ? [] : [1],
      config,
    );
    assert.deepEqual(report.converged, updated ? [] : [REPO], config);
    assert.equal(
      describeConvergeResult(result, true),
      updated
        ? "1 file(s) would change (dry-run, PR #1 would be updated) (u)"
        : "PR #1 unchanged (u)",
      config,
    );
  }
});

test("a PR that auto-merges while its replacement is built restarts the converge on the merged files", async () => {
  for (const deleteBranch of [false, true]) {
    for (const dryRun of [false, true]) {
      const repo = fakeRepo();
      await repo.tick("B");
      // Request 4 reads the default branch's tree, after the PR and the
      // default branch's head.
      const interrupt = { at: 4, run: () => repo.autoMerge({ deleteBranch }) };
      const report = await repo.tick("E", { green: true, dryRun, interrupt });
      const label = JSON.stringify({ deleteBranch, dryRun });
      assert.deepEqual(report.failed, [], label);
      // Both the file B changed and the one E changes.
      assert.equal(report.convergeResults[0].result.changed.length, 2, label);
      if (dryRun) continue;
      assert.equal(report.convergeResults[0].result.pullRequest.number, 2, label);
      assert.deepEqual(repo.holds(), ["E"], label);
      assert.equal(repo.stampedWith(), "E", label);
    }
  }
});

test("no failed request and no auto-merge at any point of the converge stamps or merges another config's files", async () => {
  const interruptions = {
    fail: () => {
      throw new Error("simulated request failure");
    },
    autoMerge: (repo) => repo.autoMerge({ deleteBranch: false }),
    autoMergeDeletingBranch: (repo) => repo.autoMerge({ deleteBranch: true }),
  };
  for (const config of Object.keys(CONFIGS)) {
    for (const [name, run] of Object.entries(interruptions)) {
      for (let at = 1, reached = true; reached; at++) {
        const label = JSON.stringify({ config, name, at });
        const repo = fakeRepo();
        await repo.tick("B");
        const report = await repo.tick(config, {
          green: true,
          interrupt: { at, run: () => run(repo) },
        });
        reached = repo.requestCount() >= at;
        if (report.merged.length > 0) assert.ok(repo.holds().includes(config), label);
        const stamped = repo.stampedWith();
        assert.ok(stamped === undefined || repo.holds().includes(stamped), label);
        // With nothing interrupting them, later sweeps settle the repo.
        await repo.tick(config, { green: true });
        assert.equal(repo.stampedWith(), config, label);
        assert.ok(repo.holds().includes(config), label);
      }
    }
  }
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
