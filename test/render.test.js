import { test } from "node:test";
import assert from "node:assert/strict";
import {
  renderTemplate,
  assertNoUnresolvedTokens,
  renderDependabotYml,
  renderPrAutomationTemplate,
  renderAutoRebaseSchedule,
  presentEcosystems,
  DEPENDABOT_ECOSYSTEMS,
  DEFAULT_NAMED_DEPENDABOT_GROUPS,
  DEFAULT_PR_AUTOMATION_IDENTITY,
  NAMED_DEPENDABOT_GROUPS,
  PR_AUTOMATION_CONSTANTS,
  prAutomationIdentityTokens,
  renderNamedGroupsBlock,
  parseOrgConfig,
} from "../dist/index.js";
import { readAssetText } from "../dist/index.js";

const CTX = { org: "TheVoskamps", repo: "example", defaultBranch: "main" };

test("renderTemplate substitutes all three tokens, every occurrence", () => {
  const out = renderTemplate(
    "org=__GH_ORG__ repo=__GH_REPO__ b=__DEFAULT_BRANCH__ again=__DEFAULT_BRANCH__",
    CTX,
  );
  assert.equal(out, "org=TheVoskamps repo=example b=main again=main");
});

test("renderTemplate is identity on a template with zero tokens", () => {
  const text = "no placeholders here\njust text\n";
  assert.equal(renderTemplate(text, CTX), text);
});

test("assertNoUnresolvedTokens throws with the offending token names", () => {
  assert.throws(
    () => assertNoUnresolvedTokens("a __LEFTOVER__ b __OTHER_ONE__", "t"),
    /unresolved placeholder\(s\).*__LEFTOVER__.*__OTHER_ONE__/s,
  );
});

test("assertNoUnresolvedTokens passes on fully-rendered content", () => {
  assert.doesNotThrow(() => assertNoUnresolvedTokens("version: 2\nupdates: []\n", "t"));
});

test("assertNoUnresolvedTokens does not flag lowercase __words__ (script-safe shape)", () => {
  // The token shape is UPPER_SNAKE; a shell-style __private__ is not a token.
  assert.doesNotThrow(() => assertNoUnresolvedTokens("x=__foo_bar__", "t"));
});

// For each ecosystem, one list per file name or pattern the converger
// detects it by, holding paths that match that one alone.
const ECOSYSTEM_PATHS = {
  bundler: [["Gemfile"], ["api/gems.rb"], ["gem/acme.gemspec"]],
  cargo: [["crates/a/Cargo.toml"]],
  composer: [["composer.json"]],
  docker: [
    ["Dockerfile", "svc/api.Dockerfile"],
    ["Dockerfile.dev", "svc/ci-Dockerfile.arm64"],
    ["svc/api.dockerfile"],
    ["Containerfile"],
  ],
  gomod: [["cmd/go.mod"], ["go.work"]],
  gradle: [["app/build.gradle"], ["build.gradle.kts"]],
  maven: [["pom.xml"]],
  npm: [["packages/a/package.json"]],
  pip: [
    ["pyproject.toml"],
    ["Pipfile"],
    ["lib/setup.py"],
    ["setup.cfg"],
    ["requirements.txt", "requirements/dev.txt", "svc/dev-requirements-ci.txt"],
    ["requirements.in", "svc/requirements/base.in"],
  ],
  terraform: [["infra/main.tf"], [".terraform.lock.hcl"]],
};

test("presentEcosystems finds an ecosystem from any one file that names it, and github-actions from none", () => {
  assert.deepEqual(presentEcosystems([]), ["github-actions"]);
  assert.deepEqual(
    Object.keys(ECOSYSTEM_PATHS),
    DEPENDABOT_ECOSYSTEMS.filter((eco) => eco !== "github-actions"),
  );
  for (const [eco, lists] of Object.entries(ECOSYSTEM_PATHS)) {
    for (const path of lists.flat()) {
      assert.deepEqual(
        presentEcosystems(["README.md", path]),
        [eco, "github-actions"].sort(),
        path,
      );
    }
  }
  assert.deepEqual(
    presentEcosystems(Object.values(ECOSYSTEM_PATHS).flat(2).reverse()),
    DEPENDABOT_ECOSYSTEMS,
  );
});

test("presentEcosystems counts no file in a generated or vendored directory, at any depth", () => {
  for (const directory of ["node_modules", "cdk.out", ".build"]) {
    for (const path of Object.values(ECOSYSTEM_PATHS).flat(2)) {
      for (const parent of ["", "apps/web/"]) {
        const excluded = `${parent}${directory}/${path}`;
        assert.deepEqual(presentEcosystems([excluded]), ["github-actions"], excluded);
      }
    }
  }
  // Only a directory of exactly that name is one.
  assert.deepEqual(presentEcosystems(["my_node_modules/package.json"]), ["github-actions", "npm"]);
});

test("presentEcosystems counts no file whose name only contains a name it looks for", () => {
  for (const path of [
    "old-package.json",
    "package.json.bak",
    "package.json/README.md",
    "MyGemfile",
    "Gemfile.lock",
    "xCargo.toml",
    "Containerfile.dev",
    "my-build.gradle",
    "mysetup.py",
    "requirements.md",
    "main.tf.json",
    "dockerfile",
  ]) {
    assert.deepEqual(presentEcosystems([path]), ["github-actions"], path);
  }
});

test("renderDependabotYml renders each given ecosystem's entry the same whichever others it is given", () => {
  const render = (ecosystems) =>
    renderDependabotYml(
      readAssetText("dependabot.yml"),
      readAssetText("ecosystem-block.yml"),
      CTX,
      ecosystems,
      { dependabotIgnore: ["left-pad"], dependabotCooldownExclude: ["@acme/*"] },
      ["/"],
    );
  const all = render(DEPENDABOT_ECOSYSTEMS);
  for (const eco of DEPENDABOT_ECOSYSTEMS) {
    const one = render([eco]);
    assert.equal(one.match(/package-ecosystem:/g).length, 1, eco);
    assert.equal(blockFor(one, eco).trimEnd(), blockFor(all, eco).trimEnd(), eco);
  }
});

test("renderDependabotYml expands one block per given ecosystem, in order, no tokens", () => {
  const out = renderDependabotYml(
    readAssetText("dependabot.yml"),
    readAssetText("ecosystem-block.yml"),
    CTX,
    DEPENDABOT_ECOSYSTEMS,
  );
  assert.doesNotThrow(() => assertNoUnresolvedTokens(out, "dependabot.yml"));

  // One package-ecosystem line per ecosystem.
  const ecoLines = out.split("\n").filter((l) => l.includes("package-ecosystem:"));
  assert.equal(ecoLines.length, DEPENDABOT_ECOSYSTEMS.length);

  // Rendered in the sorted order of DEPENDABOT_ECOSYSTEMS.
  const order = ecoLines.map((l) => l.match(/"([^"]+)"/)[1]);
  assert.deepEqual(order, [...DEPENDABOT_ECOSYSTEMS]);
});

test("npm block gets the rich tier (versioning-strategy + semver cooldown tiers)", () => {
  const out = renderDependabotYml(
    readAssetText("dependabot.yml"),
    readAssetText("ecosystem-block.yml"),
    CTX,
    DEPENDABOT_ECOSYSTEMS,
  );
  const npm = blockFor(out, "npm");
  assert.match(npm, /directories:/);
  assert.match(npm, /- "\*\*\/\*"/);
  assert.match(npm, /interval: "daily"/);
  assert.match(npm, /versioning-strategy: increase/);
  assert.match(npm, /semver-major-days: 14/);
  assert.match(npm, /semver-minor-days: 7/);
  assert.match(npm, /semver-patch-days: 7/);
  assert.match(npm, /default-days: 7/);
});

test("github-actions block: singular directory, daily, no versioning-strategy, default-days only", () => {
  const out = renderDependabotYml(
    readAssetText("dependabot.yml"),
    readAssetText("ecosystem-block.yml"),
    CTX,
    DEPENDABOT_ECOSYSTEMS,
  );
  const gha = blockFor(out, "github-actions");
  assert.match(gha, /directory: "\/"/);
  assert.doesNotMatch(gha, /directories:/);
  assert.match(gha, /interval: "daily"/);
  assert.doesNotMatch(gha, /versioning-strategy/);
  assert.doesNotMatch(gha, /semver-major-days/);
  assert.match(gha, /default-days: 7/);
});

const SEMVER_MAJOR_IGNORE =
  '    open-pull-requests-limit: 10\n    ignore:\n      - dependency-name: "*"\n        update-types:\n          - "version-update:semver-major"\n    groups:\n';

test("github-actions block takes semver-major updates: no ignore entry, no line left where it was", () => {
  const out = renderDependabotYml(
    readAssetText("dependabot.yml"),
    readAssetText("ecosystem-block.yml"),
    CTX,
    DEPENDABOT_ECOSYSTEMS,
  );
  const gha = blockFor(out, "github-actions");
  assert.doesNotMatch(gha, /ignore:/);
  assert.doesNotMatch(gha, /version-update:semver-major/);
  assert.ok(
    gha.includes("    open-pull-requests-limit: 10\n    groups:\n"),
    "groups: follows open-pull-requests-limit directly",
  );
});

test("npm and docker blocks keep the semver-major ignore entry", () => {
  const out = renderDependabotYml(
    readAssetText("dependabot.yml"),
    readAssetText("ecosystem-block.yml"),
    CTX,
    DEPENDABOT_ECOSYSTEMS,
  );
  for (const eco of ["npm", "docker"]) {
    const block = blockFor(out, eco);
    assert.match(block, /version-update:semver-major/);
    assert.ok(block.includes(SEMVER_MAJOR_IGNORE), `${eco} ignore entry`);
  }
});

test("other-class (docker) block: recursing directory, daily, no versioning-strategy, default-days only", () => {
  const out = renderDependabotYml(
    readAssetText("dependabot.yml"),
    readAssetText("ecosystem-block.yml"),
    CTX,
    DEPENDABOT_ECOSYSTEMS,
  );
  const docker = blockFor(out, "docker");
  assert.match(docker, /directories:/);
  assert.match(docker, /- "\*\*\/\*"/);
  assert.match(docker, /interval: "daily"/);
  assert.doesNotMatch(docker, /versioning-strategy/);
  assert.doesNotMatch(docker, /semver-major-days/);
  assert.match(docker, /default-days: 7/);
});

test("empty-block collapse leaves no whitespace-only line where versioning-strategy was dropped", () => {
  const out = renderDependabotYml(
    readAssetText("dependabot.yml"),
    readAssetText("ecosystem-block.yml"),
    CTX,
    DEPENDABOT_ECOSYSTEMS,
  );
  // No line is whitespace-only (spaces/tabs with nothing else). Blank
  // separator lines between blocks are fully empty (length 0), not
  // whitespace-only.
  const whitespaceOnly = out.split("\n").filter((l) => l.length > 0 && l.trim() === "");
  assert.deepEqual(whitespaceOnly, []);
});

test("render is deterministic (byte-for-byte stable across two renders)", () => {
  const a = renderDependabotYml(
    readAssetText("dependabot.yml"),
    readAssetText("ecosystem-block.yml"),
    CTX,
    DEPENDABOT_ECOSYSTEMS,
  );
  const b = renderDependabotYml(
    readAssetText("dependabot.yml"),
    readAssetText("ecosystem-block.yml"),
    CTX,
    DEPENDABOT_ECOSYSTEMS,
  );
  assert.equal(a, b);
});

test("rendered output ends with exactly one trailing newline, no trailing blank line", () => {
  const out = renderDependabotYml(
    readAssetText("dependabot.yml"),
    readAssetText("ecosystem-block.yml"),
    CTX,
    DEPENDABOT_ECOSYSTEMS,
  );
  // Exactly one `\n` terminator — not zero (missing) and not two-or-more
  // (a trailing blank line), which would previously slip in because the
  // source assets' own trailing newline survived into each rendered
  // ecosystem block. Also asserted between every pair of adjacent
  // `package-ecosystem:` blocks, not just at the very end.
  assert.match(out, /[^\n]\n$/);
  assert.doesNotMatch(out, /\n\n$/);
});

// The exact block indentation the rendered `groups:` map must carry:
// group keys at 6 spaces (siblings of `*-minor-and-patch`/`*-security`),
// `patterns:` at 8, list items at 10. `groups:` itself sits at 4 spaces.
// Wrong indentation here is invalid/misnested YAML that Dependabot
// silently rejects at config-parse time on every managed repo — the
// exact failure mode these tests exist to catch, so every assertion
// below is indentation-preserving, not `.trim()`-based.
const GROUP_KEY_INDENT = "      "; // 6 spaces
const PATTERNS_INDENT = "        "; // 8 spaces
const LIST_ITEM_INDENT = "          "; // 10 spaces

/**
 * Build the expected verbatim block for a given ecosystem: the
 * `__NAMED_GROUPS_BLOCK__` placeholder line carries `GROUP_KEY_INDENT`
 * (6 spaces, matching `assets/ecosystem-block.yml`), which becomes the
 * indent NAMED_DEPENDABOT_GROUPS's first line ("codeql-action:")
 * receives via `substituteBlockLine`. Continuation lines in the
 * constant already carry their own absolute indent, so this is just
 * the constant with the placeholder's indent prepended to line 1.
 */
function expectedNamedGroupsBlock() {
  const lines = NAMED_DEPENDABOT_GROUPS.split("\n");
  return lines.map((l, i) => (i === 0 ? GROUP_KEY_INDENT + l : l)).join("\n");
}

test("NAMED_DEPENDABOT_GROUPS export matches the rendered content verbatim, indentation intact, across npm + docker + github-actions (issue #36)", () => {
  const out = renderDependabotYml(
    readAssetText("dependabot.yml"),
    readAssetText("ecosystem-block.yml"),
    CTX,
    DEPENDABOT_ECOSYSTEMS,
  );
  const expected = expectedNamedGroupsBlock();
  for (const eco of ["npm", "docker", "github-actions"]) {
    const block = blockFor(out, eco);
    // Contiguous, indentation-preserving substring match — not a
    // per-line `.trim()`-then-`includes` check, which would pass even
    // if every line were mis-indented or reordered.
    assert.ok(
      block.includes(expected),
      `${eco} block does not contain the named-groups block verbatim ` +
        `(indentation intact); expected substring:\n${expected}\n\n` +
        `actual block:\n${block}`,
    );
  }
});

test("every ecosystem block carries the full named-group registry at the pinned indentation (issue #36)", () => {
  const out = renderDependabotYml(
    readAssetText("dependabot.yml"),
    readAssetText("ecosystem-block.yml"),
    CTX,
    DEPENDABOT_ECOSYSTEMS,
  );
  const expectedGroupNames = [
    "codeql-action",
    "aws-cdk",
    "vite-toolchain",
    "fastapi-stack",
    "sqlalchemy-stack",
    "auth-stack",
    "aws-sdk",
    "test-stack",
  ];
  for (const eco of DEPENDABOT_ECOSYSTEMS) {
    const block = blockFor(out, eco);
    for (const name of expectedGroupNames) {
      // Pinned to exactly GROUP_KEY_INDENT (6 spaces) — a group rendered
      // one level too shallow or too deep (invalid/misnested YAML) must
      // fail this assertion, unlike a `\s+` regex which matches any
      // indentation.
      assert.match(
        block,
        new RegExp(`^${GROUP_KEY_INDENT}${name}:$`, "m"),
        `${eco} block missing named group ${name} at ${GROUP_KEY_INDENT.length}-space indent`,
      );
    }
    // Structural assertion pinned to the exact indentation at each
    // level, not `\s*`/`\s+` (which is indentation-blind and would
    // match the same three lines at any depth).
    const codeqlBlock =
      `${GROUP_KEY_INDENT}codeql-action:\n` +
      `${PATTERNS_INDENT}patterns:\n` +
      `${LIST_ITEM_INDENT}- "github/codeql-action/*"`;
    assert.ok(
      block.includes(codeqlBlock),
      `${eco}: codeql-action group not found at pinned indentation`,
    );
  }
});

test("named groups precede the *-minor-and-patch catch-all (first-match-wins precedence)", () => {
  const out = renderDependabotYml(
    readAssetText("dependabot.yml"),
    readAssetText("ecosystem-block.yml"),
    CTX,
    DEPENDABOT_ECOSYSTEMS,
  );
  for (const eco of DEPENDABOT_ECOSYSTEMS) {
    const block = blockFor(out, eco);
    const codeqlIdx = block.indexOf(`${GROUP_KEY_INDENT}codeql-action:`);
    const catchAllIdx = block.indexOf(`${GROUP_KEY_INDENT}${eco}-minor-and-patch:`);
    assert.notEqual(codeqlIdx, -1, `${eco} missing codeql-action group`);
    assert.notEqual(catchAllIdx, -1, `${eco} missing minor-and-patch group`);
    assert.ok(
      codeqlIdx < catchAllIdx,
      `${eco}: named groups must precede the minor-and-patch catch-all`,
    );
  }
});

test("docker block also receives the full named-group union, indentation intact (uniform shipping, not excluded)", () => {
  const out = renderDependabotYml(
    readAssetText("dependabot.yml"),
    readAssetText("ecosystem-block.yml"),
    CTX,
    DEPENDABOT_ECOSYSTEMS,
  );
  const docker = blockFor(out, "docker");
  assert.match(docker, new RegExp(`^${GROUP_KEY_INDENT}aws-cdk:$`, "m"));
  assert.match(docker, new RegExp(`^${GROUP_KEY_INDENT}fastapi-stack:$`, "m"));
  assert.match(docker, new RegExp(`^${GROUP_KEY_INDENT}docker-minor-and-patch:$`, "m"));
  // Full verbatim contiguous block, same as the npm/docker/github-actions
  // check above — belt-and-suspenders for docker specifically, since
  // docker is the "other"-class ecosystem the reviewer called out by
  // name as under-covered by bare unanchored substring matches.
  assert.ok(docker.includes(expectedNamedGroupsBlock()));
});

// Issue #88: the named-group registry is a per-org input with the baked
// TheVoskamps set as the default. The default path must stay
// byte-identical to the pre-#88 render; the override path must render
// the org's own registry in the same shape and at the same position.

test("NAMED_DEPENDABOT_GROUPS is exactly the rendered default registry (issue #88)", () => {
  assert.equal(renderNamedGroupsBlock(DEFAULT_NAMED_DEPENDABOT_GROUPS), NAMED_DEPENDABOT_GROUPS);
  // The default registry's group order is the rendered order.
  assert.deepEqual(Object.keys(DEFAULT_NAMED_DEPENDABOT_GROUPS), [
    "codeql-action",
    "aws-cdk",
    "vite-toolchain",
    "fastapi-stack",
    "sqlalchemy-stack",
    "auth-stack",
    "aws-sdk",
    "test-stack",
  ]);
});

test("renderDependabotYml with no options, {} options, or the default registry renders byte-identical output (issue #88)", () => {
  const args = [
    readAssetText("dependabot.yml"),
    readAssetText("ecosystem-block.yml"),
    CTX,
    DEPENDABOT_ECOSYSTEMS,
  ];
  const bare = renderDependabotYml(...args);
  const empty = renderDependabotYml(...args, {});
  const explicit = renderDependabotYml(...args, {
    namedDependabotGroups: DEFAULT_NAMED_DEPENDABOT_GROUPS,
  });
  assert.equal(empty, bare);
  assert.equal(explicit, bare);
});

const ORG_GROUPS = {
  "acme-sdk": ["@acme/*", "acme-core"],
  "django-stack": ["django", "django-*"],
};

test("an org-supplied registry replaces the default in every ecosystem block, indentation intact, ahead of the catch-all (issue #88)", () => {
  const out = renderDependabotYml(
    readAssetText("dependabot.yml"),
    readAssetText("ecosystem-block.yml"),
    CTX,
    DEPENDABOT_ECOSYSTEMS,
    { namedDependabotGroups: ORG_GROUPS },
  );
  assert.doesNotThrow(() => assertNoUnresolvedTokens(out, "dependabot.yml"));
  const expected =
    `${GROUP_KEY_INDENT}acme-sdk:\n` +
    `${PATTERNS_INDENT}patterns:\n` +
    `${LIST_ITEM_INDENT}- "@acme/*"\n` +
    `${LIST_ITEM_INDENT}- "acme-core"\n` +
    `${GROUP_KEY_INDENT}django-stack:\n` +
    `${PATTERNS_INDENT}patterns:\n` +
    `${LIST_ITEM_INDENT}- "django"\n` +
    `${LIST_ITEM_INDENT}- "django-*"`;
  for (const eco of DEPENDABOT_ECOSYSTEMS) {
    const block = blockFor(out, eco);
    assert.ok(block.includes(expected), `${eco}: org registry not rendered verbatim`);
    // The default registry is gone — replaced, not appended to.
    assert.doesNotMatch(block, /codeql-action:/, `${eco}: default group leaked`);
    // Precedence preserved: the org's groups precede the catch-all.
    const firstIdx = block.indexOf(`${GROUP_KEY_INDENT}acme-sdk:`);
    const catchAllIdx = block.indexOf(`${GROUP_KEY_INDENT}${eco}-minor-and-patch:`);
    assert.ok(
      firstIdx !== -1 && catchAllIdx !== -1 && firstIdx < catchAllIdx,
      `${eco}: precedence`,
    );
  }
});

test("an empty org registry drops the named-groups line entirely, leaving no whitespace-only line (issue #88)", () => {
  const out = renderDependabotYml(
    readAssetText("dependabot.yml"),
    readAssetText("ecosystem-block.yml"),
    CTX,
    DEPENDABOT_ECOSYSTEMS,
    { namedDependabotGroups: {} },
  );
  assert.doesNotThrow(() => assertNoUnresolvedTokens(out, "dependabot.yml"));
  assert.doesNotMatch(out, /codeql-action:/);
  const whitespaceOnly = out.split("\n").filter((l) => l.length > 0 && l.trim() === "");
  assert.deepEqual(whitespaceOnly, []);
  for (const eco of DEPENDABOT_ECOSYSTEMS) {
    const block = blockFor(out, eco);
    // `groups:` is immediately followed by the catch-all.
    assert.match(
      block,
      new RegExp(`^    groups:\\n${GROUP_KEY_INDENT}${eco}-minor-and-patch:$`, "m"),
    );
  }
});

test("renderNamedGroupsBlock rejects a group with an empty pattern list rather than emitting a valueless patterns: key (issue #88)", () => {
  assert.throws(
    () => renderNamedGroupsBlock({ "codeql-action": ["github/codeql-action/*"], "empty-one": [] }),
    /empty pattern list: empty-one/,
  );
  // The failure surfaces through the composite render too — no partial output.
  assert.throws(
    () =>
      renderDependabotYml(
        readAssetText("dependabot.yml"),
        readAssetText("ecosystem-block.yml"),
        CTX,
        DEPENDABOT_ECOSYSTEMS,
        { namedDependabotGroups: { "empty-one": [] } },
      ),
    /empty pattern list: empty-one/,
  );
  // Every offending group is named, and a non-empty registry still renders.
  assert.throws(
    () => renderNamedGroupsBlock({ a: [], b: ["x"], c: [] }),
    /empty pattern list: a, c/,
  );
  assert.doesNotMatch(renderNamedGroupsBlock({ b: ["x"] }), /patterns:\n(?!\s+- )/);
});

test("target-branch reflects the per-repo default branch", () => {
  const out = renderDependabotYml(
    readAssetText("dependabot.yml"),
    readAssetText("ecosystem-block.yml"),
    { org: "O", repo: "r", defaultBranch: "trunk" },
    DEPENDABOT_ECOSYSTEMS,
  );
  assert.match(out, /target-branch: "trunk"/);
  assert.doesNotMatch(out, /target-branch: "main"/);
});

test("renderPrAutomationTemplate resolves all fixed constants, per-repo tokens, and __BOT_SLUG__ with no unresolved placeholders", () => {
  for (const name of [
    "auto-enable-automerge.yml",
    "auto-rebase-prs.yml",
    "tag-on-version-merge.yml",
    "version-pr.yml",
  ]) {
    const out = renderPrAutomationTemplate(readAssetText(name), CTX);
    assert.doesNotThrow(() => assertNoUnresolvedTokens(out, name));
  }
});

test("renderPrAutomationTemplate substitutes each fixed constant to its pinned value", () => {
  // No single template carries every fixed constant: auto-rebase-prs.yml
  // owns the sweep-side ones (__REQUIRED_CHECK_WORKFLOW__,
  // __INSTALL_GATE_WORKFLOW__, __INSTALL_GATE_CHECK__,
  // __REST_MERGE_METHOD__) and auto-enable-automerge.yml owns the
  // native-auto-merge one (__MERGE_METHOD__). Assert over the UNION so
  // every constant is exercised by whichever template uses it, and
  // assert the union is complete so a constant that falls out of BOTH
  // templates cannot go unnoticed.
  const names = ["auto-rebase-prs.yml", "auto-enable-automerge.yml"];
  const covered = new Set();
  for (const name of names) {
    const template = readAssetText(name);
    const out = renderPrAutomationTemplate(template, CTX);
    for (const [token, value] of Object.entries(PR_AUTOMATION_CONSTANTS)) {
      if (!template.includes(token)) continue;
      covered.add(token);
      assert.equal(out.includes(token), false, `${token} left unresolved in ${name}`);
      assert.equal(out.includes(value), true, `${value} not found in ${name} output`);
    }
  }
  for (const token of Object.keys(PR_AUTOMATION_CONSTANTS)) {
    assert.ok(covered.has(token), `${token} is used by neither PR-automation template`);
  }
});

// Issue #89: the App-identity slice is a per-org input; the contract
// constants are not. The default identity must render the baked
// TheVoskamps App; an org identity must replace every identity token and
// nothing else.

const IDENTITY_TOKENS = [
  "__APP_NAME__",
  "__APP_CLIENT_ID_SECRET__",
  "__APP_PRIVATE_KEY_SECRET__",
  "__BOT_SLUG__",
];

test("PR_AUTOMATION_CONSTANTS carries only the org-agnostic contract constants; the identity slice lives in PrAutomationIdentity (issue #89)", () => {
  assert.deepEqual(Object.keys(PR_AUTOMATION_CONSTANTS).sort(), [
    "__DO_NOT_MERGE_LABEL__",
    "__INSTALL_GATE_CHECK__",
    "__INSTALL_GATE_WORKFLOW__",
    "__MERGE_METHOD__",
    "__REQUIRED_CHECK_WORKFLOW__",
    "__REST_MERGE_METHOD__",
  ]);
  for (const token of IDENTITY_TOKENS) {
    assert.equal(token in PR_AUTOMATION_CONSTANTS, false, `${token} must not be a fixed constant`);
  }
  assert.deepEqual(
    Object.keys(prAutomationIdentityTokens(DEFAULT_PR_AUTOMATION_IDENTITY)).sort(),
    [...IDENTITY_TOKENS].sort(),
  );
  // Every identity token is used by at least one template — a token
  // neither template carries would be dead surface here.
  const templates = ["auto-rebase-prs.yml", "auto-enable-automerge.yml"].map(readAssetText);
  for (const token of IDENTITY_TOKENS) {
    assert.ok(
      templates.some((t) => t.includes(token)),
      `${token} used by neither template`,
    );
  }
});

test("renderPrAutomationTemplate with no options, {} options, or the default identity renders byte-identical output, and that output is the default identity (issue #89)", () => {
  for (const name of [
    "auto-rebase-prs.yml",
    "auto-enable-automerge.yml",
    "tag-on-version-merge.yml",
    "version-pr.yml",
  ]) {
    const template = readAssetText(name);
    const bare = renderPrAutomationTemplate(template, CTX);
    assert.equal(renderPrAutomationTemplate(template, CTX, {}), bare);
    assert.equal(
      renderPrAutomationTemplate(template, CTX, {
        prAutomationIdentity: DEFAULT_PR_AUTOMATION_IDENTITY,
      }),
      bare,
    );
    // The baked default identity, verbatim.
    if (template.includes("__APP_NAME__")) {
      assert.match(bare, /thevoskamps-pr-automations/);
    }
    assert.match(bare, /secrets\.AUTOMERGE_APP_CLIENT_ID/);
    assert.match(bare, /secrets\.AUTOMERGE_APP_PRIVATE_KEY/);
    for (const token of IDENTITY_TOKENS) {
      assert.equal(bare.includes(token), false, `${token} unresolved in ${name}`);
    }
  }
  const rebase = renderPrAutomationTemplate(readAssetText("auto-rebase-prs.yml"), CTX);
  assert.match(rebase, /git config user\.name "example-auto-rebase\[bot\]"/);
});

const ORG_IDENTITY = {
  appName: "acme-pr-bot",
  appClientIdSecret: "ACME_BOT_APP_CLIENT_ID",
  appPrivateKeySecret: "ACME_BOT_APP_PRIVATE_KEY",
  botSlug: "acme-pr-bot[bot]",
};

test("an org-supplied identity replaces every identity token and leaves the contract constants untouched (issue #89)", () => {
  for (const name of [
    "auto-rebase-prs.yml",
    "auto-enable-automerge.yml",
    "tag-on-version-merge.yml",
    "version-pr.yml",
  ]) {
    const template = readAssetText(name);
    const out = renderPrAutomationTemplate(template, CTX, {
      prAutomationIdentity: ORG_IDENTITY,
    });
    assert.doesNotThrow(() => assertNoUnresolvedTokens(out, name));
    // Default identity is gone. (The template's own comment header
    // still names the example secrets and slug shape in prose, so the
    // assertions target the substituted sites, not bare words.)
    assert.doesNotMatch(out, /thevoskamps-pr-automations/);
    assert.doesNotMatch(out, /secrets\.AUTOMERGE_APP_CLIENT_ID/);
    assert.doesNotMatch(out, /secrets\.AUTOMERGE_APP_PRIVATE_KEY/);
    assert.doesNotMatch(out, /"example-auto-rebase\[bot\]/);
    // Org identity is in.
    if (template.includes("__APP_NAME__")) assert.match(out, /acme-pr-bot"/);
    assert.match(out, /secrets\.ACME_BOT_APP_CLIENT_ID/);
    assert.match(out, /secrets\.ACME_BOT_APP_PRIVATE_KEY/);
    // Contract constants render exactly as with the default identity.
    for (const [token, value] of Object.entries(PR_AUTOMATION_CONSTANTS)) {
      if (!template.includes(token)) continue;
      assert.equal(out.includes(value), true, `${value} missing from ${name}`);
    }
  }
  const rebase = renderPrAutomationTemplate(readAssetText("auto-rebase-prs.yml"), CTX, {
    prAutomationIdentity: ORG_IDENTITY,
  });
  assert.match(rebase, /git config user\.name "acme-pr-bot\[bot\]"/);
  assert.match(rebase, /git config user\.email "acme-pr-bot\[bot\]@users\.noreply\.github\.com"/);
});

test("botSlug is a pattern: per-repo tokens inside it resolve, so the default's __GH_REPO__ derivation still works for an org identity (issue #89)", () => {
  const out = renderPrAutomationTemplate(
    readAssetText("auto-rebase-prs.yml"),
    { org: "Acme", repo: "widgets", defaultBranch: "main" },
    { prAutomationIdentity: { ...ORG_IDENTITY, botSlug: "__GH_ORG__-__GH_REPO__-bot[bot]" } },
  );
  assert.match(out, /git config user\.name "Acme-widgets-bot\[bot\]"/);
  assert.doesNotThrow(() => assertNoUnresolvedTokens(out, "auto-rebase-prs.yml"));
});

test("a botSlug carrying an unknown token fails the unresolved-token assertion rather than shipping (issue #89)", () => {
  const out = renderPrAutomationTemplate(readAssetText("auto-rebase-prs.yml"), CTX, {
    prAutomationIdentity: { ...ORG_IDENTITY, botSlug: "__NOT_A_TOKEN__[bot]" },
  });
  assert.throws(() => assertNoUnresolvedTokens(out, "auto-rebase-prs.yml"), /__NOT_A_TOKEN__/);
});

test("renderPrAutomationTemplate interpolates __BOT_SLUG__ from the per-repo name", () => {
  const out = renderPrAutomationTemplate(readAssetText("auto-rebase-prs.yml"), {
    org: "O",
    repo: "widgets",
    defaultBranch: "main",
  });
  assert.match(out, /widgets-auto-rebase\[bot\]/);
  assert.doesNotMatch(out, /__BOT_SLUG__/);
});

test("renderPrAutomationTemplate renders the per-repo default branch", () => {
  const out = renderPrAutomationTemplate(readAssetText("auto-rebase-prs.yml"), {
    org: "O",
    repo: "r",
    defaultBranch: "trunk",
  });
  assert.match(out, /branches: \[trunk\]/);
});

const renderWithRegistries = (dependabotRegistries) =>
  renderDependabotYml(
    readAssetText("dependabot.yml"),
    readAssetText("ecosystem-block.yml"),
    CTX,
    DEPENDABOT_ECOSYSTEMS,
    { dependabotRegistries },
  );

const REGISTRIES = {
  "npm-b": { type: "npm-registry", url: "https://b.example", "replaces-base": true },
  maven: { type: "maven-repository", url: "https://m.example", token: "${{secrets.MVN}}" },
  "npm-a": { type: "npm-registry", url: "https://a.example", "replaces-base": false },
};

test("dependabot-registries renders a top-level registries: block before updates:, in config order, names, field names and strings quoted and booleans bare", () => {
  const out = renderWithRegistries(REGISTRIES);
  assert.doesNotThrow(() => assertNoUnresolvedTokens(out, "dependabot.yml"));
  assert.ok(
    out.startsWith(
      "version: 2\n" +
        "registries:\n" +
        '  "npm-b":\n' +
        '    "type": "npm-registry"\n' +
        '    "url": "https://b.example"\n' +
        '    "replaces-base": true\n' +
        '  "maven":\n' +
        '    "type": "maven-repository"\n' +
        '    "url": "https://m.example"\n' +
        '    "token": "${{secrets.MVN}}"\n' +
        '  "npm-a":\n' +
        '    "type": "npm-registry"\n' +
        '    "url": "https://a.example"\n' +
        '    "replaces-base": false\n' +
        "updates:\n",
    ),
    out.slice(0, 600),
  );
});

test("a registry named as a canonical integer renders first, in the top-level block and in an ecosystem's list", () => {
  const out = renderWithRegistries({
    named: { type: "npm-registry", url: "https://n.example" },
    123: { type: "npm-registry", url: "https://i.example" },
  });
  const names = out
    .split("\n")
    .filter((l) => /^ {2}"/.test(l))
    .map((l) => l.trim());
  assert.deepEqual(names, ['"123":', '"named":']);
  assert.ok(
    blockFor(out, "npm").includes('    registries:\n      - "123"\n      - "named"\n'),
    blockFor(out, "npm"),
  );
});

test("canonical-integer registry names render first in ascending numeric order at any size, then the rest in config order", () => {
  const registry = (name) => `"${name}": { "type": "npm-registry", "url": "https://x.example" }`;
  const config = ["b", "4294967295", "05", "5", "18446744073709551616", "4294967294"];
  const out = renderWithRegistries(JSON.parse(`{${config.map(registry).join(", ")}}`));
  const expected = ["5", "4294967294", "4294967295", "18446744073709551616", "b", "05"];
  const names = out
    .split("\n")
    .filter((l) => /^ {2}"/.test(l))
    .map((l) => l.trim());
  assert.deepEqual(
    names,
    expected.map((n) => `"${n}":`),
  );
  const list = ["    registries:", ...expected.map((n) => `      - "${n}"`)].join("\n");
  assert.ok(blockFor(out, "npm").includes(`${list}\n`), blockFor(out, "npm"));
});

/**
 * Decode a rendered double-quoted scalar. YAML's double-quoted style
 * accepts every escape JSON's string syntax has, with the same meaning,
 * so a scalar JSON.parse decodes is the string a YAML parser reads.
 */
const decodeScalar = (scalar) => JSON.parse(scalar);

test("a registry value, name and field name, and a dependabot-ignore pattern, render verbatim whatever __…__ run they hold", () => {
  const value = 'a"b\\c #d __GH_REPO__ __GH_ORG__ __DEFAULT_BRANCH__';
  const out = renderDependabotYml(
    readAssetText("dependabot.yml"),
    readAssetText("ecosystem-block.yml"),
    CTX,
    DEPENDABOT_ECOSYSTEMS,
    {
      dependabotRegistries: {
        reg__GH_REPO__: {
          type: "npm-registry",
          token: "${{secrets.MY__NPM__TOKEN}}",
          "x-field": value,
        },
      },
      dependabotIgnore: ["@acme__GH_ORG__/*"],
    },
  );
  const line = (re) => {
    const m = out.match(re);
    assert.ok(m, `${re} in\n${out.slice(0, 600)}`);
    return m[1];
  };
  assert.equal(decodeScalar(line(/^ {4}"x-field": (".*")$/m)), value);
  assert.equal(decodeScalar(line(/^ {4}"token": (".*")$/m)), "${{secrets.MY__NPM__TOKEN}}");
  assert.equal(decodeScalar(line(/^ {2}(".*"):$/m)), "reg__GH_REPO__");
  assert.match(blockFor(out, "npm"), /^ {6}- "reg__GH_REPO__"$/m);
  for (const eco of DEPENDABOT_ECOSYSTEMS) {
    const block = blockFor(out, eco);
    assert.match(block, /^ {6}- dependency-name: "@acme__GH_ORG__\/\*"$/m, eco);
    assert.match(block, /^ {10}- "@acme__GH_ORG__\/\*"$/m, eco);
  }
  assert.doesNotMatch(out, /\0/);
});

test("a repo's npm directories replace the npm block's list and no other block's", () => {
  const render = (npmDirectories) =>
    renderDependabotYml(
      readAssetText("dependabot.yml"),
      readAssetText("ecosystem-block.yml"),
      CTX,
      DEPENDABOT_ECOSYSTEMS,
      {},
      npmDirectories,
    );
  const hostile = 'a"b\\c #d __GH_REPO__ __BOGUS__\n- x: \u007f\u0085\u2028';
  const out = render(["/", hostile]);
  const list = blockFor(out, "npm").match(/^ {4}directories:\n((?: {6}- .*\n)+)/m)[1];
  assert.deepEqual(
    list
      .trimEnd()
      .split("\n")
      .map((l) => decodeScalar(l.slice("      - ".length))),
    ["/", hostile],
  );
  // YAML reads these as line breaks or refuses them unescaped.
  assert.doesNotMatch(out, /[\u007f\u0085\u2028]/);
  const standard = render(undefined);
  for (const eco of DEPENDABOT_ECOSYSTEMS.filter((e) => e !== "npm")) {
    assert.equal(blockFor(out, eco), blockFor(standard, eco), eco);
  }
  assert.equal(
    blockFor(out, "npm").replace(list, '      - "**/*"\n'),
    blockFor(standard, "npm"),
    "the rest of the npm block is unchanged",
  );
});

test("a template token left unresolved still fails the dependabot.yml render", () => {
  assert.throws(
    () =>
      renderDependabotYml(
        readAssetText("dependabot.yml"),
        readAssetText("ecosystem-block.yml").replace(
          "open-pull-requests-limit: 10",
          "open-pull-requests-limit: __BOGUS__",
        ),
        CTX,
        DEPENDABOT_ECOSYSTEMS,
        { dependabotRegistries: REGISTRIES },
      ),
    /Template \.github\/dependabot\.yml has unresolved placeholder\(s\).*__BOGUS__/,
  );
});

test("a registry field name YAML would otherwise misread renders as a quoted key", () => {
  const out = renderWithRegistries({
    p: { type: "python-index", "url: #x": "https://p.example" },
  });
  assert.match(out, /^ {4}"url: #x": "https:\/\/p\.example"$/m);
});

test("each ecosystem block lists, right after target-branch:, exactly the registries serving it, in config order", () => {
  const out = renderWithRegistries(REGISTRIES);
  const expected = {
    npm: ["npm-b", "npm-a"],
    gradle: ["maven"],
    maven: ["maven"],
  };
  for (const eco of DEPENDABOT_ECOSYSTEMS) {
    const block = blockFor(out, eco);
    const names = expected[eco];
    if (names === undefined) {
      assert.doesNotMatch(block, /registries:/, eco);
      continue;
    }
    const list = ["    registries:", ...names.map((n) => `      - "${n}"`)].join("\n");
    assert.ok(block.includes(`    target-branch: "main"\n${list}\n    schedule:\n`), eco);
  }
});

test("registry names such as true and 123 render quoted, as keys and as list items", () => {
  const out = renderWithRegistries({
    true: { type: "python-index", url: "https://p.example" },
    123: { type: "python-index", url: "https://q.example" },
  });
  assert.match(out, /^ {2}"true":$/m);
  assert.match(out, /^ {2}"123":$/m);
  const pip = blockFor(out, "pip");
  assert.match(pip, /^ {6}- "true"$/m);
  assert.match(pip, /^ {6}- "123"$/m);
});

test("dependabot-registries absent or {} renders byte-identical to the templates without the registry placeholders", () => {
  assert.match(readAssetText("dependabot.yml"), /^__REGISTRIES_BLOCK__$/m);
  assert.match(readAssetText("ecosystem-block.yml"), /^ {4}__REGISTRIES_LIST_BLOCK__$/m);
  const before = renderDependabotYml(
    readAssetText("dependabot.yml").replace("__REGISTRIES_BLOCK__\n", ""),
    readAssetText("ecosystem-block.yml").replace("    __REGISTRIES_LIST_BLOCK__\n", ""),
    CTX,
    DEPENDABOT_ECOSYSTEMS,
  );
  const absent = renderDependabotYml(
    readAssetText("dependabot.yml"),
    readAssetText("ecosystem-block.yml"),
    CTX,
    DEPENDABOT_ECOSYSTEMS,
  );
  assert.equal(absent, before);
  assert.equal(renderWithRegistries({}), absent);
  assert.doesNotMatch(absent, /registries/);
});

const IGNORE = ["@acme/*", "acme-core"];

const renderWithIgnore = (options) =>
  renderDependabotYml(
    readAssetText("dependabot.yml"),
    readAssetText("ecosystem-block.yml"),
    CTX,
    DEPENDABOT_ECOSYSTEMS,
    options,
  );

/** The lines of a block's `ignore:` list, `ignore:` itself excluded. */
function ignoreLines(block) {
  const lines = block.split("\n");
  const start = lines.indexOf("    ignore:");
  if (start === -1) return undefined;
  let end = start + 1;
  while (end < lines.length && lines[end].startsWith("      ")) end++;
  return lines.slice(start + 1, end);
}

test("dependabot-ignore appends one dependency-name-only entry per pattern after the semver-major entry", () => {
  const out = renderWithIgnore({ dependabotIgnore: IGNORE });
  assert.doesNotThrow(() => assertNoUnresolvedTokens(out, "dependabot.yml"));
  for (const eco of DEPENDABOT_ECOSYSTEMS) {
    const patterns = ['      - dependency-name: "@acme/*"', '      - dependency-name: "acme-core"'];
    const expected =
      eco === "github-actions"
        ? patterns
        : [
            '      - dependency-name: "*"',
            "        update-types:",
            '          - "version-update:semver-major"',
            ...patterns,
          ];
    assert.deepEqual(ignoreLines(blockFor(out, eco)), expected, eco);
  }
});

/** The names of an ecosystem's catch-all groups, in rendered order. */
const catchAllsOf = (eco) => [
  `${eco}-minor-and-patch`,
  ...(eco === "github-actions" ? ["github-actions-major"] : []),
  `${eco}-security`,
];

test("dependabot-ignore excludes each pattern from every group in every ecosystem block", () => {
  const exclude = ["        exclude-patterns:", '          - "@acme/*"', '          - "acme-core"'];
  for (const namedDependabotGroups of [undefined, { "django-stack": ["django", "django-*"] }, {}]) {
    const out = renderWithIgnore({ dependabotIgnore: IGNORE, namedDependabotGroups });
    const groups = Object.keys(namedDependabotGroups ?? DEFAULT_NAMED_DEPENDABOT_GROUPS);
    for (const eco of DEPENDABOT_ECOSYSTEMS) {
      const lines = blockFor(out, eco).split("\n");
      const groupStarts = lines.flatMap((l, i) => (/^ {6}\S.*:$/.test(l) ? [i] : []));
      const groupNames = groupStarts.map((i) => lines[i].trim().slice(0, -1));
      assert.deepEqual(groupNames, [...groups, ...catchAllsOf(eco)], `${eco} groups`);
      for (const [n, start] of groupStarts.entries()) {
        const end = groupStarts[n + 1] ?? lines.length;
        const body = lines.slice(start + 1, end);
        const at = body.indexOf(exclude[0]);
        assert.notEqual(at, -1, `${eco} ${groupNames[n]} has exclude-patterns`);
        assert.deepEqual(body.slice(at, at + exclude.length), exclude, `${eco} ${groupNames[n]}`);
      }
    }
  }
});

test("renderDependabotYml rejects a repeated or named-group dependabot-ignore pattern with parseOrgConfig's message", () => {
  const cases = [
    [{ dependabotIgnore: ["x", "x"] }, { "dependabot-ignore": ["x", "x"] }],
    [{ dependabotIgnore: ["vite"] }, { "dependabot-ignore": ["vite"] }],
    [
      { dependabotIgnore: ["django"], namedDependabotGroups: { d: ["django"] } },
      { "dependabot-ignore": ["django"], "named-dependabot-groups": { d: ["django"] } },
    ],
  ];
  for (const [options, config] of cases) {
    let parseMessage;
    assert.throws(
      () => parseOrgConfig(JSON.stringify(config)),
      (err) => {
        parseMessage = err.message;
        return true;
      },
    );
    assert.throws(
      () => renderWithIgnore(options),
      (err) => err.message === parseMessage,
    );
    assert.match(parseMessage, /"dependabot-ignore"/);
  }
});

test("dependabot-ignore absent renders byte-identical to the templates without its placeholder", () => {
  assert.match(readAssetText("ecosystem-block.yml"), /^ {8}__EXCLUDE_PATTERNS_BLOCK__$/m);
  const before = renderDependabotYml(
    readAssetText("dependabot.yml"),
    readAssetText("ecosystem-block.yml").replaceAll("        __EXCLUDE_PATTERNS_BLOCK__\n", ""),
    CTX,
    DEPENDABOT_ECOSYSTEMS,
  );
  assert.equal(renderWithIgnore({}), before);
  assert.equal(renderWithIgnore(undefined), before);
  assert.doesNotMatch(before, /exclude-patterns/);
});

const renderWith = (options, ctx = CTX) =>
  renderDependabotYml(
    readAssetText("dependabot.yml"),
    readAssetText("ecosystem-block.yml"),
    ctx,
    DEPENDABOT_ECOSYSTEMS,
    options,
  );

/** The names of a block's groups, in rendered order. */
const groupNamesOf = (block) =>
  block
    .split("\n")
    .filter((l) => /^ {6}\S.*:$/.test(l))
    .map((l) => l.trim().slice(0, -1));

/** The lines of one group in a block, its name line excluded. */
function groupLines(block, name) {
  const lines = block.split("\n");
  const start = lines.indexOf(`      ${name}:`);
  assert.notEqual(start, -1, `${name} in\n${block}`);
  let end = start + 1;
  while (end < lines.length && lines[end].startsWith("        ")) end++;
  return lines.slice(start + 1, end);
}

/** The message `fn` throws. */
function messageOf(fn) {
  let message;
  assert.throws(fn, (err) => {
    message = err.message;
    return true;
  });
  return message;
}

test("dependabot-cooldown-exclude renders its patterns, in order and verbatim, as exclude: in every cooldown: block", () => {
  const out = renderWith({
    dependabotCooldownExclude: ["@example-org/*", "a__FOO__", "__GH_REPO__-x"],
  });
  for (const eco of DEPENDABOT_ECOSYSTEMS) {
    const tiers = ["npm", "pip"].includes(eco)
      ? "      semver-major-days: 14\n      semver-minor-days: 7\n      semver-patch-days: 7\n"
      : "";
    const block = blockFor(out, eco);
    assert.ok(
      block.includes(
        `    cooldown:\n${tiers}      default-days: 7\n      exclude:\n` +
          '        - "@example-org/*"\n        - "a__FOO__"\n        - "__GH_REPO__-x"\n' +
          "    open-pull-requests-limit: 10\n",
      ),
      block,
    );
  }
  assert.doesNotMatch(renderWith({}), /^ +exclude:/m);
});

test("renderDependabotYml rejects a bad dependabot-cooldown-exclude naming the key, and accepts 150 patterns", () => {
  const many = Array.from({ length: 151 }, (_, i) => `p${i}`);
  for (const [bad, expected] of [
    [[], /"dependabot-cooldown-exclude": must hold between 1 and 150 /],
    [many, /"dependabot-cooldown-exclude": must hold between 1 and 150 .*got 151/],
    [["a", ""], /"dependabot-cooldown-exclude": every pattern must be a non-empty string/],
    [["a", "b", "a"], /"dependabot-cooldown-exclude": pattern "a" is listed more than once/],
  ]) {
    assert.throws(() => renderWith({ dependabotCooldownExclude: bad }), expected);
  }
  assert.match(renderWith({ dependabotCooldownExclude: many.slice(0, 150) }), /^ {8}- "p149"$/m);
});

test("additional-dependabot-groups renders ahead of the effective named groups in every ecosystem block", () => {
  const additionalDependabotGroups = { "example-org": ["@example-org/*"], 7: ["seven"] };
  for (const namedDependabotGroups of [undefined, { zed: ["z"], 123: ["n"] }, {}]) {
    const out = renderWith({ additionalDependabotGroups, namedDependabotGroups });
    for (const eco of DEPENDABOT_ECOSYSTEMS) {
      const block = blockFor(out, eco);
      assert.deepEqual(
        groupNamesOf(block),
        [
          // The order the same map renders in as named-dependabot-groups.
          "7",
          "example-org",
          ...Object.keys(namedDependabotGroups ?? DEFAULT_NAMED_DEPENDABOT_GROUPS),
          ...catchAllsOf(eco),
        ],
        eco,
      );
      assert.deepEqual(groupLines(block, "example-org"), [
        "        patterns:",
        '          - "@example-org/*"',
      ]);
    }
    const added =
      '      7:\n        patterns:\n          - "seven"\n' +
      '      example-org:\n        patterns:\n          - "@example-org/*"\n';
    assert.equal(out.replaceAll(added, ""), renderWith({ namedDependabotGroups }));
  }
  const asNamed = renderWith({ namedDependabotGroups: additionalDependabotGroups });
  assert.deepEqual(groupNamesOf(blockFor(asNamed, "npm")).slice(0, 2), ["7", "example-org"]);
});

test("several additional groups render in the order the same map renders in as named-dependabot-groups", () => {
  const groups = { zeta: ["z"], alpha: ["a"], mid: ["m"] };
  const added = renderWith({ additionalDependabotGroups: groups });
  const asNamed = renderWith({ namedDependabotGroups: groups });
  for (const eco of DEPENDABOT_ECOSYSTEMS) {
    const names = groupNamesOf(blockFor(added, eco)).slice(0, 3);
    assert.deepEqual(names, ["zeta", "alpha", "mid"], eco);
    assert.deepEqual(names, groupNamesOf(blockFor(asNamed, eco)).slice(0, 3), eco);
  }
});

/**
 * The built-in groups as every ecosystem block renders them, spelled out
 * rather than taken from the registry so a change to the registry fails.
 */
const BUILT_IN_GROUPS_TEXT = `      codeql-action:
        patterns:
          - "github/codeql-action/*"
      aws-cdk:
        patterns:
          - "aws-cdk"
          - "aws-cdk-lib"
          - "@aws-cdk/*"
          - "constructs"
      vite-toolchain:
        patterns:
          - "vite"
          - "@vitejs/*"
          - "rollup"
          - "typescript"
          - "vue"
          - "@vue/*"
          - "@vitest/*"
          - "vitest"
      fastapi-stack:
        patterns:
          - "fastapi"
          - "starlette"
          - "pydantic"
          - "pydantic-*"
          - "pydantic_*"
          - "uvicorn"
          - "uvicorn-*"
      sqlalchemy-stack:
        patterns:
          - "sqlalchemy"
          - "alembic"
          - "asyncpg"
          - "psycopg"
          - "psycopg2"
          - "psycopg2-binary"
      auth-stack:
        patterns:
          - "authlib"
          - "python-jose"
          - "python-jose[*]"
          - "pyjwt"
          - "cryptography"
      aws-sdk:
        patterns:
          - "boto3"
          - "botocore"
          - "aiobotocore"
          - "s3transfer"
      test-stack:
        patterns:
          - "pytest"
          - "pytest-*"`;

test("with neither dependabot-cooldown-exclude nor additional-dependabot-groups set, the whole file is the baseline text", () => {
  const blocks = DEPENDABOT_ECOSYSTEMS.map((eco) => {
    const rich = ["npm", "pip"].includes(eco);
    const actions = eco === "github-actions";
    return [
      `  - package-ecosystem: "${eco}"`,
      ...(actions ? ['    directory: "/"'] : ["    directories:", '      - "**/*"']),
      '    target-branch: "main"',
      "    schedule:",
      '      interval: "daily"',
      ...(rich ? ["    versioning-strategy: increase"] : []),
      "    cooldown:",
      ...(rich
        ? [
            "      semver-major-days: 14",
            "      semver-minor-days: 7",
            "      semver-patch-days: 7",
          ]
        : []),
      "      default-days: 7",
      "    open-pull-requests-limit: 10",
      ...(actions
        ? []
        : [
            "    ignore:",
            '      - dependency-name: "*"',
            "        update-types:",
            '          - "version-update:semver-major"',
          ]),
      "    groups:",
      BUILT_IN_GROUPS_TEXT,
      `      ${eco}-minor-and-patch:`,
      "        update-types:",
      '          - "minor"',
      '          - "patch"',
      ...(actions
        ? ["      github-actions-major:", "        update-types:", '          - "major"']
        : []),
      `      ${eco}-security:`,
      "        applies-to: security-updates",
      "        patterns:",
      '          - "*"',
      "",
    ].join("\n");
  });
  assert.equal(renderWith({}), `version: 2\nupdates:\n${blocks.join("")}`);
});

test("github-actions alone groups major versions, after its named, additional and minor-and-patch groups, dependabot-ignore patterns excluded", () => {
  const major = ["        update-types:", '          - "major"'];
  const additionalDependabotGroups = { extra: ["actions/*"] };
  for (const [options, lines] of [
    [{ additionalDependabotGroups }, major],
    [
      { additionalDependabotGroups, dependabotIgnore: IGNORE },
      [...major, "        exclude-patterns:", '          - "@acme/*"', '          - "acme-core"'],
    ],
  ]) {
    const out = renderWith(options);
    for (const eco of DEPENDABOT_ECOSYSTEMS) {
      const block = blockFor(out, eco);
      if (eco !== "github-actions") {
        assert.deepEqual(
          groupNamesOf(block).filter((name) => name.endsWith("-major")),
          [],
          eco,
        );
        continue;
      }
      assert.deepEqual(groupNamesOf(block), [
        "extra",
        ...Object.keys(DEFAULT_NAMED_DEPENDABOT_GROUPS),
        "github-actions-minor-and-patch",
        "github-actions-major",
        "github-actions-security",
      ]);
      assert.deepEqual(groupLines(block, "github-actions-major"), lines);
    }
  }
});

test("additional-dependabot-groups {} renders byte-identical to the key being absent", () => {
  assert.equal(renderWith({ additionalDependabotGroups: {} }), renderWith({}));
  assert.equal(
    renderWith({ additionalDependabotGroups: {}, namedDependabotGroups: {} }),
    renderWith({ namedDependabotGroups: {} }),
  );
});

test("a per-repo token in an additional group's name or pattern resolves per repo", () => {
  const tokens = "__GH_ORG__-__GH_REPO__-__DEFAULT_BRANCH__";
  const options = { additionalDependabotGroups: { [tokens]: [`${tokens}-x`] } };
  for (const ctx of [CTX, { org: "Other", repo: "else", defaultBranch: "trunk" }]) {
    const resolved = `${ctx.org}-${ctx.repo}-${ctx.defaultBranch}`;
    assert.deepEqual(groupLines(blockFor(renderWith(options, ctx), "npm"), resolved), [
      "        patterns:",
      `          - "${resolved}-x"`,
    ]);
  }
});

test("a NUL in an additional group's name renders as written", () => {
  const out = renderWith({
    additionalDependabotGroups: { "a\u00000\u0000b": ["x"] },
    dependabotCooldownExclude: ["y"],
  });
  assert.ok(out.split("\n").includes("      a\u00000\u0000b:"));
});

test("dependabot-ignore excludes its patterns from each additional group", () => {
  const out = renderWith({
    additionalDependabotGroups: { one: ["1"], two: ["2"] },
    dependabotIgnore: IGNORE,
  });
  for (const eco of DEPENDABOT_ECOSYSTEMS) {
    for (const [name, pattern] of [
      ["one", "1"],
      ["two", "2"],
    ]) {
      assert.deepEqual(groupLines(blockFor(out, eco), name), [
        "        patterns:",
        `          - "${pattern}"`,
        "        exclude-patterns:",
        '          - "@acme/*"',
        '          - "acme-core"',
      ]);
    }
  }
});

test("renderDependabotYml rejects an additional group name in use, or an ignored pattern in one, with parseOrgConfig's message", () => {
  const added = (name) => ({ [name]: ["p"] });
  const names = [
    ...Object.keys(DEFAULT_NAMED_DEPENDABOT_GROUPS).map((name) => [name, undefined]),
    ["own", { own: ["q"] }],
    ...DEPENDABOT_ECOSYSTEMS.flatMap((eco) => [
      [`${eco}-minor-and-patch`, {}],
      [`${eco}-security`, undefined],
    ]),
    ["github-actions-major", {}],
  ];
  for (const [name, namedDependabotGroups] of names) {
    const message = messageOf(() =>
      renderWith({ additionalDependabotGroups: added(name), namedDependabotGroups }),
    );
    assert.ok(message.includes(`"additional-dependabot-groups": group name "${name}"`), message);
    const config = {
      "additional-dependabot-groups": added(name),
      "named-dependabot-groups": namedDependabotGroups,
    };
    assert.equal(
      messageOf(() => parseOrgConfig(JSON.stringify(config))),
      message,
    );
  }
  // A built-in name is free once named-dependabot-groups replaces them.
  assert.doesNotThrow(() =>
    renderWith({
      additionalDependabotGroups: added("vite-toolchain"),
      namedDependabotGroups: {},
    }),
  );

  const message = messageOf(() =>
    renderWith({ additionalDependabotGroups: added("g"), dependabotIgnore: ["p"] }),
  );
  assert.match(
    message,
    /"dependabot-ignore": pattern "p" appears in "additional-dependabot-groups" group "g"/,
  );
  const config = { "additional-dependabot-groups": added("g"), "dependabot-ignore": ["p"] };
  assert.equal(
    messageOf(() => parseOrgConfig(JSON.stringify(config))),
    message,
  );
});

test("a dependabot-ignore pattern in both an additional and a named group is rejected naming the additional one", () => {
  const mine = { mine: ["vite"] };
  const config = { "additional-dependabot-groups": mine, "dependabot-ignore": ["vite"] };
  for (const reject of [
    () => renderWith({ additionalDependabotGroups: mine, dependabotIgnore: ["vite"] }),
    () => parseOrgConfig(JSON.stringify(config)),
  ]) {
    assert.throws(
      reject,
      /"dependabot-ignore": pattern "vite" appears in "additional-dependabot-groups" group "mine"/,
    );
  }
});

test("an additional group whose per-repo token renders as a name in use on the repo is rejected there", () => {
  const options = { additionalDependabotGroups: { __GH_REPO__: ["p"] } };
  assert.throws(
    () => renderWith(options, { ...CTX, repo: "aws-cdk" }),
    /"additional-dependabot-groups": group name "__GH_REPO__" is already used/,
  );
  assert.doesNotThrow(() => renderWith(options, { ...CTX, repo: "else" }));
});

test("two additional groups whose names resolve to the same name on a repo are rejected there", () => {
  for (const [first, second] of [
    ["example-sdk", "__GH_REPO__-sdk"],
    ["__GH_REPO__-sdk", "example-sdk"],
    ["__GH_ORG__-sdk", "__GH_REPO__-sdk"],
  ]) {
    const options = { additionalDependabotGroups: { [first]: ["p"], [second]: ["q"] } };
    assert.equal(
      messageOf(() => renderWith(options, { ...CTX, org: "example", repo: "example" })),
      `org config "additional-dependabot-groups": group name "${second}" is already used by another rendered group`,
    );
    assert.doesNotThrow(() => renderWith(options, { ...CTX, org: "other", repo: "else" }));
  }
});

const cronLines = (text) => text.split("\n").filter((l) => /^\s*- cron:/.test(l));

test("renderAutoRebaseSchedule replaces the template's cron run, one line per entry, in order, at the items' indent", () => {
  const template = readAssetText("auto-rebase-prs.yml");
  const schedule = ["0 9 * * 1-5", "60 * * * *", "*/5 0 1 1 0"];
  const out = renderAutoRebaseSchedule(template, schedule);
  assert.deepEqual(
    cronLines(out),
    schedule.map((e) => `    - cron: "${e}"`),
  );
  // Nothing but the cron run changed.
  const before = template.split("\n");
  const after = out.split("\n");
  const first = before.findIndex((l) => /^\s*- cron:/.test(l));
  const count = cronLines(template).length;
  assert.deepEqual(after.slice(0, first), before.slice(0, first));
  assert.deepEqual(after.slice(first + schedule.length), before.slice(first + count));
});

test("auto-rebase-prs.yml's default cron entries render unchanged with no schedule", () => {
  assert.deepEqual(
    cronLines(renderPrAutomationTemplate(readAssetText("auto-rebase-prs.yml"), CTX)),
    [
      '    - cron: "0 15-23 * * 1-5" # weekday window, local-day hours',
      '    - cron: "0 0-2 * * 2-6" # same window, past the UTC date line',
      '    - cron: "0 15 * * 0,6" # weekend, Sun (0) + Sat (6)',
    ],
  );
});

test("renderAutoRebaseSchedule throws on no schedule: key, on two, and on no cron item under it", () => {
  const schedule = ["0 9 * * *"];
  assert.throws(
    () => renderAutoRebaseSchedule('on:\n  push:\n    - cron: "0 1 * * *"\n', schedule),
    /exactly one schedule: key, found 0/,
  );
  assert.throws(
    () =>
      renderAutoRebaseSchedule(
        'on:\n  schedule:\n    - cron: "0 1 * * *"\n  schedule:\n    - cron: "0 2 * * *"\n',
        schedule,
      ),
    /exactly one schedule: key, found 2/,
  );
  assert.throws(
    () => renderAutoRebaseSchedule("on:\n  schedule:\n    # none\n  push:\n", schedule),
    /no - cron: item under schedule:/,
  );
});

// Extract one ecosystem's rendered block (from its package-ecosystem
// line up to the next one, or end of file).
function blockFor(rendered, ecosystem) {
  const lines = rendered.split("\n");
  const start = lines.findIndex((l) => l.includes(`package-ecosystem: "${ecosystem}"`));
  assert.notEqual(start, -1, `no block for ${ecosystem}`);
  let end = start + 1;
  while (end < lines.length && !lines[end].includes("package-ecosystem:")) {
    end++;
  }
  return lines.slice(start, end).join("\n");
}
