import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  ContentsClient,
  convergeRepoFiles,
  dependabotYmlIsCurrent,
  buildDesiredFiles,
  readOrgCommunityFiles,
  COMMUNITY_FILE_PATHS,
  COMMUNITY_SOURCE_REPO,
  CONVERGE_BRANCH,
  FILE_MODE,
  GITLINK_MODE,
  SWEEPER_WORKFLOW_PATH,
} from "../dist/index.js";

// A programmable fake fetch: routes matched by (method, url-substring)
// with an optional predicate; each returns a canned body. Records calls.
function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body });
    for (const route of routes) {
      const methodMatch = (route.method ?? "GET") === method;
      const urlMatch = url.includes(route.match);
      const predMatch = route.when ? route.when(url, body) : true;
      if (methodMatch && urlMatch && predMatch) {
        const status = route.status ?? 200;
        return {
          ok: status < 400,
          status,
          statusText: route.statusText ?? "OK",
          json: async () => route.body ?? {},
          text: async () => JSON.stringify(route.body ?? {}),
        };
      }
    }
    throw new Error(`unexpected fetch: ${method} ${url}`);
  };
  fn.calls = calls;
  return fn;
}

const OWNER = "TheVoskamps";
const REPO = "example";
const CTX = { org: OWNER, repo: REPO, defaultBranch: "main" };

// Build a base64 blob body for a given content string.
function blobBody(content) {
  return { content: Buffer.from(content, "utf8").toString("base64"), encoding: "base64" };
}

// The org's community-file seed content, served from its `.github` repo
// (issue #90). Every route set below carries these by default so the
// pre-#90 seeding expectations hold; individual tests drop a file or the
// whole repo to exercise the absent cases.
const ORG_COMMUNITY = {
  CONTRIBUTORS: "Ada Lovelace <ada@example.org>\n",
  LICENSE: "MIT License\n\nCopyright (c) TheVoskamps\n",
  PATENTS: "No patent grant.\n",
  "PRIOR_ART.md": "# Prior art\n",
};
const COMMUNITY_URL = `/repos/${OWNER}/${COMMUNITY_SOURCE_REPO}/contents/`;

// Routes for the org's `.github` repo contents API. `files` maps path ->
// content for the files present there; `repoExists: false` 404s every
// path (an org with no `.github` repo at all). A path not in `files` 404s.
function communityRoutes({ files = ORG_COMMUNITY, repoExists = true } = {}) {
  const routes = [];
  if (repoExists) {
    for (const [path, content] of Object.entries(files)) {
      routes.push({
        match: `${COMMUNITY_URL}${path}`,
        body: { type: "file", ...blobBody(content) },
      });
    }
  }
  routes.push({ match: COMMUNITY_URL, status: 404, statusText: "Not Found", body: {} });
  return routes;
}

// The trees API's entry list for a path -> { sha, mode, type } map.
function rawTree(treeEntries) {
  return Object.entries(treeEntries).map(([path, e]) => ({
    path,
    mode: e.mode,
    type: e.type ?? "blob",
    sha: e.sha,
  }));
}

// Routes that make the target repo report a given tree + blob contents.
// `treeEntries` maps path -> { sha, mode, type }, `type` defaulting to
// `blob`; `blobs` maps sha -> content. `repoFields` are the repo object's
// fields beside its default branch.
function readRoutes({
  treeEntries = {},
  blobs = {},
  community = {},
  repoFields = { visibility: "public" },
}) {
  const tree = rawTree(treeEntries);
  return [
    ...communityRoutes(community),
    {
      match: `/repos/${OWNER}/${REPO}`,
      when: (u) => u.endsWith(`/${REPO}`),
      body: { default_branch: "main", ...repoFields },
    },
    { match: "/git/ref/heads/main", body: { object: { sha: "basecommit" } } },
    { match: "/git/trees/basecommit", body: { tree, truncated: false } },
    ...Object.entries(blobs).map(([sha, content]) => ({
      match: `/git/blobs/${sha}`,
      body: blobBody(content),
    })),
  ];
}

// Write routes: blob/tree/commit creation, ref set, PR list/create, the
// close and body update of `OPEN_PR_7`, and the draft-state GraphQL
// mutations. `branchHead` is the work branch's head commit an open PR
// reports; its default differs from the tree and parent this converge
// writes, so the branch is reset. `branch` is whether the work branch
// exists, as it does by default exactly when a PR is open on it, and
// `branchCommits` are the compare API's entries for the commits on it the
// default branch lacks.
function writeRoutes({
  openPr = [],
  branchHead = { tree: "oldtree", parents: ["oldbase"] },
  branch = openPr.length > 0,
  branchCommits = [],
} = {}) {
  return [
    branch
      ? { match: `/git/ref/heads/${CONVERGE_BRANCH}`, body: { object: { sha: "branchhead" } } }
      : { match: `/git/ref/heads/${CONVERGE_BRANCH}`, status: 404, statusText: "Not Found" },
    {
      match: "/compare/basecommit...branchhead",
      body: { total_commits: branchCommits.length, commits: branchCommits },
    },
    {
      match: "/git/commits/branchhead",
      body: {
        sha: "branchhead",
        tree: { sha: branchHead.tree },
        parents: branchHead.parents.map((sha) => ({ sha })),
      },
    },
    { match: "/git/blobs", method: "POST", body: { sha: "newblob" } },
    { match: "/git/trees", method: "POST", body: { sha: "newtree" } },
    { match: "/git/commits", method: "POST", body: { sha: "newcommit" } },
    { match: "/git/refs/heads/" + CONVERGE_BRANCH, method: "PATCH", body: {} },
    { match: "/git/refs", method: "POST", body: {} },
    { match: "/pulls?state=open", method: "GET", body: openPr },
    { match: "/pulls/7", method: "PATCH", body: { number: 7, state: "closed", merged: false } },
    {
      match: "/pulls",
      method: "POST",
      body: {
        number: 42,
        node_id: "PR_42",
        html_url: "https://example/pr/42",
        head: { ref: CONVERGE_BRANCH },
      },
    },
    {
      match: "/graphql",
      method: "POST",
      body: { data: { convertPullRequestToDraft: { pullRequest: { isDraft: true } } } },
    },
  ];
}

test("no diff → no branch, no PR (complete no-op)", async () => {
  // Precompute the desired files and seed the target tree with their
  // exact content and correct modes so nothing differs.
  const desired = buildDesiredFiles(CTX, { communityFiles: ORG_COMMUNITY });
  const treeEntries = {};
  const blobs = {};
  for (const f of desired) {
    const sha = "sha-" + f.path;
    treeEntries[f.path] = {
      sha,
      mode: f.executable ? FILE_MODE.executable : FILE_MODE.regular,
    };
    blobs[sha] = f.content;
  }
  const fetch = fakeFetch([...readRoutes({ treeEntries, blobs }), ...writeRoutes()]);
  const client = new ContentsClient({ token: "t", fetch });
  const result = await convergeRepoFiles(client, OWNER, REPO, false);

  assert.equal(result.noop, true);
  assert.deepEqual(result.changed, []);
  assert.equal(result.pullRequest, undefined);
  // No write calls were made.
  assert.equal(
    fetch.calls.some((c) => c.method !== "GET"),
    false,
  );
});

// The `package-ecosystem` of each entry of a rendered dependabot.yml.
const ecosystemsIn = (text) =>
  [...text.matchAll(/^ {2}- package-ecosystem: "(.*)"$/gm)].map((m) => m[1]);

test("the default branch's file list decides the ecosystems dependabot.yml is written with", async () => {
  const file = { sha: "s", mode: FILE_MODE.regular };
  const treeEntries = {
    "api/go.mod": file,
    "node_modules/x/package.json": file,
    infra: { ...file, type: "tree" },
    // A submodule is no file, whatever its name.
    "modules/vpc.tf": { sha: "c", mode: GITLINK_MODE, type: "commit" },
  };
  const fetch = fakeFetch([...readRoutes({ treeEntries }), ...writeRoutes()]);
  await convergeRepoFiles(new ContentsClient({ token: "t", fetch }), OWNER, REPO, false);
  const written = fetch.calls
    .filter((c) => c.method === "POST" && c.url.endsWith("/git/blobs"))
    .map((c) => Buffer.from(c.body.content, "base64").toString("utf8"))
    .find((text) => text.includes("package-ecosystem:"));
  assert.deepEqual(ecosystemsIn(written), ["github-actions", "gomod"]);
});

test("dependabotYmlIsCurrent compares the rendered file's blob hash with the file list's, in two requests", async () => {
  const defaultBranch = "release/v1";
  const options = { dependabotIgnore: ["left-pad"], repoConfig: {} };
  const { content } = buildDesiredFiles(
    { ...CTX, defaultBranch },
    { ...options, repoPaths: ["package.json"] },
  ).find((f) => f.path === ".github/dependabot.yml");
  const sha = createHash("sha1")
    .update(`blob ${Buffer.byteLength(content)}\0${content}`)
    .digest("hex");
  const dependabot = { ".github/dependabot.yml": { sha, mode: FILE_MODE.regular } };
  const npm = { "package.json": { sha: "s", mode: FILE_MODE.regular } };
  const check = async (treeEntries, checkOptions = options) => {
    const fetch = fakeFetch([
      { match: "/git/trees/", body: { tree: rawTree(treeEntries), truncated: false } },
      { match: `/repos/${OWNER}/${REPO}`, body: { default_branch: defaultBranch } },
    ]);
    const client = new ContentsClient({ token: "t", fetch });
    const current = await dependabotYmlIsCurrent(client, OWNER, REPO, checkOptions);
    assert.deepEqual(
      fetch.calls.map((c) => [c.method, c.url.slice(c.url.indexOf(REPO))]),
      [
        ["GET", REPO],
        ["GET", `${REPO}/git/trees/heads%2Frelease%2Fv1?recursive=1`],
      ],
    );
    return current;
  };
  assert.equal(await check({ ...dependabot, ...npm }), true);
  assert.equal(await check(npm), false, "absent");
  assert.equal(await check(dependabot), false, "rendered for an ecosystem the repo lost");
  assert.equal(await check({ ...dependabot, ...npm, "go.mod": npm["package.json"] }), false);
  assert.equal(await check({ ...dependabot, ...npm }, {}), false, "another config's render");
  // A file that cannot be rendered is left to the converge to report.
  const unrenderable = { namedDependabotGroups: { acme: [] } };
  assert.equal(await check({ ...dependabot, ...npm }, unrenderable), false);
});

test("empty target → all files changed, blobs+tree+commit+ref+PR created", async () => {
  const fetch = fakeFetch([
    ...readRoutes({ treeEntries: {}, blobs: {} }),
    ...writeRoutes({ openPr: [] }),
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  const result = await convergeRepoFiles(client, OWNER, REPO, false);

  assert.equal(result.noop, false);
  assert.equal(
    result.changed.length,
    buildDesiredFiles(CTX, { communityFiles: ORG_COMMUNITY }).length,
  );
  assert.deepEqual(result.pullRequest, {
    number: 42,
    url: "https://example/pr/42",
    headSha: "newcommit",
    updated: false,
    unchanged: false,
    draft: false,
  });

  // A blob was created per changed file; a new ref was created (POST),
  // not force-updated (PATCH), since no work branch existed.
  const blobPosts = fetch.calls.filter((c) => c.method === "POST" && c.url.includes("/git/blobs"));
  assert.equal(blobPosts.length, result.changed.length);
  assert.equal(
    fetch.calls.some((c) => c.method === "POST" && c.url.endsWith("/git/refs")),
    true,
  );
  assert.equal(
    fetch.calls.some((c) => c.method === "PATCH"),
    false,
  );
});

// Every call that is not a read, as [method, path under the repo, body].
function writes(fetch) {
  return fetch.calls
    .filter((c) => c.method !== "GET")
    .map((c) => [c.method, c.url.slice(c.url.indexOf(`/${REPO}/`) + REPO.length + 2), c.body]);
}

const CLOSE_PR_7 = ["PATCH", "pulls/7", { state: "closed" }];

// Read routes for a target whose default branch already holds every
// desired file.
function convergedRoutes() {
  const treeEntries = {};
  const blobs = {};
  for (const f of buildDesiredFiles(CTX, { communityFiles: ORG_COMMUNITY })) {
    const sha = "sha-" + f.path;
    treeEntries[f.path] = { sha, mode: f.executable ? FILE_MODE.executable : FILE_MODE.regular };
    blobs[sha] = f.content;
  }
  return readRoutes({ treeEntries, blobs });
}

test("no diff closes the PR an earlier tick left open, and a dry run only reports it", async () => {
  for (const dryRun of [false, true]) {
    const fetch = fakeFetch([...convergedRoutes(), ...writeRoutes({ openPr: [OPEN_PR_7] })]);
    const client = new ContentsClient({ token: "t", fetch });
    assert.deepEqual(await convergeRepoFiles(client, OWNER, REPO, dryRun), {
      changed: [],
      noop: true,
      closedPullRequest: { number: 7, url: "https://example/pr/7" },
    });
    assert.deepEqual(writes(fetch), dryRun ? [] : [CLOSE_PR_7]);
  }
});

test("no diff throws when the obsolete PR cannot be closed", async () => {
  const fetch = fakeFetch([
    ...convergedRoutes(),
    {
      match: "/pulls/7",
      method: "PATCH",
      status: 500,
      statusText: "Internal Server Error",
    },
    ...writeRoutes({ openPr: [OPEN_PR_7] }),
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  await assert.rejects(
    () => convergeRepoFiles(client, OWNER, REPO, false),
    /Failed to close .*#7: 500/,
  );
});

test("closePullRequest and updatePullRequestBody patch the PR, and a close reports a PR that merged first", async () => {
  for (const merged of [false, true]) {
    const fetch = fakeFetch([
      { match: "/pulls/7", method: "PATCH", body: { number: 7, state: "closed", merged } },
    ]);
    const client = new ContentsClient({ token: "t", fetch });
    assert.equal(await client.closePullRequest(OWNER, REPO, 7), !merged);
    await client.updatePullRequestBody(OWNER, REPO, 7, "text");
    assert.deepEqual(writes(fetch), [CLOSE_PR_7, ["PATCH", "pulls/7", { body: "text" }]]);
  }
});

test("an open PR's body is replaced only when it is not the one this tick renders", async () => {
  const opened = fakeFetch([...readRoutes({}), ...writeRoutes()]);
  await convergeRepoFiles(new ContentsClient({ token: "t", fetch: opened }), OWNER, REPO, false);
  const { body } = createdPr(opened);
  for (const [current, updates] of [
    [body, []],
    ["other text", [["PATCH", "pulls/7", { body }]]],
    [null, [["PATCH", "pulls/7", { body }]]],
  ]) {
    const fetch = fakeFetch([
      ...readRoutes({}),
      ...writeRoutes({ openPr: [{ ...OPEN_PR_7, body: current }] }),
    ]);
    const client = new ContentsClient({ token: "t", fetch });
    await convergeRepoFiles(client, OWNER, REPO, false);
    assert.deepEqual(
      writes(fetch).filter(([, path]) => path === "pulls/7"),
      updates,
    );
  }
});

test("the open PR is read before the default branch, so a merge between the two reads is seen", async () => {
  const fetch = fakeFetch([...convergedRoutes(), ...writeRoutes()]);
  const client = new ContentsClient({ token: "t", fetch });
  await convergeRepoFiles(client, OWNER, REPO, false);
  const at = (part) => fetch.calls.findIndex((c) => c.url.includes(part));
  assert.ok(at("/pulls?state=open") !== -1);
  assert.ok(at("/pulls?state=open") < at("/git/ref/heads/main"));
});

test("only a PR into the default branch is taken for the converger's own", async () => {
  const fetch = fakeFetch([
    ...readRoutes({ treeEntries: {}, blobs: {} }),
    ...writeRoutes({ openPr: [OPEN_PR_7] }),
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  await convergeRepoFiles(client, OWNER, REPO, false);
  const bases = fetch.calls
    .filter((c) => c.url.includes("/pulls?state=open"))
    .map((c) => new URL(c.url).searchParams.get("base"));
  assert.deepEqual(bases, ["main", "main"]);
});

// The work branch's create, refused with GitHub's 422 and `message`.
function refCreateRefused(message) {
  return {
    match: "/git/refs",
    method: "POST",
    status: 422,
    statusText: "Unprocessable Entity",
    body: { message },
  };
}

test("a work branch GitHub refuses to create throws GitHub's reason, and is not force-updated", async () => {
  const fetch = fakeFetch([
    ...readRoutes({ treeEntries: {}, blobs: {} }),
    refCreateRefused("Repository rule violations found"),
    ...writeRoutes({ openPr: [] }),
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  await assert.rejects(
    () => convergeRepoFiles(client, OWNER, REPO, false),
    /Failed to create ref heads\/gh-repo-config\/converge .*: 422 .*Repository rule violations found/,
  );
  assert.deepEqual(
    refWrites(fetch).map((c) => c.method),
    ["POST"],
  );
});

const APP_SLUG = "converger";

// A compare API entry for commit `sha`, by GitHub account `login`, or by
// no account GitHub knows when `login` is null.
function branchCommit(sha, login) {
  return { sha, author: login === null ? null : { login } };
}

test("with no work branch, the branch is created and a PR opened", async () => {
  const fetch = fakeFetch([
    ...readRoutes({ treeEntries: {}, blobs: {} }),
    ...writeRoutes({ openPr: [], branch: false }),
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  const result = await convergeRepoFiles(client, OWNER, REPO, false, { appSlug: APP_SLUG });
  assert.equal(result.pullRequest.number, 42);
  assert.equal(result.discardedCommits, undefined);
  assert.deepEqual(
    refWrites(fetch).map((c) => [c.method, c.body]),
    [["POST", { ref: `refs/heads/${CONVERGE_BRANCH}`, sha: "newcommit" }]],
  );
});

test("a work branch with no open PR is updated onto this run's commit alone, with no create, and a new PR opened", async () => {
  const fetch = fakeFetch([
    ...readRoutes({ treeEntries: {}, blobs: {} }),
    ...writeRoutes({
      openPr: [],
      branch: true,
      branchCommits: [branchCommit("appsha", `${APP_SLUG}[bot]`), branchCommit("humansha", "ada")],
    }),
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  const result = await convergeRepoFiles(client, OWNER, REPO, false, { appSlug: APP_SLUG });
  assert.equal(result.pullRequest.number, 42);
  assert.equal(result.pullRequest.headSha, "newcommit");
  assert.ok(createdPr(fetch));
  assert.deepEqual(
    commitPosts(fetch).map((c) => [c.body.tree, c.body.parents]),
    [["newtree", ["basecommit"]]],
  );
  assert.deepEqual(
    refWrites(fetch).map((c) => [c.method, c.body]),
    [["PATCH", { sha: "newcommit", force: true }]],
  );
  assert.deepEqual(result.discardedCommits, ["humansha"]);
});

test("a PR create that fails after the reset throws an error naming the discarded commits", async () => {
  for (const [label, commits, suffix] of [
    [
      "other authors' commits",
      [
        branchCommit("appsha", `${APP_SLUG}[bot]`),
        branchCommit("h1", "ada"),
        branchCommit("h2", null),
      ],
      "; other authors' commits discarded from the branch: h1, h2",
    ],
    ["the App's alone", [branchCommit("appsha", `${APP_SLUG}[bot]`)], ""],
  ]) {
    const fetch = fakeFetch([
      ...readRoutes({ treeEntries: {}, blobs: {} }),
      {
        match: "/pulls",
        method: "POST",
        status: 422,
        statusText: "Unprocessable Entity",
      },
      ...writeRoutes({ openPr: [], branch: true, branchCommits: commits }),
    ]);
    const client = new ContentsClient({ token: "t", fetch });
    const err = await convergeRepoFiles(client, OWNER, REPO, false, { appSlug: APP_SLUG }).then(
      () => assert.fail(`${label}: expected a rejection`),
      (e) => e,
    );
    assert.equal(
      err.message,
      `Failed to create PR for ${OWNER}/${REPO}: 422 Unprocessable Entity${suffix}`,
      label,
    );
    assert.deepEqual(
      refWrites(fetch).map((c) => [c.method, c.body]),
      [["PATCH", { sha: "newcommit", force: true }]],
      label,
    );
  }
});

test("a work branch with no open PR names every commit GitHub does not attribute to the App", async () => {
  for (const [label, commits, appSlug, named] of [
    ["the App's alone", [branchCommit("a1", `${APP_SLUG}[bot]`)], APP_SLUG, []],
    ["no commit", [], APP_SLUG, []],
    ["an unattributed author", [branchCommit("u1", null)], APP_SLUG, ["u1"]],
    ["another App", [branchCommit("o1", "other[bot]")], APP_SLUG, ["o1"]],
    ["no App slug given", [branchCommit("a1", `${APP_SLUG}[bot]`)], undefined, ["a1"]],
  ]) {
    const fetch = fakeFetch([
      ...readRoutes({ treeEntries: {}, blobs: {} }),
      ...writeRoutes({ openPr: [], branch: true, branchCommits: commits }),
    ]);
    const client = new ContentsClient({ token: "t", fetch });
    const result = await convergeRepoFiles(client, OWNER, REPO, false, { appSlug });
    assert.deepEqual(result.discardedCommits, named, label);
  }
});

test("a dry run over a work branch with no open PR writes nothing and names the commits a real run would discard", async () => {
  const fetch = fakeFetch([
    ...readRoutes({ treeEntries: {}, blobs: {} }),
    ...writeRoutes({
      openPr: [],
      branch: true,
      branchCommits: [branchCommit("appsha", `${APP_SLUG}[bot]`), branchCommit("humansha", "ada")],
    }),
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  const result = await convergeRepoFiles(client, OWNER, REPO, true, { appSlug: APP_SLUG });
  assert.deepEqual(writes(fetch), []);
  assert.equal(result.pullRequest, undefined);
  assert.equal(result.outdatedPullRequest, undefined);
  assert.deepEqual(result.newPullRequest, { baseRef: "main", draft: false });
  assert.deepEqual(result.discardedCommits, ["humansha"]);
});

test("a dry run with no work branch reports no discarded commits", async () => {
  const fetch = fakeFetch([
    ...readRoutes({ treeEntries: {}, blobs: {} }),
    ...writeRoutes({ openPr: [], branch: false }),
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  const result = await convergeRepoFiles(client, OWNER, REPO, true, { appSlug: APP_SLUG });
  assert.deepEqual(writes(fetch), []);
  assert.equal(result.discardedCommits, undefined);
});

test("listCommitsBetween reads every page of the compare", async () => {
  const first = Array.from({ length: 100 }, (_, i) => branchCommit(`c${i}`, "ada"));
  const fetch = fakeFetch([
    {
      match: "/compare/base...head?per_page=100&page=1",
      body: { total_commits: 101, commits: first },
    },
    {
      match: "/compare/base...head?per_page=100&page=2",
      body: { total_commits: 101, commits: [branchCommit("c100", null)] },
    },
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  const commits = await client.listCommitsBetween(OWNER, REPO, "base", "head");
  assert.equal(commits.length, 101);
  assert.deepEqual(commits[0], { sha: "c0", authorLogin: "ada" });
  assert.deepEqual(commits[100], { sha: "c100" });
});

// A compare 404 carrying `message`, as GitHub answers for two commits that
// share no history when `message` is its "No common ancestor" text.
function compare404(message) {
  return {
    match: "/compare/basecommit...branchhead",
    status: 404,
    statusText: "Not Found",
    body: { message },
  };
}

const NO_COMMON_ANCESTOR = "No common ancestor between basecommit and branchhead.";

// A commit-list API entry: a compare entry, plus its parents' SHAs.
function listedCommit(sha, login, parents) {
  return { ...branchCommit(sha, login), parents: parents.map((p) => ({ sha: p })) };
}

test("a work branch sharing no history with the default branch is reset, a PR opened, and the other authors' commits above the App's named", async () => {
  const fetch = fakeFetch([
    ...readRoutes({ treeEntries: {}, blobs: {} }),
    compare404(NO_COMMON_ANCESTOR),
    {
      // The commit list is newest first; `old1` and `old2` are the
      // rewritten-away default-branch history the App's commit was based on.
      match: "/commits?sha=branchhead&per_page=100&page=1",
      body: [
        listedCommit("branchhead", null, ["h1"]),
        listedCommit("h1", "ada", ["appsha"]),
        listedCommit("appsha", `${APP_SLUG}[bot]`, ["old1"]),
        listedCommit("old1", "ada", ["old2"]),
        listedCommit("old2", null, []),
      ],
    },
    ...writeRoutes({ openPr: [], branch: true }),
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  const result = await convergeRepoFiles(client, OWNER, REPO, false, { appSlug: APP_SLUG });
  assert.equal(result.pullRequest.number, 42);
  assert.equal(result.pullRequest.headSha, "newcommit");
  assert.deepEqual(
    refWrites(fetch).map((c) => [c.method, c.body]),
    [["PATCH", { sha: "newcommit", force: true }]],
  );
  assert.deepEqual(result.discardedCommits, ["h1", "branchhead"]);
});

test("a work branch whose history listing fails is read before any blob or tree is written", async () => {
  const fetch = fakeFetch([
    ...readRoutes({ treeEntries: {}, blobs: {} }),
    compare404(NO_COMMON_ANCESTOR),
    {
      match: "/commits?sha=branchhead",
      status: 500,
      statusText: "Internal Server Error",
    },
    ...writeRoutes({ openPr: [], branch: true }),
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  await assert.rejects(
    () => convergeRepoFiles(client, OWNER, REPO, false, { appSlug: APP_SLUG }),
    /Failed to list the commits of branchhead .*: 500/,
  );
  assert.deepEqual(writes(fetch), []);
});

test("a compare 404 other than no common ancestor throws, and writes no ref and no PR", async () => {
  for (const message of ["Not Found", undefined]) {
    const fetch = fakeFetch([
      ...readRoutes({ treeEntries: {}, blobs: {} }),
      compare404(message),
      ...writeRoutes({ openPr: [], branch: true }),
    ]);
    const client = new ContentsClient({ token: "t", fetch });
    await assert.rejects(
      () => convergeRepoFiles(client, OWNER, REPO, false, { appSlug: APP_SLUG }),
      /Failed to compare branchhead with basecommit .*: 404 Not Found/,
      String(message),
    );
    assert.equal(
      fetch.calls.some((c) => c.url.includes("/commits?sha=")),
      false,
      String(message),
    );
    assert.deepEqual(refWrites(fetch), [], String(message));
    assert.equal(createdPr(fetch), undefined, String(message));
  }
});

// The commit-list routes for `head`'s history, one per page, and a final
// empty page after them.
function historyPages(pages) {
  return [...pages, []].map((body, i) => ({
    match: `/commits?sha=head&per_page=100&page=${i + 1}`,
    when: (u) => u.endsWith(`&page=${i + 1}`),
    body,
  }));
}

// `count` commits by `login`, newest first, from `head` down: each the
// child of the next, and the last the child of `parent`.
function commitChain(count, login, parent) {
  const shas = ["head", ...Array.from({ length: count - 1 }, (_, i) => `n${i + 1}`)];
  return shas.map((sha, i) => listedCommit(sha, login, [shas[i + 1] ?? parent]));
}

test("listCommitsBetween lists the commits the head reaches through no boundary commit, oldest first, when the two share no history", async () => {
  const isBoundary = (c) => c.authorLogin === "bot";
  const longChain = commitChain(100, "ada", "n100");
  for (const [label, pages, expected] of [
    [
      "a boundary commit",
      [
        [
          listedCommit("head", "ada", ["n1"]),
          listedCommit("n1", null, ["b"]),
          listedCommit("b", "bot", ["old"]),
          listedCommit("old", "ada", []),
        ],
      ],
      [{ sha: "n1" }, { sha: "head", authorLogin: "ada" }],
    ],
    [
      "more than a page above the boundary",
      [
        longChain,
        [
          listedCommit("n100", null, ["b"]),
          listedCommit("b", "bot", ["old"]),
          listedCommit("old", "ada", []),
        ],
      ],
      [
        { sha: "n100" },
        ...[...longChain].reverse().map((c) => ({ sha: c.sha, authorLogin: "ada" })),
      ],
    ],
    [
      // `side` is listed after the boundary, as an older commit merged from
      // a side branch is, but the boundary does not reach it.
      "a merged commit listed after the boundary",
      [
        [
          listedCommit("head", "ada", ["b", "side"]),
          listedCommit("b", "bot", ["old"]),
          listedCommit("side", null, []),
          listedCommit("old", "ada", []),
        ],
      ],
      [{ sha: "side" }, { sha: "head", authorLogin: "ada" }],
    ],
    [
      "a commit below the boundary the head also reaches around it",
      [
        [
          listedCommit("head", "ada", ["b", "side"]),
          listedCommit("b", "bot", ["old"]),
          listedCommit("side", null, ["old"]),
          listedCommit("old", "ada", []),
        ],
      ],
      [{ sha: "old", authorLogin: "ada" }, { sha: "side" }, { sha: "head", authorLogin: "ada" }],
    ],
    [
      "no boundary across pages",
      [commitChain(100, "ada", "root"), [listedCommit("root", null, [])]],
      [
        { sha: "root" },
        ...[...commitChain(100, "ada", "root")]
          .reverse()
          .map((c) => ({ sha: c.sha, authorLogin: "ada" })),
      ],
    ],
  ]) {
    const fetch = fakeFetch([
      {
        match: "/compare/base...head",
        status: 404,
        statusText: "Not Found",
        body: { message: "No common ancestor between base and head." },
      },
      ...historyPages(pages),
    ]);
    const client = new ContentsClient({ token: "t", fetch });
    const commits = await client.listCommitsBetween(OWNER, REPO, "base", "head", isBoundary);
    assert.deepEqual(commits, expected, label);
    assert.equal(
      fetch.calls.filter((c) => c.url.includes("/commits?")).length,
      pages.length,
      label,
    );
  }
});

test("listCommitsBetween throws when the head's history ends before every commit it reaches is read", async () => {
  const fetch = fakeFetch([
    {
      match: "/compare/base...head",
      status: 404,
      statusText: "Not Found",
      body: { message: "No common ancestor between base and head." },
    },
    ...historyPages([[listedCommit("head", "ada", ["missing"])]]),
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  await assert.rejects(
    () => client.listCommitsBetween(OWNER, REPO, "base", "head", () => false),
    /The history of head for .* ended without missing/,
  );
});

test("findBranchHeadSha reads a branch's head, and undefined for an absent branch", async () => {
  const fetch = fakeFetch([
    { match: "/git/ref/heads/present", body: { object: { sha: "headsha" } } },
    { match: "/git/ref/heads/absent", status: 404, statusText: "Not Found" },
    { match: "/git/ref/heads/broken", status: 500, statusText: "Internal Server Error" },
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  assert.equal(await client.findBranchHeadSha(OWNER, REPO, "present"), "headsha");
  assert.equal(await client.findBranchHeadSha(OWNER, REPO, "absent"), undefined);
  await assert.rejects(() => client.findBranchHeadSha(OWNER, REPO, "broken"), /: 500/);
});

test("scripts land with mode 100755 in the created tree", async () => {
  const fetch = fakeFetch([
    ...readRoutes({ treeEntries: {}, blobs: {} }),
    ...writeRoutes({ openPr: [] }),
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  await convergeRepoFiles(client, OWNER, REPO, false);

  const treePost = fetch.calls.find((c) => c.method === "POST" && c.url.includes("/git/trees"));
  const scriptEntries = treePost.body.tree.filter((e) => e.path.endsWith(".sh"));
  assert.ok(scriptEntries.length > 0);
  for (const e of scriptEntries) {
    assert.equal(e.mode, "100755", `${e.path} must be executable`);
  }
  const ymlEntries = treePost.body.tree.filter((e) => e.path.endsWith(".yml"));
  for (const e of ymlEntries) {
    assert.equal(e.mode, "100644", `${e.path} must not be executable`);
  }
});

test("right-content-wrong-mode script counts as differing", async () => {
  // Seed EVERY desired file with correct content, but give the scripts
  // mode 100644 (right content, wrong mode). Only the scripts should
  // differ.
  const desired = buildDesiredFiles(CTX, { communityFiles: ORG_COMMUNITY });
  const treeEntries = {};
  const blobs = {};
  for (const f of desired) {
    const sha = "sha-" + f.path;
    // Wrong mode for scripts (100644 instead of 100755).
    treeEntries[f.path] = { sha, mode: FILE_MODE.regular };
    blobs[sha] = f.content;
  }
  const fetch = fakeFetch([...readRoutes({ treeEntries, blobs }), ...writeRoutes({ openPr: [] })]);
  const client = new ContentsClient({ token: "t", fetch });
  const result = await convergeRepoFiles(client, OWNER, REPO, false);

  assert.equal(result.noop, false);
  // Only the .sh files differ (their mode is wrong); .yml files match.
  const expected = desired.filter((f) => f.executable).map((f) => f.path);
  assert.deepEqual(result.changed.sort(), expected.sort());
});

test("existing open converger PR → branch is force-updated, no second PR", async () => {
  const openPr = [{ number: 7, html_url: "https://example/pr/7", head: { ref: CONVERGE_BRANCH } }];
  const fetch = fakeFetch([
    ...readRoutes({ treeEntries: {}, blobs: {} }),
    ...writeRoutes({ openPr }),
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  const result = await convergeRepoFiles(client, OWNER, REPO, false);

  assert.deepEqual(result.pullRequest, {
    number: 7,
    url: "https://example/pr/7",
    headSha: "newcommit",
    updated: true,
    unchanged: false,
    draft: false,
  });
  // The ref was PATCHed (force-updated), never created, and no new PR was
  // POSTed.
  assert.deepEqual(
    refWrites(fetch).map((c) => c.method),
    ["PATCH"],
  );
  assert.equal(
    fetch.calls.some((c) => c.method === "POST" && c.url.endsWith("/pulls")),
    false,
  );
});

// An open, non-draft converger PR on the work branch.
const OPEN_PR_7 = {
  number: 7,
  node_id: "PR_7",
  html_url: "https://example/pr/7",
  draft: false,
  head: { ref: CONVERGE_BRANCH },
};

// The tree and parent this converge would commit: `writeRoutes`' tree
// POST answers `newtree`, and `readRoutes`' default head is `basecommit`.
const CONVERGED_HEAD = { tree: "newtree", parents: ["basecommit"] };

function commitPosts(fetch) {
  return fetch.calls.filter((c) => c.method === "POST" && c.url.endsWith("/git/commits"));
}

function refWrites(fetch) {
  return fetch.calls.filter(
    (c) => (c.method === "PATCH" || c.method === "POST") && c.url.includes("/git/refs"),
  );
}

test("an open converger PR whose branch already holds this tree on this base is left untouched", async () => {
  const fetch = fakeFetch([
    ...readRoutes({ treeEntries: {}, blobs: {} }),
    ...writeRoutes({ openPr: [OPEN_PR_7], branchHead: CONVERGED_HEAD }),
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  const result = await convergeRepoFiles(client, OWNER, REPO, false);

  assert.equal(result.noop, false);
  assert.deepEqual(result.pullRequest, {
    number: 7,
    url: "https://example/pr/7",
    headSha: "branchhead",
    updated: false,
    unchanged: true,
    draft: false,
  });
  assert.deepEqual(commitPosts(fetch), []);
  assert.deepEqual(refWrites(fetch), []);
  assert.equal(
    fetch.calls.some((c) => c.method === "POST" && c.url.endsWith("/pulls")),
    false,
  );
});

test("an open converger PR is still reset when the default branch moved or the tree differs", async () => {
  for (const branchHead of [
    // Same tree, but parented on a default-branch head that has moved on.
    { tree: "newtree", parents: ["oldbase"] },
    // Right parent, different tree.
    { tree: "oldtree", parents: ["basecommit"] },
    // Right tree, but not exactly `[baseSha]` as its parent list.
    { tree: "newtree", parents: ["basecommit", "other"] },
  ]) {
    const fetch = fakeFetch([
      ...readRoutes({ treeEntries: {}, blobs: {} }),
      ...writeRoutes({ openPr: [OPEN_PR_7], branchHead }),
    ]);
    const client = new ContentsClient({ token: "t", fetch });
    const result = await convergeRepoFiles(client, OWNER, REPO, false);

    const label = JSON.stringify(branchHead);
    assert.equal(result.pullRequest.updated, true, label);
    assert.equal(result.pullRequest.unchanged, false, label);
    assert.deepEqual(
      commitPosts(fetch).map((c) => [c.body.tree, c.body.parents]),
      [["newtree", ["basecommit"]]],
      label,
    );
    assert.deepEqual(
      refWrites(fetch).map((c) => [c.method, c.body]),
      [["PATCH", { sha: "newcommit", force: true }]],
      label,
    );
  }
});

test("dryRun → diffs computed, nothing written", async () => {
  const fetch = fakeFetch([...readRoutes({ treeEntries: {}, blobs: {} }), ...writeRoutes()]);
  const client = new ContentsClient({ token: "t", fetch });
  const result = await convergeRepoFiles(client, OWNER, REPO, true);

  assert.equal(result.noop, false);
  assert.equal(
    result.changed.length,
    buildDesiredFiles(CTX, { communityFiles: ORG_COMMUNITY }).length,
  );
  assert.equal(result.pullRequest, undefined);
  // No mutating calls.
  assert.equal(
    fetch.calls.some((c) => c.method !== "GET"),
    false,
  );
});

// A submodule's tree entry, pinned at commit `sha`.
function gitlink(sha) {
  return { sha, mode: GITLINK_MODE, type: "commit" };
}

test("a dry run takes a branch for current only when its submodule gitlinks match the base's too", async () => {
  const files = {};
  const blobs = {};
  for (const f of buildDesiredFiles(CTX, { communityFiles: ORG_COMMUNITY })) {
    const sha = "sha-" + f.path;
    files[f.path] = { sha, mode: f.executable ? FILE_MODE.executable : FILE_MODE.regular };
    blobs[sha] = f.content;
  }
  const base = { "vendor/lib": gitlink("pin1") };
  for (const [label, branchLinks, current] of [
    ["same gitlink", base, true],
    ["moved gitlink", { "vendor/lib": gitlink("pin2") }, false],
    ["removed gitlink", {}, false],
    ["added gitlink", { ...base, "vendor/other": gitlink("pin1") }, false],
  ]) {
    const fetch = fakeFetch([
      ...readRoutes({ treeEntries: base, blobs }),
      {
        match: "/git/trees/branchhead",
        body: { tree: rawTree({ ...files, ...branchLinks }), truncated: false },
      },
      ...writeRoutes({ openPr: [OPEN_PR_7], branchHead: CONVERGED_HEAD }),
    ]);
    const client = new ContentsClient({ token: "t", fetch });
    const { pullRequest, outdatedPullRequest } = await convergeRepoFiles(client, OWNER, REPO, true);

    const pr = { number: 7, url: "https://example/pr/7" };
    assert.deepEqual(
      { pullRequest, outdatedPullRequest },
      current
        ? {
            pullRequest: {
              ...pr,
              headSha: "branchhead",
              updated: false,
              unchanged: true,
              draft: false,
            },
            outdatedPullRequest: undefined,
          }
        : { pullRequest: undefined, outdatedPullRequest: { ...pr, draft: false } },
      label,
    );
    assert.deepEqual(writes(fetch), [], label);
  }
});

test("a submodule gitlink at a desired file's path counts as no file there, and is never read as a blob", async () => {
  const desired = buildDesiredFiles(CTX, { communityFiles: ORG_COMMUNITY });
  const treeEntries = Object.fromEntries(desired.map((f) => [f.path, gitlink("pin1")]));
  const fetch = fakeFetch([...readRoutes({ treeEntries }), ...writeRoutes()]);
  const client = new ContentsClient({ token: "t", fetch });
  const result = await convergeRepoFiles(client, OWNER, REPO, true);

  assert.deepEqual(
    result.changed,
    desired.map((f) => f.path),
  );
  assert.deepEqual(writes(fetch), []);
});

const COMMUNITY_PATHS = ["CONTRIBUTORS", "LICENSE", "PATENTS", "PRIOR_ART.md"];

// The repo object's fields per visibility. `private` contradicts the
// unrecognized ones, so reading it as a fallback would seed them.
const NON_PUBLIC_REPOS = [
  { visibility: "private", private: true },
  { visibility: "internal", private: true },
  { visibility: "unheard-of", private: false },
  { private: false },
];

test("bare target: the community files are seeded on a public repo alone, every other payload on any, and a dry run previews the same set", async () => {
  const everyFile = buildDesiredFiles(CTX, { communityFiles: ORG_COMMUNITY }).map((f) => f.path);
  const nonCommunity = everyFile.filter((p) => !COMMUNITY_PATHS.includes(p));
  for (const [repoFields, expected] of [
    [{ visibility: "public", private: false }, everyFile],
    ...NON_PUBLIC_REPOS.map((fields) => [fields, nonCommunity]),
  ]) {
    for (const dryRun of [false, true]) {
      const label = `${JSON.stringify(repoFields)} dryRun=${dryRun}`;
      const fetch = fakeFetch([...readRoutes({ repoFields }), ...writeRoutes()]);
      const client = new ContentsClient({ token: "t", fetch });
      const result = await convergeRepoFiles(client, OWNER, REPO, dryRun, {
        communityFiles: ORG_COMMUNITY,
      });
      assert.deepEqual(result.changed, expected, label);
      const tree = fetch.calls.find((c) => c.method === "POST" && c.url.endsWith("/git/trees"));
      assert.deepEqual(
        tree?.body.tree.map((e) => e.path),
        dryRun ? undefined : expected,
        label,
      );
    }
  }
});

test("a community file already in a repo that is not public is neither overwritten nor deleted", async () => {
  const treeEntries = { LICENSE: { sha: "seeded-license-sha", mode: FILE_MODE.regular } };
  for (const repoFields of NON_PUBLIC_REPOS) {
    const fetch = fakeFetch([...readRoutes({ treeEntries, repoFields }), ...writeRoutes()]);
    const client = new ContentsClient({ token: "t", fetch });
    await convergeRepoFiles(client, OWNER, REPO, false);

    // The new tree overlays its entries on the default branch's, so a path
    // it does not name stays as it is.
    const { body } = fetch.calls.find((c) => c.method === "POST" && c.url.endsWith("/git/trees"));
    const label = JSON.stringify(repoFields);
    assert.equal(body.base_tree, "basecommit", label);
    assert.deepEqual(
      body.tree.map((e) => e.path).filter((p) => COMMUNITY_PATHS.includes(p)),
      [],
      label,
    );
  }
});

test("a repo converged while private gets exactly the community files at its next converge once public", async () => {
  const files = buildDesiredFiles(CTX, { communityFiles: {} });
  const treeEntries = Object.fromEntries(
    files.map((f) => [
      f.path,
      { sha: "sha-" + f.path, mode: f.executable ? FILE_MODE.executable : FILE_MODE.regular },
    ]),
  );
  const blobs = Object.fromEntries(files.map((f) => ["sha-" + f.path, f.content]));
  for (const [visibility, expected] of [
    ["private", []],
    ["public", COMMUNITY_PATHS],
  ]) {
    const fetch = fakeFetch([
      ...readRoutes({ treeEntries, blobs, repoFields: { visibility } }),
      ...writeRoutes(),
    ]);
    const client = new ContentsClient({ token: "t", fetch });
    const result = await convergeRepoFiles(client, OWNER, REPO, false);
    assert.deepEqual(result.changed, expected, visibility);
  }
});

test("target with its own LICENSE at root keeps it byte-for-byte (never overwritten)", async () => {
  const desired = buildDesiredFiles(CTX, { communityFiles: ORG_COMMUNITY });
  const license = desired.find((f) => f.path === "LICENSE");
  const treeEntries = {
    LICENSE: { sha: "own-license-sha", mode: FILE_MODE.regular },
  };
  const blobs = { "own-license-sha": "totally different content" };
  const fetch = fakeFetch([...readRoutes({ treeEntries, blobs }), ...writeRoutes({ openPr: [] })]);
  const client = new ContentsClient({ token: "t", fetch });
  const result = await convergeRepoFiles(client, OWNER, REPO, false);

  assert.equal(result.changed.includes("LICENSE"), false);
  // No blob read was issued for the existing LICENSE — the seed-if-absent
  // check short-circuits before any content compare.
  assert.equal(
    fetch.calls.some((c) => c.url.includes("/git/blobs/own-license-sha")),
    false,
  );
  assert.notEqual(license.content, "totally different content");
});

test("target with its own LICENSE under .github/ keeps it (honored location)", async () => {
  const treeEntries = {
    ".github/LICENSE": { sha: "gh-license-sha", mode: FILE_MODE.regular },
  };
  const blobs = { "gh-license-sha": "own copy under .github/" };
  const fetch = fakeFetch([...readRoutes({ treeEntries, blobs }), ...writeRoutes({ openPr: [] })]);
  const client = new ContentsClient({ token: "t", fetch });
  const result = await convergeRepoFiles(client, OWNER, REPO, false);

  assert.equal(result.changed.includes("LICENSE"), false);
});

test("target with its own LICENSE under docs/ keeps it (honored location)", async () => {
  const treeEntries = {
    "docs/LICENSE": { sha: "docs-license-sha", mode: FILE_MODE.regular },
  };
  const blobs = { "docs-license-sha": "own copy under docs/" };
  const fetch = fakeFetch([...readRoutes({ treeEntries, blobs }), ...writeRoutes({ openPr: [] })]);
  const client = new ContentsClient({ token: "t", fetch });
  const result = await convergeRepoFiles(client, OWNER, REPO, false);

  assert.equal(result.changed.includes("LICENSE"), false);
});

test("idempotent re-run: a target already seeded with the converger's own community files is a no-op for them", async () => {
  const desired = buildDesiredFiles(CTX, { communityFiles: ORG_COMMUNITY });
  const treeEntries = {};
  const blobs = {};
  for (const f of desired) {
    const sha = "sha-" + f.path;
    treeEntries[f.path] = {
      sha,
      mode: f.executable ? FILE_MODE.executable : FILE_MODE.regular,
    };
    blobs[sha] = f.content;
  }
  const fetch = fakeFetch([...readRoutes({ treeEntries, blobs }), ...writeRoutes()]);
  const client = new ContentsClient({ token: "t", fetch });
  const result = await convergeRepoFiles(client, OWNER, REPO, false);

  assert.equal(result.noop, true);
  for (const path of COMMUNITY_PATHS) {
    assert.equal(result.changed.includes(path), false);
  }
});

test("readTree throws on a truncated tree rather than converging blind", async () => {
  const fetch = fakeFetch([
    ...communityRoutes(),
    {
      match: `/repos/${OWNER}/${REPO}`,
      when: (u) => u.endsWith(`/${REPO}`),
      body: { default_branch: "main" },
    },
    { match: "/git/ref/heads/main", body: { object: { sha: "basecommit" } } },
    { match: "/git/trees/basecommit", body: { tree: [], truncated: true } },
    { match: "/pulls?state=open", body: [] },
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  await assert.rejects(() => convergeRepoFiles(client, OWNER, REPO, false), /truncated/);
});

// Issue #90: community-file seed content comes from the org's `.github`
// repo at sweep time; absence (file or whole repo) is "nothing to seed".

test("bare target: the seeded community files carry the org's .github-repo content, not any asset (issue #90)", async () => {
  const fetch = fakeFetch([
    ...readRoutes({ treeEntries: {}, blobs: {} }),
    ...writeRoutes({ openPr: [] }),
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  const result = await convergeRepoFiles(client, OWNER, REPO, false);
  for (const path of COMMUNITY_PATHS) {
    assert.ok(result.changed.includes(path), `${path} seeded`);
  }
  // Each community file's blob was created from the org's own content.
  const blobPosts = fetch.calls
    .filter((c) => c.method === "POST" && c.url.includes("/git/blobs"))
    .map((c) => Buffer.from(c.body.content, "base64").toString("utf8"));
  for (const path of COMMUNITY_PATHS) {
    assert.ok(blobPosts.includes(ORG_COMMUNITY[path]), `${path} content is the org's`);
  }
  // The lookup went to the org's `.github` repo root, once per file.
  const lookups = fetch.calls.filter((c) => c.url.includes(COMMUNITY_URL));
  assert.deepEqual(
    lookups.map((c) => c.url.slice(c.url.indexOf(COMMUNITY_URL) + COMMUNITY_URL.length)),
    [...COMMUNITY_FILE_PATHS],
  );
});

test("a file absent from the org's .github repo is silently not seeded; the others still are (issue #90)", async () => {
  const withoutLicense = { ...ORG_COMMUNITY };
  delete withoutLicense.LICENSE;
  const fetch = fakeFetch([
    ...readRoutes({ treeEntries: {}, blobs: {}, community: { files: withoutLicense } }),
    ...writeRoutes({ openPr: [] }),
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  const result = await convergeRepoFiles(client, OWNER, REPO, false);
  assert.equal(result.noop, false);
  assert.equal(result.changed.includes("LICENSE"), false);
  for (const path of ["CONTRIBUTORS", "PATENTS", "PRIOR_ART.md"]) {
    assert.ok(result.changed.includes(path), `${path} seeded`);
  }
  // No empty LICENSE blob was written.
  const blobPosts = fetch.calls.filter((c) => c.method === "POST" && c.url.includes("/git/blobs"));
  assert.equal(
    blobPosts.some((c) => c.body.content === ""),
    false,
  );
});

test("an org with no .github repo at all seeds no community file, and the converge proceeds normally (issue #90)", async () => {
  const fetch = fakeFetch([
    ...readRoutes({ treeEntries: {}, blobs: {}, community: { repoExists: false } }),
    ...writeRoutes({ openPr: [] }),
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  const result = await convergeRepoFiles(client, OWNER, REPO, false);
  assert.equal(result.noop, false);
  for (const path of COMMUNITY_PATHS) {
    assert.equal(result.changed.includes(path), false, `${path} not seeded`);
  }
  // Everything else was still converged and the PR opened.
  assert.equal(result.changed.length, buildDesiredFiles(CTX, { communityFiles: {} }).length);
  assert.deepEqual(result.pullRequest, {
    number: 42,
    url: "https://example/pr/42",
    headSha: "newcommit",
    updated: false,
    unchanged: false,
    draft: false,
  });
});

test("caller-supplied communityFiles are used as-is and the org's .github repo is not read (issue #90)", async () => {
  const fetch = fakeFetch([
    ...readRoutes({ treeEntries: {}, blobs: {}, community: { repoExists: false } }),
    ...writeRoutes({ openPr: [] }),
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  const result = await convergeRepoFiles(client, OWNER, REPO, false, {
    communityFiles: { LICENSE: "supplied license\n" },
  });
  assert.ok(result.changed.includes("LICENSE"));
  assert.equal(result.changed.includes("CONTRIBUTORS"), false);
  assert.equal(
    fetch.calls.some((c) => c.url.includes(COMMUNITY_URL)),
    false,
  );
});

test("a non-404 failure reading the org's .github repo propagates rather than silently seeding nothing (issue #90)", async () => {
  const fetch = fakeFetch([
    { match: COMMUNITY_URL, status: 500, statusText: "Internal Server Error", body: {} },
    ...readRoutes({ treeEntries: {}, blobs: {} }).filter((r) => !r.match.startsWith(COMMUNITY_URL)),
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  await assert.rejects(
    () => convergeRepoFiles(client, OWNER, REPO, false),
    /Failed to read CONTRIBUTORS from TheVoskamps\/\.github: 500/,
  );
});

test("readOrgCommunityFiles returns exactly the present files, decoded (issue #90)", async () => {
  const present = { ...ORG_COMMUNITY };
  delete present.PATENTS;
  const fetch = fakeFetch(communityRoutes({ files: present }));
  const client = new ContentsClient({ token: "t", fetch });
  assert.deepEqual(await readOrgCommunityFiles(client, OWNER), present);

  const none = new ContentsClient({
    token: "t",
    fetch: fakeFetch(communityRoutes({ repoExists: false })),
  });
  assert.deepEqual(await readOrgCommunityFiles(none, OWNER), {});
});

// Issue #92: under `sweeper-update-policy: manual` a converger PR that
// touches the sweeper repo's own trust-anchor workflow is a DRAFT. That
// is the hold itself — nothing merges a draft, so it does not depend on
// a `protect-main` ruleset a first-tick sweeper repo has not got yet, nor
// on `auto-enable-automerge.yml` declining to enable native auto-merge.
const SWEEPER_OPTIONS = { sweeperRepo: `${OWNER}/${REPO}` };

// The PR-create call's request body, or undefined when none was made.
function createdPr(fetch) {
  return fetch.calls.find((c) => c.method === "POST" && c.url.endsWith("/pulls"))?.body;
}

function graphqlCalls(fetch) {
  return fetch.calls.filter((c) => c.url.endsWith("/graphql"));
}

test("a sweeper-repo PR carrying the trust anchor is opened as a draft under manual (issue #92)", async () => {
  const fetch = fakeFetch([
    ...readRoutes({ treeEntries: {}, blobs: {} }),
    ...writeRoutes({ openPr: [] }),
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  const result = await convergeRepoFiles(client, OWNER, REPO, false, {
    ...SWEEPER_OPTIONS,
    sweeperUpdatePolicy: "manual",
  });

  assert.ok(result.changed.includes(SWEEPER_WORKFLOW_PATH));
  assert.equal(result.pullRequest.draft, true);
  assert.equal(createdPr(fetch).draft, true);
  // The reviewer who finds a draft converger PR learns why from the body.
  assert.match(createdPr(fetch).body, /\*\*draft\*\*/);
  assert.match(createdPr(fetch).body, /mark it ready for review/);
});

test("a dry run reports the PR a real run would open as the draft it would be under manual", async () => {
  for (const [sweeperUpdatePolicy, draft] of [
    ["manual", true],
    ["auto", false],
  ]) {
    const fetch = fakeFetch([
      ...readRoutes({ treeEntries: {}, blobs: {} }),
      ...writeRoutes({ openPr: [] }),
    ]);
    const client = new ContentsClient({ token: "t", fetch });
    const result = await convergeRepoFiles(client, OWNER, REPO, true, {
      ...SWEEPER_OPTIONS,
      sweeperUpdatePolicy,
    });
    assert.deepEqual(result.newPullRequest, { baseRef: "main", draft }, sweeperUpdatePolicy);
    assert.deepEqual(writes(fetch), []);
  }
});

test("an absent policy drafts the anchor PR exactly as manual does (issue #92)", async () => {
  const fetch = fakeFetch([
    ...readRoutes({ treeEntries: {}, blobs: {} }),
    ...writeRoutes({ openPr: [] }),
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  const result = await convergeRepoFiles(client, OWNER, REPO, false, SWEEPER_OPTIONS);
  assert.equal(result.pullRequest.draft, true);
  assert.equal(createdPr(fetch).draft, true);
});

test("under auto, and on any repo that is not the sweeper, the PR is not a draft (issue #92)", async () => {
  for (const options of [
    { ...SWEEPER_OPTIONS, sweeperUpdatePolicy: "auto" },
    // `off` renders no anchor at all, so there is nothing to hold.
    { ...SWEEPER_OPTIONS, sweeperUpdatePolicy: "off" },
    { sweeperRepo: `${OWNER}/some-other-repo`, sweeperUpdatePolicy: "manual" },
    {},
  ]) {
    const fetch = fakeFetch([
      ...readRoutes({ treeEntries: {}, blobs: {} }),
      ...writeRoutes({ openPr: [] }),
    ]);
    const client = new ContentsClient({ token: "t", fetch });
    const result = await convergeRepoFiles(client, OWNER, REPO, false, options);
    assert.equal(result.pullRequest.draft, false, JSON.stringify(options));
    assert.equal(createdPr(fetch).draft, false, JSON.stringify(options));
    assert.equal(createdPr(fetch).body.includes("draft"), false);
  }
});

test("a sweeper-repo PR that does not carry the anchor is not a draft (issue #92)", async () => {
  // Seed the target with the anchor already at its desired content, so
  // this commit's changed paths exclude it.
  const desired = buildDesiredFiles(CTX, {
    ...SWEEPER_OPTIONS,
    communityFiles: ORG_COMMUNITY,
  });
  const anchor = desired.find((f) => f.path === SWEEPER_WORKFLOW_PATH);
  const fetch = fakeFetch([
    ...readRoutes({
      treeEntries: { [SWEEPER_WORKFLOW_PATH]: { sha: "anchor-sha", mode: FILE_MODE.regular } },
      blobs: { "anchor-sha": anchor.content },
    }),
    ...writeRoutes({ openPr: [] }),
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  const result = await convergeRepoFiles(client, OWNER, REPO, false, SWEEPER_OPTIONS);

  assert.equal(result.changed.includes(SWEEPER_WORKFLOW_PATH), false);
  assert.equal(result.noop, false);
  assert.equal(result.pullRequest.draft, false);
  assert.equal(createdPr(fetch).draft, false);
});

test("an open non-draft converger PR is converted to a draft when the anchor lands on it (issue #92)", async () => {
  const openPr = [
    {
      number: 7,
      node_id: "PR_7",
      html_url: "https://example/pr/7",
      draft: false,
      head: { ref: CONVERGE_BRANCH },
    },
  ];
  const fetch = fakeFetch([
    ...readRoutes({ treeEntries: {}, blobs: {} }),
    ...writeRoutes({ openPr }),
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  const result = await convergeRepoFiles(client, OWNER, REPO, false, SWEEPER_OPTIONS);

  assert.equal(result.pullRequest.draft, true);
  // REST cannot set `draft` on an existing PR, so the conversion is the
  // GraphQL mutation, addressed by the PR's node id.
  const mutations = graphqlCalls(fetch);
  assert.equal(mutations.length, 1);
  assert.match(mutations[0].body.query, /convertPullRequestToDraft/);
  assert.deepEqual(mutations[0].body.variables, { id: "PR_7" });
});

test("an already-draft converger PR is left alone, and an update under auto never drafts one (issue #92)", async () => {
  const cases = [
    {
      openPr: [
        {
          number: 7,
          node_id: "PR_7",
          html_url: "https://example/pr/7",
          draft: true,
          head: { ref: CONVERGE_BRANCH },
        },
      ],
      options: SWEEPER_OPTIONS,
      expectDraft: true,
    },
    {
      openPr: [
        {
          number: 7,
          node_id: "PR_7",
          html_url: "https://example/pr/7",
          draft: false,
          head: { ref: CONVERGE_BRANCH },
        },
      ],
      options: { ...SWEEPER_OPTIONS, sweeperUpdatePolicy: "auto" },
      expectDraft: false,
    },
  ];
  for (const { openPr, options, expectDraft } of cases) {
    const fetch = fakeFetch([
      ...readRoutes({ treeEntries: {}, blobs: {} }),
      ...writeRoutes({ openPr }),
    ]);
    const client = new ContentsClient({ token: "t", fetch });
    const result = await convergeRepoFiles(client, OWNER, REPO, false, options);
    assert.equal(result.pullRequest.draft, expectDraft);
    assert.deepEqual(graphqlCalls(fetch), []);
  }
});

test("under auto, a draft converger PR left by manual is marked ready for review (issue #92)", async () => {
  // The manual→auto transition: the anchor PR was drafted under the old
  // policy, and only the sweep can lift that hold — nothing else ever
  // marks a converger PR ready, so without this it never merges.
  const openPr = [
    {
      number: 7,
      node_id: "PR_7",
      html_url: "https://example/pr/7",
      draft: true,
      head: { ref: CONVERGE_BRANCH },
    },
  ];
  const fetch = fakeFetch([
    ...readRoutes({ treeEntries: {}, blobs: {} }),
    ...writeRoutes({ openPr }),
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  const result = await convergeRepoFiles(client, OWNER, REPO, false, {
    ...SWEEPER_OPTIONS,
    sweeperUpdatePolicy: "auto",
  });

  assert.ok(result.changed.includes(SWEEPER_WORKFLOW_PATH));
  assert.equal(result.pullRequest.draft, false);
  const mutations = graphqlCalls(fetch);
  assert.equal(mutations.length, 1);
  assert.match(mutations[0].body.query, /markPullRequestReadyForReview/);
  assert.deepEqual(mutations[0].body.variables, { id: "PR_7" });
});

test("under off, a draft converger PR left by manual is marked ready for review too (issue #92)", async () => {
  // The manual→off transition: `off` withdraws the reservation that
  // justified the draft, so the leftover draft is litter the sweep left
  // behind and the sweep clears it — otherwise this repo's file
  // convergence stalls behind a PR no tick can ever lift. The release
  // rides on the work branch holding this tick's tree, which carries no
  // anchor (`off` drops it from the payload), so the PR that goes ready
  // no longer offers the anchor for an unattended merge.
  const openPr = [
    {
      number: 7,
      node_id: "PR_7",
      html_url: "https://example/pr/7",
      draft: true,
      head: { ref: CONVERGE_BRANCH },
    },
  ];
  const fetch = fakeFetch([
    ...readRoutes({ treeEntries: {}, blobs: {} }),
    ...writeRoutes({ openPr }),
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  const result = await convergeRepoFiles(client, OWNER, REPO, false, {
    ...SWEEPER_OPTIONS,
    sweeperUpdatePolicy: "off",
  });

  assert.equal(result.changed.includes(SWEEPER_WORKFLOW_PATH), false);
  assert.equal(result.pullRequest.draft, false);
  const mutations = graphqlCalls(fetch);
  assert.equal(mutations.length, 1);
  assert.match(mutations[0].body.query, /markPullRequestReadyForReview/);
  assert.deepEqual(mutations[0].body.variables, { id: "PR_7" });
});

test("under off, a tick with no diff against the default branch closes the held draft, never marking it ready (issue #92)", async () => {
  // The release rides on the tree the tick converges the work branch to,
  // and under `off` that tree is what drops the anchor from the branch.
  // With no diff against the default branch no such tree is built and
  // the branch still carries the anchor, so marking the PR ready would
  // offer exactly the file the org switched off to an unattended merge.
  // The PR carries nothing the org still wants, so it is closed.
  const options = { ...SWEEPER_OPTIONS, sweeperUpdatePolicy: "off" };
  const desired = buildDesiredFiles(CTX, {
    ...options,
    communityFiles: ORG_COMMUNITY,
  });
  const treeEntries = {};
  const blobs = {};
  for (const f of desired) {
    const sha = "sha-" + f.path;
    treeEntries[f.path] = {
      sha,
      mode: f.executable ? FILE_MODE.executable : FILE_MODE.regular,
    };
    blobs[sha] = f.content;
  }
  const fetch = fakeFetch([
    ...readRoutes({ treeEntries, blobs }),
    ...writeRoutes({
      openPr: [
        {
          number: 7,
          node_id: "PR_7",
          html_url: "https://example/pr/7",
          draft: true,
          head: { ref: CONVERGE_BRANCH },
        },
      ],
    }),
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  const result = await convergeRepoFiles(client, OWNER, REPO, false, options);

  assert.equal(result.noop, true);
  assert.deepEqual(graphqlCalls(fetch), []);
  assert.deepEqual(writes(fetch), [CLOSE_PR_7]);
});

test("a draft converger PR is left alone on a repo the release does not cover (issue #92)", async () => {
  // The release touches only the sweeper repo's own converger PR:
  // another repo's draft is someone else's hold, and the sweeper repo's
  // own draft under `manual` is the hold still standing.
  const openPr = [
    {
      number: 7,
      node_id: "PR_7",
      html_url: "https://example/pr/7",
      draft: true,
      head: { ref: CONVERGE_BRANCH },
    },
  ];
  for (const options of [
    { sweeperRepo: `${OWNER}/some-other-repo`, sweeperUpdatePolicy: "auto" },
    { sweeperRepo: `${OWNER}/some-other-repo`, sweeperUpdatePolicy: "off" },
    { ...SWEEPER_OPTIONS, sweeperUpdatePolicy: "manual" },
  ]) {
    const fetch = fakeFetch([
      ...readRoutes({ treeEntries: {}, blobs: {} }),
      ...writeRoutes({ openPr }),
    ]);
    const client = new ContentsClient({ token: "t", fetch });
    const result = await convergeRepoFiles(client, OWNER, REPO, false, options);
    assert.equal(result.pullRequest.draft, true, JSON.stringify(options));
    assert.deepEqual(graphqlCalls(fetch), []);
  }
});

test("a GraphQL error on the ready-for-review conversion throws rather than reporting a merge that cannot happen (issue #92)", async () => {
  const openPr = [
    {
      number: 7,
      node_id: "PR_7",
      html_url: "https://example/pr/7",
      draft: true,
      head: { ref: CONVERGE_BRANCH },
    },
  ];
  const fetch = fakeFetch([
    ...readRoutes({ treeEntries: {}, blobs: {} }),
    ...writeRoutes({ openPr }).filter((r) => r.match !== "/graphql"),
    {
      match: "/graphql",
      method: "POST",
      body: { errors: [{ message: "Resource not accessible by integration" }] },
    },
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  await assert.rejects(
    () =>
      convergeRepoFiles(client, OWNER, REPO, false, {
        ...SWEEPER_OPTIONS,
        sweeperUpdatePolicy: "auto",
      }),
    /Failed to mark TheVoskamps\/example#7 ready for review: Resource not accessible by integration/,
  );
});

test("a GraphQL error on the draft conversion throws rather than reporting a hold that did not happen (issue #92)", async () => {
  const openPr = [
    {
      number: 7,
      node_id: "PR_7",
      html_url: "https://example/pr/7",
      draft: false,
      head: { ref: CONVERGE_BRANCH },
    },
  ];
  const fetch = fakeFetch([
    ...readRoutes({ treeEntries: {}, blobs: {} }),
    ...writeRoutes({ openPr }).filter((r) => r.match !== "/graphql"),
    {
      match: "/graphql",
      method: "POST",
      body: { errors: [{ message: "Resource not accessible by integration" }] },
    },
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  await assert.rejects(
    () => convergeRepoFiles(client, OWNER, REPO, false, SWEEPER_OPTIONS),
    /Failed to convert TheVoskamps\/example#7 to a draft: Resource not accessible by integration/,
  );
});

test("an unchanged converger PR still gets the draft hold and the hold release (issue #92)", async () => {
  // The branch already holds this tick's tree, so no commit is written,
  // yet a maintainer who marked the held PR ready is still drafted again,
  // and a hold the policy withdrew is still lifted.
  const cases = [
    {
      pr: { ...OPEN_PR_7, draft: false },
      policy: "manual",
      mutation: /convertPullRequestToDraft/,
      draft: true,
    },
    {
      pr: { ...OPEN_PR_7, draft: true },
      policy: "auto",
      mutation: /markPullRequestReadyForReview/,
      draft: false,
    },
  ];
  for (const { pr, policy, mutation, draft } of cases) {
    const fetch = fakeFetch([
      ...readRoutes({ treeEntries: {}, blobs: {} }),
      ...writeRoutes({ openPr: [pr], branchHead: CONVERGED_HEAD }),
    ]);
    const client = new ContentsClient({ token: "t", fetch });
    const result = await convergeRepoFiles(client, OWNER, REPO, false, {
      ...SWEEPER_OPTIONS,
      sweeperUpdatePolicy: policy,
    });

    assert.ok(result.changed.includes(SWEEPER_WORKFLOW_PATH), policy);
    assert.equal(result.pullRequest.unchanged, true, policy);
    assert.equal(result.pullRequest.draft, draft, policy);
    assert.deepEqual(commitPosts(fetch), [], policy);
    assert.deepEqual(refWrites(fetch), [], policy);
    const mutations = graphqlCalls(fetch);
    assert.equal(mutations.length, 1, policy);
    assert.match(mutations[0].body.query, mutation);
    assert.deepEqual(mutations[0].body.variables, { id: "PR_7" });
  }
});

// The sweep never writes a `uses:` pin older than one the repo holds at
// its tag's commit.
const CODEQL_PATH = ".github/workflows/codeql.yml";
const NEWER_CHECKOUT = "9".repeat(40);
const NEWER_CHECKOUT_TAG = "/repos/actions/checkout/git/ref/tags/v99.0.0";

// `content` with every actions/checkout pin moved to v99.0.0 at
// `NEWER_CHECKOUT`.
function withNewerCheckout(content) {
  return content.replace(
    /actions\/checkout@[0-9a-f]{40} # v\d+\.\d+\.\d+/g,
    `actions/checkout@${NEWER_CHECKOUT} # v99.0.0`,
  );
}

// Read routes for a target holding every desired file, `codeql.yml` as
// `codeql` makes it from the desired content.
function newerPinRoutes(codeql) {
  const treeEntries = {};
  const blobs = {};
  for (const f of buildDesiredFiles(CTX, { communityFiles: ORG_COMMUNITY })) {
    const sha = "sha-" + f.path;
    treeEntries[f.path] = { sha, mode: f.executable ? FILE_MODE.executable : FILE_MODE.regular };
    blobs[sha] = f.path === CODEQL_PATH ? codeql(f.content) : f.content;
  }
  return readRoutes({ treeEntries, blobs });
}

test("a repo differing from the payload only in pins it holds newer, at their tags' commits, is a no-op", async () => {
  const fetch = fakeFetch([
    ...newerPinRoutes(withNewerCheckout),
    { match: NEWER_CHECKOUT_TAG, body: { object: { type: "commit", sha: NEWER_CHECKOUT } } },
    ...writeRoutes(),
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  assert.deepEqual(await convergeRepoFiles(client, OWNER, REPO, false), {
    changed: [],
    noop: true,
  });
  assert.deepEqual(writes(fetch), []);
  // One lookup per action and tag, however many lines pin it.
  assert.equal(fetch.calls.filter((c) => c.url.includes(NEWER_CHECKOUT_TAG)).length, 1);
});

test("a file written for another change keeps the newer pin the repo holds at its tag's commit", async () => {
  const fetch = fakeFetch([
    ...newerPinRoutes((content) => withNewerCheckout(content) + "# a local edit\n"),
    { match: NEWER_CHECKOUT_TAG, body: { object: { type: "commit", sha: NEWER_CHECKOUT } } },
    ...writeRoutes(),
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  const result = await convergeRepoFiles(client, OWNER, REPO, false);
  assert.deepEqual(result.changed, [CODEQL_PATH]);
  const [written] = fetch.calls
    .filter((c) => c.method === "POST" && c.url.endsWith("/git/blobs"))
    .map((c) => Buffer.from(c.body.content, "base64").toString("utf8"));
  const desired = buildDesiredFiles(CTX, { communityFiles: ORG_COMMUNITY }).find(
    (f) => f.path === CODEQL_PATH,
  );
  assert.equal(written, withNewerCheckout(desired.content));
});

test("a tag lookup failing other than not-found throws, and writes no commit and no ref", async () => {
  const fetch = fakeFetch([
    ...newerPinRoutes(withNewerCheckout),
    { match: NEWER_CHECKOUT_TAG, status: 502, statusText: "Bad Gateway" },
    ...writeRoutes(),
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  await assert.rejects(
    () => convergeRepoFiles(client, OWNER, REPO, false),
    /Failed to read ref tags\/v99\.0\.0 for actions\/checkout: 502/,
  );
  assert.deepEqual(commitPosts(fetch), []);
  assert.deepEqual(refWrites(fetch), []);
});

test("a newer pin whose tag does not exist is moved back to the payload's", async () => {
  const fetch = fakeFetch([
    ...newerPinRoutes(withNewerCheckout),
    { match: NEWER_CHECKOUT_TAG, status: 404, statusText: "Not Found" },
    ...writeRoutes(),
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  const result = await convergeRepoFiles(client, OWNER, REPO, false);
  assert.deepEqual(result.changed, [CODEQL_PATH]);
});

test("readFileIfPresent: 404 → undefined, a directory listing → undefined, a file → decoded content", async () => {
  const fetch = fakeFetch([
    { match: "/contents/missing", status: 404, statusText: "Not Found", body: {} },
    { match: "/contents/dir", body: [{ type: "file", name: "x" }] },
    { match: "/contents/plain", body: { type: "file", content: "raw text", encoding: "utf-8" } },
    { match: "/contents/LICENSE", body: { type: "file", ...blobBody("decoded\n") } },
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  assert.equal(await client.readFileIfPresent(OWNER, ".github", "missing"), undefined);
  assert.equal(await client.readFileIfPresent(OWNER, ".github", "dir"), undefined);
  assert.equal(await client.readFileIfPresent(OWNER, ".github", "plain"), "raw text");
  assert.equal(await client.readFileIfPresent(OWNER, ".github", "LICENSE"), "decoded\n");
});
