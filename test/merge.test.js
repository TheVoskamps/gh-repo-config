import { test } from "node:test";
import assert from "node:assert/strict";
import { MERGEABILITY_RETRY_DELAYS_MS, MergeClient, SWEEPER_WORKFLOW_PATH } from "../dist/index.js";

// Build a fake fetch that records calls and returns canned responses
// keyed by URL substring + method, mirroring test/properties.test.js.
function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const method = init.method ?? "GET";
    calls.push({ url, method, body: init.body });
    for (const route of routes) {
      if (url.includes(route.match) && (route.method ?? "GET") === method) {
        return {
          ok: route.status ? route.status < 400 : true,
          status: route.status ?? 200,
          statusText: route.statusText ?? "OK",
          json: async () => route.body,
        };
      }
    }
    throw new Error(`unexpected fetch: ${method} ${url}`);
  };
  fn.calls = calls;
  return fn;
}

function pr(overrides = {}) {
  return {
    number: 1,
    user: { login: "my-converger[bot]", type: "Bot" },
    head: { sha: "sha1", ref: "converger/work" },
    base: { ref: "main" },
    draft: false,
    ...overrides,
  };
}

test("listOwnOpenPullRequests matches login AND type, filtering out other authors", async () => {
  const fetch = fakeFetch([
    {
      match: "/pulls?state=open",
      body: [
        pr({ number: 1, user: { login: "my-converger[bot]", type: "Bot" } }),
        pr({ number: 2, user: { login: "dependabot[bot]", type: "Bot" } }),
        pr({ number: 3, user: { login: "a-human", type: "User" } }),
        // Same login text but not actually a Bot — must not match.
        pr({ number: 4, user: { login: "my-converger[bot]", type: "User" } }),
      ],
    },
  ]);
  const client = new MergeClient({ token: "t", fetch });
  const prs = await client.listOwnOpenPullRequests("Org", "repo", "my-converger");
  assert.deepEqual(
    prs.map((p) => p.number),
    [1],
  );
});

test("listOwnOpenPullRequests carries each PR's draft flag (issue #92)", async () => {
  const fetch = fakeFetch([
    {
      match: "/pulls?state=open",
      body: [pr({ number: 1, draft: true }), pr({ number: 2, draft: false })],
    },
  ]);
  const client = new MergeClient({ token: "t", fetch });
  const prs = await client.listOwnOpenPullRequests("Org", "repo", "my-converger");
  assert.deepEqual(
    prs.map((p) => [p.number, p.draft]),
    [
      [1, true],
      [2, false],
    ],
  );
});

test("getRequiredCheckContexts extracts required_status_checks contexts, ignoring other rule types", async () => {
  const fetch = fakeFetch([
    {
      match: "/rules/branches/main",
      body: [
        { type: "pull_request" },
        {
          type: "required_status_checks",
          parameters: {
            required_status_checks: [{ context: "build" }, { context: "test" }],
          },
        },
      ],
    },
  ]);
  const client = new MergeClient({ token: "t", fetch });
  const contexts = await client.getRequiredCheckContexts("Org", "repo", "main");
  assert.deepEqual(contexts, ["build", "test"]);
});

test("getRequiredCheckContexts returns empty for an unprotected branch", async () => {
  const fetch = fakeFetch([{ match: "/rules/branches/main", body: [] }]);
  const client = new MergeClient({ token: "t", fetch });
  const contexts = await client.getRequiredCheckContexts("Org", "repo", "main");
  assert.deepEqual(contexts, []);
});

test("evaluateRequiredChecks conclusion-mapping table", async () => {
  const fetch = fakeFetch([
    {
      match: "/commits/sha1/check-runs",
      body: {
        check_runs: [
          { name: "success-check", status: "completed", conclusion: "success" },
          { name: "skipped-check", status: "completed", conclusion: "skipped" },
          { name: "neutral-check", status: "completed", conclusion: "neutral" },
          { name: "failure-check", status: "completed", conclusion: "failure" },
          { name: "cancelled-check", status: "completed", conclusion: "cancelled" },
          { name: "timed-out-check", status: "completed", conclusion: "timed_out" },
          {
            name: "action-required-check",
            status: "completed",
            conclusion: "action_required",
          },
          { name: "queued-check", status: "queued", conclusion: null },
          { name: "in-progress-check", status: "in_progress", conclusion: null },
        ],
      },
    },
    { match: "/commits/sha1/status", body: { statuses: [] } },
  ]);
  const client = new MergeClient({ token: "t", fetch });
  const results = await client.evaluateRequiredChecks("Org", "repo", "sha1", [
    "success-check",
    "skipped-check",
    "neutral-check",
    "failure-check",
    "cancelled-check",
    "timed-out-check",
    "action-required-check",
    "queued-check",
    "in-progress-check",
    "missing-check", // not reported at all yet
  ]);
  const byContext = Object.fromEntries(results.map((r) => [r.context, r.state]));
  assert.equal(byContext["success-check"], "green");
  assert.equal(byContext["skipped-check"], "green");
  assert.equal(byContext["neutral-check"], "green");
  assert.equal(byContext["failure-check"], "red");
  assert.equal(byContext["cancelled-check"], "red");
  assert.equal(byContext["timed-out-check"], "red");
  assert.equal(byContext["action-required-check"], "red");
  assert.equal(byContext["queued-check"], "pending");
  assert.equal(byContext["in-progress-check"], "pending");
  assert.equal(byContext["missing-check"], "pending");
});

test("evaluateRequiredChecks requests check-runs with an explicit filter=latest", async () => {
  const fetch = fakeFetch([
    {
      match: "/commits/sha1/check-runs",
      body: {
        check_runs: [{ name: "ci", status: "completed", conclusion: "success" }],
      },
    },
    { match: "/commits/sha1/status", body: { statuses: [] } },
  ]);
  const client = new MergeClient({ token: "t", fetch });
  await client.evaluateRequiredChecks("Org", "repo", "sha1", ["ci"]);
  const call = fetch.calls.find((c) => c.url.includes("/check-runs"));
  assert.ok(call.url.includes("filter=latest"), `expected filter=latest in ${call.url}`);
});

test("evaluateRequiredChecks falls back to the legacy combined status when a context has no check-run", async () => {
  const fetch = fakeFetch([
    { match: "/commits/sha1/check-runs", body: { check_runs: [] } },
    {
      match: "/commits/sha1/status",
      body: {
        statuses: [
          { context: "legacy-success", state: "success" },
          { context: "legacy-failure", state: "failure" },
          { context: "legacy-error", state: "error" },
          { context: "legacy-pending", state: "pending" },
        ],
      },
    },
  ]);
  const client = new MergeClient({ token: "t", fetch });
  const results = await client.evaluateRequiredChecks("Org", "repo", "sha1", [
    "legacy-success",
    "legacy-failure",
    "legacy-error",
    "legacy-pending",
  ]);
  const byContext = Object.fromEntries(results.map((r) => [r.context, r.state]));
  assert.equal(byContext["legacy-success"], "green");
  assert.equal(byContext["legacy-failure"], "red");
  assert.equal(byContext["legacy-error"], "red");
  assert.equal(byContext["legacy-pending"], "pending");
});

test("evaluateRequiredChecks with an empty required-context list makes no network calls and returns empty", async () => {
  const fetch = async () => {
    throw new Error("should not be called");
  };
  const client = new MergeClient({ token: "t", fetch });
  const results = await client.evaluateRequiredChecks("Org", "repo", "sha1", []);
  assert.deepEqual(results, []);
});

test("mergePullRequest issues a merge-commit-only PUT pinned to the given head and returns true on success", async () => {
  const fetch = fakeFetch([
    { match: "/pulls/5/merge", method: "PUT", status: 200, body: { merged: true } },
  ]);
  const client = new MergeClient({ token: "t", fetch });
  const merged = await client.mergePullRequest("Org", "repo", 5, "sha5");
  assert.equal(merged, true);
  const call = fetch.calls.find((c) => c.method === "PUT");
  assert.deepEqual(JSON.parse(call.body), { merge_method: "merge", sha: "sha5" });
});

test("mergePullRequest returns false (not throw) on 405/409", async () => {
  for (const status of [405, 409]) {
    const fetch = fakeFetch([{ match: "/pulls/5/merge", method: "PUT", status, body: {} }]);
    const client = new MergeClient({ token: "t", fetch });
    const merged = await client.mergePullRequest("Org", "repo", 5, "sha5");
    assert.equal(merged, false, `status ${status} should return false, not throw`);
  }
});

test("mergePullRequest throws on other non-ok statuses", async () => {
  const fetch = fakeFetch([{ match: "/pulls/5/merge", method: "PUT", status: 500, body: {} }]);
  const client = new MergeClient({ token: "t", fetch });
  await assert.rejects(() => client.mergePullRequest("Org", "repo", 5, "sha5"), /500/);
});

test("evaluateAndMerge: all green -> merges and reports merged", async () => {
  const fetch = fakeFetch([
    {
      match: "/rules/branches/main",
      body: [
        {
          type: "required_status_checks",
          parameters: { required_status_checks: [{ context: "ci" }] },
        },
      ],
    },
    {
      match: "/commits/sha1/check-runs",
      body: { check_runs: [{ name: "ci", status: "completed", conclusion: "success" }] },
    },
    { match: "/commits/sha1/status", body: { statuses: [] } },
    { match: "/pulls/1/merge", method: "PUT", body: { merged: true } },
  ]);
  const client = new MergeClient({ token: "t", fetch });
  const result = await client.evaluateAndMerge(
    "Org",
    "repo",
    { number: 1, headSha: "sha1", headRef: "work", baseRef: "main" },
    false,
  );
  assert.equal(result.outcome, "merged");
  // The merge is pinned to the head whose checks were rolled up, so a
  // head that moved after the read is never merged on that verdict.
  const put = fetch.calls.find((c) => c.method === "PUT");
  assert.deepEqual(JSON.parse(put.body), { merge_method: "merge", sha: "sha1" });
});

test("evaluateAndMerge: empty required-check set on an unprotected branch merges too", async () => {
  const fetch = fakeFetch([
    { match: "/rules/branches/main", body: [] },
    { match: "/pulls/1/merge", method: "PUT", body: { merged: true } },
  ]);
  const client = new MergeClient({ token: "t", fetch });
  const result = await client.evaluateAndMerge(
    "Org",
    "repo",
    { number: 1, headSha: "sha1", headRef: "work", baseRef: "main" },
    false,
  );
  assert.equal(result.outcome, "merged");
  assert.deepEqual(result.checks, []);
});

test("evaluateAndMerge: a red required check blocks and never calls merge", async () => {
  const fetch = fakeFetch([
    {
      match: "/rules/branches/main",
      body: [
        {
          type: "required_status_checks",
          parameters: { required_status_checks: [{ context: "ci" }] },
        },
      ],
    },
    {
      match: "/commits/sha1/check-runs",
      body: { check_runs: [{ name: "ci", status: "completed", conclusion: "failure" }] },
    },
    { match: "/commits/sha1/status", body: { statuses: [] } },
  ]);
  const client = new MergeClient({ token: "t", fetch });
  const result = await client.evaluateAndMerge(
    "Org",
    "repo",
    { number: 1, headSha: "sha1", headRef: "work", baseRef: "main" },
    false,
  );
  assert.equal(result.outcome, "blocked");
  assert.ok(!fetch.calls.some((c) => c.method === "PUT"));
});

test("evaluateAndMerge: a pending required check waits and never calls merge", async () => {
  const fetch = fakeFetch([
    {
      match: "/rules/branches/main",
      body: [
        {
          type: "required_status_checks",
          parameters: { required_status_checks: [{ context: "ci" }] },
        },
      ],
    },
    {
      match: "/commits/sha1/check-runs",
      body: { check_runs: [{ name: "ci", status: "in_progress", conclusion: null }] },
    },
    { match: "/commits/sha1/status", body: { statuses: [] } },
  ]);
  const client = new MergeClient({ token: "t", fetch });
  const result = await client.evaluateAndMerge(
    "Org",
    "repo",
    { number: 1, headSha: "sha1", headRef: "work", baseRef: "main" },
    false,
  );
  assert.equal(result.outcome, "pending");
  assert.ok(!fetch.calls.some((c) => c.method === "PUT"));
});

test("evaluateAndMerge: a 405/409 from the merge call itself is reported as awaiting-retry, not a failure", async () => {
  const fetch = fakeFetch([
    {
      match: "/rules/branches/main",
      body: [
        {
          type: "required_status_checks",
          parameters: { required_status_checks: [{ context: "ci" }] },
        },
      ],
    },
    {
      match: "/commits/sha1/check-runs",
      body: { check_runs: [{ name: "ci", status: "completed", conclusion: "success" }] },
    },
    { match: "/commits/sha1/status", body: { statuses: [] } },
    { match: "/pulls/1/merge", method: "PUT", status: 409, body: {} },
  ]);
  const client = new MergeClient({ token: "t", fetch });
  const result = await client.evaluateAndMerge(
    "Org",
    "repo",
    { number: 1, headSha: "sha1", headRef: "work", baseRef: "main" },
    false,
  );
  assert.equal(result.outcome, "awaiting-retry");
});

// The green routes below are the same ones the "all green -> merges" case
// uses, so in each test built on them the ONLY thing separating its
// outcome from a merge is what that test varies: the merge call's own
// status, a reserved path, the draft flag, or more than one of them.
const GREEN_ROUTES = [
  {
    match: "/rules/branches/main",
    body: [
      {
        type: "required_status_checks",
        parameters: { required_status_checks: [{ context: "ci" }] },
      },
    ],
  },
  {
    match: "/commits/sha1/check-runs",
    body: { check_runs: [{ name: "ci", status: "completed", conclusion: "success" }] },
  },
  { match: "/commits/sha1/status", body: { statuses: [] } },
  { match: "/pulls/1/merge", method: "PUT", body: { merged: true } },
];

const OPEN_PR = { number: 1, headSha: "sha1", headRef: "work", baseRef: "main" };

// Settle the green `OPEN_PR` in a dry run whose reads of it answer with
// `reads` in turn, the last one repeating.
async function dryRunOver(reads) {
  const answers = [...reads];
  const green = fakeFetch(GREEN_ROUTES);
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, method: init?.method ?? "GET" });
    if (!url.endsWith("/pulls/1")) return green(url, init);
    const body = answers.length > 1 ? answers.shift() : answers[0];
    return { ok: true, status: 200, statusText: "OK", json: async () => body };
  };
  const waits = [];
  const sleep = async (ms) => {
    waits.push(ms);
  };
  const client = new MergeClient({ token: "t", fetch, sleep });
  const result = await client.evaluateAndMerge("Org", "repo", OPEN_PR, true);
  assert.ok(!calls.some((c) => c.method === "PUT"));
  return { result, waits };
}
const CLEAN = { mergeable: true, merge_commit_sha: "test-merge" };
const COMPUTING = { mergeable: null, merge_commit_sha: null };

test("evaluateAndMerge: dryRun decides but never issues the merge call", async () => {
  const { result, waits } = await dryRunOver([CLEAN]);
  assert.equal(result.outcome, "merged");
  assert.equal(result.testMergeSha, "test-merge");
  assert.ok(result.reason.includes("dry-run"));
  assert.deepEqual(waits, []);
});

test("evaluateAndMerge: dryRun settles a green PR that conflicts as the real run's refused merge", async () => {
  const { result } = await dryRunOver([{ mergeable: false, merge_commit_sha: "stale" }]);
  const refused = fakeFetch([
    ...GREEN_ROUTES.filter((r) => r.method !== "PUT"),
    { match: "/pulls/1/merge", method: "PUT", status: 405, body: {} },
  ]);
  const real = await new MergeClient({ token: "t", fetch: refused }).evaluateAndMerge(
    "Org",
    "repo",
    OPEN_PR,
    false,
  );
  assert.equal(result.outcome, "awaiting-retry");
  assert.equal(result.outcome, real.outcome);
  assert.deepEqual(result.checks, real.checks);
  assert.match(result.reason, /^\[dry-run\] .*conflicts with main/);
});

test("evaluateAndMerge: dryRun re-reads a PR until GitHub has computed whether it merges", async () => {
  const { result, waits } = await dryRunOver([COMPUTING, COMPUTING, CLEAN]);
  assert.equal(result.outcome, "merged");
  assert.deepEqual(waits, MERGEABILITY_RETRY_DELAYS_MS.slice(0, 2));
});

test("evaluateAndMerge: dryRun settles a PR GitHub never says merges as merge-unknown", async () => {
  const { result, waits } = await dryRunOver([COMPUTING]);
  assert.equal(result.outcome, "merge-unknown");
  assert.match(result.reason, /whether the PR merges is not known yet/);
  assert.equal(result.testMergeSha, undefined);
  assert.deepEqual(waits, MERGEABILITY_RETRY_DELAYS_MS);
});

test("evaluateAndMerge: dryRun throws where the read of whether the PR merges fails", async () => {
  const fetch = fakeFetch([
    ...GREEN_ROUTES,
    { match: "/pulls/1", status: 502, statusText: "Bad Gateway", body: {} },
  ]);
  const client = new MergeClient({ token: "t", fetch });
  await assert.rejects(client.evaluateAndMerge("Org", "repo", OPEN_PR, true), /repo#1: 502/);
});

test("evaluateAndMerge: a 409 for a head that moved past the evaluated SHA is awaiting-retry", async () => {
  // GitHub answers 409 when the merge's `sha` is no longer the PR head.
  const fetch = fakeFetch([
    ...GREEN_ROUTES.filter((r) => r.method !== "PUT"),
    {
      match: "/pulls/1/merge",
      method: "PUT",
      status: 409,
      statusText: "Conflict",
      body: { message: "Head branch was modified. Review and try the merge again." },
    },
  ]);
  const client = new MergeClient({ token: "t", fetch });
  const result = await client.evaluateAndMerge("Org", "repo", OPEN_PR, false);
  assert.equal(result.outcome, "awaiting-retry");
  const put = fetch.calls.find((c) => c.method === "PUT");
  assert.equal(JSON.parse(put.body).sha, OPEN_PR.headSha);
});

test("evaluateAndMerge: a green PR touching a reserved path is awaiting-human and is never merged (issue #92)", async () => {
  const fetch = fakeFetch([
    ...GREEN_ROUTES,
    {
      match: "/pulls/1/files",
      body: [{ filename: ".github/dependabot.yml" }, { filename: SWEEPER_WORKFLOW_PATH }],
    },
  ]);
  const client = new MergeClient({ token: "t", fetch });
  const result = await client.evaluateAndMerge("Org", "repo", OPEN_PR, false, {
    humanApprovalPaths: [SWEEPER_WORKFLOW_PATH],
  });

  assert.equal(result.outcome, "awaiting-human");
  assert.match(result.reason, new RegExp(SWEEPER_WORKFLOW_PATH.replace(/[.]/g, "\\.")));
  assert.equal(
    fetch.calls.some((c) => c.method === "PUT"),
    false,
    "no merge was issued",
  );
  // The exclusion short-circuits before the check rollup, so the
  // several check-state reads are never spent on a PR whose outcome is
  // already settled.
  assert.deepEqual(result.checks, []);
  assert.equal(
    fetch.calls.some((c) => c.url.includes("/check-runs")),
    false,
  );
});

test("evaluateAndMerge: a sweeper-repo PR that does not touch the reserved path merges normally (issue #92)", async () => {
  const fetch = fakeFetch([
    ...GREEN_ROUTES,
    { match: "/pulls/1/files", body: [{ filename: ".github/dependabot.yml" }] },
  ]);
  const client = new MergeClient({ token: "t", fetch });
  const result = await client.evaluateAndMerge("Org", "repo", OPEN_PR, false, {
    humanApprovalPaths: [SWEEPER_WORKFLOW_PATH],
  });

  assert.equal(result.outcome, "merged");
  assert.ok(fetch.calls.some((c) => c.method === "PUT"));
});

test("evaluateAndMerge: no reserved paths costs no file listing at all (issue #92)", async () => {
  // No `/pulls/1/files` route is registered, so fakeFetch throws if the
  // listing is attempted — which is the assertion.
  const fetch = fakeFetch(GREEN_ROUTES);
  const client = new MergeClient({ token: "t", fetch });
  for (const options of [undefined, {}, { humanApprovalPaths: [] }]) {
    const result = await client.evaluateAndMerge("Org", "repo", OPEN_PR, false, options);
    assert.equal(result.outcome, "merged");
  }
});

test("evaluateAndMerge: a green DRAFT PR is awaiting-human and costs no API call at all (issue #92)", async () => {
  // Same green routes as the "all green -> merges" case, and no reserved
  // paths, so the draft flag is the only thing separating this from a
  // merge. `fakeFetch` records every call, so an empty call list is the
  // assertion that no check-state read and no merge PUT was spent.
  const fetch = fakeFetch(GREEN_ROUTES);
  const client = new MergeClient({ token: "t", fetch });
  const result = await client.evaluateAndMerge("Org", "repo", { ...OPEN_PR, draft: true }, false);

  assert.equal(result.outcome, "awaiting-human");
  assert.match(result.reason, /draft/);
  assert.deepEqual(result.checks, []);
  assert.deepEqual(fetch.calls, []);
});

test("evaluateAndMerge: a PR that is BOTH drafted and reserved reports the reserved path (issue #92)", async () => {
  // The drafted anchor PR on the sweeper repo under `manual` is both, and
  // the reserved-path reason names what is held, so it must win.
  const fetch = fakeFetch([
    ...GREEN_ROUTES,
    { match: "/pulls/1/files", body: [{ filename: SWEEPER_WORKFLOW_PATH }] },
  ]);
  const client = new MergeClient({ token: "t", fetch });
  const result = await client.evaluateAndMerge("Org", "repo", { ...OPEN_PR, draft: true }, false, {
    humanApprovalPaths: [SWEEPER_WORKFLOW_PATH],
  });

  assert.equal(result.outcome, "awaiting-human");
  assert.match(result.reason, /reserved for human approval/);
});

test("evaluateAndMerge: a PR whose branch would move is settled on its next commit, and never merged", async () => {
  // The current head is green and no file listing is routed, so reading
  // either the head's checks or its files would change the outcome.
  const unprotected = [{ match: "/rules/branches/main", body: [] }, ...GREEN_ROUTES];
  for (const [routes, replacementPaths, outcome] of [
    [GREEN_ROUTES, [SWEEPER_WORKFLOW_PATH], "awaiting-human"],
    [GREEN_ROUTES, [".github/dependabot.yml"], "pending"],
    [unprotected, [".github/dependabot.yml"], "merged"],
  ]) {
    const fetch = fakeFetch(routes);
    const client = new MergeClient({ token: "t", fetch });
    const result = await client.evaluateAndMerge("Org", "repo", OPEN_PR, false, {
      humanApprovalPaths: [SWEEPER_WORKFLOW_PATH],
      replacementPaths,
    });
    assert.equal(result.outcome, outcome);
    assert.equal(
      fetch.calls.some((c) => c.method === "PUT" || c.url.includes("/check-runs")),
      false,
    );
  }
});

test("listChangedFiles pages until a short page (issue #92)", async () => {
  const page = (n) => Array.from({ length: n }, (_, i) => ({ filename: `f${i}.txt` }));
  let call = 0;
  const fetch = async (url) => {
    call++;
    assert.match(url, /\/pulls\/1\/files\?per_page=100&page=/);
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      json: async () => (call === 1 ? page(100) : page(3)),
    };
  };
  const client = new MergeClient({ token: "t", fetch });
  const files = await client.listChangedFiles("Org", "repo", 1);
  assert.equal(files.length, 103);
  assert.equal(call, 2);
});
