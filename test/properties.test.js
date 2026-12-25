import { test } from "node:test";
import assert from "node:assert/strict";
import {
  OrgPropertiesClient,
  PartialStampError,
  PROPERTY_NAMES,
  MAX_REPOS_PER_BATCH,
  normalizeDefaultMode,
} from "../dist/index.js";

// Build a fake fetch that records calls and returns canned responses
// keyed by URL substring + method.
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

test("readDefaultMode reports provenance 'set' with the raw schema default_value", async () => {
  const fetch = fakeFetch([
    {
      match: `/properties/schema/${PROPERTY_NAMES.mode}`,
      body: { default_value: "opt-in" },
    },
  ]);
  const client = new OrgPropertiesClient({ org: "Org", token: "t", fetch });
  assert.deepEqual(await client.readDefaultMode(), {
    provenance: "set",
    raw: "opt-in",
  });
});

test("readDefaultMode reports an unrecognized value as 'set' with its raw text", async () => {
  const fetch = fakeFetch([
    {
      match: `/properties/schema/${PROPERTY_NAMES.mode}`,
      body: { default_value: "optin" },
    },
  ]);
  const client = new OrgPropertiesClient({ org: "Org", token: "t", fetch });
  assert.deepEqual(await client.readDefaultMode(), {
    provenance: "set",
    raw: "optin",
  });
  // The typo still normalizes to the fail-safe opt-out — the raw value is
  // reported so the typo is visible, not so it changes selection.
  assert.equal(normalizeDefaultMode("optin"), "opt-out");
});

test("readDefaultMode reports provenance 'defined-no-value' on a 200 with no default", async () => {
  for (const body of [{}, { default_value: null }]) {
    const fetch = fakeFetch([{ match: `/properties/schema/${PROPERTY_NAMES.mode}`, body }]);
    const client = new OrgPropertiesClient({ org: "Org", token: "t", fetch });
    assert.deepEqual(await client.readDefaultMode(), {
      provenance: "defined-no-value",
    });
  }
});

test("readDefaultMode reports provenance 'not-defined' on 404", async () => {
  const fetch = fakeFetch([
    {
      match: `/properties/schema/${PROPERTY_NAMES.mode}`,
      status: 404,
      statusText: "Not Found",
      body: {},
    },
  ]);
  const client = new OrgPropertiesClient({ org: "Org", token: "t", fetch });
  assert.deepEqual(await client.readDefaultMode(), {
    provenance: "not-defined",
  });
});

test("PROPERTY_NAMES no longer carries a separate org-default property", () => {
  // Issue #68 retired the org-level default property: selection reads one
  // property at both levels, so a second name here would be a second
  // source of truth to drift.
  assert.deepEqual(Object.keys(PROPERTY_NAMES).sort(), [
    "mode",
    "privateCodeSecurity",
    "repoFileHash",
    "version",
  ]);
  assert.equal(PROPERTY_NAMES.repoFileHash, "gh-repo-config-repo-file-hash");
  assert.equal(PROPERTY_NAMES.privateCodeSecurity, "gh-repo-config-private-code-security");
});

test("readPrivateCodeSecurityDefault reads its own property's schema, with provenance", async () => {
  const cases = [
    { route: { body: { default_value: "enable" } }, read: { provenance: "set", raw: "enable" } },
    { route: { body: {} }, read: { provenance: "defined-no-value" } },
    { route: { status: 404, body: {} }, read: { provenance: "not-defined" } },
  ];
  for (const { route, read } of cases) {
    const fetch = fakeFetch([
      { match: `/properties/schema/gh-repo-config-private-code-security`, ...route },
    ]);
    const client = new OrgPropertiesClient({ org: "Org", token: "t", fetch });
    assert.deepEqual(await client.readPrivateCodeSecurityDefault(), read);
    assert.deepEqual(
      fetch.calls.map((c) => c.method),
      ["GET"],
    );
  }
});

test("readAllRepoValues projects each property, unset -> undefined", async () => {
  const fetch = fakeFetch([
    {
      match: "/properties/values?",
      body: [
        {
          repository_name: "r1",
          properties: [
            { property_name: PROPERTY_NAMES.mode, value: "opt-in" },
            { property_name: PROPERTY_NAMES.version, value: "0.1.0" },
            { property_name: PROPERTY_NAMES.repoFileHash, value: "0123abcd" },
            { property_name: PROPERTY_NAMES.privateCodeSecurity, value: "enable" },
          ],
        },
        {
          repository_name: "r2",
          properties: [{ property_name: PROPERTY_NAMES.mode, value: null }],
        },
      ],
    },
  ]);
  const client = new OrgPropertiesClient({ org: "Org", token: "t", fetch });
  const values = await client.readAllRepoValues();
  assert.deepEqual(values, [
    {
      repo: "r1",
      mode: "opt-in",
      version: "0.1.0",
      repoFileHash: "0123abcd",
      privateCodeSecurity: "enable",
    },
    {
      repo: "r2",
      mode: undefined,
      version: undefined,
      repoFileHash: undefined,
      privateCodeSecurity: undefined,
    },
  ]);
});

test("assertRepoFileHashDefined passes on a defined property, and otherwise throws naming it and the org", async () => {
  const clientFor = (route) =>
    new OrgPropertiesClient({
      org: "Org",
      token: "t",
      fetch: fakeFetch([{ match: "/properties/schema/gh-repo-config-repo-file-hash", ...route }]),
    });
  await clientFor({ body: { value_type: "string" } }).assertRepoFileHashDefined();
  await assert.rejects(
    () => clientFor({ status: 404, body: {} }).assertRepoFileHashDefined(),
    /gh-repo-config-repo-file-hash is not defined on Org/,
  );
  await assert.rejects(
    () => clientFor({ status: 403, statusText: "Forbidden", body: {} }).assertRepoFileHashDefined(),
    /gh-repo-config-repo-file-hash schema on Org: 403 Forbidden/,
  );
});

test("stampVersion writes both stamps at once, each repo with its own file's hash or unset", async () => {
  const fetch = fakeFetch([{ match: "/properties/values", method: "PATCH", body: {} }]);
  const client = new OrgPropertiesClient({ org: "Org", token: "t", fetch });
  const hashes = new Map([
    ["b", "0123abcd"],
    ["c", "ffffffff"],
    ["d", "0123abcd"],
  ]);
  await client.stampVersion(["a", "b", "c", "d", "e"], "9.9.9", hashes);
  const body = (repository_names, hash) => ({
    repository_names,
    properties: [
      { property_name: "gh-repo-config-version", value: "9.9.9" },
      { property_name: "gh-repo-config-repo-file-hash", value: hash },
    ],
  });
  assert.deepEqual(
    fetch.calls.map((c) => JSON.parse(c.body)),
    [body(["a", "e"], null), body(["b", "d"], "0123abcd"), body(["c"], "ffffffff")],
  );
});

test("a failed stamp of one hash's repos reports every other hash's repos as stamped or not attempted", async () => {
  const fetch = async (_url, init) => {
    const ok = !JSON.parse(init.body).repository_names.includes("b");
    return { ok, status: ok ? 200 : 500, statusText: ok ? "OK" : "Server Error" };
  };
  const client = new OrgPropertiesClient({ org: "Org", token: "t", fetch });
  const hashes = new Map([
    ["b", "0123abcd"],
    ["c", "ffffffff"],
  ]);
  await assert.rejects(
    () => client.stampVersion(["a", "b", "c", "d"], "9.9.9", hashes),
    (err) => {
      assert.ok(err instanceof PartialStampError);
      assert.deepEqual(err.stamped, ["a", "d"]);
      assert.deepEqual(err.failedBatch, ["b"]);
      assert.deepEqual(err.notAttempted, ["c"]);
      return true;
    },
  );
});

test("stampVersion batches at the 30-repo cap", async () => {
  const fetch = fakeFetch([{ match: "/properties/values", method: "PATCH", body: {} }]);
  const client = new OrgPropertiesClient({ org: "Org", token: "t", fetch });
  const repos = Array.from({ length: 65 }, (_, i) => `r${i}`);
  await client.stampVersion(repos, "0.2.0");

  const patches = fetch.calls.filter((c) => c.method === "PATCH");
  assert.equal(patches.length, 3); // 30 + 30 + 5
  const first = JSON.parse(patches[0].body);
  assert.equal(first.repository_names.length, MAX_REPOS_PER_BATCH);
  assert.equal(first.properties[0].property_name, PROPERTY_NAMES.version);
  assert.equal(first.properties[0].value, "0.2.0");
  assert.equal(JSON.parse(patches[2].body).repository_names.length, 5);
});

test("stampVersion reports partial progress on a mid-batch failure", async () => {
  // First batch (30 repos) succeeds; second batch (30 repos) fails;
  // third batch (5 repos) is never attempted. The client must not lose
  // track of the first batch's success when it throws.
  let patchCount = 0;
  const fetch = async (url, init = {}) => {
    const method = init.method ?? "GET";
    if (url.includes("/properties/values") && method === "PATCH") {
      patchCount++;
      if (patchCount === 2) {
        return {
          ok: false,
          status: 500,
          statusText: "Internal Server Error",
          json: async () => ({}),
        };
      }
      return { ok: true, status: 200, statusText: "OK", json: async () => ({}) };
    }
    throw new Error(`unexpected fetch: ${method} ${url}`);
  };
  const client = new OrgPropertiesClient({ org: "Org", token: "t", fetch });
  const repos = Array.from({ length: 65 }, (_, i) => `r${i}`);

  await assert.rejects(
    () => client.stampVersion(repos, "0.2.0"),
    (err) => {
      assert.ok(err instanceof PartialStampError);
      assert.deepEqual(err.stamped, repos.slice(0, 30));
      assert.deepEqual(err.failedBatch, repos.slice(30, 60));
      assert.deepEqual(err.notAttempted, repos.slice(60));
      return true;
    },
  );
  assert.equal(patchCount, 2); // third batch never attempted
});

test("clearVersion unsets one repo's stamp, and throws when the write fails", async () => {
  const fetch = fakeFetch([{ match: "/properties/values", method: "PATCH", body: {} }]);
  const client = new OrgPropertiesClient({ org: "Org", token: "t", fetch });
  await client.clearVersion("r1");
  assert.deepEqual(
    fetch.calls.map((c) => JSON.parse(c.body)),
    [
      {
        repository_names: ["r1"],
        properties: [{ property_name: PROPERTY_NAMES.version, value: null }],
      },
    ],
  );

  const failing = new OrgPropertiesClient({
    org: "Org",
    token: "t",
    fetch: fakeFetch([
      { match: "/properties/values", method: "PATCH", status: 403, statusText: "Forbidden" },
    ]),
  });
  await assert.rejects(
    () => failing.clearVersion("r1"),
    /Failed to clear gh-repo-config-version on r1: 403 Forbidden/,
  );
});

test("readAllRepoValues throws on a non-ok values response", async () => {
  const fetch = fakeFetch([
    {
      match: "/properties/values?",
      status: 403,
      statusText: "Forbidden",
      body: {},
    },
  ]);
  const client = new OrgPropertiesClient({ org: "Org", token: "t", fetch });
  await assert.rejects(() => client.readAllRepoValues(), /403/);
});
