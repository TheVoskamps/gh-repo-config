import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ContentsClient,
  convergeRepoFiles,
  buildDesiredFiles,
  readOrgCommunityFiles,
  COMMUNITY_FILE_PATHS,
  COMMUNITY_SOURCE_REPO,
  CONVERGE_BRANCH,
  describeConvergeResult,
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
// The converger App, whose bot account authors its own commits.
const APP_SLUG = "converger-app";
const CONVERGER_LOGIN = `${APP_SLUG}[bot]`;
// The PR-automation App, the one App the repo's `protect-main` ruleset lists
// as a bypass actor besides the converger.
const BYPASS_LOGIN = "pr-automation[bot]";
const CONVERGE_OPTIONS = {
  appSlug: APP_SLUG,
  bypassAppLogins: async () => new Set([CONVERGER_LOGIN, BYPASS_LOGIN]),
  protectConvergeInPlace: true,
};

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
// `blob`; `blobs` maps sha -> content.
function readRoutes({ treeEntries = {}, blobs = {}, community = {} }) {
  const tree = rawTree(treeEntries);
  return [
    ...communityRoutes(community),
    {
      match: `/repos/${OWNER}/${REPO}`,
      when: (u) => u.endsWith(`/${REPO}`),
      body: { default_branch: "main" },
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
// close and body update of `OPEN_PR_7`, the draft-state GraphQL mutations,
// and the query for who drafted the open PR, answered with `drafter`, a
// person by default. `branchHead` is the work branch's only commit past the
// default branch, the converger's; its default differs from the tree and
// parent this converge writes, so the branch is reset. The work branch
// exists when `branchExists`, by default exactly when a PR is open on it.
function writeRoutes({
  openPr = [],
  branchHead = { tree: "oldtree", parents: ["oldbase"] },
  branchExists = openPr.length > 0,
  drafter = { __typename: "User", login: "maintainer" },
} = {}) {
  return [
    {
      match: "/graphql",
      method: "POST",
      when: (u, body) => body?.query?.startsWith("query") === true,
      body: {
        data: {
          node: {
            author: { __typename: "Bot", login: APP_SLUG },
            timelineItems: { nodes: [{ actor: drafter }] },
          },
        },
      },
    },
    branchExists
      ? { match: `/git/ref/heads/${CONVERGE_BRANCH}`, body: { object: { sha: "branchhead" } } }
      : {
          match: `/git/ref/heads/${CONVERGE_BRANCH}`,
          status: 404,
          statusText: "Not Found",
          body: { message: "Not Found" },
        },
    {
      match: "/compare/basecommit...branchhead",
      body: {
        total_commits: 1,
        commits: [
          {
            sha: "branchhead",
            commit: {
              message: "Converge repo configuration\n",
              tree: { sha: branchHead.tree },
              author: { name: CONVERGER_LOGIN, email: "bot@example", date: "2026-01-01T00:00:00Z" },
            },
            author: { login: CONVERGER_LOGIN },
            parents: branchHead.parents.map((sha) => ({ sha })),
          },
        ],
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
  const result = await convergeRepoFiles(client, OWNER, REPO, false, CONVERGE_OPTIONS);

  assert.equal(result.noop, true);
  assert.deepEqual(result.changed, []);
  assert.equal(result.pullRequest, undefined);
  // No write calls were made.
  assert.equal(
    fetch.calls.some((c) => c.method !== "GET"),
    false,
  );
});

test("empty target → all files changed, blobs+tree+commit+ref+PR created", async () => {
  const fetch = fakeFetch([
    ...readRoutes({ treeEntries: {}, blobs: {} }),
    ...writeRoutes({ openPr: [] }),
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  const result = await convergeRepoFiles(client, OWNER, REPO, false, CONVERGE_OPTIONS);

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
  // not force-updated (PATCH), since the work branch did not exist.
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
    .filter((c) => c.method !== "GET" && !c.body?.query?.startsWith("query"))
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

test("a repo differing from the payload only in pins it holds newer is a no-op, with no branch write and no PR", async () => {
  const pin = /uses: ([^\s@]+)@[0-9a-f]{40} # v\d+\.\d+\.\d+/g;
  const treeEntries = {};
  const blobs = {};
  let repinned = 0;
  for (const f of buildDesiredFiles(CTX, { communityFiles: ORG_COMMUNITY })) {
    const sha = "sha-" + f.path;
    treeEntries[f.path] = { sha, mode: f.executable ? FILE_MODE.executable : FILE_MODE.regular };
    // Every pin of every workflow and of the composite action, a release
    // ahead of the payload's.
    const own = f.path.endsWith(".yml")
      ? f.content.replace(pin, (_, action) => `uses: ${action}@${"f".repeat(40)} # v99.0.0`)
      : f.content;
    if (own !== f.content) repinned += 1;
    blobs[sha] = own;
  }
  assert.ok(repinned > 1);
  // Every action's v99.0.0 tag is annotated, and names the pinned commit.
  const tagRoutes = [
    {
      match: "/git/ref/tags/v99.0.0",
      body: { object: { sha: "tagobject", type: "tag" } },
    },
    { match: "/git/tags/tagobject", body: { object: { sha: "f".repeat(40), type: "commit" } } },
  ];
  for (const dryRun of [false, true]) {
    const fetch = fakeFetch([
      ...tagRoutes,
      ...readRoutes({ treeEntries, blobs }),
      ...writeRoutes(),
    ]);
    const client = new ContentsClient({ token: "t", fetch });
    assert.deepEqual(await convergeRepoFiles(client, OWNER, REPO, dryRun, CONVERGE_OPTIONS), {
      changed: [],
      noop: true,
    });
    assert.deepEqual(writes(fetch), []);
  }
});

test("a repo pinning a newer release at a commit other than that release's tag gets the payload's pin", async () => {
  const pin = /uses: ([^\s@]+)@[0-9a-f]{40} # v\d+\.\d+\.\d+/g;
  const desired = buildDesiredFiles(CTX, { communityFiles: ORG_COMMUNITY });
  const file = desired.find((f) => f.path === ".github/workflows/codeql.yml");
  const treeEntries = { [file.path]: { sha: "own-codeql", mode: FILE_MODE.regular } };
  const blobs = {
    "own-codeql": file.content.replace(pin, (_, a) => `uses: ${a}@${"e".repeat(40)} # v99.0.0`),
  };
  for (const [label, tagRoute] of [
    [
      "the tag names another commit",
      { match: "/git/ref/tags/v99.0.0", body: { object: { sha: "f".repeat(40), type: "commit" } } },
    ],
    [
      "there is no such tag",
      { match: "/git/ref/tags/v99.0.0", status: 404, statusText: "Not Found", body: {} },
    ],
  ]) {
    const fetch = fakeFetch([tagRoute, ...readRoutes({ treeEntries, blobs }), ...writeRoutes()]);
    const client = new ContentsClient({ token: "t", fetch });
    const result = await convergeRepoFiles(client, OWNER, REPO, false, CONVERGE_OPTIONS);
    assert.ok(result.changed.includes(file.path), label);
    const written = fetch.calls
      .filter((c) => c.method === "POST" && c.url.endsWith("/git/blobs"))
      .map((c) => Buffer.from(c.body.content, "base64").toString("utf8"));
    assert.ok(written.includes(file.content), label);
  }
});

test("a repo pinning an action older than the payload gets the payload's pin", async () => {
  const pin = /uses: ([^\s@]+)@[0-9a-f]{40} # v\d+\.\d+\.\d+/g;
  const desired = buildDesiredFiles(CTX, { communityFiles: ORG_COMMUNITY });
  const file = desired.find((f) => f.path === ".github/workflows/codeql.yml");
  const treeEntries = { [file.path]: { sha: "own-codeql", mode: FILE_MODE.regular } };
  const blobs = {
    "own-codeql": file.content.replace(pin, (_, a) => `uses: ${a}@${"0".repeat(40)} # v0.0.1`),
  };
  const fetch = fakeFetch([...readRoutes({ treeEntries, blobs }), ...writeRoutes()]);
  const client = new ContentsClient({ token: "t", fetch });
  const result = await convergeRepoFiles(client, OWNER, REPO, false, CONVERGE_OPTIONS);
  assert.ok(result.changed.includes(file.path));
  const written = fetch.calls
    .filter((c) => c.method === "POST" && c.url.endsWith("/git/blobs"))
    .map((c) => Buffer.from(c.body.content, "base64").toString("utf8"));
  assert.ok(written.includes(file.content));
});

test("no diff closes the PR an earlier tick left open, and a dry run only reports it", async () => {
  for (const dryRun of [false, true]) {
    const fetch = fakeFetch([...convergedRoutes(), ...writeRoutes({ openPr: [OPEN_PR_7] })]);
    const client = new ContentsClient({ token: "t", fetch });
    assert.deepEqual(await convergeRepoFiles(client, OWNER, REPO, dryRun, CONVERGE_OPTIONS), {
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
    () => convergeRepoFiles(client, OWNER, REPO, false, CONVERGE_OPTIONS),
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
  await convergeRepoFiles(
    new ContentsClient({ token: "t", fetch: opened }),
    OWNER,
    REPO,
    false,
    CONVERGE_OPTIONS,
  );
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
    await convergeRepoFiles(client, OWNER, REPO, false, CONVERGE_OPTIONS);
    assert.deepEqual(
      writes(fetch).filter(([, path]) => path === "pulls/7"),
      updates,
    );
  }
});

test("the open PR is read before the default branch, so a merge between the two reads is seen", async () => {
  const fetch = fakeFetch([...convergedRoutes(), ...writeRoutes()]);
  const client = new ContentsClient({ token: "t", fetch });
  await convergeRepoFiles(client, OWNER, REPO, false, CONVERGE_OPTIONS);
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
  await convergeRepoFiles(client, OWNER, REPO, false, CONVERGE_OPTIONS);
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
    () => convergeRepoFiles(client, OWNER, REPO, false, CONVERGE_OPTIONS),
    /Failed to create ref heads\/gh-repo-config\/converge .*: 422 .*Repository rule violations found/,
  );
  assert.deepEqual(
    refWrites(fetch).map((c) => c.method),
    ["POST"],
  );
});

test("a work branch left by a closed PR is force-updated without a create, and a new PR opened from it", async () => {
  const fetch = fakeFetch([
    ...readRoutes({ treeEntries: {}, blobs: {} }),
    ...writeRoutes({ openPr: [], branchExists: true }),
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  const result = await convergeRepoFiles(client, OWNER, REPO, false, CONVERGE_OPTIONS);
  assert.deepEqual(result.pullRequest, {
    number: 42,
    url: "https://example/pr/42",
    headSha: "newcommit",
    updated: false,
    unchanged: false,
    draft: false,
  });
  assert.deepEqual(
    commitPosts(fetch).map((c) => [c.body.tree, c.body.parents]),
    [["newtree", ["basecommit"]]],
  );
  assert.deepEqual(
    refWrites(fetch).map((c) => [c.method, c.body]),
    [["PATCH", { sha: "newcommit", force: true }]],
  );
});

test("scripts land with mode 100755 in the created tree", async () => {
  const fetch = fakeFetch([
    ...readRoutes({ treeEntries: {}, blobs: {} }),
    ...writeRoutes({ openPr: [] }),
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  await convergeRepoFiles(client, OWNER, REPO, false, CONVERGE_OPTIONS);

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
  const result = await convergeRepoFiles(client, OWNER, REPO, false, CONVERGE_OPTIONS);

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
  const result = await convergeRepoFiles(client, OWNER, REPO, false, CONVERGE_OPTIONS);

  assert.deepEqual(result.pullRequest, {
    number: 7,
    url: "https://example/pr/7",
    headSha: "newcommit",
    updated: true,
    unchanged: false,
    draft: false,
  });
  // The ref was PATCHed (force-updated), and no new PR was POSTed.
  assert.equal(
    fetch.calls.some((c) => c.method === "PATCH" && c.url.includes("/git/refs/heads/")),
    true,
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
  const result = await convergeRepoFiles(client, OWNER, REPO, false, CONVERGE_OPTIONS);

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
    const result = await convergeRepoFiles(client, OWNER, REPO, false, CONVERGE_OPTIONS);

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
  const result = await convergeRepoFiles(client, OWNER, REPO, true, CONVERGE_OPTIONS);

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
    const { pullRequest, outdatedPullRequest } = await convergeRepoFiles(
      client,
      OWNER,
      REPO,
      true,
      CONVERGE_OPTIONS,
    );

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
  const result = await convergeRepoFiles(client, OWNER, REPO, true, CONVERGE_OPTIONS);

  assert.deepEqual(
    result.changed,
    desired.map((f) => f.path),
  );
  assert.deepEqual(writes(fetch), []);
});

const COMMUNITY_PATHS = ["CONTRIBUTORS", "LICENSE", "PATENTS", "PRIOR_ART.md"];

test("bare target: all four community files are seeded alongside the other payloads", async () => {
  const fetch = fakeFetch([
    ...readRoutes({ treeEntries: {}, blobs: {} }),
    ...writeRoutes({ openPr: [] }),
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  const result = await convergeRepoFiles(client, OWNER, REPO, false, CONVERGE_OPTIONS);

  for (const path of COMMUNITY_PATHS) {
    assert.ok(result.changed.includes(path), `${path} should be seeded`);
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
  const result = await convergeRepoFiles(client, OWNER, REPO, false, CONVERGE_OPTIONS);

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
  const result = await convergeRepoFiles(client, OWNER, REPO, false, CONVERGE_OPTIONS);

  assert.equal(result.changed.includes("LICENSE"), false);
});

test("target with its own LICENSE under docs/ keeps it (honored location)", async () => {
  const treeEntries = {
    "docs/LICENSE": { sha: "docs-license-sha", mode: FILE_MODE.regular },
  };
  const blobs = { "docs-license-sha": "own copy under docs/" };
  const fetch = fakeFetch([...readRoutes({ treeEntries, blobs }), ...writeRoutes({ openPr: [] })]);
  const client = new ContentsClient({ token: "t", fetch });
  const result = await convergeRepoFiles(client, OWNER, REPO, false, CONVERGE_OPTIONS);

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
  const result = await convergeRepoFiles(client, OWNER, REPO, false, CONVERGE_OPTIONS);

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
  await assert.rejects(
    () => convergeRepoFiles(client, OWNER, REPO, false, CONVERGE_OPTIONS),
    /truncated/,
  );
});

// Issue #90: community-file seed content comes from the org's `.github`
// repo at sweep time; absence (file or whole repo) is "nothing to seed".

test("bare target: the seeded community files carry the org's .github-repo content, not any asset (issue #90)", async () => {
  const fetch = fakeFetch([
    ...readRoutes({ treeEntries: {}, blobs: {} }),
    ...writeRoutes({ openPr: [] }),
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  const result = await convergeRepoFiles(client, OWNER, REPO, false, CONVERGE_OPTIONS);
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
  const result = await convergeRepoFiles(client, OWNER, REPO, false, CONVERGE_OPTIONS);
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
  const result = await convergeRepoFiles(client, OWNER, REPO, false, CONVERGE_OPTIONS);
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
    ...CONVERGE_OPTIONS,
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
    () => convergeRepoFiles(client, OWNER, REPO, false, CONVERGE_OPTIONS),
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
const SWEEPER_OPTIONS = { ...CONVERGE_OPTIONS, sweeperRepo: `${OWNER}/${REPO}` };

// The PR-create call's request body, or undefined when none was made.
function createdPr(fetch) {
  return fetch.calls.find((c) => c.method === "POST" && c.url.endsWith("/pulls"))?.body;
}

// The GraphQL mutations made, leaving out the read of who drafted a PR.
function graphqlCalls(fetch) {
  return fetch.calls.filter(
    (c) => c.url.endsWith("/graphql") && c.body.query.startsWith("mutation"),
  );
}

test("a sweeper-repo PR carrying the trust anchor is opened as a draft under manual (issue #92)", async () => {
  const fetch = fakeFetch([
    ...readRoutes({ treeEntries: {}, blobs: {} }),
    ...writeRoutes({ openPr: [] }),
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  const result = await convergeRepoFiles(client, OWNER, REPO, false, {
    ...CONVERGE_OPTIONS,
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
    const result = await convergeRepoFiles(client, OWNER, REPO, false, {
      ...CONVERGE_OPTIONS,
      ...options,
    });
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

test("an already-draft converger PR is left alone, and a non-anchor update never drafts one (issue #92)", async () => {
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
    const result = await convergeRepoFiles(client, OWNER, REPO, false, {
      ...CONVERGE_OPTIONS,
      ...options,
    });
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
    ...CONVERGE_OPTIONS,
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
    ...CONVERGE_OPTIONS,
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
  const result = await convergeRepoFiles(client, OWNER, REPO, false, {
    ...CONVERGE_OPTIONS,
    ...options,
  });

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
    const result = await convergeRepoFiles(client, OWNER, REPO, false, {
      ...CONVERGE_OPTIONS,
      ...options,
    });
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
        ...CONVERGE_OPTIONS,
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
      ...CONVERGE_OPTIONS,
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

// A commit as GitHub's comparison lists it.
function rawCompared(sha, login, parents) {
  return {
    sha,
    commit: {
      message: `msg ${sha}`,
      tree: { sha: `tree-${sha}` },
      author: { name: "N", email: "e@example", date: "2026-01-01T00:00:00Z" },
    },
    author: login === undefined ? null : { login },
    parents: parents.map((p) => ({ sha: p })),
  };
}

test("listBranchCommits reads every page of the comparison, each commit after its parent, with each commit's author", async () => {
  const fetch = fakeFetch([
    {
      match: "/compare/base...two?per_page=100&page=1",
      body: { total_commits: 2, commits: [rawCompared("two", undefined, ["one"])] },
    },
    {
      match: "/compare/base...two?per_page=100&page=2",
      body: { total_commits: 2, commits: [rawCompared("one", "alice", ["base"])] },
    },
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  const author = { name: "N", email: "e@example", date: "2026-01-01T00:00:00Z" };
  assert.deepEqual(await client.listBranchCommits(OWNER, REPO, "base", "two"), [
    {
      sha: "one",
      treeSha: "tree-one",
      parentShas: ["base"],
      message: "msg one",
      author,
      authorLogin: "alice",
    },
    {
      sha: "two",
      treeSha: "tree-two",
      parentShas: ["one"],
      message: "msg two",
      author,
      authorLogin: undefined,
    },
  ]);
});

test("listBranchCommits orders the commits by ancestry, whatever order the comparison lists them in", async () => {
  // converger <- replayed <- merge(first: replayed, other: side), side <- base,
  // listed as an author-date order would put a replayed commit: before the
  // converger commit it sits on.
  const fetch = fakeFetch([
    {
      match: "/compare/base...merge?per_page=100&page=1",
      body: {
        total_commits: 4,
        commits: [
          rawCompared("side", "bob", ["base"]),
          rawCompared("replayed", "alice", ["converger"]),
          rawCompared("merge", "bob", ["replayed", "side"]),
          rawCompared("converger", CONVERGER_LOGIN, ["base"]),
        ],
      },
    },
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  assert.deepEqual(
    (await client.listBranchCommits(OWNER, REPO, "base", "merge")).map((c) => c.sha),
    ["converger", "replayed", "side", "merge"],
  );
});

test("findTagCommitSha follows annotated tags to their commit, and reads an absent tag as none", async () => {
  const fetch = fakeFetch([
    { match: "/repos/a/b/git/ref/tags/v1.0.0", body: { object: { sha: "c1", type: "commit" } } },
    { match: "/repos/a/b/git/ref/tags/v2.0.0", body: { object: { sha: "t1", type: "tag" } } },
    { match: "/repos/a/b/git/tags/t1", body: { object: { sha: "t2", type: "tag" } } },
    { match: "/repos/a/b/git/tags/t2", body: { object: { sha: "c2", type: "commit" } } },
    { match: "/repos/a/b/git/ref/tags/v3.0.0", body: { object: { sha: "tr", type: "tree" } } },
    { match: "/repos/a/b/git/ref/tags/v4.0.0", status: 404, statusText: "Not Found" },
  ]);
  const client = new ContentsClient({ token: "t", fetch });
  assert.equal(await client.findTagCommitSha("a", "b", "v1.0.0"), "c1");
  assert.equal(await client.findTagCommitSha("a", "b", "v2.0.0"), "c2");
  assert.equal(await client.findTagCommitSha("a", "b", "v3.0.0"), undefined);
  assert.equal(await client.findTagCommitSha("a", "b", "v4.0.0"), undefined);
});

// Commits other authors add to an open converger PR's branch.

// The commit an action's v99.0.0 release tag names in the repo below.
const NEWER_PIN_SHA = "a".repeat(40);

/**
 * An in-memory repo behind the ContentsClient methods `convergeRepoFiles`
 * calls, with history: `main` starts as one commit holding a README, and
 * `push`, `merge`, `mergeInto`, `advanceMain` and `rebaseOntoMain` act as
 * other people and workflows would. A tree's SHA is its sorted entries, a
 * commit's `c<n>` in creation order, and each commit's author login the one
 * its author email was made from. A commit created with no author is the
 * converger App's bot's, as GitHub records it for the App's token.
 */
function gitRepo() {
  const blobs = new Map();
  const trees = new Map();
  const commits = new Map();
  const logins = new Map();
  const calls = [];
  // `drafter` is the login GitHub records as having made the PR a draft, and
  // `failBodyUpdates` makes every PR description update throw.
  const state = {
    main: undefined,
    branch: undefined,
    pr: undefined,
    body: "",
    draft: false,
    drafter: undefined,
    failBodyUpdates: false,
  };

  const blob = (content) => {
    const sha = `blob:${content}`;
    blobs.set(sha, content);
    return sha;
  };
  const treeSha = (tree) => {
    const sha = JSON.stringify([...tree].sort(([a], [b]) => (a < b ? -1 : 1)));
    trees.set(sha, tree);
    return sha;
  };
  const authorOf = (login) => {
    const email = `${login}@example`;
    logins.set(email, login);
    return { name: login, email, date: "2026-02-02T00:00:00Z" };
  };
  const CONVERGER_AUTHOR = authorOf(CONVERGER_LOGIN);
  const commit = (tree, parentShas, message, author) => {
    const sha = `c${commits.size + 1}`;
    commits.set(sha, { tree, parentShas, message, author });
    return sha;
  };
  const withFiles = (sha, files) => {
    const tree = new Map(commits.get(sha).tree);
    for (const [path, content] of Object.entries(files)) {
      tree.set(path, { sha: blob(content), mode: FILE_MODE.regular });
    }
    return tree;
  };
  const sameEntry = (a, b) => a?.sha === b?.sha && a?.mode === b?.mode;
  // The tree `sha` would have with the files `from` changed against its
  // first parent laid over it.
  const replayed = (sha, from) => {
    const before = commits.get(commits.get(from).parentShas[0]).tree;
    const after = commits.get(from).tree;
    const tree = new Map(commits.get(sha).tree);
    for (const path of new Set([...before.keys(), ...after.keys()])) {
      if (sameEntry(before.get(path), after.get(path))) continue;
      if (after.has(path)) tree.set(path, after.get(path));
      else tree.delete(path);
    }
    return tree;
  };
  const reachable = (sha, seen = new Set()) => {
    if (!seen.has(sha)) {
      seen.add(sha);
      for (const parent of commits.get(sha).parentShas) reachable(parent, seen);
    }
    return seen;
  };
  // As GitHub's comparison lists them: `head`'s commits `base` lacks,
  // oldest first.
  const log = (base, head) => {
    const inBase = reachable(base);
    return [...reachable(head)]
      .filter((sha) => !inBase.has(sha))
      .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
      .map((sha) => {
        const c = commits.get(sha);
        return {
          sha,
          treeSha: treeSha(c.tree),
          parentShas: c.parentShas,
          message: c.message,
          author: c.author,
          authorLogin: logins.get(c.author.email),
        };
      });
  };

  state.main = commit(
    new Map([["README.md", { sha: blob("hello\n"), mode: FILE_MODE.regular }]]),
    [],
    "Initial commit",
    authorOf("dev"),
  );

  const client = {
    getDefaultBranch: async () => "main",
    findOpenPullRequest: async () =>
      state.pr === undefined
        ? undefined
        : { number: state.pr, url: "u", nodeId: "n", draft: state.draft, body: state.body },
    getBranchHeadSha: async () => state.main,
    findBranchHeadSha: async (o, r, branch) => (branch === "main" ? state.main : state.branch),
    readTree: async (o, r, sha) => new Map(commits.get(sha).tree),
    readBlob: async (o, r, sha) => blobs.get(sha),
    createBlob: async (o, r, content) => blob(content),
    createTree: async (o, r, base, entries) => {
      const tree = new Map(commits.get(base).tree);
      for (const { path, mode, sha } of entries) {
        if (sha === null) tree.delete(path);
        else tree.set(path, { sha, mode });
      }
      return treeSha(tree);
    },
    createCommit: async (o, r, message, tree, parent, author = CONVERGER_AUTHOR) => {
      calls.push("createCommit");
      return commit(trees.get(tree), [parent], message, author);
    },
    listBranchCommits: async (o, r, base, head) => log(base, head),
    // Every action's v99.0.0 tag names the commit the tests pin it at.
    findTagCommitSha: async (o, r, tag) => (tag === "v99.0.0" ? NEWER_PIN_SHA : undefined),
    setBranchRef: async (o, r, branch, sha, exists) => {
      calls.push("setBranchRef");
      assert.equal(exists, state.branch !== undefined);
      state.branch = sha;
    },
    createPullRequest: async (o, r, branch, base, title, body, draft) => {
      calls.push("createPullRequest");
      state.pr = 1;
      state.body = body;
      state.draft = draft;
      state.drafter = draft ? CONVERGER_LOGIN : undefined;
      return { number: 1, url: "u" };
    },
    updatePullRequestBody: async (o, r, number, body) => {
      if (state.failBodyUpdates) throw new Error("description update refused");
      state.body = body;
    },
    convertPullRequestToDraft: async () => {
      calls.push("convertPullRequestToDraft");
      state.draft = true;
      state.drafter = CONVERGER_LOGIN;
    },
    findDraftPlacer: async () => state.drafter,
    markPullRequestReadyForReview: async () => {
      calls.push("markPullRequestReadyForReview");
      state.draft = false;
    },
    closePullRequest: async () => {
      state.pr = undefined;
      return true;
    },
  };

  return {
    state,
    calls,
    converge: (options = {}, dryRun = false) =>
      convergeRepoFiles(client, OWNER, REPO, dryRun, {
        ...CONVERGE_OPTIONS,
        communityFiles: {},
        ...options,
      }),
    /** A maintainer converting the PR to a draft. */
    draftByHand() {
      state.draft = true;
      state.drafter = "maintainer";
    },
    /** Another author's commit of `files` on top of the work branch. */
    push(login, message, files) {
      state.branch = commit(
        withFiles(state.branch, files),
        [state.branch],
        message,
        authorOf(login),
      );
      return state.branch;
    },
    /** A merge of `other` into the work branch. */
    merge(login, other) {
      const tree = commits.get(state.branch).tree;
      state.branch = commit(tree, [state.branch, other], `Merge ${other}`, authorOf(login));
      return state.branch;
    },
    /** A merge of the work branch into `first`, resolved to the branch's tree with `files`. */
    mergeInto(login, first, files) {
      state.branch = commit(
        withFiles(state.branch, files),
        [first, state.branch],
        "Merge the work branch",
        authorOf(login),
      );
      return state.branch;
    },
    /** A commit of `files` on the default branch, or with `aside` off it. */
    advanceMain(files, { aside = false } = {}) {
      const sha = commit(withFiles(state.main, files), [state.main], "Main work", authorOf("dev"));
      if (!aside) state.main = sha;
      return sha;
    },
    /** `auto-rebase-prs` rebasing the work branch onto the default branch. */
    rebaseOntoMain() {
      let head = state.main;
      for (const c of log(state.main, state.branch)) {
        head = commit(replayed(head, c.sha), [head], c.message, c.author);
      }
      state.branch = head;
    },
    /** The work branch's commits the default branch lacks, oldest first. */
    branchLog: () => log(state.main, state.branch),
    fileAt: (sha, path) => blobs.get(commits.get(sha).tree.get(path)?.sha),
  };
}

// The config change the tests below converge to: it renders a different
// auto-rebase-prs.yml.
const EDITED = { autoRebaseSchedule: ["7 7 * * *"] };
const AUTO_REBASE_PATH = ".github/workflows/auto-rebase-prs.yml";

test("a converger commit already holding this tree on this base, with another author's commit on top, is unchanged", async () => {
  const repo = gitRepo();
  await repo.converge();
  const other = repo.push("pr-automation[bot]", "Add a changeset", { ".changeset/a.md": "a\n" });
  repo.calls.length = 0;
  const result = await repo.converge();

  assert.deepEqual(result.pullRequest, {
    number: 1,
    url: "u",
    headSha: other,
    updated: false,
    unchanged: true,
    draft: false,
  });
  assert.deepEqual(repo.calls, []);
  assert.equal(repo.state.branch, other);
});

test("a new converger commit has every other author's commit replayed on it, in order, with author and message", async () => {
  for (const [label, change, options] of [
    ["the base moves", (repo) => repo.advanceMain({ "README.md": "hello again\n" }), {}],
    ["the desired files change", () => {}, EDITED],
  ]) {
    const repo = gitRepo();
    await repo.converge();
    const kept = [
      repo.push("pr-automation[bot]", "Add a changeset", { ".changeset/a.md": "a\n" }),
      repo.push("alice", "Add notes", { "notes.txt": "notes\n" }),
    ];
    const keptLog = repo.branchLog().filter((c) => kept.includes(c.sha));
    change(repo);
    const result = await repo.converge(options);

    const branch = repo.branchLog();
    assert.deepEqual(
      branch.map((c) => [c.authorLogin, c.message, c.author]),
      [
        [CONVERGER_LOGIN, branch[0].message, branch[0].author],
        ...keptLog.map((c) => [c.authorLogin, c.message, c.author]),
      ],
      label,
    );
    assert.match(branch[0].message, /^Converge repo configuration/, label);
    assert.deepEqual(branch[0].parentShas, [repo.state.main], label);
    assert.equal(result.pullRequest.headSha, repo.state.branch, label);
    assert.equal(result.pullRequest.updated, true, label);
    assert.equal(result.droppedCommits, undefined, label);
    assert.equal(repo.fileAt(repo.state.branch, ".changeset/a.md"), "a\n", label);
    assert.equal(repo.fileAt(repo.state.branch, "notes.txt"), "notes\n", label);
  }
});

test("a kept commit that no longer applies is dropped and named, as a dry run predicts, and a later one that applies is replayed", async () => {
  const repo = gitRepo();
  await repo.converge();
  // alice is no bypass App, so only the drop keeps her commit from holding the PR.
  const clash = repo.push("alice", "Edit the readme", { "README.md": "mine\n" });
  repo.push(BYPASS_LOGIN, "Add notes", { "notes.txt": "notes\n" });
  // The default branch changes the file alice's commit changed.
  repo.advanceMain({ "README.md": "hello again\n" });

  const dry = await repo.converge({}, true);
  assert.deepEqual(dry.droppedCommits, [clash]);
  assert.equal(dry.unreviewedCommits, undefined);
  assert.match(describeConvergeResult(dry, true), new RegExp(`would drop .*: ${clash}$`));
  repo.calls.length = 0;
  const result = await repo.converge();

  assert.deepEqual(result.droppedCommits, [clash]);
  assert.deepEqual(
    repo.branchLog().map((c) => [c.authorLogin, c.message.split("\n")[0]]),
    [
      [CONVERGER_LOGIN, "Converge repo configuration"],
      [BYPASS_LOGIN, "Add notes"],
    ],
  );
  assert.equal(result.unreviewedCommits, undefined);
  assert.equal(repo.fileAt(repo.state.branch, "README.md"), "hello again\n");
  assert.match(
    describeConvergeResult(result, false),
    new RegExp(`could not be replayed: ${clash}$`),
  );
  // The PR is not held for a person over it.
  assert.equal(result.pullRequest.draft, false);
  assert.deepEqual(
    repo.calls.filter((c) => c !== "createCommit" && c !== "setBranchRef"),
    [],
  );
});

test("another author's commit changing a file the converger writes in that run is dropped and named, as a dry run predicts, and the converger's content stays", async () => {
  for (const [label, change, options] of [
    // But for the reformat, the branch would be left unchanged.
    ["the branch holds this run's converger commit", () => {}, {}],
    ["the base moves", (repo) => repo.advanceMain({ "README.md": "hello again\n" }), {}],
    ["the desired files change", () => {}, EDITED],
  ]) {
    const repo = gitRepo();
    await repo.converge();
    const rendered = repo.fileAt(repo.state.branch, AUTO_REBASE_PATH);
    // A bypass App's reformat of a converger file, and a later commit that applies.
    const clash = repo.push(BYPASS_LOGIN, "Reformat", { [AUTO_REBASE_PATH]: "reformatted\n" });
    repo.push(BYPASS_LOGIN, "Add notes", { "notes.txt": "notes\n" });
    change(repo);

    const dry = await repo.converge(options, true);
    assert.equal(dry.pullRequest, undefined, label);
    assert.deepEqual(dry.droppedCommits, [clash], label);
    const result = await repo.converge(options);
    assert.deepEqual(result.droppedCommits, [clash], label);
    assert.equal(result.pullRequest.updated, true, label);
    assert.deepEqual(
      repo.branchLog().map((c) => [c.authorLogin, c.message.split("\n")[0]]),
      [
        [CONVERGER_LOGIN, "Converge repo configuration"],
        [BYPASS_LOGIN, "Add notes"],
      ],
      label,
    );
    const written = repo.fileAt(repo.state.branch, AUTO_REBASE_PATH);
    assert.notEqual(written, "reformatted\n", label);
    if (options === EDITED) {
      assert.notEqual(written, rendered, label);
    } else {
      assert.equal(written, rendered, label);
    }
  }
});

test("a merge of commits the default branch holds is dropped silently, and any other merge is dropped and named", async () => {
  const repo = gitRepo();
  await repo.converge();
  const aside = repo.advanceMain({ "side.txt": "side\n" }, { aside: true });
  repo.advanceMain({ "README.md": "hello again\n" });
  repo.merge("alice", repo.state.main);
  const foreign = repo.merge("alice", aside);
  const result = await repo.converge();

  assert.deepEqual(result.droppedCommits, [foreign]);
  // The merged side commit is a commit of its own on the branch, and applies.
  assert.deepEqual(
    repo.branchLog().map((c) => c.message.split("\n")[0]),
    ["Converge repo configuration", "Main work"],
  );
});

test("a converger PR that auto-rebase-prs rebased onto a newer default branch keeps another author's commit", async () => {
  const repo = gitRepo();
  await repo.converge();
  repo.push("pr-automation[bot]", "Add a changeset", { ".changeset/a.md": "a\n" });
  repo.advanceMain({ "README.md": "hello again\n" });
  repo.rebaseOntoMain();
  const rebased = repo.state.branch;
  const result = await repo.converge();

  assert.equal(result.pullRequest.unchanged, true);
  assert.equal(repo.state.branch, rebased);

  repo.advanceMain({ "README.md": "and again\n" });
  await repo.converge();
  assert.deepEqual(
    repo.branchLog().map((c) => c.authorLogin),
    [CONVERGER_LOGIN, "pr-automation[bot]"],
  );
  assert.equal(repo.fileAt(repo.state.branch, ".changeset/a.md"), "a\n");
});

test("another author's commit changing the trust anchor drafts the sweeper-repo PR it is kept or replayed on (issue #92)", async () => {
  const repo = gitRepo();
  await repo.converge(SWEEPER_OPTIONS);
  // The PR merges, so the default branch holds the anchor as rendered.
  repo.state.main = repo.state.branch;
  repo.state.pr = undefined;
  const options = { ...SWEEPER_OPTIONS, ...EDITED };
  const opened = await repo.converge(options);
  assert.deepEqual(opened.changed, [AUTO_REBASE_PATH]);
  assert.equal(opened.pullRequest.draft, false);

  // A bypass App's commit, so the anchor is the only hold.
  repo.push(BYPASS_LOGIN, "Edit the sweeper", { [SWEEPER_WORKFLOW_PATH]: "mine\n" });

  // Kept in place on an unchanged branch, and as a dry run reports it.
  const dryKept = await repo.converge(options, true);
  assert.equal(dryKept.pullRequest.unchanged, true);
  assert.equal(dryKept.pullRequest.draft, true);
  repo.calls.length = 0;
  const kept = await repo.converge(options);
  assert.equal(kept.pullRequest.unchanged, true);
  assert.equal(kept.pullRequest.draft, true);
  assert.deepEqual(repo.calls, ["convertPullRequestToDraft"]);

  // Replayed onto a new converger commit, and as a dry run reports it, after
  // a maintainer marked the PR ready without merging it.
  repo.state.draft = false;
  repo.advanceMain({ "README.md": "hello again\n" });
  const dryReplayed = await repo.converge(options, true);
  assert.equal(dryReplayed.outdatedPullRequest.draft, true);
  repo.calls.length = 0;
  const replayed = await repo.converge(options);
  assert.deepEqual(replayed.changed, [AUTO_REBASE_PATH]);
  assert.equal(replayed.pullRequest.updated, true);
  assert.equal(replayed.pullRequest.draft, true);
  assert.equal(repo.fileAt(repo.state.branch, SWEEPER_WORKFLOW_PATH), "mine\n");
  assert.deepEqual(repo.calls, [
    "createCommit",
    "createCommit",
    "setBranchRef",
    "convertPullRequestToDraft",
  ]);
});

/**
 * A sweeper repo whose default branch holds the anchor as rendered and then
 * at a newer `actions/checkout` pin, which the converger keeps, with an open
 * PR for EDITED that leaves the anchor alone. Returns the repo, the options,
 * and the default branch's commit from before the pin moved.
 */
async function sweeperRepoWithNewerAnchorPin() {
  const repo = gitRepo();
  await repo.converge(SWEEPER_OPTIONS);
  repo.state.main = repo.state.branch;
  repo.state.pr = undefined;
  const older = repo.state.main;
  const rendered = repo.fileAt(older, SWEEPER_WORKFLOW_PATH);
  const newer = rendered.replace(
    /actions\/checkout@[0-9a-f]{40} # v\d+\.\d+\.\d+/,
    `actions/checkout@${"a".repeat(40)} # v99.0.0`,
  );
  assert.notEqual(newer, rendered);
  repo.advanceMain({ [SWEEPER_WORKFLOW_PATH]: newer });
  const options = { ...SWEEPER_OPTIONS, ...EDITED };
  const opened = await repo.converge(options);
  assert.deepEqual(opened.changed, [AUTO_REBASE_PATH]);
  assert.equal(opened.pullRequest.draft, false);
  return { repo, options, older, rendered };
}

test("a merge on an unchanged sweeper-repo branch that keeps an older trust anchor drafts the PR, as a dry run reports (issue #92)", async () => {
  const { repo, options, older, rendered } = await sweeperRepoWithNewerAnchorPin();
  // The merge's first parent holds the anchor it keeps, so against that
  // parent it changes nothing; against the default branch it moves the
  // anchor back. A bypass App's merge, so the anchor is the only hold.
  repo.mergeInto(BYPASS_LOGIN, older, { [SWEEPER_WORKFLOW_PATH]: rendered });

  const dry = await repo.converge(options, true);
  assert.equal(dry.pullRequest.unchanged, true);
  assert.equal(dry.pullRequest.draft, true);
  repo.calls.length = 0;
  const real = await repo.converge(options);
  assert.equal(real.pullRequest.unchanged, true);
  assert.equal(real.pullRequest.draft, true);
  assert.deepEqual(repo.calls, ["convertPullRequestToDraft"]);
});

test("a dry run reports a sweeper-repo PR ready when the anchor commit a real run would drop is the only hold (issue #92)", async () => {
  const repo = gitRepo();
  await repo.converge(SWEEPER_OPTIONS);
  repo.state.main = repo.state.branch;
  repo.state.pr = undefined;
  const rendered = repo.fileAt(repo.state.main, SWEEPER_WORKFLOW_PATH);
  const options = { ...SWEEPER_OPTIONS, ...EDITED };
  await repo.converge(options);
  const clash = repo.push("alice", "Edit the sweeper", { [SWEEPER_WORKFLOW_PATH]: "mine\n" });
  // The default branch moves the anchor to a newer pin the converger keeps,
  // so alice's edit no longer applies and the new branch leaves the anchor
  // as the default branch has it.
  repo.advanceMain({
    [SWEEPER_WORKFLOW_PATH]: rendered.replace(
      /actions\/checkout@[0-9a-f]{40} # v\d+\.\d+\.\d+/,
      `actions/checkout@${"a".repeat(40)} # v99.0.0`,
    ),
  });

  const dry = await repo.converge(options, true);
  assert.deepEqual(dry.changed, [AUTO_REBASE_PATH]);
  assert.equal(dry.outdatedPullRequest.draft, false);
  repo.calls.length = 0;
  const real = await repo.converge(options);
  assert.deepEqual(real.droppedCommits, [clash]);
  assert.equal(real.pullRequest.draft, false);
  assert.deepEqual(repo.calls, ["createCommit", "setBranchRef"]);
});

test("a merge carrying an older trust anchor is not replayed, so a rebuilt sweeper-repo branch is not held for it, as a dry run reports (issue #92)", async () => {
  const { repo, options, older, rendered } = await sweeperRepoWithNewerAnchorPin();
  repo.mergeInto("alice", older, { [SWEEPER_WORKFLOW_PATH]: rendered });
  repo.advanceMain({ "README.md": "hello again\n" });

  const dry = await repo.converge(options, true);
  assert.equal(dry.outdatedPullRequest.draft, false);
  const real = await repo.converge(options);
  assert.equal(real.pullRequest.updated, true);
  assert.equal(real.pullRequest.draft, false);
  assert.notEqual(repo.fileAt(repo.state.branch, SWEEPER_WORKFLOW_PATH), rendered);
});

test("a sweeper-repo PR keeps its anchor hold for a replayed commit when a later one on the converger's own file is dropped, as a dry run predicts", async () => {
  const repo = gitRepo();
  await repo.converge(SWEEPER_OPTIONS);
  repo.state.main = repo.state.branch;
  repo.state.pr = undefined;
  const options = { ...SWEEPER_OPTIONS, ...EDITED };
  await repo.converge(options);
  // The second commit changes the file the converger's own commit writes.
  // Both are a bypass App's, so the anchor is the only hold.
  repo.push(BYPASS_LOGIN, "Edit the sweeper", { [SWEEPER_WORKFLOW_PATH]: "mine\n" });
  const clash = repo.push(BYPASS_LOGIN, "Edit auto-rebase", { [AUTO_REBASE_PATH]: "bob\n" });
  repo.advanceMain({ "README.md": "hello again\n" });

  const dry = await repo.converge(options, true);
  assert.equal(dry.outdatedPullRequest.draft, true);
  assert.deepEqual(dry.droppedCommits, [clash]);
  const real = await repo.converge(options);
  assert.deepEqual(real.droppedCommits, [clash]);
  assert.equal(real.pullRequest.draft, true);
  assert.equal(repo.fileAt(repo.state.branch, SWEEPER_WORKFLOW_PATH), "mine\n");
  assert.notEqual(repo.fileAt(repo.state.branch, AUTO_REBASE_PATH), "bob\n");
});

test("a commit kept or replayed by an author that is no protect-main bypass App holds the PR for a person, as a dry run reports", async () => {
  const repo = gitRepo();
  await repo.converge();
  // A person's commit, and one GitHub attributes to no account.
  const unreviewed = [
    repo.push("alice", "Add notes", { "notes.txt": "notes\n" }),
    repo.push(undefined, "Fix a typo", { "typo.txt": "typo\n" }),
  ];

  // Kept in place on an unchanged branch.
  const dryKept = await repo.converge({}, true);
  assert.equal(dryKept.pullRequest.unchanged, true);
  assert.equal(dryKept.pullRequest.draft, true);
  assert.deepEqual(dryKept.unreviewedCommits, unreviewed);
  repo.calls.length = 0;
  const kept = await repo.converge();
  assert.equal(kept.pullRequest.unchanged, true);
  assert.equal(kept.pullRequest.draft, true);
  assert.deepEqual(kept.unreviewedCommits, unreviewed);
  assert.deepEqual(repo.calls, ["convertPullRequestToDraft"]);
  assert.match(repo.state.body, /`protect-main` bypass list/);

  // Replayed onto a new converger commit, after a maintainer marked the PR
  // ready without merging it; named as they stand on the new branch.
  repo.state.draft = false;
  repo.advanceMain({ "README.md": "hello again\n" });
  const dryReplayed = await repo.converge({}, true);
  assert.equal(dryReplayed.outdatedPullRequest.draft, true);
  assert.deepEqual(dryReplayed.unreviewedCommits, unreviewed);
  repo.calls.length = 0;
  const replayed = await repo.converge();
  assert.equal(replayed.pullRequest.updated, true);
  assert.equal(replayed.pullRequest.draft, true);
  assert.deepEqual(
    replayed.unreviewedCommits,
    repo
      .branchLog()
      .slice(1)
      .map((c) => c.sha),
  );
  assert.deepEqual(repo.calls, [
    "createCommit",
    "createCommit",
    "createCommit",
    "setBranchRef",
    "convertPullRequestToDraft",
  ]);
});

test("a PR whose every kept commit is a protect-main bypass App's is not held, and the bypass list is read only when a commit is kept", async () => {
  const repo = gitRepo();
  let reads = 0;
  const options = {
    bypassAppLogins: async () => {
      reads++;
      return new Set([BYPASS_LOGIN]);
    },
  };
  await repo.converge(options);
  await repo.converge({ ...options, ...EDITED });
  assert.equal(reads, 0);

  repo.push(BYPASS_LOGIN, "Add a changeset", { ".changeset/a.md": "a\n" });
  repo.calls.length = 0;
  const result = await repo.converge({ ...options, ...EDITED });
  assert.equal(reads, 1);
  assert.equal(result.pullRequest.unchanged, true);
  assert.equal(result.pullRequest.draft, false);
  assert.equal(result.unreviewedCommits, undefined);
  assert.deepEqual(repo.calls, []);
});

test("a draft held for an unreviewed commit is marked ready once that commit is dropped, and a draft the sweep did not place stays", async () => {
  const repo = gitRepo();
  await repo.converge();
  const clash = repo.push("alice", "Edit the readme", { "README.md": "mine\n" });
  const held = await repo.converge();
  assert.equal(held.pullRequest.draft, true);

  // The default branch changes the file alice's commit changed.
  repo.advanceMain({ "README.md": "hello again\n" });
  repo.calls.length = 0;
  const released = await repo.converge(EDITED);
  assert.deepEqual(released.droppedCommits, [clash]);
  assert.equal(released.unreviewedCommits, undefined);
  assert.equal(released.pullRequest.draft, false);
  assert.deepEqual(repo.calls, ["createCommit", "setBranchRef", "markPullRequestReadyForReview"]);
  assert.doesNotMatch(repo.state.body, /bypass list/);

  // A draft a maintainer placed is theirs to lift.
  repo.draftByHand();
  repo.advanceMain({ "README.md": "and again\n" });
  repo.calls.length = 0;
  const handDrafted = await repo.converge(EDITED);
  assert.equal(handDrafted.pullRequest.draft, true);
  assert.deepEqual(repo.calls, ["createCommit", "setBranchRef"]);
});

test("a PR drafted by hand before an unreviewed commit arrived stays a draft once that commit is dropped", async () => {
  const repo = gitRepo();
  await repo.converge();
  // A maintainer drafts the PR, then alice pushes onto it.
  repo.draftByHand();
  const clash = repo.push("alice", "Edit the readme", { "README.md": "mine\n" });
  repo.calls.length = 0;
  const held = await repo.converge();
  assert.equal(held.pullRequest.draft, true);
  assert.deepEqual(held.unreviewedCommits, [clash]);
  assert.deepEqual(repo.calls, []);
  // The hold's note explains the draft, but the PR was not drafted by the sweep.
  assert.match(repo.state.body, /`protect-main` bypass list/);

  repo.advanceMain({ "README.md": "hello again\n" });
  const dry = await repo.converge(EDITED, true);
  assert.equal(dry.outdatedPullRequest.draft, true);
  repo.calls.length = 0;
  const dropped = await repo.converge(EDITED);
  assert.deepEqual(dropped.droppedCommits, [clash]);
  assert.equal(dropped.unreviewedCommits, undefined);
  assert.equal(dropped.pullRequest.draft, true);
  assert.deepEqual(repo.calls, ["createCommit", "setBranchRef"]);
  assert.equal(repo.state.draft, true);
});

test("on a run that did not confirm protect-converge in place, every kept or replayed commit holds the PR, as a dry run reports", async () => {
  const repo = gitRepo();
  let reads = 0;
  const options = {
    protectConvergeInPlace: false,
    bypassAppLogins: async () => {
      reads++;
      return new Set([BYPASS_LOGIN]);
    },
  };
  await repo.converge(options);
  // A bypass App's author, which any pusher can put on a commit.
  const kept = repo.push(BYPASS_LOGIN, "Add a changeset", { ".changeset/a.md": "a\n" });

  const dryKept = await repo.converge(options, true);
  assert.equal(dryKept.pullRequest.draft, true);
  assert.deepEqual(dryKept.unreviewedCommits, [kept]);
  repo.calls.length = 0;
  const held = await repo.converge(options);
  assert.equal(held.pullRequest.unchanged, true);
  assert.equal(held.pullRequest.draft, true);
  assert.deepEqual(held.unreviewedCommits, [kept]);
  assert.deepEqual(repo.calls, ["convertPullRequestToDraft"]);

  repo.advanceMain({ "README.md": "hello again\n" });
  const replayed = await repo.converge(options);
  assert.equal(replayed.pullRequest.updated, true);
  assert.equal(replayed.pullRequest.draft, true);
  assert.deepEqual(replayed.unreviewedCommits, [repo.state.branch]);
  assert.equal(reads, 0);

  // The next run that confirms it trusts the author again, and lifts its own draft.
  repo.calls.length = 0;
  const trusted = await repo.converge({ ...options, protectConvergeInPlace: true });
  assert.equal(trusted.unreviewedCommits, undefined);
  assert.equal(trusted.pullRequest.draft, false);
  assert.deepEqual(repo.calls, ["markPullRequestReadyForReview"]);
});

test("a draft the sweep lifted while its description update failed is not lifted again once a maintainer drafts it", async () => {
  const repo = gitRepo();
  await repo.converge();
  repo.push("alice", "Edit the readme", { "README.md": "mine\n" });
  assert.equal((await repo.converge()).pullRequest.draft, true);

  // The lift tick: the commit no longer applies, and the description update fails.
  repo.advanceMain({ "README.md": "hello again\n" });
  repo.state.failBodyUpdates = true;
  repo.calls.length = 0;
  const released = await repo.converge(EDITED);
  assert.equal(released.pullRequest.draft, false);
  assert.match(released.bodyUpdateError, /description update refused/);
  assert.deepEqual(repo.calls, ["createCommit", "setBranchRef", "markPullRequestReadyForReview"]);

  repo.state.failBodyUpdates = false;
  repo.draftByHand();
  repo.advanceMain({ "README.md": "and again\n" });
  repo.calls.length = 0;
  const handDrafted = await repo.converge(EDITED);
  assert.equal(handDrafted.pullRequest.draft, true);
  assert.deepEqual(repo.calls, ["createCommit", "setBranchRef"]);
  assert.equal(repo.state.draft, true);
});

test("a draft the sweep placed while its description update failed is lifted once the unreviewed commit is dropped", async () => {
  const repo = gitRepo();
  await repo.converge();
  const clash = repo.push("alice", "Edit the readme", { "README.md": "mine\n" });

  // The converting tick: the description update fails.
  repo.state.failBodyUpdates = true;
  repo.calls.length = 0;
  const held = await repo.converge();
  assert.equal(held.pullRequest.draft, true);
  assert.deepEqual(held.unreviewedCommits, [clash]);
  assert.match(held.bodyUpdateError, /description update refused/);
  assert.deepEqual(repo.calls, ["convertPullRequestToDraft"]);
  assert.doesNotMatch(repo.state.body, /bypass list/);

  repo.advanceMain({ "README.md": "hello again\n" });
  repo.calls.length = 0;
  const released = await repo.converge(EDITED);
  assert.deepEqual(released.droppedCommits, [clash]);
  assert.equal(released.pullRequest.draft, false);
  assert.deepEqual(repo.calls, ["createCommit", "setBranchRef", "markPullRequestReadyForReview"]);
  assert.equal(repo.state.draft, false);
});

test("findDraftPlacer names the actor of a PR's latest conversion to draft, else its author, in REST form", async () => {
  const cases = [
    {
      node: {
        author: { __typename: "User", login: "alice" },
        timelineItems: { nodes: [{ actor: { __typename: "Bot", login: APP_SLUG } }] },
      },
      placer: CONVERGER_LOGIN,
    },
    {
      node: {
        author: { __typename: "Bot", login: APP_SLUG },
        timelineItems: { nodes: [{ actor: { __typename: "User", login: "maintainer" } }] },
      },
      placer: "maintainer",
    },
    {
      node: { author: { __typename: "Bot", login: APP_SLUG }, timelineItems: { nodes: [] } },
      placer: CONVERGER_LOGIN,
    },
    {
      node: { author: null, timelineItems: { nodes: [] } },
      placer: undefined,
    },
  ];
  for (const { node, placer } of cases) {
    const fetch = fakeFetch([{ match: "/graphql", method: "POST", body: { data: { node } } }]);
    const client = new ContentsClient({ token: "t", fetch });
    assert.equal(await client.findDraftPlacer(OWNER, REPO, 7, "PR_7"), placer);
    assert.deepEqual(fetch.calls[0].body.variables, { id: "PR_7" });
    assert.match(fetch.calls[0].body.query, /CONVERT_TO_DRAFT_EVENT/);
  }

  const failing = fakeFetch([
    { match: "/graphql", method: "POST", body: { errors: [{ message: "Not permitted" }] } },
  ]);
  await assert.rejects(
    () =>
      new ContentsClient({ token: "t", fetch: failing }).findDraftPlacer(OWNER, REPO, 7, "PR_7"),
    /Failed to read who drafted TheVoskamps\/example#7: Not permitted/,
  );
});
