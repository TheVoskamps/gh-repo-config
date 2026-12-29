import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  buildDesiredFiles,
  CONVERGE_BRANCH,
  convergeRepoFiles,
  dependabotYmlIsCurrent,
  describeConvergeResult,
  FILE_MODE,
  formatStamp,
  MergeClient,
  runSweep,
  SWEEPER_WORKFLOW_PATH,
} from "../dist/index.js";

// Sequences of org-config edits, and of edits to the repo's own files, run
// through the real sweep, due check and file converge step against one
// in-memory repo. What they pin: a repo carries a config's stamp only while
// its default branch holds that config's files, and a repo whose
// dependabot.yml is out of date is converged whatever its stamp.

const ORG = "O";
const REPO = "fixture-repo";
// A second repo, with nothing to converge, that a sweep reaches after `REPO`.
const NEXT_REPO = "next-repo";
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

// Configs that change the sweeper repo's own workflow, for the sweeps of a
// `sweeper` repo below. Any other repo renders `A`'s payload from them.
const SWEEPER_CONFIGS = {
  F: { hash: "ffffffff", options: { communityFiles: {}, sweepSchedule: ["6 6 * * *"] } },
  G: { hash: "99999999", options: { communityFiles: {}, sweepSchedule: ["9 9 * * *"] } },
};

// Blob contents by SHA, as git computes it. Every repo below shares them.
const blobs = new Map();
function blobSha(content) {
  const sha = createHash("sha1")
    .update(`blob ${Buffer.byteLength(content)}\0${content}`)
    .digest("hex");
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
 * sorted entries, and a commit's a counter. With `sweeper`, it is the org's
 * sweeper repo, and its default branch holds the sweeper workflow too.
 */
function fakeRepo({ sweeper = false } = {}) {
  const sweeperOptions = sweeper ? { sweeperRepo: `${ORG}/${REPO}` } : {};
  const initialTree = desiredTree({ options: { ...CONFIGS.A.options, ...sweeperOptions } });
  const commits = new Map([["c0", { tree: initialTree, parentShas: [] }]]);
  const treesBySha = new Map();
  const state = {
    stamp: formatStamp(V, CONFIGS.A.hash),
    main: "c0",
    branch: undefined,
    pr: null,
    draft: false,
    body: "",
  };
  let prCount = 0;
  let failing;
  let interrupt;
  let listedPr;
  let withNextRepo;
  let requests = 0;

  const treeSha = (tree) => JSON.stringify([...tree].sort(([a], [b]) => (a < b ? -1 : 1)));

  /** Every commit `sha` reaches, itself included. */
  const ancestors = (sha, seen = new Set()) => {
    if (!seen.has(sha)) {
      seen.add(sha);
      for (const parent of commits.get(sha).parentShas) ancestors(parent, seen);
    }
    return seen;
  };

  const differs = (a, b) => a?.sha !== b?.sha || a?.mode !== b?.mode;
  /** The entries `head` changed against its parent. */
  const changedBy = (head) => {
    const { tree, parentShas } = commits.get(head);
    const base = commits.get(parentShas[0]).tree;
    return [...tree].filter(([path, blob]) => differs(blob, base.get(path)));
  };

  /** Whether the default branch changed a file `head` changed against its parent. */
  const conflicts = (head) => {
    const base = commits.get(commits.get(head).parentShas[0]).tree;
    const main = commits.get(state.main).tree;
    return changedBy(head).some(([path]) => differs(main.get(path), base.get(path)));
  };

  /**
   * Merge the open PR at `head` the way git does: the files `head` changed
   * against its parent land on the default branch. Returns `false`, merging
   * nothing, when `head` conflicts or the PR is a draft.
   */
  const mergePr = (head) => {
    if (state.draft || conflicts(head)) return false;
    const main = commits.get(state.main).tree;
    const changed = changedBy(head);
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
    getRepo: async () => ({ defaultBranch: "main", isPublic: true }),
    getBranchHeadSha: async (o, r, branch) => {
      const sha = branch === "main" ? state.main : state.branch;
      if (sha === undefined) throw new Error(`no ref heads/${branch}`);
      return sha;
    },
    findBranchHeadSha: async (o, r, branch) => (branch === "main" ? state.main : state.branch),
    // A commit no one else pushed is the converger App's, `conv[bot]`.
    listCommitsBetween: async (o, r, base, head) => {
      const onBase = ancestors(base);
      return [...ancestors(head)]
        .filter((sha) => !onBase.has(sha))
        .map((sha) => ({ sha, authorLogin: commits.get(sha).author ?? "conv[bot]" }));
    },
    readTree: async (o, r, commit) =>
      commits.get(commit === "heads/main" ? state.main : commit).tree,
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
        if (!exists && state.branch !== undefined) throw new Error("Reference already exists");
        state.branch = sha;
      }),
    findOpenPullRequest: async () => {
      const number = listedPr();
      return number
        ? { number, url: "u", nodeId: "n", draft: state.draft, body: state.body }
        : undefined;
    },
    createPullRequest: async (o, r, branch, base, title, body, draft) =>
      write("createPullRequest", () => {
        state.pr = ++prCount;
        state.draft = draft;
        state.body = body;
        return { number: state.pr, url: "u" };
      }),
    closePullRequest: async () =>
      write("closePullRequest", () => {
        const open = state.pr !== null;
        state.pr = null;
        return open;
      }),
    updatePullRequestBody: async (o, r, number, body) =>
      write("updatePullRequestBody", () => {
        state.body = body;
      }),
    convertPullRequestToDraft: async () =>
      write("convertPullRequestToDraft", () => {
        state.draft = true;
      }),
    markPullRequestReadyForReview: async () =>
      write("markPullRequestReadyForReview", () => {
        state.draft = false;
      }),
  };
  // A tick's `interrupt` runs just before the file converge step's request
  // number `interrupt.at`, or its requests of that name.
  const contents = Object.fromEntries(
    Object.entries(contentsMethods).map(([name, method]) => [
      name,
      async (...args) => {
        requests += 1;
        if (requests === interrupt?.at || name === interrupt?.at) interrupt.run();
        return method(...args);
      },
    ]),
  );

  const properties = {
    assertRepoFileHashDefined: async () => {},
    readDefaultMode: async () => ({ provenance: "set", raw: "opt-in" }),
    readPrivateCodeSecurityDefault: async () => ({ provenance: "set", raw: "leave-as-is" }),
    readAllRepoValues: async () => [
      { repo: REPO, mode: "opt-in", version: state.stamp },
      ...(withNextRepo ? [{ repo: NEXT_REPO, mode: "opt-in" }] : []),
    ],
    clearVersion: async () =>
      write("clearVersion", () => {
        state.stamp = undefined;
      }),
    stampVersion: async (names, stamp) =>
      write("stampVersion", () => {
        if (names.includes(REPO)) state.stamp = stamp;
      }),
  };

  /**
   * Run one sweep. `green` is whether an open PR's checks have passed, on
   * any head, or with `"before"` only on the head it had before this sweep.
   * `required` is the default branch's required checks. `listed` gives the
   * number of the PR each read of the PR list shows as open, when that is not
   * the repo's open PR. `nextRepo` adds `NEXT_REPO` to the sweep.
   */
  async function tick(
    configName,
    {
      green = false,
      required = ["ci"],
      policy = "manual",
      fail,
      dryRun = false,
      listedHead,
      listed = () => state.pr,
      nextRepo = false,
      interrupt: tickInterrupt,
    } = {},
  ) {
    const { hash, options } = { ...CONFIGS, ...SWEEPER_CONFIGS }[configName];
    const policyOptions = { ...sweeperOptions, sweeperUpdatePolicy: policy };
    const headBefore = state.branch;
    failing = fail;
    interrupt = tickInterrupt;
    listedPr = listed;
    withNextRepo = nextRepo;
    requests = 0;
    // The real client's decisions over this repo's state.
    const mergeClient = Object.assign(new MergeClient({ token: "t" }), {
      listOwnOpenPullRequests: async (o, r) => {
        const number = r === REPO ? listedPr() : null;
        return number
          ? [
              {
                number,
                headSha: listedHead ?? state.branch,
                headRef: CONVERGE_BRANCH,
                baseRef: "main",
                draft: state.draft,
              },
            ]
          : [];
      },
      listChangedFiles: async () => changedBy(state.branch).map(([path]) => path),
      getRequiredCheckContexts: async () => required,
      evaluateRequiredChecks: async (o, r, headSha, contexts) => {
        const passed = green === "before" ? headSha === headBefore : green;
        return contexts.map((context) => ({ context, state: passed ? "green" : "pending" }));
      },
      readTestMerge: async () =>
        conflicts(state.branch)
          ? { kind: "conflicting" }
          : { kind: "clean", sha: `test-merge-${state.branch}` },
      mergePullRequest: async (o, r, number, headSha) => write("merge", () => mergePr(headSha)),
    });
    return runSweep(properties, ORG, V, {
      log: () => {},
      configHash: hash,
      dryRun,
      ...policyOptions,
      // Its reads come before the converge step, so no `interrupt` counts them.
      dependabotYmlIsCurrent: (name) =>
        name === NEXT_REPO || dependabotYmlIsCurrent(contentsMethods, ORG, REPO, options),
      converge: (name) =>
        name === NEXT_REPO
          ? { changed: [], noop: true }
          : convergeRepoFiles(contents, ORG, REPO, dryRun, {
              ...options,
              ...policyOptions,
              appSlug: "conv",
            }),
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

  /** A commit by `author` onto the work branch, changing no file; returns its SHA. */
  const pushCommit = (author) => {
    const sha = `c${commits.size}`;
    commits.set(sha, { tree: commits.get(state.branch).tree, parentShas: [state.branch], author });
    state.branch = sha;
    return sha;
  };

  /** A person's commit to the default branch, writing `content` at `path`, or removing it. */
  const editMain = (path, content) => {
    const tree = new Map(commits.get(state.main).tree);
    if (content === undefined) tree.delete(path);
    else tree.set(path, { sha: blobSha(content), mode: FILE_MODE.regular });
    const sha = `c${commits.size}`;
    commits.set(sha, { tree, parentShas: [state.main] });
    state.main = sha;
  };
  /** The content the default branch holds at `path`. */
  const onMain = (path) => blobs.get(commits.get(state.main).tree.get(path)?.sha);

  return {
    state,
    tick,
    holds,
    stampedWith,
    autoMerge,
    pushCommit,
    editMain,
    onMain,
    requestCount: () => requests,
  };
}

const DEPENDABOT = ".github/dependabot.yml";
const ecosystemsIn = (text) =>
  [...text.matchAll(/^ {2}- package-ecosystem: "(.*)"$/gm)].map((m) => m[1]);

test("a stamped repo that gains or loses an ecosystem's files is converged by the next sweep, and then skipped", async () => {
  const repo = fakeRepo();
  const { stamp } = repo.state;
  const sweepsTo = async (ecosystems, label) => {
    assert.equal(repo.state.stamp, stamp, label);
    const report = await repo.tick("A", { green: true });
    assert.equal(report.results[0].action, "converge", label);
    assert.match(report.results[0].reason, /dependabot\.yml is not the one/, label);
    assert.deepEqual(report.convergeResults[0].result.changed, [DEPENDABOT], label);
    assert.deepEqual(ecosystemsIn(repo.onMain(DEPENDABOT)), ecosystems, label);
    assert.equal(repo.state.stamp, stamp, label);
    const next = await repo.tick("A", { green: true });
    assert.equal(next.results[0].action, "skip-current", label);
  };
  assert.equal((await repo.tick("A")).results[0].action, "skip-current");
  assert.deepEqual(ecosystemsIn(repo.onMain(DEPENDABOT)), ["github-actions"]);

  repo.editMain("web/package.json", "{}");
  await sweepsTo(["github-actions", "npm"], "first npm file");
  repo.editMain("api/package.json", "{}");
  repo.editMain("web/package.json");
  assert.equal((await repo.tick("A")).results[0].action, "skip-current", "one npm file is left");
  repo.editMain("api/package.json");
  await sweepsTo(["github-actions"], "last npm file gone");
});

test("a stamped repo whose dependabot.yml was edited by hand or deleted gets the rendered file back", async () => {
  for (const edited of ["version: 2\nupdates: []\n", undefined]) {
    const repo = fakeRepo();
    const rendered = repo.onMain(DEPENDABOT);
    repo.editMain(DEPENDABOT, edited);
    const before = { ...repo.state };
    const dry = await repo.tick("A", { dryRun: true });
    assert.equal(dry.results[0].action, "converge");
    assert.deepEqual(repo.state, before);

    await repo.tick("A", { green: true });
    assert.equal(repo.onMain(DEPENDABOT), rendered);
    assert.equal(repo.stampedWith(), "A");
  }
});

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

test("an obsolete PR reopened on a repo stamped current is left open, and the next converge closes it", async () => {
  for (const [draft, outcome] of [
    [false, "awaiting-retry"],
    [true, "awaiting-human"],
  ]) {
    const repo = fakeRepo();
    await repo.tick("B");
    await repo.tick("A");
    assert.equal(repo.state.pr, null);
    assert.equal(repo.stampedWith(), "A");

    repo.state.pr = 1;
    repo.state.draft = draft;
    const before = { ...repo.state };
    for (const dryRun of [true, false]) {
      const label = JSON.stringify({ draft, dryRun });
      const report = await repo.tick("A", { green: true, dryRun });
      assert.equal(report.results[0].action, "skip-current", label);
      assert.deepEqual(report.merged, [], label);
      assert.deepEqual(
        report.awaitingChecks.map((a) => [a.pr.number, a.outcome]),
        [[1, outcome]],
        label,
      );
      assert.deepEqual(report.failed, [], label);
      assert.deepEqual(repo.state, before, label);
      assert.deepEqual(repo.holds(), ["A", "C"], label);
    }

    await repo.tick("C", { green: true });
    assert.equal(repo.state.pr, null);
    assert.equal(repo.stampedWith(), "C");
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
        ? "1 file(s) would change (dry-run, branch with open PR #1: it would be updated) (u)"
        : "PR #1 unchanged (u)",
      config,
    );
  }
});

test("a PR a person closed is replaced from a fresh converger commit, and the log names another author's commit on its branch", async () => {
  for (const author of ["ada", undefined]) {
    const repo = fakeRepo();
    await repo.tick("B");
    const pushed = author === undefined ? undefined : repo.pushCommit(author);
    repo.state.pr = null;
    const named = pushed === undefined ? [] : [pushed];
    const label = JSON.stringify({ author });

    const before = { ...repo.state };
    const dry = (await repo.tick("D", { dryRun: true })).convergeResults[0].result;
    assert.deepEqual(repo.state, before, label);
    assert.deepEqual(dry.discardedCommits, named, label);
    const dryLine = describeConvergeResult(dry, true);
    assert.match(dryLine, /\(dry-run, branch with no open PR: /, label);
    assert.equal(dryLine.includes("discarded"), pushed !== undefined, label);
    if (pushed !== undefined) assert.ok(dryLine.includes(pushed), label);

    const real = (await repo.tick("D")).convergeResults[0].result;
    assert.equal(real.pullRequest.number, 2, label);
    assert.equal(real.pullRequest.updated, false, label);
    assert.deepEqual(real.discardedCommits, named, label);
    assert.equal(repo.state.branch, real.pullRequest.headSha, label);
    const line = describeConvergeResult(real, false);
    assert.equal(line.includes("discarded"), pushed !== undefined, label);
    if (pushed !== undefined) assert.ok(line.includes(pushed), label);

    await repo.tick("D", { green: true });
    assert.deepEqual(repo.holds(), ["D"], label);
    assert.equal(repo.stampedWith(), "D", label);
  }
});

test("a dry run's log line says whether it found no branch, a branch with no open PR, or one with an open PR", () => {
  const changed = ["a", "b"];
  assert.equal(
    describeConvergeResult({ changed, noop: false }, true),
    "2 file(s) would change (dry-run, no branch: it would be created and a PR opened)",
  );
  assert.equal(
    describeConvergeResult({ changed, noop: false, discardedCommits: [] }, true),
    "2 file(s) would change (dry-run, branch with no open PR: it would be reset and a PR opened)",
  );
  assert.equal(
    describeConvergeResult({ changed, noop: false, discardedCommits: ["s1", "s2"] }, true),
    "2 file(s) would change (dry-run, branch with no open PR: it would be reset and a PR opened)" +
      "; other authors' commits would be discarded from the branch: s1, s2",
  );
  assert.equal(
    describeConvergeResult(
      { changed, noop: false, outdatedPullRequest: { number: 3, url: "u", draft: false } },
      true,
    ),
    "2 file(s) would change (dry-run, branch with open PR #3: it would be updated) (u)",
  );
});

test("a real run's log line names each commit it discarded", () => {
  const pullRequest = {
    number: 4,
    url: "u",
    headSha: "h",
    updated: false,
    unchanged: false,
    draft: false,
  };
  assert.equal(
    describeConvergeResult(
      { changed: ["a"], noop: false, pullRequest, discardedCommits: ["s1", "s2"] },
      false,
    ),
    "PR #4 opened (u); other authors' commits discarded from the branch: s1, s2",
  );
  assert.equal(
    describeConvergeResult(
      { changed: ["a"], noop: false, pullRequest, discardedCommits: [] },
      false,
    ),
    "PR #4 opened (u)",
  );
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

test("an obsolete PR that auto-merges before its close restarts the converge on the merged files", async () => {
  for (const deleteBranch of [false, true]) {
    const repo = fakeRepo();
    await repo.tick("B");
    const interrupt = { at: "closePullRequest", run: () => repo.autoMerge({ deleteBranch }) };
    const report = await repo.tick("A", { green: true, interrupt });
    const label = JSON.stringify({ deleteBranch });
    assert.deepEqual(report.failed, [], label);
    assert.equal(report.convergeResults[0].result.pullRequest.number, 2, label);
    assert.deepEqual(repo.holds(), ["A", "C"], label);
    assert.equal(repo.stampedWith(), "A", label);
  }
});

test("a PR list that keeps showing a merged PR as open fails the repo, and the sweep goes on", async () => {
  for (const [label, config, dryRun, shown] of [
    // No diff: each attempt finds the PR merged when it closes it.
    ["always listed", "B", false, () => 1],
    // A diff: each attempt's second read of the list no longer shows the PR.
    ["listed on every other read", "A", false, (read) => (read % 2 === 1 ? 1 : null)],
    ["listed on every other read, dry run", "A", true, (read) => (read % 2 === 1 ? 1 : null)],
  ]) {
    const repo = fakeRepo();
    await repo.tick("B");
    repo.autoMerge({ deleteBranch: false });
    const before = { ...repo.state };
    let reads = 0;
    const listed = () => {
      reads += 1;
      if (reads > 100) throw new Error("the PR list is read without end");
      return shown(reads);
    };
    const report = await repo.tick(config, { green: true, dryRun, listed, nextRepo: true });
    assert.deepEqual(report.failed, [REPO], label);
    assert.match(
      report.results[0].reason,
      /Gave up converging O\/fixture-repo after 3 attempts: O\/fixture-repo#1 /,
      label,
    );
    assert.deepEqual(report.merged, [], label);
    assert.deepEqual(report.converged, [NEXT_REPO], label);
    assert.deepEqual(repo.state, before, label);
    assert.equal(repo.state.stamp, undefined, label);

    // Once the list has caught up, a later sweep settles the repo.
    await repo.tick(config, { green: true });
    assert.equal(repo.stampedWith(), config, label);
    assert.ok(repo.holds().includes(config), label);
  }
});

// The paths a PR body lists as changed.
function listedPaths(body) {
  return [...body.matchAll(/^- `(.+)`$/gm)].map((m) => m[1]);
}

test("an updated PR's body lists the files it now changes, also after a failed body update", async () => {
  for (const fail of [undefined, "updatePullRequestBody"]) {
    const repo = fakeRepo();
    await repo.tick("B");
    assert.deepEqual(listedPaths(repo.state.body), [".github/workflows/auto-rebase-prs.yml"]);
    const report = await repo.tick("E", { fail });
    assert.deepEqual(report.failed, []);
    if (fail) await repo.tick("E");
    assert.equal(repo.state.pr, 1);
    assert.deepEqual(listedPaths(repo.state.body), [".github/dependabot.yml"], fail);
  }
});

test("a green PR whose description cannot be updated is merged, and the failed update reported", async () => {
  const repo = fakeRepo();
  await repo.tick("B");
  repo.state.body = "edited by a maintainer";
  const report = await repo.tick("B", { green: true, fail: "updatePullRequestBody" });
  assert.deepEqual(report.failed, []);
  assert.deepEqual(
    report.merged.map((a) => a.pr.number),
    [1],
  );
  assert.equal(
    describeConvergeResult(report.convergeResults[0].result, false),
    "PR #1 unchanged (u); description not updated — simulated updatePullRequestBody failure",
  );
  assert.deepEqual(repo.holds(), ["B"]);
  assert.equal(repo.stampedWith(), "B");
});

test("an open PR's body explains the draft exactly while the sweeper workflow is held", async () => {
  const repo = fakeRepo({ sweeper: true });
  const note = /keeps such\na PR a \*\*draft\*\*/;
  await repo.tick("B");
  assert.doesNotMatch(repo.state.body, note);
  await repo.tick("F");
  assert.equal(repo.state.draft, true);
  assert.deepEqual(listedPaths(repo.state.body), [SWEEPER_WORKFLOW_PATH]);
  assert.match(repo.state.body, note);
  // The policy releases the hold, and the branch does not move.
  const { branch } = repo.state;
  await repo.tick("F", { policy: "auto" });
  assert.equal(repo.state.branch, branch);
  assert.equal(repo.state.draft, false);
  assert.doesNotMatch(repo.state.body, note);
});

// What a sweep reports about the repo's open PR and what follows from it.
function outcomes(report) {
  return {
    prs: [...report.merged, ...report.awaitingChecks].map((a) => [a.pr.number, a.outcome]),
    closed: report.convergeResults[0]?.result.closedPullRequest,
    deferred: report.rulesetDeferred,
    converged: report.converged,
    failed: report.failed,
  };
}

test("a dry run reports for an open sweeper-repo PR what the real run does, and writes nothing", async () => {
  const seen = new Set();
  const cases = ["B", "F"].flatMap((first) =>
    ["manual", "auto"].flatMap((firstPolicy) =>
      [false, true].flatMap((draft) =>
        ["A", "B", "D", "F", "G"].flatMap((config) =>
          ["manual", "auto", "off"].flatMap((policy) =>
            [false, "before"].flatMap((green) =>
              [["ci"], []].map((required) => ({
                first,
                firstPolicy,
                draft,
                config,
                policy,
                green,
                required,
              })),
            ),
          ),
        ),
      ),
    ),
  );
  for (const { first, firstPolicy, draft, config, ...options } of cases) {
    const label = JSON.stringify({ first, firstPolicy, draft, config, ...options });
    const run = async (dryRun) => {
      const repo = fakeRepo({ sweeper: true });
      await repo.tick(first, { policy: firstPolicy });
      // Whatever the sweep left, a person may have changed it since.
      repo.state.draft = draft;
      const before = { ...repo.state };
      const report = await repo.tick(config, { ...options, dryRun });
      if (dryRun) assert.deepEqual(repo.state, before, label);
      return outcomes(report);
    };
    const real = await run(false);
    assert.deepEqual(await run(true), real, label);
    for (const [, outcome] of real.prs) seen.add(outcome);
  }
  assert.deepEqual([...seen].sort(), ["awaiting-human", "merged", "pending"]);
});

test("a held PR is reported as awaiting a human when its converge fails or its listed head lags", async () => {
  for (const [label, draft, options, outcome] of [
    ["held draft", true, { fail: "setBranchRef" }, "awaiting-human"],
    ["marked ready by a person", false, { fail: "setBranchRef" }, "awaiting-human"],
    ["hold withdrawn", true, { fail: "setBranchRef", policy: "auto" }, "awaiting-retry"],
    ["lagging list", true, { lag: true }, "awaiting-human"],
    ["lagging list, hold withdrawn", true, { lag: true, policy: "auto" }, "awaiting-retry"],
  ]) {
    const { lag, ...tickOptions } = options;
    const repo = fakeRepo({ sweeper: true });
    await repo.tick("F");
    repo.state.draft = draft;
    const listedHead = lag ? repo.state.branch : undefined;
    const report = await repo.tick("G", { green: true, listedHead, ...tickOptions });
    assert.deepEqual(report.merged, [], label);
    assert.deepEqual(
      report.awaitingChecks.map((a) => [a.pr.number, a.outcome]),
      [[1, outcome]],
      label,
    );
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
        // A merge alone fails nothing. One that deletes the branch can fail
        // the read of it.
        if (name === "autoMerge") assert.deepEqual(report.failed, [], label);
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
    "updatePullRequestBody",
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
