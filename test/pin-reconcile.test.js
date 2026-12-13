import { test } from "node:test";
import assert from "node:assert/strict";
import { buildDesiredFiles, ContentsClient, reconcilePins } from "../dist/index.js";

const OLD = "1".repeat(40);
const NEW = "2".repeat(40);
const NEWER = "3".repeat(40);
const OTHER = "4".repeat(40);

// A pin line as a workflow step writes it.
function pin(action, sha, version, lead = "        uses: ") {
  return `${lead}${action}@${sha} # ${version}`;
}

// A tag lookup over `tags`, `<action>@<tag>` -> commit, recording each call.
// A tag absent from `tags` does not exist.
function lookup(tags = {}) {
  const calls = [];
  const fn = async (action, tag) => {
    calls.push(`${action}@${tag}`);
    return tags[`${action}@${tag}`];
  };
  fn.calls = calls;
  return fn;
}

test("a desired pin older than the existing one, at its tag's commit, takes the existing SHA and version comment", async () => {
  const desired = `steps:\n${pin("actions/checkout", OLD, "v4.1.0")}\n`;
  const existing = `steps:\n${pin("actions/checkout", NEW, "v4.2.1")}\n`;
  const tags = lookup({ "actions/checkout@v4.2.1": NEW });
  assert.equal(await reconcilePins(desired, existing, tags), existing);
  assert.deepEqual(tags.calls, ["actions/checkout@v4.2.1"]);
});

test("a newer existing pin whose SHA is not its tag's commit, or whose tag does not exist, leaves the payload's pin", async () => {
  const desired = `${pin("actions/checkout", OLD, "v4.1.0")}\n`;
  const existing = `${pin("actions/checkout", NEW, "v4.2.1")}\n`;
  for (const tags of [{ "actions/checkout@v4.2.1": OTHER }, {}]) {
    assert.equal(await reconcilePins(desired, existing, lookup(tags)), desired);
  }
});

test("a desired pin newer than or equal to the existing one is written as the payload has it, with no tag lookup", async () => {
  for (const [desiredVersion, existingVersion] of [
    ["v4.2.1", "v4.2.0"],
    ["v5.0.0", "v4.9.9"],
    ["v4.2.1", "v4.2.1"],
  ]) {
    const desired = `${pin("actions/checkout", NEW, desiredVersion)}\n`;
    const existing = `${pin("actions/checkout", OLD, existingVersion)}\n`;
    const tags = lookup({ [`actions/checkout@${existingVersion}`]: OLD });
    assert.equal(await reconcilePins(desired, existing, tags), desired);
    assert.deepEqual(tags.calls, []);
  }
});

test("versions compare numerically, not as text", async () => {
  const desired = `${pin("actions/checkout", OLD, "v4.9.0")}\n`;
  const existing = `${pin("actions/checkout", NEW, "v4.10.0")}\n`;
  const tags = lookup({ "actions/checkout@v4.10.0": NEW });
  assert.equal(await reconcilePins(desired, existing, tags), existing);
});

test("a pin line without a full vX.Y.Z comment, on either side, is written from the payload", async () => {
  const full = (sha, version) => `${pin("actions/checkout", sha, version)}\n`;
  const partial = [
    `        uses: actions/checkout@${NEW} # v5\n`,
    `        uses: actions/checkout@${NEW} # v5.1\n`,
    `        uses: actions/checkout@${NEW}\n`,
    `        uses: actions/checkout@${NEW} # v5.1.0 latest\n`,
  ];
  const tags = lookup({ "actions/checkout@v5.1.0": NEW, "actions/checkout@v6.0.0": NEW });
  for (const existing of partial) {
    const desired = full(OLD, "v4.0.0");
    assert.equal(await reconcilePins(desired, existing, tags), desired, existing);
  }
  for (const desired of partial) {
    const existing = full(NEW, "v6.0.0");
    assert.equal(await reconcilePins(desired, existing, tags), desired, desired);
  }
});

test("a desired pin whose action and subpath the existing file does not pin is written from the payload", async () => {
  const desired = `${pin("actions/setup-node", OLD, "v4.0.0")}\n`;
  const existing = `${pin("actions/checkout", NEW, "v9.0.0")}\n`;
  const tags = lookup({ "actions/checkout@v9.0.0": NEW });
  assert.equal(await reconcilePins(desired, existing, tags), desired);
  assert.deepEqual(tags.calls, []);
});

test("every older desired occurrence takes the highest of several existing pins, when that pin is at its tag's commit", async () => {
  const desired = [
    pin("actions/checkout", OLD, "v4.0.0"),
    "        run: echo",
    pin("actions/checkout", OLD, "v4.0.0", "      - uses: "),
    "",
  ].join("\n");
  const existing = [
    pin("actions/checkout", NEW, "v4.1.0"),
    pin("actions/checkout", NEWER, "v4.3.0"),
    pin("actions/checkout", OTHER, "v4.2.0"),
    "",
  ].join("\n");
  const verified = lookup({ "actions/checkout@v4.3.0": NEWER });
  assert.equal(
    await reconcilePins(desired, existing, verified),
    [
      pin("actions/checkout", NEWER, "v4.3.0"),
      "        run: echo",
      pin("actions/checkout", NEWER, "v4.3.0", "      - uses: "),
      "",
    ].join("\n"),
  );
  // The highest pin is the only comparison point: a lower one that is at
  // its tag's commit does not stand in when the highest is not.
  const unverified = lookup({ "actions/checkout@v4.1.0": NEW, "actions/checkout@v4.2.0": OTHER });
  assert.equal(await reconcilePins(desired, existing, unverified), desired);
});

test("github/codeql-action/init and github/codeql-action/analyze are reconciled independently", async () => {
  const desired = [
    pin("github/codeql-action/init", OLD, "v3.0.0"),
    pin("github/codeql-action/analyze", OLD, "v3.0.0"),
    "",
  ].join("\n");
  const existing = [
    pin("github/codeql-action/init", NEW, "v3.1.0"),
    pin("github/codeql-action/analyze", OLD, "v3.0.0"),
    "",
  ].join("\n");
  const tags = lookup({ "github/codeql-action@v3.1.0": NEW });
  assert.equal(
    await reconcilePins(desired, existing, tags),
    [
      pin("github/codeql-action/init", NEW, "v3.1.0"),
      pin("github/codeql-action/analyze", OLD, "v3.0.0"),
      "",
    ].join("\n"),
  );
  // The tag is looked up in the action's repository, not at its subpath.
  assert.deepEqual(tags.calls, ["github/codeql-action@v3.1.0"]);
});

test("a non-workflow desired file has its pins reconciled the same way, and one with no pin line comes out byte-identical", async () => {
  const files = buildDesiredFiles(
    { org: "O", repo: "r", defaultBranch: "main" },
    { communityFiles: {} },
  );
  const action = files.find((f) => f.path === ".github/actions/codeartifact-auth/action.yml");
  const line = action.content
    .split("\n")
    .find((l) => /uses: .*@[0-9a-f]{40} # v\d+\.\d+\.\d+$/.test(l));
  const [, name, sha] = /uses: (\S+)@([0-9a-f]{40})/.exec(line);
  const newer = line.replace(sha, NEWER).replace(/# v\d+\.\d+\.\d+$/, "# v999.0.0");
  const existing = action.content.replace(line, newer);
  const tags = lookup({ [`${name}@v999.0.0`]: NEWER });
  assert.equal(await reconcilePins(action.content, existing, tags), existing);

  const dependabot = files.find((f) => f.path === ".github/dependabot.yml");
  assert.doesNotMatch(dependabot.content, /uses:/);
  const strict = async () => assert.fail("no tag lookup for a file with no pin line");
  assert.equal(await reconcilePins(dependabot.content, existing, strict), dependabot.content);
});

test("a CRLF file keeps its line endings through a reconcile", async () => {
  const desired = `a\r\n${pin("actions/checkout", OLD, "v4.0.0")}\r\nb\r\n`;
  const existing = `${pin("actions/checkout", NEW, "v4.1.0")}\r\n`;
  const tags = lookup({ "actions/checkout@v4.1.0": NEW });
  assert.equal(
    await reconcilePins(desired, existing, tags),
    `a\r\n${pin("actions/checkout", NEW, "v4.1.0")}\r\nb\r\n`,
  );
});

test("a failed tag lookup fails the reconcile", async () => {
  const desired = `${pin("actions/checkout", OLD, "v4.0.0")}\n`;
  const existing = `${pin("actions/checkout", NEW, "v4.1.0")}\n`;
  await assert.rejects(
    () =>
      reconcilePins(desired, existing, async () => {
        throw new Error("rate limited");
      }),
    /rate limited/,
  );
});

// A fake fetch serving `routes`, URL substring -> [status, body].
function fakeFetch(routes) {
  return async (url) => {
    for (const [match, [status, body]] of Object.entries(routes)) {
      if (url.includes(match)) {
        return {
          ok: status < 400,
          status,
          statusText: status === 404 ? "Not Found" : "OK",
          json: async () => body,
        };
      }
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
}

test("an existing pin whose version's tag is annotated is matched against the tag's peeled commit", async () => {
  const tagObject = "5".repeat(40);
  const fetch = fakeFetch({
    "/repos/actions/checkout/git/ref/tags/v4.1.0": [
      200,
      { object: { type: "tag", sha: tagObject } },
    ],
    [`/repos/actions/checkout/git/tags/${tagObject}`]: [
      200,
      { object: { type: "commit", sha: NEW } },
    ],
  });
  const client = new ContentsClient({ token: "t", fetch });
  const peel = (action, tag) => {
    const [owner, repo] = action.split("/");
    return client.resolveTagCommit(owner, repo, tag);
  };
  const desired = `${pin("actions/checkout", OLD, "v4.0.0")}\n`;
  const existing = `${pin("actions/checkout", NEW, "v4.1.0")}\n`;
  assert.equal(await reconcilePins(desired, existing, peel), existing);
  // The tag object's own SHA is not the commit.
  const atTagObject = `${pin("actions/checkout", tagObject, "v4.1.0")}\n`;
  assert.equal(await reconcilePins(desired, atTagObject, peel), desired);
});

test("resolveTagCommit: a lightweight tag is its commit, a missing tag undefined, and any other failure throws", async () => {
  const client = new ContentsClient({
    token: "t",
    fetch: fakeFetch({
      "/git/ref/tags/light": [200, { object: { type: "commit", sha: NEW } }],
      "/git/ref/tags/missing": [404, {}],
      "/git/ref/tags/broken": [500, {}],
    }),
  });
  assert.equal(await client.resolveTagCommit("a", "b", "light"), NEW);
  assert.equal(await client.resolveTagCommit("a", "b", "missing"), undefined);
  await assert.rejects(() => client.resolveTagCommit("a", "b", "broken"), /tags\/broken.*: 500/);
});
