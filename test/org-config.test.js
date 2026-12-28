import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseOrgConfig,
  readOrgConfig,
  assertVersionPinSatisfied,
  parseSweeperRepo,
  buildDesiredFiles,
  DEPENDABOT_REGISTRY_ECOSYSTEMS,
  DEFAULT_SWEEPER_UPDATE_POLICY,
  SWEEPER_UPDATE_POLICIES,
  DEFAULT_PR_AUTOMATION_IDENTITY,
  CURRENT_VERSION,
  PR_AUTOMATION_REQUIRED_PERMISSIONS,
  renderTemplate,
  runSweepFromEnv,
  UNRESOLVED_TOKEN_PATTERN,
  unresolvedTokenWitness,
} from "../dist/index.js";

const ORG = "TheVoskamps";
const REPO = "fixture-behind";

const IDENTITY_JSON = {
  "app-name": "acme-pr-automations",
  "app-client-id-secret": "ACME_APP_CLIENT_ID",
  "app-private-key-secret": "ACME_APP_PRIVATE_KEY",
  "bot-slug": "acme-bot[bot]",
};

/** The keys no org config parses without. */
const REQUIRED_KEYS = {
  "converger-identity": { "app-name": "test-converger" },
  "dependabot-identity": { "app-name": "test-dependabot" },
};

/** An org config file's text: the required keys, and `keys` over them. */
function configText(keys = {}) {
  return JSON.stringify({ ...REQUIRED_KEYS, ...keys });
}

const ORG_CONFIG_FIXTURE = fileURLToPath(new URL("fixtures/org-config.json", import.meta.url));

const EXAMPLE_CONFIG = readFileSync(
  new URL("../template/gh-repo-config.example.json", import.meta.url),
  "utf8",
);

/** Write `text` to a fresh temp file and hand its path to `body`. */
async function withConfigFile(text, body) {
  const dir = mkdtempSync(join(tmpdir(), "gh-repo-config-test-"));
  try {
    const path = join(dir, "gh-repo-config.json");
    writeFileSync(path, text, "utf8");
    return await body(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * `assert.rejects` matcher for the unreadable-config error naming `path`.
 * A predicate rather than a `RegExp`, because a filesystem path can carry
 * any RegExp metacharacter and there is nothing here a pattern buys.
 */
function unreadableConfigError(path) {
  return (error) =>
    error instanceof Error && error.message.includes(`org config file ${path} could not be read`);
}

// ---------------------------------------------------------------------
// parseOrgConfig — defaults and the populated shapes
// ---------------------------------------------------------------------

test("the required keys alone take every default and warn about nothing", () => {
  const warnings = [];
  const config = parseOrgConfig(configText(), (w) => warnings.push(w));
  assert.deepEqual(config, {
    convergerIdentity: { appName: "test-converger" },
    dependabotIdentity: { appName: "test-dependabot" },
    sweeperUpdatePolicy: DEFAULT_SWEEPER_UPDATE_POLICY,
  });
  assert.deepEqual(warnings, []);
});

test("a fully populated file resolves every key", () => {
  const warnings = [];
  const config = parseOrgConfig(
    configText({
      "named-dependabot-groups": { "acme-sdk": ["@acme/*", "acme-core"] },
      "pr-automation-identity": IDENTITY_JSON,
      "version-pin": "v1.2.3",
      "sweeper-update-policy": "auto",
    }),
    (w) => warnings.push(w),
  );
  assert.deepEqual(config.namedDependabotGroups, {
    "acme-sdk": ["@acme/*", "acme-core"],
  });
  assert.deepEqual(config.prAutomationIdentity, {
    appName: "acme-pr-automations",
    appClientIdSecret: "ACME_APP_CLIENT_ID",
    appPrivateKeySecret: "ACME_APP_PRIVATE_KEY",
    botSlug: "acme-bot[bot]",
  });
  assert.equal(config.versionPin, "v1.2.3");
  assert.equal(config.sweeperUpdatePolicy, "auto");
  assert.deepEqual(warnings, []);
});

test("each key alone leaves the others at their defaults", () => {
  const groupsOnly = parseOrgConfig(configText({ "named-dependabot-groups": { g: ["p"] } }));
  assert.deepEqual(groupsOnly.namedDependabotGroups, { g: ["p"] });
  assert.equal(groupsOnly.prAutomationIdentity, undefined);
  assert.equal(groupsOnly.versionPin, undefined);
  assert.equal(groupsOnly.sweeperUpdatePolicy, DEFAULT_SWEEPER_UPDATE_POLICY);

  const identityOnly = parseOrgConfig(configText({ "pr-automation-identity": IDENTITY_JSON }));
  assert.equal(identityOnly.prAutomationIdentity.appName, "acme-pr-automations");
  assert.equal(identityOnly.namedDependabotGroups, undefined);

  const pinOnly = parseOrgConfig(configText({ "version-pin": "v0.1.0" }));
  assert.equal(pinOnly.versionPin, "v0.1.0");
  assert.equal(pinOnly.namedDependabotGroups, undefined);

  for (const policy of SWEEPER_UPDATE_POLICIES) {
    const policyOnly = parseOrgConfig(configText({ "sweeper-update-policy": policy }));
    assert.equal(policyOnly.sweeperUpdatePolicy, policy);
    assert.equal(policyOnly.versionPin, undefined);
  }
});

test("an empty named-groups map is a real value, not an absent key", () => {
  const config = parseOrgConfig(configText({ "named-dependabot-groups": {} }));
  // Full replacement, not a merge: `{}` means "no named groups at all",
  // which must NOT fall back to DEFAULT_NAMED_DEPENDABOT_GROUPS.
  assert.deepEqual(config.namedDependabotGroups, {});
});

// ---------------------------------------------------------------------
// parseOrgConfig — hard errors
// ---------------------------------------------------------------------

test("invalid JSON is a hard error", () => {
  assert.throws(() => parseOrgConfig("{ nope"), /invalid JSON/);
});

for (const key of Object.keys(REQUIRED_KEYS)) {
  test(`an absent or malformed ${key} is a hard error naming the key`, () => {
    // JSON.stringify drops an undefined value, so the key is absent.
    for (const bad of [undefined, null, "acme", ["acme"]]) {
      assert.throws(() => parseOrgConfig(configText({ [key]: bad })), {
        message: `org config "${key}": required, must be an object carrying app-name`,
      });
    }
    for (const bad of [{}, { "app-name": "" }, { "app-name": 7 }]) {
      assert.throws(() => parseOrgConfig(configText({ [key]: bad })), {
        message: `org config "${key}.app-name": required, must be a non-empty string`,
      });
    }
  });
}

test("the template's example config parses, without a warning, to its placeholders", () => {
  const warnings = [];
  const config = parseOrgConfig(EXAMPLE_CONFIG, (w) => warnings.push(w));
  assert.deepEqual(config, {
    sweeperUpdatePolicy: "manual",
    convergerIdentity: { appName: "<your-converger-app-slug>" },
    dependabotIdentity: { appName: "dependabot" },
    prAutomationIdentity: {
      appName: "<your-pr-automation-app-slug>",
      appClientIdSecret: "AUTOMERGE_APP_CLIENT_ID",
      appPrivateKeySecret: "AUTOMERGE_APP_PRIVATE_KEY",
      botSlug: "<your-pr-automation-app-slug>[bot]",
    },
  });
  assert.deepEqual(warnings, []);
});

test("a non-object top level is a hard error", () => {
  assert.throws(() => parseOrgConfig("[]"), /top level must be a JSON object/);
  assert.throws(() => parseOrgConfig('"x"'), /top level must be a JSON object/);
  assert.throws(() => parseOrgConfig("null"), /top level must be a JSON object/);
});

test("a malformed named-dependabot-groups is a hard error naming the group", () => {
  assert.throws(
    () => parseOrgConfig(configText({ "named-dependabot-groups": [] })),
    /"named-dependabot-groups": must be an object/,
  );
  assert.throws(
    () => parseOrgConfig(configText({ "named-dependabot-groups": { g: "p" } })),
    /"named-dependabot-groups\.g": must be a non-empty array/,
  );
  assert.throws(
    () => parseOrgConfig(configText({ "named-dependabot-groups": { g: [] } })),
    /"named-dependabot-groups\.g": must be a non-empty array/,
  );
  assert.throws(
    () => parseOrgConfig(configText({ "named-dependabot-groups": { g: [""] } })),
    /"named-dependabot-groups\.g": every pattern must be a non-empty string/,
  );
  assert.throws(
    () => parseOrgConfig(configText({ "named-dependabot-groups": { g: [7] } })),
    /"named-dependabot-groups\.g": every pattern must be a non-empty string/,
  );
});

const REGISTRIES_JSON = {
  codeartifact: {
    type: "npm-registry",
    url: "https://acme-123456789012.d.codeartifact.us-west-2.amazonaws.com/npm/acme/",
    "aws-region": "us-west-2",
    "account-id": "123456789012",
    "role-name": "dependabot",
    domain: "acme",
    "domain-owner": "123456789012",
    "replaces-base": true,
  },
  maven: { type: "maven-repository", url: "https://maven.example", token: "${{secrets.MVN}}" },
};

test("dependabot-registries resolves to its definitions, values verbatim", () => {
  const config = parseOrgConfig(configText({ "dependabot-registries": REGISTRIES_JSON }));
  assert.deepEqual(config.dependabotRegistries, REGISTRIES_JSON);
  assert.equal(parseOrgConfig(configText()).dependabotRegistries, undefined);
  assert.deepEqual(
    parseOrgConfig(configText({ "dependabot-registries": {} })).dependabotRegistries,
    {},
  );
});

test("a malformed dependabot-registries is a hard error naming the key", () => {
  const rejects = (value) =>
    assert.throws(
      () => parseOrgConfig(configText({ "dependabot-registries": value })),
      /"dependabot-registries/,
      JSON.stringify(value),
    );
  for (const bad of [[], "npm", 3, null]) rejects(bad);
  rejects({ r: "npm-registry" });
  rejects({ r: { url: "https://x" } });
  for (const type of ["npm", "toString", "constructor", "__proto__", true, ""]) {
    rejects({ r: { type, url: "https://x" } });
  }
  for (const value of [3, null, ["a"], { a: "b" }, ""]) {
    rejects({ r: { type: "npm-registry", url: value } });
  }
  assert.throws(
    () =>
      parseOrgConfig(
        configText({
          "dependabot-registries": { "": { type: "npm-registry", url: "https://x" } },
        }),
      ),
    /"dependabot-registries": every registry name must be non-empty/,
  );
});

test("DEPENDABOT_REGISTRY_ECOSYSTEMS maps each accepted type to the ecosystems it serves", () => {
  assert.deepEqual(DEPENDABOT_REGISTRY_ECOSYSTEMS, {
    "cargo-registry": ["cargo"],
    "composer-repository": ["composer"],
    "docker-registry": ["docker"],
    "goproxy-server": ["gomod"],
    "maven-repository": ["gradle", "maven"],
    "npm-registry": ["npm"],
    "python-index": ["pip"],
    "rubygems-server": ["bundler"],
    "terraform-registry": ["terraform"],
  });
});

test("dependabot-ignore resolves to its patterns, in order", () => {
  const patterns = ["@acme/*", "acme-core"];
  const config = parseOrgConfig(configText({ "dependabot-ignore": patterns }));
  assert.deepEqual(config.dependabotIgnore, patterns);
  assert.equal(parseOrgConfig(configText()).dependabotIgnore, undefined);
});

test("a malformed dependabot-ignore is a hard error naming the key", () => {
  for (const bad of ["@acme/*", {}, null, []]) {
    assert.throws(
      () => parseOrgConfig(configText({ "dependabot-ignore": bad })),
      /"dependabot-ignore": must be a non-empty array/,
    );
  }
  for (const entry of ["", 7, null, ["x"]]) {
    assert.throws(
      () => parseOrgConfig(configText({ "dependabot-ignore": ["ok", entry] })),
      /"dependabot-ignore": every pattern must be a non-empty string/,
    );
  }
});

test("a dependabot-ignore pattern listed twice is a hard error naming the key and the pattern", () => {
  assert.throws(
    () => parseOrgConfig(configText({ "dependabot-ignore": ["a", "@acme/*", "@acme/*"] })),
    /"dependabot-ignore": pattern "@acme\/\*" is listed more than once/,
  );
});

test("a dependabot-ignore pattern in an effective named group is a hard error naming both keys", () => {
  // The org's own groups are the effective ones when it sets them...
  assert.throws(
    () =>
      parseOrgConfig(
        configText({
          "named-dependabot-groups": { "acme-sdk": ["@acme/*", "acme-core"] },
          "dependabot-ignore": ["acme-core"],
        }),
      ),
    /"dependabot-ignore": pattern "acme-core" appears in "named-dependabot-groups" group "acme-sdk"/,
  );
  assert.deepEqual(
    parseOrgConfig(
      configText({
        "named-dependabot-groups": { "acme-sdk": ["@acme/*"] },
        "dependabot-ignore": ["vite"],
      }),
    ).dependabotIgnore,
    ["vite"],
  );
  // ...and the built-in groups when it does not.
  assert.throws(
    () => parseOrgConfig(configText({ "dependabot-ignore": ["vite"] })),
    /"dependabot-ignore": pattern "vite" appears in "named-dependabot-groups" group "vite-toolchain"/,
  );
});

test("dependabot-cooldown-exclude resolves to its patterns, in order, up to 150 of them", () => {
  const patterns = Array.from({ length: 150 }, (_, i) => `p${150 - i}`);
  const config = parseOrgConfig(configText({ "dependabot-cooldown-exclude": patterns }));
  assert.deepEqual(config.dependabotCooldownExclude, patterns);
  assert.equal(parseOrgConfig(configText()).dependabotCooldownExclude, undefined);
});

test("a malformed dependabot-cooldown-exclude is a hard error naming the key", () => {
  const rejects = (value, expected) =>
    assert.throws(
      () => parseOrgConfig(configText({ "dependabot-cooldown-exclude": value })),
      expected,
    );
  for (const bad of ["@acme/*", {}, null, 3, []]) {
    rejects(bad, /"dependabot-cooldown-exclude": must be a non-empty array/);
  }
  for (const entry of ["", 7, null, ["x"]]) {
    rejects(["ok", entry], /"dependabot-cooldown-exclude": every pattern must be a non-empty/);
  }
  rejects(
    Array.from({ length: 151 }, (_, i) => `p${i}`),
    /"dependabot-cooldown-exclude": must hold between 1 and 150 .*got 151/,
  );
  rejects(
    ["a", "@acme/*", "@acme/*"],
    /"dependabot-cooldown-exclude": pattern "@acme\/\*" is listed more than once/,
  );
});

test("additional-dependabot-groups resolves to its map and leaves named-dependabot-groups alone", () => {
  // Parsed from text: an object literal's __proto__ is no own key.
  const config = parseOrgConfig(
    configText({
      "additional-dependabot-groups": JSON.parse(
        '{"example-org": ["@example-org/*"], "__proto__": ["p"]}',
      ),
    }),
  );
  assert.deepEqual(Object.entries(config.additionalDependabotGroups), [
    ["example-org", ["@example-org/*"]],
    ["__proto__", ["p"]],
  ]);
  assert.equal(config.namedDependabotGroups, undefined);
  assert.deepEqual(
    parseOrgConfig(configText({ "additional-dependabot-groups": {} })).additionalDependabotGroups,
    {},
  );
  assert.equal(parseOrgConfig(configText()).additionalDependabotGroups, undefined);
});

test("a malformed additional-dependabot-groups is a hard error naming the key, and the group at fault", () => {
  const rejects = (value, expected) =>
    assert.throws(
      () => parseOrgConfig(configText({ "additional-dependabot-groups": value })),
      expected,
    );
  for (const bad of [[], "g", 3, null]) {
    rejects(bad, /"additional-dependabot-groups": must be an object/);
  }
  for (const bad of ["p", [], null, {}]) {
    rejects({ g: bad }, /"additional-dependabot-groups\.g": must be a non-empty array/);
  }
  for (const entry of ["", 7, null]) {
    rejects({ g: ["ok", entry] }, /"additional-dependabot-groups\.g": every pattern must be/);
  }
});

test("an additional-dependabot-groups name another rendered group uses is a hard error naming both", () => {
  const rejects = (name, extra = {}) =>
    assert.throws(
      () =>
        parseOrgConfig(configText({ "additional-dependabot-groups": { [name]: ["p"] }, ...extra })),
      (err) => err.message.includes(`"additional-dependabot-groups": group name "${name}"`),
    );
  rejects("aws-cdk");
  rejects("own", { "named-dependabot-groups": { own: ["q"] } });
  rejects("docker-minor-and-patch");
  rejects("github-actions-major");
  rejects("npm-security", { "named-dependabot-groups": {} });
  // Not a built-in name in effect, nor one inherited by every object.
  for (const name of ["aws-cdk", "toString"]) {
    const config = parseOrgConfig(
      configText({
        "additional-dependabot-groups": { [name]: ["p"] },
        "named-dependabot-groups": {},
      }),
    );
    assert.deepEqual(config.additionalDependabotGroups, { [name]: ["p"] });
  }
});

test("a named-dependabot-groups name the converger renders itself is a hard error naming both", () => {
  for (const name of ["github-actions-major", "docker-minor-and-patch", "npm-security"]) {
    assert.throws(
      () => parseOrgConfig(configText({ "named-dependabot-groups": { ok: ["p"], [name]: ["q"] } })),
      (err) => err.message.includes(`"named-dependabot-groups": group name "${name}"`),
    );
  }
  // A built-in named group's name is the org's to reuse.
  const groups = { "aws-cdk": ["p"] };
  assert.deepEqual(
    parseOrgConfig(configText({ "named-dependabot-groups": groups })).namedDependabotGroups,
    groups,
  );
});

test("a dependabot-ignore pattern in an additional group is a hard error naming both keys", () => {
  assert.throws(
    () =>
      parseOrgConfig(
        configText({
          "additional-dependabot-groups": { "example-org": ["@example-org/*"] },
          "dependabot-ignore": ["@example-org/*"],
        }),
      ),
    /"dependabot-ignore": pattern "@example-org\/\*" appears in "additional-dependabot-groups" group "example-org"/,
  );
});

// Both schedule keys, driven through the same cases: they accept and
// reject exactly the same entries, with the same messages.
for (const [key, field] of [
  ["auto-rebase-schedule", "autoRebaseSchedule"],
  ["sweep-schedule", "sweepSchedule"],
]) {
  test(`${key} resolves to its entries, in order, taking every form GitHub accepts`, () => {
    const entries = [
      "0 9 * * 1-5",
      "* * * * *",
      "59 23 31 12 6",
      "0 0 1 1 0",
      "2,10 4,5 * * *",
      "20/15 * * * *",
      "28 5,*/4,6-8 * * *",
      "0 2-4/5 * * *",
      "0 4-4 * * *",
      "00 09 * * *",
      "0 0 * JAN,jun-Dec SUN-2",
      "0 0 * * MON/2",
      // Steps past the field's maximum, which GitHub runs.
      "*/60 * * * *",
      "0 */24 * * *",
      // A date that never occurs, which GitHub accepts.
      "0 0 31 2 *",
    ];
    const warnings = [];
    const config = parseOrgConfig(configText({ [key]: entries }), (w) => warnings.push(w));
    assert.deepEqual(config[field], entries);
    assert.deepEqual(warnings, []);
    assert.equal(parseOrgConfig(configText())[field], undefined);
  });

  test(`a malformed ${key} is a hard error naming the key and the value, under every policy`, () => {
    const rejects = (value, message) => {
      for (const policy of SWEEPER_UPDATE_POLICIES) {
        assert.throws(
          () => parseOrgConfig(configText({ [key]: value, "sweeper-update-policy": policy })),
          { message },
        );
      }
    };
    for (const bad of ["0 9 * * 1-5", {}, null, []]) {
      rejects(
        bad,
        `org config "${key}": must be a non-empty array of cron strings, got ${JSON.stringify(bad)}`,
      );
    }
    for (const entry of [
      7,
      null,
      ["0 9 * * 1-5"],
      "0 9 * *",
      "0 9 * * 1-5 2026",
      "0  9 * * 1-5",
      " 0 9 * * 1-5",
      "0 9 * * 1-5 ",
      "0\t9 * * 1-5",
      "0 9\u0007 * * 1-5",
      "0 9 * * 1-5\u007f",
      "0 9 * * \u00851-5",
      "0 9 * * 1–5",
      "0 9 * * \ud8001-5",
      // Out of the field's range.
      "60 * * * *",
      "0 24 * * *",
      "0 0 0 * *",
      "0 0 32 * *",
      "0 0 * 0 *",
      "0 0 * 13 *",
      "0 0 * * 7",
      "0 9-24 * * *",
      "0 1,24 * * *",
      // Not a list, range or step GitHub reads.
      "0 22-4 * * *",
      "0 0 * * FRI-TUE",
      "0 1-2-3 * * *",
      "0 -1 * * *",
      "0 1- * * *",
      "0 *-4 * * *",
      "0 1, * * *",
      "0 /2 * * *",
      "0 1/ * * *",
      "0 */0 * * *",
      "0 */* * * *",
      "0 2/4/6 * * *",
      "0 2/4-5 * * *",
      "0 ** * * *",
      "0 1.5 * * *",
      "0 0x1 * * *",
      // Names GitHub does not read, or not in that field.
      "0 0 * * MONDAY",
      "0 0 * SUN JAN",
      "0 0 ? * *",
      "0 0 L * *",
      "@daily",
    ]) {
      rejects(
        ["0 15 * * *", entry],
        `org config "${key}": every entry must be five cron fields GitHub Actions accepts, separated by single spaces, got ${JSON.stringify(entry)}`,
      );
    }
  });
}

test("a partial pr-automation-identity is a hard error naming the missing sub-key", () => {
  const partial = { ...IDENTITY_JSON };
  delete partial["bot-slug"];
  assert.throws(
    () => parseOrgConfig(configText({ "pr-automation-identity": partial })),
    /"pr-automation-identity\.bot-slug": required, must be a non-empty string/,
  );
  assert.throws(
    () =>
      parseOrgConfig(
        configText({
          "pr-automation-identity": { ...IDENTITY_JSON, "app-client-id-secret": "" },
        }),
      ),
    /"pr-automation-identity\.app-client-id-secret": required/,
  );
  assert.throws(
    () => parseOrgConfig(configText({ "pr-automation-identity": "acme" })),
    /"pr-automation-identity": must be an object/,
  );
});

test("a pr-automation-identity value carrying a non-per-repo __…__ run is a hard error naming the key", () => {
  for (const [key, value, token] of [
    ["app-client-id-secret", "MY__ID__SECRET", "__ID__"],
    ["bot-slug", "x__BOT__y", "__BOT__"],
    ["app-name", "__APP_NAME__", "__APP_NAME__"],
    ["app-private-key-secret", "__GH_REPO____KEY__", "__KEY__"],
  ]) {
    assert.throws(
      () =>
        parseOrgConfig(
          configText({ "pr-automation-identity": { ...IDENTITY_JSON, [key]: value } }),
        ),
      (error) =>
        error instanceof Error &&
        error.message.includes(
          `"pr-automation-identity.${key}": must render no __[A-Z0-9_]+__ run for any org name without an underscore and any repo and branch name without such a run, resolving only __GH_ORG__, __GH_REPO__, __DEFAULT_BRANCH__;`,
        ) &&
        error.message.endsWith(`it renders ${token}`),
      `${key}: ${value}`,
    );
  }
});

test("a pr-automation-identity value whose per-repo token completes a __…__ run for some org name GitHub admits or run-free repo or branch name is a hard error", () => {
  // Each value is clean once its tokens resolve to `-`, yet a repo named
  // only in [A-Z0-9_], or an org named only in [A-Z0-9], completes a run
  // with the text beside the token.
  for (const [value, repo, rendered] of [
    ["__A__GH_REPO__B__", "X1", "__AX1B__"],
    ["____GH_REPO____", "X1", "__X1__"],
    ["__A__GH_ORG____", undefined, undefined],
    ["__GH_REPO__A__", undefined, undefined],
    ["A___DEFAULT_BRANCH__", undefined, undefined],
    ["__GH_REPO___x", undefined, undefined],
  ]) {
    assert.throws(
      () =>
        parseOrgConfig(
          configText({ "pr-automation-identity": { ...IDENTITY_JSON, "bot-slug": value } }),
        ),
      /"pr-automation-identity\.bot-slug": must render no /,
      value,
    );
    if (repo !== undefined) {
      assert.equal(
        renderTemplate(value, { org: ORG, repo, defaultBranch: "main" }),
        rendered,
        `${value} renders an unresolved token for repo ${repo}`,
      );
    }
  }
});

test("unresolvedTokenWitness names an org name GitHub admits and run-free repo and branch names under which the value renders a run", () => {
  const runFree = (name) => name.match(UNRESOLVED_TOKEN_PATTERN) === null;
  for (const value of ["__A__GH_REPO__B__", "____GH_REPO____", "__A__GH_ORG____"]) {
    const witness = unresolvedTokenWitness(value);
    assert.notEqual(witness, undefined, value);
    assert.ok(Object.values(witness.ctx).every(runFree), value);
    assert.match(witness.ctx.org, /^[A-Za-z0-9-]+$/, value);
    assert.deepEqual(
      [...new Set(renderTemplate(value, witness.ctx).match(UNRESOLVED_TOKEN_PATTERN))],
      witness.tokens,
    );
  }
});

test("a pr-automation-identity value that renders clean for every org name GitHub admits and every run-free repo and branch name is accepted", () => {
  for (const value of [
    DEFAULT_PR_AUTOMATION_IDENTITY.botSlug,
    "__GH_ORG__-__GH_REPO__-bot[bot]",
    "__GH_REPO__",
    "__GH_ORG____GH_REPO__",
    "x__GH_ORG____GH_REPO__",
    "A__GH_REPO__",
    "x_y__GH_REPO__-z",
    "bot-__DEFAULT_BRANCH__.__GH_ORG__",
    "MY_SECRET_NAME",
  ]) {
    assert.equal(unresolvedTokenWitness(value), undefined, value);
    const config = parseOrgConfig(
      configText({ "pr-automation-identity": { ...IDENTITY_JSON, "bot-slug": value } }),
    );
    assert.equal(config.prAutomationIdentity.botSlug, value);
  }
  for (const value of Object.values(DEFAULT_PR_AUTOMATION_IDENTITY)) {
    assert.equal(unresolvedTokenWitness(value), undefined, value);
  }
});

test("a pr-automation-identity value carrying only per-repo tokens is accepted and renders per repo", () => {
  const config = parseOrgConfig(
    configText({
      "pr-automation-identity": { ...IDENTITY_JSON, "bot-slug": "__GH_REPO__-auto-rebase[bot]" },
    }),
  );
  assert.equal(config.prAutomationIdentity.botSlug, "__GH_REPO__-auto-rebase[bot]");
  const rebaseOf = (repo) =>
    buildDesiredFiles(
      { org: ORG, repo, defaultBranch: "main" },
      { prAutomationIdentity: config.prAutomationIdentity },
    ).find((f) => f.path === ".github/workflows/auto-rebase-prs.yml").content;
  assert.match(rebaseOf(REPO), /fixture-behind-auto-rebase\[bot\]/);
  assert.match(rebaseOf("other"), /other-auto-rebase\[bot\]/);
});

test("a malformed version-pin is a hard error", () => {
  for (const bad of ["1.2.3", "v1.2", "v1.2.3-rc.1", "latest", 3]) {
    assert.throws(
      () => parseOrgConfig(configText({ "version-pin": bad })),
      /"version-pin": must be a release tag of the form vX\.Y\.Z/,
    );
  }
});

test("an unrecognized sweeper-update-policy is a hard error", () => {
  assert.throws(
    () => parseOrgConfig(configText({ "sweeper-update-policy": "sometimes" })),
    /"sweeper-update-policy": must be one of manual, auto, off/,
  );
});

// ---------------------------------------------------------------------
// parseOrgConfig — unknown keys warn, never abort
// ---------------------------------------------------------------------

test("unknown keys warn by name and parsing continues", () => {
  const warnings = [];
  const config = parseOrgConfig(
    configText({
      "version-pin": "v9.9.9",
      "future-key": true,
      "converger-identity": { "app-name": "test-converger", "app-id": 1 },
      "pr-automation-identity": { ...IDENTITY_JSON, "app-owner": "acme" },
    }),
    (w) => warnings.push(w),
  );
  assert.equal(config.versionPin, "v9.9.9");
  assert.equal(config.prAutomationIdentity.appName, "acme-pr-automations");
  assert.deepEqual(warnings, [
    'org config: unknown key "future-key" (ignored)',
    'org config: unknown key "converger-identity.app-id" (ignored)',
    'org config: unknown key "pr-automation-identity.app-owner" (ignored)',
  ]);
});

test("unknown keys are reported even when another key then fails the parse", () => {
  // The warning is emitted as the key is found, so a hard error raised
  // afterwards cannot swallow it — including one raised by the very
  // object the unknown key sits in.
  const partial = { ...IDENTITY_JSON, "app-owner": "acme" };
  delete partial["bot-slug"];
  const warnings = [];
  assert.throws(
    () =>
      parseOrgConfig(
        configText({
          "future-key": true,
          "named-dependabot-groups": { g: [] },
          "pr-automation-identity": partial,
        }),
        (w) => warnings.push(w),
      ),
    /"named-dependabot-groups\.g": must be a non-empty array/,
  );
  assert.deepEqual(warnings, [
    'org config: unknown key "future-key" (ignored)',
    'org config: unknown key "pr-automation-identity.app-owner" (ignored)',
  ]);

  const identityOnly = [];
  assert.throws(
    () =>
      parseOrgConfig(configText({ "pr-automation-identity": partial }), (w) =>
        identityOnly.push(w),
      ),
    /"pr-automation-identity\.bot-slug": required/,
  );
  assert.deepEqual(identityOnly, [
    'org config: unknown key "pr-automation-identity.app-owner" (ignored)',
  ]);
});

// ---------------------------------------------------------------------
// readOrgConfig
// ---------------------------------------------------------------------

test("readOrgConfig reads and parses a file, passing its sink through", async () => {
  const warnings = [];
  const config = await withConfigFile(
    configText({ "sweeper-update-schedule": "daily", "version-pin": "v4.5.6" }),
    (path) => readOrgConfig(path, (w) => warnings.push(w)),
  );
  assert.equal(config.versionPin, "v4.5.6");
  assert.deepEqual(warnings, ['org config: unknown key "sweeper-update-schedule" (ignored)']);
});

test("readOrgConfig hashes the file's raw bytes, and a parse alone carries no hash", async () => {
  // The same parsed config, so only the bytes tell the two apart.
  const hashes = [];
  for (const text of [configText(), `${configText()}\n`]) {
    const { configHash } = await withConfigFile(text, (path) => readOrgConfig(path));
    assert.equal(configHash, createHash("sha256").update(text).digest("hex").slice(0, 8));
    hashes.push(configHash);
  }
  assert.notEqual(hashes[0], hashes[1]);
  assert.equal(parseOrgConfig(configText()).configHash, undefined);
});

test("readOrgConfig on a missing file is a hard error naming the path", async () => {
  const path = join(tmpdir(), "gh-repo-config-does-not-exist.json");
  await assert.rejects(() => readOrgConfig(path), unreadableConfigError(path));
});

// ---------------------------------------------------------------------
// assertVersionPinSatisfied / parseSweeperRepo
// ---------------------------------------------------------------------

test("no pin is always satisfied; a matching pin passes; a mismatch names both", () => {
  assert.doesNotThrow(() => assertVersionPinSatisfied(undefined, "1.2.3"));
  assert.doesNotThrow(() => assertVersionPinSatisfied("v1.2.3", "1.2.3"));
  assert.throws(
    () => assertVersionPinSatisfied("v1.2.4", "1.2.3"),
    /"version-pin" is v1\.2\.4 but this converger is 1\.2\.3/,
  );
});

test("parseSweeperRepo accepts owner/repo, treats absent as none, rejects the rest", () => {
  assert.equal(parseSweeperRepo(undefined), undefined);
  assert.equal(parseSweeperRepo(""), undefined);
  assert.equal(parseSweeperRepo("TheVoskamps/sweeper"), "TheVoskamps/sweeper");
  for (const bad of ["sweeper", "a/b/c", "/b", "a/", "a b/c"]) {
    assert.throws(() => parseSweeperRepo(bad), /GH_REPO_CONFIG_SWEEPER_REPO must be owner\/repo/);
  }
});

// ---------------------------------------------------------------------
// runSweepFromEnv wiring
// ---------------------------------------------------------------------

const DEPENDABOT_APP_ID = 7770001;

/**
 * A `global.fetch` stand-in serving one behind repo through the whole
 * sweep (properties -> converge -> GHAS -> merge -> ruleset -> stamp).
 * Records what the sweep wrote: the created blobs (by the path the tree
 * POST assigns them), the ruleset create bodies, and the
 * property values stamped. `settings` is the text of the repo's own
 * settings file, absent for none.
 */
function fakeApi({ settings } = {}) {
  const blobContents = [];
  const treePaths = new Map();
  const rulesetBodies = [];
  const stamps = [];
  const calls = [];

  const ok = (json, status = 200) => ({
    ok: true,
    status,
    statusText: "OK",
    json: async () => json,
  });

  const fetchImpl = async (url, init = {}) => {
    const method = init.method ?? "GET";
    calls.push({ url, method });
    const body = init.body ? JSON.parse(init.body) : undefined;

    if (url.includes("/properties/schema/")) return ok({ default_value: "opt-in" });
    if (url.includes("/properties/values") && method === "GET") {
      return ok([
        {
          repository_name: REPO,
          properties: [
            { property_name: "gh-repo-config-mode", value: "opt-in" },
            { property_name: "gh-repo-config-version", value: "0.0.1" },
          ],
        },
      ]);
    }
    if (url.includes("/properties/values") && method === "PATCH") {
      stamps.push(...body.properties);
      return ok({});
    }
    // The merge pass's unfiltered list returns the converger PR this
    // tick's converge opened, so the repo clears the ruleset ordering
    // gate and gets stamped. The writer's own head-filtered list returns
    // [] so a fresh PR is created rather than treated as pre-existing.
    if (url.includes("/pulls?state=open") && !url.includes("head=")) {
      return ok([
        {
          number: 1,
          user: { login: "test-converger[bot]", type: "Bot" },
          head: { sha: "newcommit", ref: "gh-repo-config/converge" },
          base: { ref: "main" },
        },
      ]);
    }
    if (url.includes("/pulls?state=open")) return ok([]);
    if (url.includes("/rules/branches/main")) return ok([]);
    if (url.match(/\/pulls\/1\/merge$/) && method === "PUT") return ok({ merged: true });
    if (url.includes("/code-scanning/default-setup") && method === "GET") {
      return ok({ state: "not-configured" });
    }
    if (url.includes("/labels/")) return ok({});
    if (url.includes("/installations")) {
      return ok({
        installations: [
          { app_id: 4319606, app_slug: "test-converger" },
          {
            app_id: 3835765,
            app_slug: DEFAULT_PR_AUTOMATION_IDENTITY.appName,
            permissions: PR_AUTOMATION_REQUIRED_PERMISSIONS,
          },
          {
            app_id: 5550001,
            app_slug: "acme-pr-automations",
            permissions: PR_AUTOMATION_REQUIRED_PERMISSIONS,
          },
        ],
      });
    }
    if (url.endsWith("/apps/test-dependabot")) return ok({ id: DEPENDABOT_APP_ID });
    if (url.includes("/rulesets") && method === "GET" && !url.match(/\/rulesets\/\d+/)) {
      return ok([]);
    }
    if (url.includes("/rulesets") && method === "POST") {
      rulesetBodies.push(body);
      return ok({ id: 42, name: body.name }, 201);
    }
    if (url.includes("/vulnerability-alerts")) {
      return method === "GET"
        ? { ok: false, status: 404, statusText: "Not Found", json: async () => ({}) }
        : ok({}, 204);
    }
    if (url.includes("/automated-security-fixes")) {
      return method === "GET" ? ok({ enabled: false, paused: false }) : ok({});
    }
    if (
      settings !== undefined &&
      url.endsWith(`/repos/${ORG}/${REPO}/contents/.github/gh-repo-config.json`)
    ) {
      const content = Buffer.from(settings).toString("base64");
      return ok({ type: "file", encoding: "base64", content });
    }
    // The org has no `.github` repo, and the managed repo has no CodeQL
    // workflow yet, so the stale-configuration deletion does not run.
    if (
      url.includes(`/repos/${ORG}/.github/contents/`) ||
      url.endsWith(`/repos/${ORG}/${REPO}/contents/.github/gh-repo-config.json`) ||
      url.includes(`/repos/${ORG}/${REPO}/contents/.github/workflows/codeql.yml`)
    ) {
      return { ok: false, status: 404, statusText: "Not Found", json: async () => ({}) };
    }
    if (url.endsWith(`/repos/${ORG}/${REPO}`)) return ok({ default_branch: "main" });
    if (url.includes("/git/ref/heads/main")) return ok({ object: { sha: "basecommit" } });
    // No work branch yet, so the write path creates it.
    if (url.includes("/git/ref/heads/gh-repo-config/converge")) {
      return { ok: false, status: 404, statusText: "Not Found", json: async () => ({}) };
    }
    if (url.includes("/git/trees/basecommit")) return ok({ tree: [], truncated: false });
    if (url.includes("/git/blobs") && method === "POST") {
      const sha = `blob-${blobContents.length}`;
      blobContents.push(Buffer.from(body.content, "base64").toString("utf8"));
      return ok({ sha }, 201);
    }
    if (url.includes("/git/trees") && method === "POST") {
      for (const entry of body.tree) treePaths.set(entry.path, entry.sha);
      return ok({ sha: "newtree" }, 201);
    }
    if (url.includes("/git/commits") && method === "POST") return ok({ sha: "newcommit" }, 201);
    if (url.includes("/git/refs")) return ok({});
    if (url.includes("/pulls") && method === "POST") {
      return ok(
        { number: 1, html_url: "https://example/pr/1", head: { ref: "gh-repo-config/converge" } },
        201,
      );
    }
    throw new Error(`unexpected fetch: ${method} ${url}`);
  };

  return {
    fetchImpl,
    calls,
    stamps,
    /** The body the sweep created the ruleset called `name` with. */
    ruleset(name) {
      const bodies = rulesetBodies.filter((b) => b.name === name);
      assert.equal(bodies.length, 1, `one create of ${name}`);
      return bodies[0];
    },
    /** The content the sweep wrote at `path`, as the tree POST mapped it. */
    written(path) {
      const sha = treePaths.get(path);
      assert.ok(sha, `no tree entry for ${path}`);
      return blobContents[Number(sha.slice("blob-".length))];
    },
  };
}

/** Run `body` with `global.fetch` replaced, restoring it afterwards. */
async function withFetch(fetchImpl, body) {
  const original = global.fetch;
  global.fetch = fetchImpl;
  try {
    return await body();
  } finally {
    global.fetch = original;
  }
}

const BASE_ENV = {
  GH_REPO_CONFIG_ORG: ORG,
  GH_REPO_CONFIG_TOKEN: "test-token",
  GH_REPO_CONFIG_APP_SLUG: "test-converger",
};

/** Sweep against `api` with an org config file holding `text`. */
function sweepWithConfig(api, text, env = {}) {
  return withConfigFile(text, (path) =>
    withFetch(api.fetchImpl, () =>
      runSweepFromEnv({ ...BASE_ENV, GH_REPO_CONFIG_FILE: path, ...env }),
    ),
  );
}

/** What `gh-repo-config-version` holds once a sweep with this config text stamps it. */
function stampFor(text) {
  const hash = createHash("sha256").update(text).digest("hex").slice(0, 8);
  return `${CURRENT_VERSION}+cfg.${hash}`;
}

function bypassAppIds(rulesetBody) {
  return rulesetBody.bypass_actors
    .filter((a) => a.actor_type === "Integration")
    .map((a) => a.actor_id)
    .sort();
}

test("a config file with only the required keys and no sweeper repo: every value takes its default", async () => {
  const api = fakeApi();
  const report = await sweepWithConfig(api, configText());

  assert.deepEqual(report.stamped, [REPO]);
  assert.equal(report.sweeperRepo, undefined);
  assert.equal(report.sweeperUpdatePolicy, DEFAULT_SWEEPER_UPDATE_POLICY);
  // The default identity's App is the bypass actor, and the rendered
  // payload carries the baked defaults.
  assert.deepEqual(bypassAppIds(api.ruleset("protect-main")), [3835765, 4319606]);
  assert.match(api.written(".github/dependabot.yml"), /codeql-action/);
  assert.match(api.written(".github/workflows/auto-rebase-prs.yml"), /AUTOMERGE_APP_CLIENT_ID/);
  assert.equal(
    api.written(".github/workflows/auto-rebase-prs.yml"),
    buildDesiredFiles({ org: ORG, repo: REPO, defaultBranch: "main" }).find(
      (f) => f.path === ".github/workflows/auto-rebase-prs.yml",
    ).content,
    "no schedule option reaches the render",
  );
  // The old stamp is cleared before the converge, and the new one written after.
  assert.deepEqual(api.stamps, [
    { property_name: "gh-repo-config-version", value: null },
    { property_name: "gh-repo-config-version", value: stampFor(configText()) },
    { property_name: "gh-repo-config-repo-file-hash", value: null },
  ]);
});

test("a repo's own settings file reaches its files, its ruleset and its second stamp", async () => {
  const settings = JSON.stringify({
    "codeql-paths-ignore": ["ios/**"],
    "allowed-nested-pnpm-roots": ["tools/deploy"],
    "dependabot-npm-directories": ["/web"],
    "required-checks": ["ci"],
  });
  const api = fakeApi({ settings });
  const report = await sweepWithConfig(api, configText());

  assert.deepEqual(report.stamped, [REPO]);
  assert.match(api.written(".github/codeql/codeql-config.yml"), /^ {2}- "ios\/\*\*"$/m);
  assert.match(
    api.written(".github/scripts/codeql-language-present.sh"),
    /\(top,exclude,glob\)ios/,
  );
  assert.match(
    api.written(".github/scripts/dependency-pinned-gate.sh"),
    / 'tools\/deploy\/pnpm-workspace\.yaml'/,
  );
  assert.match(api.written(".github/dependabot.yml"), /^ {6}- "\/web"$/m);
  const rule = api.ruleset("protect-main").rules.find((r) => r.type === "required_status_checks");
  assert.equal(rule.parameters.required_status_checks.at(-1).context, "ci");
  assert.deepEqual(api.stamps, [
    { property_name: "gh-repo-config-version", value: null },
    { property_name: "gh-repo-config-version", value: stampFor(configText()) },
    {
      property_name: "gh-repo-config-repo-file-hash",
      value: createHash("sha256").update(settings).digest("hex").slice(0, 8),
    },
  ]);
  // One read serves the decision, the render, the ruleset and the stamp, and
  // no request writes the file.
  const requests = api.calls.filter((c) => c.url.includes("gh-repo-config.json"));
  assert.deepEqual(
    requests.map((c) => c.method),
    ["GET"],
  );
});

test("a config file's sweep-schedule reaches the sweeper repo's sweep.yml, and its hash the stamp", async () => {
  const api = fakeApi();
  // `auto`, so the sweeper repo's PR merges and the repo is stamped.
  const text = configText({
    "sweeper-update-policy": "auto",
    "sweep-schedule": ["0 18-23 * * 1-5", "0 0-7 * * 2-6"],
  });
  await withConfigFile(text, (path) =>
    withFetch(api.fetchImpl, () =>
      runSweepFromEnv({
        ...BASE_ENV,
        GH_REPO_CONFIG_FILE: path,
        GH_REPO_CONFIG_SWEEPER_REPO: `${ORG}/${REPO}`,
      }),
    ),
  );
  assert.deepEqual(
    api
      .written(".github/workflows/sweep.yml")
      .split("\n")
      .filter((l) => /^\s*- cron:/.test(l)),
    ['    - cron: "0 18-23 * * 1-5"', '    - cron: "0 0-7 * * 2-6"'],
  );
  const hash = createHash("sha256").update(text).digest("hex").slice(0, 8);
  // The old stamp is cleared before the converge, and the new one written after.
  assert.deepEqual(api.stamps, [
    { property_name: "gh-repo-config-version", value: null },
    { property_name: "gh-repo-config-version", value: `${CURRENT_VERSION}+cfg.${hash}` },
    { property_name: "gh-repo-config-repo-file-hash", value: null },
  ]);
});

test("a populated config file reaches every consumer", async () => {
  const api = fakeApi();
  const report = await withConfigFile(
    configText({
      "named-dependabot-groups": { "acme-sdk": ["@acme/*"] },
      "dependabot-registries": REGISTRIES_JSON,
      "dependabot-ignore": ["@acme/internal-*"],
      "dependabot-cooldown-exclude": ["@example-org/*"],
      "additional-dependabot-groups": { "example-org": ["@example-org/*"] },
      "pr-automation-identity": IDENTITY_JSON,
      "auto-rebase-schedule": ["0 9 * * 1-5", "0 21 * * 1-5"],
      "version-pin": `v${CURRENT_VERSION}`,
      "sweeper-update-policy": "off",
    }),
    (path) =>
      withFetch(api.fetchImpl, () =>
        runSweepFromEnv({
          ...BASE_ENV,
          GH_REPO_CONFIG_FILE: path,
          GH_REPO_CONFIG_SWEEPER_REPO: `${ORG}/sweeper`,
        }),
      ),
  );

  assert.deepEqual(report.stamped, [REPO]);
  assert.equal(report.sweeperRepo, `${ORG}/sweeper`);
  assert.equal(report.sweeperUpdatePolicy, "off");

  // named-dependabot-groups reaches the rendered dependabot.yml, as a
  // full replacement of the baked registry.
  const dependabot = api.written(".github/dependabot.yml");
  assert.match(dependabot, /acme-sdk:/);
  assert.match(dependabot, /"@acme\/\*"/);
  assert.ok(!dependabot.includes("codeql-action:"), "baked groups replaced");
  // dependabot-registries reaches it too.
  assert.match(dependabot, /^registries:\n {2}"codeartifact":\n/m);
  assert.match(dependabot, /^ {4}registries:\n {6}- "codeartifact"$/m);
  // So does dependabot-ignore.
  assert.match(dependabot, /^ {6}- dependency-name: "@acme\/internal-\*"$/m);
  assert.match(dependabot, /^ {8}exclude-patterns:\n {10}- "@acme\/internal-\*"$/m);
  // And dependabot-cooldown-exclude and additional-dependabot-groups.
  assert.match(dependabot, /^ {6}exclude:\n {8}- "@example-org\/\*"$/m);
  assert.match(
    dependabot,
    /^ {4}groups:\n {6}example-org:\n {8}patterns:\n {10}- "@example-org\/\*"$/m,
  );

  // pr-automation-identity reaches the rendered workflows...
  const workflow = api.written(".github/workflows/auto-rebase-prs.yml");
  assert.match(workflow, /secrets\.ACME_APP_CLIENT_ID/);
  assert.match(workflow, /secrets\.ACME_APP_PRIVATE_KEY/);
  assert.match(workflow, /acme-bot\[bot\]/);
  // The default secret names survive only in the header comment's
  // worked example, never as a `secrets.` reference.
  assert.ok(
    !workflow.includes("secrets.AUTOMERGE_APP_CLIENT_ID"),
    "default secret reference replaced",
  );
  // ...and auto-rebase-schedule reaches its schedule: entries.
  assert.deepEqual(
    workflow.split("\n").filter((l) => /^\s*- cron:/.test(l)),
    ['    - cron: "0 9 * * 1-5"', '    - cron: "0 21 * * 1-5"'],
  );

  // ...and the same identity's App is the protect-main bypass actor,
  // instead of the default identity's App the org has not installed.
  // protect-automerge-branches takes that App too, beside the converger's and
  // Dependabot's.
  assert.deepEqual(bypassAppIds(api.ruleset("protect-main")), [4319606, 5550001]);
  const { bypass_actors: actors } = api.ruleset("protect-automerge-branches");
  assert.deepEqual(actors, [
    { actor_id: 4319606, actor_type: "Integration", bypass_mode: "always" },
    { actor_id: DEPENDABOT_APP_ID, actor_type: "Integration", bypass_mode: "always" },
    { actor_id: 5550001, actor_type: "Integration", bypass_mode: "always" },
  ]);
});

/**
 * Sweep, under `env`, an org with these App slugs installed and knowing only
 * `test-dependabot` by name. Resolves to the sweep's rejection and the calls
 * it made; any call past the name checks rejects it with "went past".
 */
async function sweepNaming(text, installed, env = {}) {
  const calls = [];
  const respond = (status, json) => ({
    ok: status < 300,
    status,
    statusText: String(status),
    json: async () => json,
  });
  const fetchImpl = async (url) => {
    calls.push(url.replace("https://api.github.com", "").replace(/\?.*/, ""));
    if (url.includes("/installations")) {
      const installations = installed.map((slug, i) => ({
        app_id: 5550001 + i,
        app_slug: slug,
        permissions: PR_AUTOMATION_REQUIRED_PERMISSIONS,
      }));
      return respond(200, { installations });
    }
    if (url.endsWith("/apps/test-dependabot")) return respond(200, { id: DEPENDABOT_APP_ID });
    if (url.includes("/apps/")) return respond(404, {});
    throw new Error(`the sweep went past the name checks: ${url}`);
  };
  const error = await sweepWithConfig({ fetchImpl }, text, env).then(
    () => undefined,
    (err) => err,
  );
  return { message: error?.message, calls };
}

const PR_APP = IDENTITY_JSON["app-name"];
const INSTALLATIONS_PATH = `/orgs/${ORG}/installations`;

for (const [mode, env] of [
  ["a sweep", {}],
  ["a dry run", { GH_REPO_CONFIG_DRY_RUN: "true" }],
]) {
  test(`${mode} whose App names do not all check out throws before it reads any repo`, async () => {
    const named = (keys = {}) => configText({ "pr-automation-identity": IDENTITY_JSON, ...keys });

    const otherApp = named({ "converger-identity": { "app-name": "other-converger" } });
    const mismatch = await sweepNaming(
      otherApp,
      ["test-converger", "other-converger", PR_APP],
      env,
    );
    assert.match(
      mismatch.message,
      /"converger-identity\.app-name" is "other-converger", but the sweep runs as the App "test-converger"/,
    );
    assert.deepEqual(mismatch.calls, []);

    const noConverger = await sweepNaming(named(), [PR_APP], env);
    assert.match(noConverger.message, /"converger-identity\.app-name": "test-converger" does not/);
    assert.deepEqual(noConverger.calls, [INSTALLATIONS_PATH]);

    const noPrApp = await sweepNaming(named(), ["test-converger"], env);
    assert.match(noPrApp.message, /PR-automation App acme-pr-automations is not installed/);
    assert.deepEqual(noPrApp.calls, [INSTALLATIONS_PATH]);

    const typo = named({ "dependabot-identity": { "app-name": "dependabto" } });
    const noDependabot = await sweepNaming(typo, ["test-converger", PR_APP], env);
    assert.match(noDependabot.message, /"dependabot-identity\.app-name": "dependabto" does not/);
    assert.deepEqual(noDependabot.calls, [INSTALLATIONS_PATH, "/apps/dependabto"]);

    // With every name right, the same sweep goes on to read the org.
    const right = await sweepNaming(named(), ["test-converger", PR_APP], env);
    assert.match(right.message, /went past the name checks/);
  });
}

test("a sweep on the template's example config throws before it reads any repo", async () => {
  // As shipped, and with only the converger's placeholder replaced.
  const asShipped = await sweepNaming(EXAMPLE_CONFIG, ["test-converger", PR_APP]);
  assert.match(asShipped.message, /"converger-identity\.app-name" is "<your-converger-app-slug>"/);
  assert.deepEqual(asShipped.calls, []);

  const halfFilled = EXAMPLE_CONFIG.replace("<your-converger-app-slug>", "test-converger");
  const { message, calls } = await sweepNaming(halfFilled, ["test-converger", PR_APP]);
  assert.match(message, /App <your-pr-automation-app-slug> is not installed/);
  assert.deepEqual(calls, [INSTALLATIONS_PATH]);
});

test("the PR-automation preflight checks the configured identity's App, not the default's", async () => {
  const installations = [
    {
      app_id: 3835765,
      app_slug: DEFAULT_PR_AUTOMATION_IDENTITY.appName,
      permissions: PR_AUTOMATION_REQUIRED_PERMISSIONS,
    },
    { app_id: 5550001, app_slug: "acme-pr-automations", permissions: { metadata: "read" } },
  ];
  const fetchImpl = async (url) => {
    if (url.includes("/installations")) {
      return { ok: true, status: 200, statusText: "OK", json: async () => ({ installations }) };
    }
    throw new Error(`the sweep went past the preflight: ${url}`);
  };
  await withConfigFile(configText({ "pr-automation-identity": IDENTITY_JSON }), (path) =>
    assert.rejects(
      () => withFetch(fetchImpl, () => runSweepFromEnv({ ...BASE_ENV, GH_REPO_CONFIG_FILE: path })),
      /acme-pr-automations on TheVoskamps[\s\S]*issues: none \(need write\)/,
    ),
  );
});

test("a version-pin matching CURRENT_VERSION lets the sweep run", async () => {
  const api = fakeApi();
  const report = await withConfigFile(
    configText({ "version-pin": `v${CURRENT_VERSION}` }),
    (path) =>
      withFetch(api.fetchImpl, () => runSweepFromEnv({ ...BASE_ENV, GH_REPO_CONFIG_FILE: path })),
  );
  assert.deepEqual(report.stamped, [REPO]);
});

test("an unknown key warns on stderr and the sweep still runs", async () => {
  const api = fakeApi();
  const originalError = console.error;
  const errors = [];
  console.error = (m) => errors.push(m);
  try {
    await withConfigFile(configText({ "future-key": 1 }), (path) =>
      withFetch(api.fetchImpl, () => runSweepFromEnv({ ...BASE_ENV, GH_REPO_CONFIG_FILE: path })),
    );
  } finally {
    console.error = originalError;
  }
  assert.deepEqual(errors, ['org config: unknown key "future-key" (ignored)']);
});

test("an unknown key still warns on stderr when the same file then fails the sweep", async () => {
  const partial = { ...IDENTITY_JSON, "app-owner": "acme" };
  delete partial["bot-slug"];
  const originalError = console.error;
  const errors = [];
  console.error = (m) => errors.push(m);
  try {
    await withConfigFile(configText({ "pr-automation-identity": partial }), async (path) => {
      await withFetch(
        async () => {
          throw new Error("no API call should have been made");
        },
        () =>
          assert.rejects(
            () => runSweepFromEnv({ ...BASE_ENV, GH_REPO_CONFIG_FILE: path }),
            /"pr-automation-identity\.bot-slug": required/,
          ),
      );
    });
  } finally {
    console.error = originalError;
  }
  assert.deepEqual(errors, [
    'org config: unknown key "pr-automation-identity.app-owner" (ignored)',
  ]);
});

// Every hard error must land before the first API call, so a bad pin or
// policy can never half-converge an org.
const HARD_ERRORS = [
  { name: "no config file", env: {}, match: /GH_REPO_CONFIG_FILE is required.*org config file/ },
  {
    name: "an empty config file path",
    env: { GH_REPO_CONFIG_FILE: "" },
    match: /GH_REPO_CONFIG_FILE is required.*org config file/,
  },
  {
    name: "a config file that does not exist",
    env: { GH_REPO_CONFIG_FILE: join(tmpdir(), "gh-repo-config-absent.json") },
    match: /could not be read/,
  },
  {
    name: "a malformed sweeper repo",
    env: { GH_REPO_CONFIG_FILE: ORG_CONFIG_FIXTURE, GH_REPO_CONFIG_SWEEPER_REPO: "not-a-repo" },
    match: /GH_REPO_CONFIG_SWEEPER_REPO must be owner\/repo/,
  },
];

for (const { name, env, match } of HARD_ERRORS) {
  test(`${name} fails the sweep before any API call`, async () => {
    let fetched = false;
    await withFetch(
      async () => {
        fetched = true;
        throw new Error("no API call should have been made");
      },
      async () => {
        await assert.rejects(() => runSweepFromEnv({ ...BASE_ENV, ...env }), match);
      },
    );
    assert.equal(fetched, false);
  });
}

test(
  "a config file the process cannot read fails the sweep before any API call",
  { skip: process.getuid?.() === 0 ? "mode 000 does not deny root" : false },
  async () => {
    let fetched = false;
    await withConfigFile("{}", async (path) => {
      chmodSync(path, 0o000);
      await withFetch(
        async () => {
          fetched = true;
          throw new Error("no API call should have been made");
        },
        async () => {
          const named = unreadableConfigError(path);
          await assert.rejects(() => readOrgConfig(path), named);
          await assert.rejects(
            () => runSweepFromEnv({ ...BASE_ENV, GH_REPO_CONFIG_FILE: path }),
            named,
          );
        },
      );
    });
    assert.equal(fetched, false);
  },
);

for (const [name, text, match] of [
  ["invalid JSON", "{ nope", /invalid JSON/],
  ["a non-object top level", "[]", /top level must be a JSON object/],
  [
    "a bad named-groups shape",
    configText({ "named-dependabot-groups": { g: [] } }),
    /"named-dependabot-groups\.g"/,
  ],
  [
    "a partial identity",
    configText({ "pr-automation-identity": { "app-name": "acme" } }),
    /"pr-automation-identity\.app-client-id-secret"/,
  ],
  ["a bad policy", configText({ "sweeper-update-policy": "sometimes" }), /"sweeper-update-policy"/],
  [
    "a bad sweep-schedule under policy off",
    configText({ "sweep-schedule": ["hourly"], "sweeper-update-policy": "off" }),
    /"sweep-schedule": every entry .* got "hourly"/,
  ],
  ["a bad pin shape", configText({ "version-pin": "1.2.3" }), /"version-pin"/],
  [
    "a pin naming another release",
    configText({ "version-pin": "v0.0.1" }),
    /"version-pin" is v0\.0\.1 but this converger is/,
  ],
]) {
  test(`${name} in the config file fails the sweep before any API call`, async () => {
    let fetched = false;
    await withConfigFile(text, (path) =>
      withFetch(
        async () => {
          fetched = true;
          throw new Error("no API call should have been made");
        },
        async () => {
          await assert.rejects(
            () => runSweepFromEnv({ ...BASE_ENV, GH_REPO_CONFIG_FILE: path }),
            match,
          );
        },
      ),
    );
    assert.equal(fetched, false);
  });
}
