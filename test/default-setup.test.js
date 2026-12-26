import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  CodeScanningClient,
  CODE_SECURITY_ENABLE_RETRY_DELAYS_MS,
  convergeDefaultSetup,
  deleteStaleConfigurations,
} from "../dist/index.js";

const SHIPPED_WORKFLOW = readFileSync(new URL("../assets/codeql.yml", import.meta.url), "utf8");

// A complete matrix-shaped CodeQL workflow, which uploads under
// `/language:<lang>` and also has a `codeql-required` job.
const MATRIX_WORKFLOW = readFileSync(
  new URL("./fixtures/matrix-shaped-codeql.yml", import.meta.url),
  "utf8",
);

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
  return {
    ok,
    status,
    statusText: String(status),
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

test("default-setup: configured -> PATCHed to not-configured (changed)", async () => {
  const { client: c, calls } = client((url, method) => {
    if (url.includes("/default-setup") && method === "GET")
      return resp(200, { state: "configured", languages: ["actions", "python"] });
    if (url.includes("/default-setup") && method === "PATCH") return resp(200, {});
  });
  const result = await convergeDefaultSetup(c, "O", "r", false);
  assert.equal(result.outcome, "changed");
  assert.match(result.reason, /was configured/);
  assert.match(result.reason, /python/);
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

test("default-setup: a response with no state is not taken as not-configured", async () => {
  const { client: c } = client((url, method) => {
    if (url.includes("/default-setup") && method === "GET") return resp(200, {});
    if (url.includes("/default-setup") && method === "PATCH") return resp(200, {});
  });
  const converged = await convergeDefaultSetup(c, "O", "r", false);
  assert.equal(converged.outcome, "changed");
  const cleanup = await deleteStaleConfigurations(c, "O", "r", false, false);
  assert.match(cleanup.skipped, /default setup is unknown/);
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

const ANALYSIS_URL = "https://api/repos/O/r/code-scanning/analyses/";

const LAST_OF_TYPE = {
  message:
    "Analysis is last of its type and deletion may result in the loss of historical alert data. Please specify confirm_delete.",
  status: "400",
};

// A default branch's CodeQL analyses, newest first, kept as GitHub keeps
// them: each `{ id, category, environment }` is in the set its category
// and environment name, the list marks each set's newest analysis
// deletable, and a deletion without `confirm_delete` of a set's last
// analysis is refused as last of its type. A deletion answers with the
// set's next analysis: `confirm_delete_url` when that one is the set's
// last, else `next_analysis_url`. A `sticky` analysis answers its deletion
// but stays listed.
function analysesRoute(analyses, { sticky = [] } = {}) {
  const remaining = [...analyses];
  const setOf = (a) => `${a.category}|${a.environment ?? ""}`;
  return (url, method) => {
    if (url.includes("/code-scanning/analyses?") && method === "GET") {
      const seen = new Set();
      return resp(
        200,
        remaining.map((a) => {
          const deletable = !seen.has(setOf(a));
          seen.add(setOf(a));
          return { id: a.id, category: a.category, deletable };
        }),
      );
    }
    const m = /\/code-scanning\/analyses\/(\d+)(\?confirm_delete)?$/.exec(url);
    if (method !== "DELETE" || !m) return undefined;
    const target = remaining.find((a) => a.id === Number(m[1]));
    if (target === undefined) return resp(404, {}, false);
    const set = remaining.filter((a) => setOf(a) === setOf(target));
    if (set.length === 1 && m[2] === undefined) return resp(400, LAST_OF_TYPE, false);
    if (!sticky.includes(target.id)) remaining.splice(remaining.indexOf(target), 1);
    const next = set[set.indexOf(target) + 1];
    if (next === undefined) return resp(200, { next_analysis_url: null, confirm_delete_url: null });
    return set.indexOf(next) === set.length - 1
      ? resp(200, {
          next_analysis_url: null,
          confirm_delete_url: `${ANALYSIS_URL}${next.id}?confirm_delete`,
        })
      : resp(200, { next_analysis_url: `${ANALYSIS_URL}${next.id}`, confirm_delete_url: null });
  };
}

// The default branch carries, newest first: two `/language:python`
// analyses, one `/language:actions` analysis, and a third-party tool's.
const ANALYSES = [
  { id: 31, category: "/language:python" },
  { id: 30, category: "other-tool/scan" },
  { id: 21, category: "/language:actions" },
  { id: 20, category: "/language:python" },
];

// Default setup in `state`, and `analyses` behind the analyses endpoints.
function staleRepo(state, analyses = ANALYSES, options = {}) {
  const analysesAt = analysesRoute(analyses, options);
  return (url, method) => {
    if (url.includes("/default-setup") && method === "GET") return resp(200, { state });
    if (url.includes("/default-setup") && method === "PATCH") return resp(200, {});
    return analysesAt(url, method);
  };
}

// Default setup is unconfirmed, so the deletion reads its state first.
const deleteStale = (c, dryRun = false) => deleteStaleConfigurations(c, "O", "r", dryRun, false);

const deletes = (calls) => calls.filter((x) => x.method === "DELETE").map((x) => x.url);

test("stale configurations: not-configured deletes each /language:* configuration holding a deletable analysis", async () => {
  const { client: c, calls } = client(staleRepo("not-configured"));
  const result = await deleteStale(c);
  assert.deepEqual(result.deleted, ["/language:python", "/language:actions"]);
  assert.equal(result.skipped, undefined);
  // python lists two analyses, and its deletion still starts confirmed.
  assert.deepEqual(deletes(calls), [
    `${ANALYSIS_URL}31?confirm_delete`,
    `${ANALYSIS_URL}20?confirm_delete`,
    `${ANALYSIS_URL}21?confirm_delete`,
  ]);
  const list = calls.find((x) => x.url.includes("/code-scanning/analyses?"));
  assert.match(list.url, /tool_name=CodeQL/);
  assert.match(list.url, /ref=refs%2Fheads%2Fmain/);
});

test("stale configurations: an analysis GitHub counts as last of its type in a multi-analysis category is deleted", async () => {
  // Each analysis is alone in its environment's set, so GitHub refuses
  // either without confirm_delete although the category lists two.
  const analyses = [
    { id: 8, category: "/language:javascript-typescript", environment: "a" },
    { id: 7, category: "/language:javascript-typescript", environment: "b" },
  ];
  const route = staleRepo("not-configured", analyses);
  const probe = await route(`${ANALYSIS_URL}8`, "DELETE").json();
  assert.deepEqual(probe, LAST_OF_TYPE);

  const { client: c, calls } = client(staleRepo("not-configured", analyses));
  const result = await deleteStale(c);
  assert.deepEqual(result.deleted, ["/language:javascript-typescript"]);
  assert.equal(result.skipped, undefined);
  assert.deepEqual(deletes(calls), [
    `${ANALYSIS_URL}8?confirm_delete`,
    `${ANALYSIS_URL}7?confirm_delete`,
  ]);
});

test("stale configurations: a category spanning several analysis sets is cleared in one sweep", async () => {
  const analyses = [
    { id: 44, category: "/language:javascript-typescript", environment: "runner" },
    { id: 43, category: "/language:javascript-typescript", environment: "" },
    { id: 42, category: "/language:javascript-typescript", environment: "runner" },
    { id: 41, category: "/language:javascript-typescript", environment: "runner" },
    { id: 40, category: "/language:javascript-typescript", environment: "" },
  ];
  const { client: c, calls } = client(staleRepo("not-configured", analyses));
  const result = await deleteStale(c);
  assert.deepEqual(result.deleted, ["/language:javascript-typescript"]);
  assert.equal(result.skipped, undefined);
  // The first chain clears the runner set; the re-list still shows 43
  // deletable, so a second chain clears the other set; a third list ends it.
  assert.deepEqual(deletes(calls), [
    `${ANALYSIS_URL}44?confirm_delete`,
    `${ANALYSIS_URL}42`,
    `${ANALYSIS_URL}41?confirm_delete`,
    `${ANALYSIS_URL}43?confirm_delete`,
    `${ANALYSIS_URL}40?confirm_delete`,
  ]);
  assert.equal(calls.filter((x) => x.url.includes("/code-scanning/analyses?")).length, 3);
});

test("stale configurations: an analysis still deletable after its deletion stops the step naming its category", async () => {
  const analyses = [
    { id: 9, category: "/language:go" },
    { id: 5, category: "/language:ruby" },
  ];
  const { client: c, calls } = client(staleRepo("not-configured", analyses, { sticky: [9] }));
  const result = await deleteStale(c);
  assert.deepEqual(result.deleted, ["/language:ruby"]);
  assert.equal(result.skipped, undefined);
  assert.equal(result.warning, "analysis 9 in /language:go is still deletable after its deletion");
  assert.deepEqual(deletes(calls), [
    `${ANALYSIS_URL}9?confirm_delete`,
    `${ANALYSIS_URL}5?confirm_delete`,
  ]);
});

test("stale configurations: a default setup the caller confirmed is not read again", async () => {
  // The state a dry run leaves behind it, having PATCHed nothing.
  const { client: c, calls } = client(staleRepo("configured"));
  const result = await deleteStaleConfigurations(c, "O", "r", true, true);
  assert.deepEqual(result.deleted, ["/language:python", "/language:actions"]);
  assert.equal(defaultSetupReads(calls), 0);
  assert.deepEqual(deletes(calls), []);
});

test("stale configurations: a category outside /language: survives", async () => {
  const { client: c, calls } = client(staleRepo("not-configured"));
  const result = await deleteStale(c);
  assert.ok(!result.deleted.includes("other-tool/scan"));
  assert.ok(!deletes(calls).some((url) => /\/analyses\/30\b/.test(url)));
});

test("stale configurations: the loop follows confirm_delete_url, else next_analysis_url, and stops on neither", async () => {
  let cleared = false;
  const { client: c, calls } = client((url, method) => {
    if (url.includes("/default-setup") && method === "GET")
      return resp(200, { state: "not-configured" });
    if (url.includes("/code-scanning/analyses?") && method === "GET")
      return resp(
        200,
        cleared
          ? []
          : [
              { id: 4, category: "/language:go", deletable: true },
              { id: 3, category: "/language:go", deletable: false },
              { id: 2, category: "/language:go", deletable: false },
              { id: 1, category: "/language:go", deletable: false },
            ],
      );
    if (method !== "DELETE") return undefined;
    if (url === `${ANALYSIS_URL}4?confirm_delete`)
      return resp(200, {
        next_analysis_url: "https://api/next/3",
        confirm_delete_url: "https://api/next/3?confirm_delete",
      });
    if (url === "https://api/next/3?confirm_delete")
      return resp(200, { next_analysis_url: "https://api/next/2", confirm_delete_url: null });
    if (url === "https://api/next/2")
      return resp(200, {
        next_analysis_url: null,
        confirm_delete_url: "https://api/next/1?confirm_delete",
      });
    if (url === "https://api/next/1?confirm_delete") {
      cleared = true;
      return resp(200, { next_analysis_url: null, confirm_delete_url: null });
    }
  });
  const result = await deleteStale(c);
  assert.deepEqual(result.deleted, ["/language:go"]);
  assert.deepEqual(deletes(calls), [
    `${ANALYSIS_URL}4?confirm_delete`,
    "https://api/next/3?confirm_delete",
    "https://api/next/2",
    "https://api/next/1?confirm_delete",
  ]);
});

test("stale configurations: a category with no deletable analysis is left alone", async () => {
  const { client: c, calls } = client((url, method) => {
    if (url.includes("/default-setup") && method === "GET")
      return resp(200, { state: "not-configured" });
    if (url.includes("/code-scanning/analyses?") && method === "GET")
      return resp(200, [{ id: 6, category: "/language:go", deletable: false }]);
  });
  const result = await deleteStale(c);
  assert.deepEqual(result.deleted, []);
  assert.equal(result.skipped, undefined);
  assert.deepEqual(deletes(calls), []);
});

test("stale configurations: the analyses list is read page by page until a short page", async () => {
  const fullPage = Array.from({ length: 100 }, (_, i) => ({
    id: 1000 - i,
    category: "other",
    deletable: i === 0,
  }));
  let cleared = false;
  const { client: c, calls } = client((url, method) => {
    if (url.includes("/default-setup") && method === "GET")
      return resp(200, { state: "not-configured" });
    if (url.includes("/code-scanning/analyses?") && url.endsWith("&page=1"))
      return resp(200, fullPage);
    if (url.includes("/code-scanning/analyses?") && url.endsWith("&page=2"))
      return resp(200, cleared ? [] : [{ id: 5, category: "/language:ruby", deletable: true }]);
    if (url === `${ANALYSIS_URL}5?confirm_delete`) {
      cleared = true;
      return resp(200, { next_analysis_url: null, confirm_delete_url: null });
    }
  });
  const result = await deleteStale(c);
  assert.deepEqual(result.deleted, ["/language:ruby"]);
  // Two pages, then the re-list's two pages.
  assert.equal(calls.filter((x) => x.url.includes("/code-scanning/analyses?")).length, 4);
});

for (const [name, read, skipped] of [
  ["a 403 on the default-setup read", resp(403), "code scanning unavailable (403)"],
  ["a 404 on the default-setup read", resp(404), "code scanning unavailable (404)"],
  [
    "a configured default setup",
    resp(200, { state: "configured" }),
    "default setup is configured, and the deletion requires not-configured",
  ],
]) {
  test(`stale configurations: ${name} keeps them, with a reason and no warning`, async () => {
    const { client: c, calls } = client((url, method) => {
      if (url.includes("/default-setup") && method === "GET") return read;
    });
    assert.deepEqual(await deleteStale(c), { deleted: [], skipped });
    assert.equal(calls.length, 1);
  });
}

test("stale configurations: a default branch without codeql.yml keeps them", async () => {
  const { client: c, calls } = client(staleRepo("not-configured"), { workflow: null });
  const result = await deleteStale(c);
  assert.deepEqual(result.deleted, []);
  assert.match(result.skipped, /codeql-required/);
  assert.ok(!calls.some((x) => x.url.includes("/code-scanning/analyses")));
});

test("stale configurations: a codeql.yml path holding a directory keeps them", async () => {
  const { client: c, calls } = client(staleRepo("not-configured"), { contents: resp(200, []) });
  const result = await deleteStale(c);
  assert.deepEqual(result.deleted, []);
  assert.match(result.skipped, /codeql-required/);
  assert.ok(!calls.some((x) => x.url.includes("/code-scanning/analyses")));
});

test("stale configurations: the workflow and the analyses are read on the default branch", async () => {
  const { client: c, calls } = client(staleRepo("not-configured"), { branch: "trunk" });
  const result = await deleteStale(c);
  assert.deepEqual(result.deleted, ["/language:python", "/language:actions"]);
  assert.ok(calls.some((x) => x.url.endsWith("/contents/.github/workflows/codeql.yml?ref=trunk")));
  const list = calls.find((x) => x.url.includes("/code-scanning/analyses?"));
  assert.match(list.url, /ref=refs%2Fheads%2Ftrunk/);
});

test("stale configurations: a codeql.yml without the codeql-required job keeps them", async () => {
  const workflow =
    "jobs:\n  analyze-swift:\n    needs: codeql-required\n    name: codeql-required\n";
  const { client: c, calls } = client(staleRepo("not-configured"), { workflow });
  const result = await deleteStale(c);
  assert.deepEqual(result.deleted, []);
  assert.match(result.skipped, /codeql-required/);
  assert.ok(!calls.some((x) => x.url.includes("/code-scanning/analyses")));
});

test("stale configurations: the matrix-shaped codeql.yml, which still writes them, keeps them", async () => {
  assert.match(MATRIX_WORKFLOW, /^ {2}codeql-required:$/m);
  const { client: c, calls } = client(staleRepo("not-configured"), { workflow: MATRIX_WORKFLOW });
  const result = await deleteStale(c);
  assert.deepEqual(result.deleted, []);
  assert.match(result.skipped, /analyze-swift/);
  assert.deepEqual(deletes(calls), []);
  assert.ok(!calls.some((x) => x.url.includes("/code-scanning/analyses")));
});

test("stale configurations: a dry run deletes nothing and names each configuration it would delete", async () => {
  const { client: c, calls } = client(staleRepo("not-configured"));
  const result = await deleteStale(c, true);
  assert.deepEqual(result.deleted, ["/language:python", "/language:actions"]);
  assert.deepEqual(deletes(calls), []);
});

test("stale configurations: a dry run applies the codeql.yml guard", async () => {
  const { client: c } = client(staleRepo("not-configured"), { workflow: null });
  const result = await deleteStale(c, true);
  assert.deepEqual(result.deleted, []);
  assert.match(result.skipped, /codeql-required/);
});

test("stale configurations: a workflow that would merge passes the guard in a dry run alone", async () => {
  for (const workflow of [null, MATRIX_WORKFLOW]) {
    const { client: c, calls } = client(staleRepo("not-configured"), { workflow });
    const options = {
      previewedMerges: [
        { kind: "converge", baseRef: "main", changed: [".github/workflows/codeql.yml"] },
      ],
    };
    const dry = await deleteStaleConfigurations(c, "O", "r", true, false, options);
    assert.deepEqual(dry, { deleted: ["/language:python", "/language:actions"] });
    const real = await deleteStaleConfigurations(c, "O", "r", false, false, options);
    assert.deepEqual(real.deleted, []);
    assert.match(real.skipped, /codeql-required/);
    assert.deepEqual(deletes(calls), []);
  }
});

test("stale configurations: a dry run reads the workflow another PR's merge would leave", async () => {
  const workflowPath = ".github/workflows/codeql.yml";
  const other = { kind: "other", baseRef: "main", changed: [workflowPath], testMergeSha: "merged" };
  const lands = { deleted: ["/language:python", "/language:actions"] };
  for (const [label, merge, expected] of [
    ["changes the workflow", other, lands],
    ["changes another file", { ...other, changed: ["README.md"] }, undefined],
    ["merges into another branch", { ...other, baseRef: "release" }, undefined],
  ]) {
    const repo = staleRepo("not-configured");
    const { client: c } = client(
      (url, method) =>
        url.endsWith(`/contents/${workflowPath}?ref=merged`)
          ? resp(200, { type: "file", content: SHIPPED_WORKFLOW })
          : repo(url, method),
      { workflow: null },
    );
    const result = await deleteStaleConfigurations(c, "O", "r", true, false, {
      previewedMerges: [merge],
    });
    if (expected !== undefined) assert.deepEqual(result, expected, label);
    else assert.match(result.skipped, /codeql-required/, label);
  }
});

test("stale configurations: a dry run warns only where the workflow turns on a merge it cannot tell of", async () => {
  const workflowPath = ".github/workflows/codeql.yml";
  const unknown = {
    kind: "unknown",
    baseRef: "main",
    changed: [workflowPath],
    converge: false,
    reason: "cannot tell",
  };
  const warned = { deleted: [], warning: `cannot tell, and it changes ${workflowPath}` };
  const named = { deleted: ["/language:python", "/language:actions"] };
  for (const [label, merge, workflow, expected] of [
    ["another PR changes the workflow", unknown, SHIPPED_WORKFLOW, warned],
    ["the converge's PR would land it", { ...unknown, converge: true }, null, warned],
    ["the converge's PR keeps it", { ...unknown, converge: true }, SHIPPED_WORKFLOW, named],
    ["it changes another file", { ...unknown, changed: ["README.md"] }, SHIPPED_WORKFLOW, named],
    ["it is on another branch", { ...unknown, baseRef: "release" }, SHIPPED_WORKFLOW, named],
  ]) {
    const { client: c } = client(staleRepo("not-configured"), { workflow });
    const result = await deleteStaleConfigurations(c, "O", "r", true, false, {
      previewedMerges: [merge],
    });
    assert.deepEqual(result, expected, label);
  }
});

for (const status of [403, 404]) {
  test(`stale configurations: a ${status} on the analyses list skips the step with a reason`, async () => {
    const { client: c, calls } = client((url, method) => {
      if (url.includes("/default-setup") && method === "GET")
        return resp(200, { state: "not-configured" });
      if (url.includes("/code-scanning/analyses?")) return resp(status, {}, false);
    });
    const result = await deleteStale(c);
    assert.deepEqual(result.deleted, []);
    assert.match(result.skipped, new RegExp(`unavailable \\(${status}\\)`));
    assert.deepEqual(deletes(calls), []);
  });

  test(`stale configurations: a ${status} on a deletion skips the rest with a reason`, async () => {
    const repoRoute = staleRepo("not-configured");
    const { client: c } = client((url, method) => {
      if (url.endsWith("/analyses/21?confirm_delete")) return resp(status, {}, false);
      return repoRoute(url, method);
    });
    const result = await deleteStale(c);
    // python's chain ran, but no list has shown it cleared since.
    assert.deepEqual(result.deleted, []);
    assert.match(result.skipped, new RegExp(`unavailable \\(${status}\\)`));
    assert.equal(result.warning, undefined);
  });

  test(`stale configurations: a ${status} on a later pass's deletion reports as deleted only the categories its list shows cleared`, async () => {
    const analyses = [
      { id: 44, category: "/language:javascript-typescript", environment: "runner" },
      { id: 43, category: "/language:javascript-typescript", environment: "" },
      { id: 5, category: "/language:ruby" },
    ];
    const repoRoute = staleRepo("not-configured", analyses);
    const { client: c, calls } = client((url, method) => {
      if (url.endsWith("/analyses/43?confirm_delete")) return resp(status, {}, false);
      return repoRoute(url, method);
    });
    const result = await deleteStale(c);
    // The second list still shows 43 deletable, so javascript-typescript is
    // left out although its first chain ran.
    assert.deepEqual(result.deleted, ["/language:ruby"]);
    assert.match(result.skipped, new RegExp(`unavailable \\(${status}\\) at`));
    assert.deepEqual(deletes(calls), [
      `${ANALYSIS_URL}44?confirm_delete`,
      `${ANALYSIS_URL}5?confirm_delete`,
      `${ANALYSIS_URL}43?confirm_delete`,
    ]);
  });

  test(`stale configurations: a ${status} on a later pass's list reports as deleted the categories whose chain ran`, async () => {
    const repoRoute = staleRepo("not-configured");
    let lists = 0;
    const { client: c } = client((url, method) => {
      if (url.includes("/code-scanning/analyses?") && method === "GET" && ++lists > 1)
        return resp(status, {}, false);
      return repoRoute(url, method);
    });
    const result = await deleteStale(c);
    assert.deepEqual(result.deleted, ["/language:python", "/language:actions"]);
    assert.match(result.skipped, new RegExp(`unavailable \\(${status}\\)`));
  });
}

// Each request the cleanup makes, by the URL it is recognized on.
const CLEANUP_REQUESTS = {
  "default-setup read": /\/default-setup$/,
  "default branch read": /\/repos\/O\/r$/,
  "workflow read": /\/contents\/\.github\/workflows\/codeql\.yml/,
  "analyses list": /\/code-scanning\/analyses\?/,
  deletion: /\/analyses\/31\?confirm_delete$/,
};

for (const [name, pattern] of Object.entries(CLEANUP_REQUESTS)) {
  // The repo's routes with the matching request answered by `answer`.
  const failing = (answer) => {
    const repoRoute = staleRepo("not-configured");
    const doFetch = async (url, init = {}) => {
      const method = init.method ?? "GET";
      if (pattern.test(url)) return answer();
      return (
        defaultBranchRoute(url, method, { workflow: SHIPPED_WORKFLOW, branch: "main" }) ??
        repoRoute(url, method)
      );
    };
    return new CodeScanningClient({ token: "t", apiBase: "https://api", fetch: doFetch });
  };

  test(`stale configurations: a non-ok status on the ${name} is a warning with the status and response body`, async () => {
    const result = await deleteStale(failing(() => resp(500, { message: "Server trouble." })));
    assert.deepEqual(result.deleted, []);
    assert.equal(result.skipped, undefined);
    assert.match(result.warning, /: 500 500: \{"message":"Server trouble\."\}$/);
  });

  test(`stale configurations: a failed request on the ${name} is a warning`, async () => {
    const result = await deleteStale(
      failing(() => {
        throw new TypeError("fetch failed");
      }),
    );
    assert.deepEqual(result, { deleted: [], warning: "fetch failed" });
  });
}

test("stale configurations: an error on a later pass's list reports as deleted the categories whose chain ran", async () => {
  const repoRoute = staleRepo("not-configured");
  let lists = 0;
  const { client: c } = client((url, method) => {
    if (url.includes("/code-scanning/analyses?") && ++lists > 1) return resp(502);
    return repoRoute(url, method);
  });
  const result = await deleteStale(c);
  assert.deepEqual(result.deleted, ["/language:python", "/language:actions"]);
  assert.match(result.warning, /502/);
});
