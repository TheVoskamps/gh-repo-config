import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CodeScanningClient,
  CODE_SECURITY_ENABLE_RETRY_DELAYS_MS,
  convergeDefaultSetup,
} from "../dist/index.js";

const SHIPPED_WORKFLOW = "jobs:\n  codeql-required:\n    name: codeql-required\n";

// A CodeScanningClient wired to an injected fetch, recording calls. The
// repo's default branch is `branch`, and `workflow` is the codeql.yml on
// it, absent (a 404) when null; `contents`, when given, is the response
// to that file's read instead. `routes` answers every other request.
function client(routes, { workflow = SHIPPED_WORKFLOW, branch = "main", contents } = {}) {
  const calls = [];
  const doFetch = async (url, init = {}) => {
    const method = init.method ?? "GET";
    calls.push({ url, method });
    const route =
      defaultBranchRoute(url, method, { workflow, branch, contents }) ?? routes(url, method);
    if (!route) throw new Error(`unexpected fetch: ${method} ${url}`);
    return route;
  };
  return {
    calls,
    client: new CodeScanningClient({ token: "t", apiBase: "https://api", fetch: doFetch }),
  };
}

function defaultBranchRoute(url, method, { workflow, branch, contents }) {
  if (method !== "GET") return undefined;
  if (url === "https://api/repos/O/r") return resp(200, { default_branch: branch });
  if (url === `https://api/repos/O/r/contents/.github/workflows/codeql.yml?ref=${branch}`) {
    if (contents !== undefined) return contents;
    if (workflow === null) return resp(404, {}, false);
    return resp(200, {
      type: "file",
      encoding: "base64",
      content: Buffer.from(workflow).toString("base64"),
    });
  }
}

function resp(status, body = {}, ok = status >= 200 && status < 300) {
  return { ok, status, statusText: String(status), json: async () => body };
}

// No analyses on the default branch: the deletion finds nothing.
function noAnalyses(url, method) {
  if (url.includes("/code-scanning/analyses?") && method === "GET") return resp(200, []);
}

test("default-setup: configured -> PATCHed to not-configured (changed)", async () => {
  const { client: c, calls } = client((url, method) => {
    if (url.includes("/default-setup") && method === "GET")
      return resp(200, { state: "configured", languages: ["actions", "python"] });
    if (url.includes("/default-setup") && method === "PATCH") return resp(200, {});
    return noAnalyses(url, method);
  });
  const result = await convergeDefaultSetup(c, "O", "r", false);
  assert.equal(result.outcome, "changed");
  assert.match(result.reason, /was configured/);
  assert.match(result.reason, /python/);
  assert.deepEqual(result.staleConfigurationsDeleted, []);
  // Read-then-write: exactly one default-setup GET then one PATCH.
  assert.equal(
    calls.filter((x) => x.url.includes("/default-setup") && x.method === "GET").length,
    1,
  );
  assert.equal(calls.filter((x) => x.method === "PATCH").length, 1);
});

test("default-setup: already not-configured -> no write (already-converged)", async () => {
  const { client: c, calls } = client((url, method) => {
    if (url.includes("/default-setup") && method === "GET")
      return resp(200, { state: "not-configured", languages: [] });
    if (method === "PATCH") throw new Error("must not write when already converged");
    return noAnalyses(url, method);
  });
  const result = await convergeDefaultSetup(c, "O", "r", false);
  assert.equal(result.outcome, "already-converged");
  assert.equal(calls.filter((x) => x.method === "PATCH").length, 0);
});

test("default-setup: dryRun computes the diff without writing", async () => {
  const { client: c, calls } = client((url, method) => {
    if (url.includes("/default-setup") && method === "GET")
      return resp(200, { state: "configured", languages: [] });
    if (method === "PATCH") throw new Error("dryRun must not write");
    return noAnalyses(url, method);
  });
  const result = await convergeDefaultSetup(c, "O", "r", true);
  assert.equal(result.outcome, "changed");
  assert.equal(calls.filter((x) => x.method === "PATCH").length, 0);
});

test("default-setup: a 404 read (feature unavailable) is report-and-skip, not a failure", async () => {
  const { client: c } = client((url, method) => {
    if (url.includes("/default-setup") && method === "GET") return resp(404, {}, false);
  });
  const result = await convergeDefaultSetup(c, "O", "r", false);
  assert.equal(result.outcome, "skipped");
  assert.match(result.reason, /unavailable/);
});

test("default-setup: a 403 read (no plan) is report-and-skip, not a failure", async () => {
  const { client: c } = client((url, method) => {
    if (url.includes("/default-setup") && method === "GET") return resp(403, {}, false);
  });
  const result = await convergeDefaultSetup(c, "O", "r", false);
  assert.equal(result.outcome, "skipped");
});

test("default-setup: a 403 read with Code Security set to enable is a failed outcome naming the cause", async () => {
  const { client: c, calls } = client((url, method) => {
    if (url.includes("/default-setup") && method === "GET") return resp(403, {}, false);
  });
  const sleeps = [];
  const result = await convergeDefaultSetup(c, "O", "r", false, true, {
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  assert.equal(result.outcome, "failed");
  assert.equal(result.reason, "code scanning unavailable (403) with Code Security set to enable");
  assert.deepEqual(result.staleConfigurationsDeleted, []);
  // Code Security was on before this pass, so the 403 is not re-read.
  assert.deepEqual(sleeps, []);
  assert.equal(
    calls.filter((x) => x.url.includes("/default-setup") && x.method === "GET").length,
    1,
  );
});

// A default-setup read that answers 403 for its first `lag` calls, then
// `configured`; with `lag` past the retries it never stops answering 403.
function laggingClient(lag) {
  let reads = 0;
  return client((url, method) => {
    if (url.includes("/default-setup") && method === "GET") {
      reads++;
      return reads <= lag
        ? resp(403, {}, false)
        : resp(200, { state: "configured", languages: [] });
    }
    if (url.includes("/default-setup") && method === "PATCH") return resp(200, {});
    return noAnalyses(url, method);
  });
}

function defaultSetupReads(calls) {
  return calls.filter((x) => x.url.includes("/default-setup") && x.method === "GET").length;
}

test("default-setup: a 403 read just after this pass enabled Code Security is re-read until it succeeds", async () => {
  const { client: c, calls } = laggingClient(2);
  const sleeps = [];
  const result = await convergeDefaultSetup(c, "O", "r", false, true, {
    codeSecurityEnabledThisPass: true,
    retryDelaysMs: [10, 20, 30],
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  assert.equal(result.outcome, "changed");
  assert.deepEqual(sleeps, [10, 20]);
  assert.equal(defaultSetupReads(calls), 3);
});

test("default-setup: a 403 read that persists through every re-read after the enable fails the repo", async () => {
  const { client: c, calls } = laggingClient(Infinity);
  const sleeps = [];
  const result = await convergeDefaultSetup(c, "O", "r", false, true, {
    codeSecurityEnabledThisPass: true,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  assert.equal(result.outcome, "failed");
  assert.equal(result.reason, "code scanning unavailable (403) with Code Security set to enable");
  assert.deepEqual(sleeps, [...CODE_SECURITY_ENABLE_RETRY_DELAYS_MS]);
  assert.equal(defaultSetupReads(calls), CODE_SECURITY_ENABLE_RETRY_DELAYS_MS.length + 1);
});

test("default-setup: a dry run never re-reads a 403, whatever the caller reports", async () => {
  const { client: c, calls } = laggingClient(Infinity);
  const sleeps = [];
  const result = await convergeDefaultSetup(c, "O", "r", true, true, {
    codeSecurityEnabledThisPass: true,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  assert.equal(result.outcome, "failed");
  assert.deepEqual(sleeps, []);
  assert.equal(defaultSetupReads(calls), 1);
});

test("default-setup: a 404 read with Code Security set to enable is still report-and-skip", async () => {
  const { client: c } = client((url, method) => {
    if (url.includes("/default-setup") && method === "GET") return resp(404, {}, false);
  });
  const result = await convergeDefaultSetup(c, "O", "r", false, true);
  assert.equal(result.outcome, "skipped");
});

test("default-setup: a 401 read (auth/scope) is a real failure and throws", async () => {
  const { client: c } = client((url, method) => {
    if (url.includes("/default-setup") && method === "GET") return resp(401, {}, false);
  });
  await assert.rejects(() => convergeDefaultSetup(c, "O", "r", false), /401/);
});

test("default-setup: a 404 on the PATCH itself is report-and-skip, not a failure", async () => {
  const { client: c } = client((url, method) => {
    if (url.includes("/default-setup") && method === "GET")
      return resp(200, { state: "configured", languages: [] });
    if (url.includes("/default-setup") && method === "PATCH") return resp(404, {}, false);
  });
  const result = await convergeDefaultSetup(c, "O", "r", false);
  assert.equal(result.outcome, "skipped");
});

test("default-setup: a 500 on the PATCH is a real failure and throws", async () => {
  const { client: c } = client((url, method) => {
    if (url.includes("/default-setup") && method === "GET")
      return resp(200, { state: "configured", languages: [] });
    if (url.includes("/default-setup") && method === "PATCH") return resp(500, {}, false);
  });
  await assert.rejects(() => convergeDefaultSetup(c, "O", "r", false), /500/);
});

// ---------------------------------------------------------------------
// Stale `/language:*` configuration deletion
// ---------------------------------------------------------------------

// The default branch carries, newest first: two `/language:python`
// analyses, one `/language:actions` analysis, and a third-party tool's.
const ANALYSES = [
  { id: 31, category: "/language:python" },
  { id: 30, category: "other-tool/scan" },
  { id: 21, category: "/language:actions" },
  { id: 20, category: "/language:python" },
];

// Default setup in `state`, the analyses above, and a deletion endpoint
// that walks each configuration down to nothing: python 31 -> confirm 20,
// actions 21 (its last, so confirmed up front).
function staleRepo(state) {
  return (url, method) => {
    if (url.includes("/default-setup") && method === "GET") return resp(200, { state });
    if (url.includes("/default-setup") && method === "PATCH") return resp(200, {});
    if (url.includes("/code-scanning/analyses?") && method === "GET") return resp(200, ANALYSES);
    if (method !== "DELETE") return undefined;
    if (url === "https://api/repos/O/r/code-scanning/analyses/31")
      return resp(200, {
        next_analysis_url: null,
        confirm_delete_url: "https://api/repos/O/r/code-scanning/analyses/20?confirm_delete",
      });
    if (
      url === "https://api/repos/O/r/code-scanning/analyses/20?confirm_delete" ||
      url === "https://api/repos/O/r/code-scanning/analyses/21?confirm_delete"
    )
      return resp(200, { next_analysis_url: null, confirm_delete_url: null });
  };
}

const deletes = (calls) => calls.filter((x) => x.method === "DELETE").map((x) => x.url);

test("stale configurations: already not-configured deletes every /language:* configuration", async () => {
  const { client: c, calls } = client(staleRepo("not-configured"));
  const result = await convergeDefaultSetup(c, "O", "r", false);
  assert.equal(result.outcome, "already-converged");
  assert.deepEqual(result.staleConfigurationsDeleted, ["/language:python", "/language:actions"]);
  assert.equal(result.staleConfigurationsSkipped, undefined);
  assert.deepEqual(deletes(calls), [
    "https://api/repos/O/r/code-scanning/analyses/31",
    "https://api/repos/O/r/code-scanning/analyses/20?confirm_delete",
    "https://api/repos/O/r/code-scanning/analyses/21?confirm_delete",
  ]);
  const list = calls.find((x) => x.url.includes("/code-scanning/analyses?"));
  assert.match(list.url, /tool_name=CodeQL/);
  assert.match(list.url, /ref=refs%2Fheads%2Fmain/);
});

test("stale configurations: a PATCH to not-configured deletes them in the same sweep", async () => {
  const { client: c, calls } = client(staleRepo("configured"));
  const result = await convergeDefaultSetup(c, "O", "r", false);
  assert.equal(result.outcome, "changed");
  assert.deepEqual(result.staleConfigurationsDeleted, ["/language:python", "/language:actions"]);
  const patchAt = calls.findIndex((x) => x.method === "PATCH");
  const firstDelete = calls.findIndex((x) => x.method === "DELETE");
  assert.ok(patchAt >= 0 && patchAt < firstDelete);
});

test("stale configurations: a category outside /language: survives", async () => {
  const { client: c, calls } = client(staleRepo("not-configured"));
  const result = await convergeDefaultSetup(c, "O", "r", false);
  assert.ok(!result.staleConfigurationsDeleted.includes("other-tool/scan"));
  assert.ok(!deletes(calls).some((url) => /\/analyses\/30\b/.test(url)));
});

test("stale configurations: the loop follows next_analysis_url, then confirm_delete_url, and stops on neither", async () => {
  const { client: c, calls } = client((url, method) => {
    if (url.includes("/default-setup") && method === "GET")
      return resp(200, { state: "not-configured" });
    if (url.includes("/code-scanning/analyses?") && method === "GET")
      return resp(200, [
        { id: 3, category: "/language:go" },
        { id: 2, category: "/language:go" },
        { id: 1, category: "/language:go" },
      ]);
    if (method !== "DELETE") return undefined;
    if (url === "https://api/repos/O/r/code-scanning/analyses/3")
      return resp(200, {
        next_analysis_url: "https://api/next/2",
        confirm_delete_url: "https://api/next/2?confirm_delete",
      });
    if (url === "https://api/next/2")
      return resp(200, {
        next_analysis_url: null,
        confirm_delete_url: "https://api/next/1?confirm_delete",
      });
    if (url === "https://api/next/1?confirm_delete")
      return resp(200, { next_analysis_url: null, confirm_delete_url: null });
  });
  const result = await convergeDefaultSetup(c, "O", "r", false);
  assert.deepEqual(result.staleConfigurationsDeleted, ["/language:go"]);
  assert.deepEqual(deletes(calls), [
    "https://api/repos/O/r/code-scanning/analyses/3",
    "https://api/next/2",
    "https://api/next/1?confirm_delete",
  ]);
});

test("stale configurations: the analyses list is read page by page until a short page", async () => {
  const fullPage = Array.from({ length: 100 }, (_, i) => ({ id: 1000 - i, category: "other" }));
  const { client: c, calls } = client((url, method) => {
    if (url.includes("/default-setup") && method === "GET")
      return resp(200, { state: "not-configured" });
    if (url.includes("/code-scanning/analyses?") && url.endsWith("&page=1"))
      return resp(200, fullPage);
    if (url.includes("/code-scanning/analyses?") && url.endsWith("&page=2"))
      return resp(200, [{ id: 5, category: "/language:ruby" }]);
    if (url === "https://api/repos/O/r/code-scanning/analyses/5?confirm_delete")
      return resp(200, { next_analysis_url: null, confirm_delete_url: null });
  });
  const result = await convergeDefaultSetup(c, "O", "r", false);
  assert.deepEqual(result.staleConfigurationsDeleted, ["/language:ruby"]);
  assert.equal(calls.filter((x) => x.url.includes("/code-scanning/analyses?")).length, 2);
});

test("stale configurations: a skipped default-setup read keeps them", async () => {
  const { client: c, calls } = client((url, method) => {
    if (url.includes("/default-setup") && method === "GET") return resp(404, {}, false);
  });
  const result = await convergeDefaultSetup(c, "O", "r", false);
  assert.equal(result.outcome, "skipped");
  assert.deepEqual(result.staleConfigurationsDeleted, []);
  assert.ok(!calls.some((x) => x.url.includes("/code-scanning/analyses")));
});

test("stale configurations: a skipped default-setup write keeps them", async () => {
  const { client: c, calls } = client((url, method) => {
    if (url.includes("/default-setup") && method === "GET")
      return resp(200, { state: "configured" });
    if (url.includes("/default-setup") && method === "PATCH") return resp(403, {}, false);
  });
  const result = await convergeDefaultSetup(c, "O", "r", false);
  assert.equal(result.outcome, "skipped");
  assert.deepEqual(result.staleConfigurationsDeleted, []);
  assert.ok(!calls.some((x) => x.url.includes("/code-scanning/analyses")));
});

test("stale configurations: a default branch without codeql.yml keeps them", async () => {
  const { client: c, calls } = client(staleRepo("not-configured"), { workflow: null });
  const result = await convergeDefaultSetup(c, "O", "r", false);
  assert.deepEqual(result.staleConfigurationsDeleted, []);
  assert.match(result.staleConfigurationsSkipped, /codeql-required/);
  assert.ok(!calls.some((x) => x.url.includes("/code-scanning/analyses")));
});

test("stale configurations: a codeql.yml path holding a directory keeps them", async () => {
  const { client: c, calls } = client(staleRepo("not-configured"), { contents: resp(200, []) });
  const result = await convergeDefaultSetup(c, "O", "r", false);
  assert.deepEqual(result.staleConfigurationsDeleted, []);
  assert.match(result.staleConfigurationsSkipped, /codeql-required/);
  assert.ok(!calls.some((x) => x.url.includes("/code-scanning/analyses")));
});

test("stale configurations: the workflow and the analyses are read on the default branch", async () => {
  const { client: c, calls } = client(staleRepo("not-configured"), { branch: "trunk" });
  const result = await convergeDefaultSetup(c, "O", "r", false);
  assert.deepEqual(result.staleConfigurationsDeleted, ["/language:python", "/language:actions"]);
  assert.ok(calls.some((x) => x.url.endsWith("/contents/.github/workflows/codeql.yml?ref=trunk")));
  const list = calls.find((x) => x.url.includes("/code-scanning/analyses?"));
  assert.match(list.url, /ref=refs%2Fheads%2Ftrunk/);
});

test("stale configurations: a 500 on the workflow read is a real failure and throws", async () => {
  const { client: c } = client(staleRepo("not-configured"), { contents: resp(500, {}, false) });
  await assert.rejects(() => convergeDefaultSetup(c, "O", "r", false), /500/);
});

test("stale configurations: a codeql.yml without the codeql-required job keeps them", async () => {
  const matrixShape = "jobs:\n  analyze:\n    needs: codeql-required\n    name: codeql-required\n";
  const { client: c, calls } = client(staleRepo("not-configured"), { workflow: matrixShape });
  const result = await convergeDefaultSetup(c, "O", "r", false);
  assert.deepEqual(result.staleConfigurationsDeleted, []);
  assert.match(result.staleConfigurationsSkipped, /codeql-required/);
  assert.ok(!calls.some((x) => x.url.includes("/code-scanning/analyses")));
});

test("stale configurations: a dry run deletes nothing and names each configuration it would delete", async () => {
  for (const state of ["configured", "not-configured"]) {
    const { client: c, calls } = client(staleRepo(state));
    const result = await convergeDefaultSetup(c, "O", "r", true);
    assert.deepEqual(result.staleConfigurationsDeleted, ["/language:python", "/language:actions"]);
    assert.deepEqual(deletes(calls), []);
    assert.equal(calls.filter((x) => x.method === "PATCH").length, 0);
  }
});

test("stale configurations: a dry run applies the codeql.yml guard", async () => {
  const { client: c } = client(staleRepo("not-configured"), { workflow: null });
  const result = await convergeDefaultSetup(c, "O", "r", true);
  assert.deepEqual(result.staleConfigurationsDeleted, []);
  assert.match(result.staleConfigurationsSkipped, /codeql-required/);
});

for (const status of [403, 404]) {
  test(`stale configurations: a ${status} on the analyses list skips the step with a reason`, async () => {
    const { client: c, calls } = client((url, method) => {
      if (url.includes("/default-setup") && method === "GET")
        return resp(200, { state: "not-configured" });
      if (url.includes("/code-scanning/analyses?")) return resp(status, {}, false);
    });
    const result = await convergeDefaultSetup(c, "O", "r", false);
    assert.equal(result.outcome, "already-converged");
    assert.deepEqual(result.staleConfigurationsDeleted, []);
    assert.match(result.staleConfigurationsSkipped, new RegExp(`unavailable \\(${status}\\)`));
    assert.deepEqual(deletes(calls), []);
  });

  test(`stale configurations: a ${status} on a deletion skips the rest with a reason`, async () => {
    const { client: c } = client((url, method) => {
      const route = staleRepo("not-configured")(url, method);
      if (url.endsWith("/analyses/21?confirm_delete")) return resp(status, {}, false);
      return route;
    });
    const result = await convergeDefaultSetup(c, "O", "r", false);
    assert.equal(result.outcome, "already-converged");
    assert.deepEqual(result.staleConfigurationsDeleted, ["/language:python"]);
    assert.match(result.staleConfigurationsSkipped, new RegExp(`unavailable \\(${status}\\)`));
  });
}

test("stale configurations: a 500 on the analyses list is a real failure and throws", async () => {
  const { client: c } = client((url, method) => {
    if (url.includes("/default-setup") && method === "GET")
      return resp(200, { state: "not-configured" });
    if (url.includes("/code-scanning/analyses?")) return resp(500, {}, false);
  });
  await assert.rejects(() => convergeDefaultSetup(c, "O", "r", false), /500/);
});

test("stale configurations: a 400 on a deletion is a real failure and throws", async () => {
  const { client: c } = client((url, method) => {
    const route = staleRepo("not-configured")(url, method);
    if (url.endsWith("/analyses/31")) return resp(400, {}, false);
    return route;
  });
  await assert.rejects(() => convergeDefaultSetup(c, "O", "r", false), /400/);
});
