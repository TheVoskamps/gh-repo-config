import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  buildDesiredFiles,
  assertNoUnresolvedTokens,
  renderDependabotYml,
  renderNamedGroupsBlock,
  NAMED_DEPENDABOT_GROUPS,
  COMMUNITY_FILE_PATHS,
  SWEEPER_WORKFLOW_PATH,
} from "../dist/index.js";
import { readAssetText } from "../dist/index.js";

const CTX = { org: "TheVoskamps", repo: "example", defaultBranch: "main" };

// CTX's own repo, named as the org's sweeper repo (issue #92) — the one
// identity under which `buildDesiredFiles` emits the sweeper workflow.
const SWEEPER_OPTIONS = { sweeperRepo: `${CTX.org}/${CTX.repo}` };

/**
 * The job ids of a workflow, in file order.
 *
 * Counting jobs by "keys indented two spaces" does NOT work: `on:`'s own
 * keys sit at the same indent, so such a regex reports `push:` and
 * `schedule:` as jobs. It has to be scoped to the top-level `jobs:`
 * mapping first, which is what the slice below does — everything after
 * the `jobs:` line up to the next column-0 key.
 *
 * Within that slice, only lines matching GitHub's own job-id syntax
 * (start with a letter or `_`, then alphanumerics / `-` / `_`) count. The
 * character class is load-bearing rather than cosmetic: a `#` comment is
 * excluded by it, and `assets/codeql.yml`'s jobs block opens with a
 * two-space-indented comment line that happens to END IN A COLON, so a
 * looser pattern reports the comment as a job.
 *
 * Deliberately hand-rolled instead of parsed with `js-yaml`, per the
 * "committed code imports only what `package.json` declares" rule in
 * `docs/rules/extensions/code-style.md`. `package.json` declares no
 * YAML parser, so reaching for a real one means declaring the
 * dependency first.
 */
const workflowJobIds = (content) => {
  const lines = content.split("\n");
  const start = lines.indexOf("jobs:");
  assert.ok(start >= 0, "workflow has a top-level jobs: mapping");
  const ids = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break; // next top-level key closes the mapping
    const m = /^ {2}([A-Za-z_][A-Za-z0-9_-]*):[ \t]*(#.*)?$/.exec(line);
    if (m) ids.push(m[1]);
  }
  return ids;
};

// The org's community-file seed content, as `readOrgCommunityFiles`
// would return it (issue #90). Passed explicitly here: `buildDesiredFiles`
// is pure and takes the content as an input rather than reading it.
const COMMUNITY_CONTENT = {
  CONTRIBUTORS: "Ada Lovelace <ada@example.org>\n",
  LICENSE: "MIT License\n\nCopyright (c) Example Org\n",
  PATENTS: "No patent grant.\n",
  "PRIOR_ART.md": "# Prior art\n\nNone recorded.\n",
};

test("buildDesiredFiles emits dependabot + codeql + pr-automation workflow/config + gate/guard workflows + the codeartifact-auth action + scripts + community files", () => {
  const files = buildDesiredFiles(CTX, { communityFiles: COMMUNITY_CONTENT });
  const paths = files.map((f) => f.path);
  assert.deepEqual(paths, [
    ".github/dependabot.yml",
    ".github/workflows/dependency-install-gate.yml",
    ".github/workflows/dependency-pinned-gate.yml",
    ".github/workflows/no-back-merging-guard.yml",
    ".github/workflows/codeql.yml",
    ".github/workflows/auto-enable-automerge.yml",
    ".github/workflows/auto-rebase-prs.yml",
    ".github/workflows/tag-on-version-merge.yml",
    ".github/codeql/codeql-config.yml",
    ".github/actions/codeartifact-auth/action.yml",
    ".github/scripts/dependency-install-gate.sh",
    ".github/scripts/dependency-pinned-gate.sh",
    ".github/scripts/test-dependency-pinned-gate.sh",
    ".github/scripts/no-back-merging-guard.sh",
    ".github/scripts/test-no-back-merging-guard.sh",
    ".github/scripts/codeql-language-present.sh",
    ".github/scripts/test-codeql-language-present.sh",
    ".github/scripts/auto-rebase-lockfile-regen.sh",
    ".github/scripts/test-auto-rebase-lockfile-regen.sh",
    ".github/scripts/codeartifact-auth.sh",
    ".github/scripts/test-codeartifact-auth.sh",
    ".github/scripts/install-dasel.sh",
    ".github/scripts/test-install-dasel.sh",
    ".github/scripts/toolchain-versions.sh",
    ".github/scripts/test-toolchain-versions.sh",
    "CONTRIBUTORS",
    "LICENSE",
    "PATENTS",
    "PRIOR_ART.md",
  ]);
});

test("buildDesiredFiles with no options renders the default named groups; an org registry replaces them in dependabot.yml only (issue #88)", () => {
  const dependabotOf = (files) => files.find((f) => f.path === ".github/dependabot.yml").content;
  const bare = buildDesiredFiles(CTX);
  const empty = buildDesiredFiles(CTX, {});
  assert.deepEqual(empty, bare);
  assert.ok(dependabotOf(bare).includes(NAMED_DEPENDABOT_GROUPS));

  const orgGroups = { "acme-sdk": ["@acme/*"] };
  const overridden = buildDesiredFiles(CTX, { namedDependabotGroups: orgGroups });
  const dep = dependabotOf(overridden);
  assert.ok(dep.includes(renderNamedGroupsBlock(orgGroups)));
  assert.doesNotMatch(dep, /codeql-action:/);
  // Every other payload is untouched by the registry.
  const others = (files) => files.filter((f) => f.path !== ".github/dependabot.yml");
  assert.deepEqual(others(overridden), others(bare));
});

test("an org-supplied PR-automation identity reaches every PR-automation workflow and nothing else (issue #89)", () => {
  const bare = buildDesiredFiles(CTX);
  const identity = {
    appName: "acme-pr-bot",
    appClientIdSecret: "ACME_BOT_APP_CLIENT_ID",
    appPrivateKeySecret: "ACME_BOT_APP_PRIVATE_KEY",
    botSlug: "acme-pr-bot[bot]",
  };
  const overridden = buildDesiredFiles(CTX, { prAutomationIdentity: identity });
  const PR_AUTOMATION = [
    ".github/workflows/auto-enable-automerge.yml",
    ".github/workflows/auto-rebase-prs.yml",
    ".github/workflows/tag-on-version-merge.yml",
  ];
  for (const path of PR_AUTOMATION) {
    const f = overridden.find((x) => x.path === path);
    assert.match(f.content, /secrets\.ACME_BOT_APP_CLIENT_ID/, path);
    // The template's own comment header still mentions the example
    // secret names in prose, so assert on the `secrets.` reference.
    assert.doesNotMatch(f.content, /secrets\.AUTOMERGE_APP_CLIENT_ID/, path);
    assert.doesNotThrow(() => assertNoUnresolvedTokens(f.content, path));
  }
  const others = (files) => files.filter((f) => !PR_AUTOMATION.includes(f.path));
  assert.deepEqual(others(overridden), others(bare));
});

test("an org auto-rebase schedule reaches auto-rebase-prs.yml's cron run and nothing else", () => {
  const REBASE = ".github/workflows/auto-rebase-prs.yml";
  const bare = buildDesiredFiles(CTX);
  const schedule = ["0 9 * * 1-5", "0 21 * * 1-5"];
  const scheduled = buildDesiredFiles(CTX, { autoRebaseSchedule: schedule });

  const isCron = (l) => /^\s*- cron:/.test(l);
  const rebaseOf = (files) => files.find((f) => f.path === REBASE).content.split("\n");
  const bareLines = rebaseOf(bare);
  const lines = rebaseOf(scheduled);
  assert.deepEqual(
    lines.filter(isCron),
    schedule.map((e) => `    - cron: "${e}"`),
  );
  assert.deepEqual(
    lines.filter((l) => !isCron(l)),
    bareLines.filter((l) => !isCron(l)),
  );
  assert.equal(bareLines.filter(isCron).length, 3, "the template's default entries");
  assert.doesNotThrow(() => assertNoUnresolvedTokens(lines.join("\n"), REBASE));

  const others = (files) => files.filter((f) => f.path !== REBASE);
  assert.deepEqual(others(scheduled), others(bare));
});

test("an auto-rebase schedule entry holding a __…__ run renders as written on every repo", () => {
  const REBASE = ".github/workflows/auto-rebase-prs.yml";
  const schedule = ["__FOO__ * * * *", "__GH_ORG__ 9 * * 1-5"];
  const cronLinesOf = (ctx) =>
    buildDesiredFiles(ctx, { autoRebaseSchedule: schedule })
      .find((f) => f.path === REBASE)
      .content.split("\n")
      .filter((l) => /^\s*- cron:/.test(l));
  const expected = ['    - cron: "__FOO__ * * * *"', '    - cron: "__GH_ORG__ 9 * * 1-5"'];
  assert.deepEqual(cronLinesOf(CTX), expected);
  assert.deepEqual(
    cronLinesOf({ org: "Other", repo: "else", defaultBranch: CTX.defaultBranch }),
    expected,
  );
});

test("a registry name or value, or an ignore pattern, holding a __…__ run builds an identical dependabot.yml on every repo", () => {
  const options = {
    dependabotRegistries: {
      npm: { type: "npm-registry", token: "${{secrets.MY__NPM__TOKEN}}" },
      "__GH_ORG__-pypi": { type: "python-index", url: "https://__GH_REPO__.example" },
    },
    dependabotIgnore: ["__GH_REPO__-internal", "__FOO__"],
  };
  const dependabotOf = (ctx) =>
    buildDesiredFiles(ctx, options).find((f) => f.path === ".github/dependabot.yml").content;
  const a = dependabotOf(CTX);
  assert.equal(dependabotOf({ org: "Other", repo: "else", defaultBranch: CTX.defaultBranch }), a);
  assert.match(a, /^ {4}"token": "\$\{\{secrets\.MY__NPM__TOKEN\}\}"$/m);
  assert.match(a, /^ {2}"__GH_ORG__-pypi":$/m);
  assert.match(a, /^ {4}"url": "https:\/\/__GH_REPO__\.example"$/m);
  assert.match(a, /^ {6}- "__GH_ORG__-pypi"$/m);
  assert.match(a, /^ {6}- dependency-name: "__GH_REPO__-internal"$/m);
  assert.match(a, /^ {6}- dependency-name: "__FOO__"$/m);
  assert.match(a, /^ {10}- "__FOO__"$/m);
});

test("a per-repo token in a named group's name or pattern resolves per repo, as when the groups were part of the template", () => {
  const namedDependabotGroups = {
    "__GH_REPO__-sdk": ["@acme/*"],
    acme: ["__GH_ORG__-x", "__DEFAULT_BRANCH__-y"],
  };
  const OTHER = { org: "Other", repo: "else", defaultBranch: "trunk" };
  // The groups block spliced into the template before the token pass.
  const asTemplate = readAssetText("ecosystem-block.yml").replace(
    /^( *)__NAMED_GROUPS_BLOCK__$/m,
    (_, indent) => indent + renderNamedGroupsBlock(namedDependabotGroups),
  );
  for (const ctx of [CTX, OTHER]) {
    const content = buildDesiredFiles(ctx, { namedDependabotGroups }).find(
      (f) => f.path === ".github/dependabot.yml",
    ).content;
    assert.equal(
      content,
      renderDependabotYml(readAssetText("dependabot.yml"), asTemplate, ctx, {
        namedDependabotGroups: {},
      }),
    );
    assert.match(content, new RegExp(`^ {6}${ctx.repo}-sdk:$`, "m"));
    assert.match(content, new RegExp(`^ {10}- "${ctx.org}-x"$`, "m"));
    assert.match(content, new RegExp(`^ {10}- "${ctx.defaultBranch}-y"$`, "m"));
  }
});

test("a named group's name or pattern holding a run no per-repo token resolves fails the dependabot.yml render", () => {
  for (const namedDependabotGroups of [{ acme: ["a__B__"] }, { __B__: ["acme"] }]) {
    assert.throws(
      () => buildDesiredFiles(CTX, { namedDependabotGroups }),
      /Template \.github\/dependabot\.yml has unresolved placeholder\(s\).*__B__/,
    );
  }
});

test("a NUL in a named group's name renders as written", () => {
  const namedDependabotGroups = { "a\u00000\u0000b": ["acme"] };
  for (const options of [
    { namedDependabotGroups },
    { namedDependabotGroups, dependabotIgnore: ["x"] },
  ]) {
    const content = buildDesiredFiles(CTX, options).find(
      (f) => f.path === ".github/dependabot.yml",
    ).content;
    assert.ok(content.split("\n").includes("      a\u00000\u0000b:"), JSON.stringify(content));
  }
});

test("an identity value holding a line and a schedule: key leaves the org's schedule in the template's cron run", () => {
  const REBASE = ".github/workflows/auto-rebase-prs.yml";
  const prAutomationIdentity = {
    appName: "acme-pr-bot",
    appClientIdSecret: "ACME_ID",
    appPrivateKeySecret: "ACME_KEY",
    botSlug: 'acme[bot]\n  schedule:\n    - cron: "1 1 * * *"',
  };
  const schedule = ["0 9 * * 1-5"];
  const content = buildDesiredFiles(CTX, {
    prAutomationIdentity,
    autoRebaseSchedule: schedule,
  }).find((f) => f.path === REBASE).content;
  const lines = content.split("\n");
  assert.equal(lines.filter((l) => l === '    - cron: "0 9 * * 1-5"').length, 1);
  assert.ok(!content.includes("0 15-23 * * 1-5"), "the template's default entries are replaced");
  assert.ok(content.includes(prAutomationIdentity.botSlug), "the identity value renders as given");
});

test("the CodeQL config lands at the exact path the workflow's config-file: line references", () => {
  const files = buildDesiredFiles(CTX);
  const workflow = files.find((f) => f.path === ".github/workflows/codeql.yml");
  const config = files.find((f) => f.path === ".github/codeql/codeql-config.yml");
  assert.ok(workflow, "codeql workflow present");
  assert.ok(config, "codeql config present");
  // The workflow references the config via a leading-`./` relative path;
  // the two must stay consistent (issue #16).
  assert.match(workflow.content, /config-file:\s*\.\/\.github\/codeql\/codeql-config\.yml/);
});

test("the CodeQL workflow renders the per-repo default branch", () => {
  const files = buildDesiredFiles({ org: "O", repo: "r", defaultBranch: "trunk" });
  const workflow = files.find((f) => f.path === ".github/workflows/codeql.yml");
  assert.match(workflow.content, /branches: \[trunk\]/);
});

test("scripts are marked executable; yaml/config is not", () => {
  const files = buildDesiredFiles(CTX);
  for (const f of files) {
    if (f.path.endsWith(".sh")) {
      assert.equal(f.executable, true, `${f.path} should be executable`);
    } else {
      assert.equal(f.executable, false, `${f.path} should not be executable`);
    }
  }
});

test("with no repo settings, scripts ship byte-for-byte verbatim (no token substitution applied)", () => {
  const files = buildDesiredFiles(CTX);
  for (const f of files) {
    if (!f.path.endsWith(".sh")) continue;
    const name = f.path.split("/").pop();
    assert.equal(f.content, readAssetText(name), `${name} must be verbatim`);
  }
});

test("no rendered workflow or action calls the dasel installer, which callers run on demand", () => {
  const files = buildDesiredFiles(CTX, SWEEPER_OPTIONS);
  for (const f of files) {
    if (f.path.endsWith(".sh")) continue;
    assert.doesNotMatch(f.content, /install-dasel\.sh/, f.path);
  }
});

test("every rendered .yml file has zero unresolved tokens", () => {
  const files = buildDesiredFiles(CTX);
  for (const f of files) {
    if (f.path.endsWith(".yml")) {
      assert.doesNotThrow(() => assertNoUnresolvedTokens(f.content, f.path));
    }
  }
});

test("PR-automation workflows reference the AUTOMERGE secrets, and the REST-merge pass sits on the workflow_run side", () => {
  const files = buildDesiredFiles(CTX);
  const automerge = files.find((f) => f.path === ".github/workflows/auto-enable-automerge.yml");
  const rebase = files.find((f) => f.path === ".github/workflows/auto-rebase-prs.yml");
  assert.ok(automerge, "auto-enable-automerge.yml present");
  assert.ok(rebase, "auto-rebase-prs.yml present");
  const tag = files.find((f) => f.path === ".github/workflows/tag-on-version-merge.yml");
  assert.ok(tag, "tag-on-version-merge.yml present");

  for (const f of [automerge, rebase, tag]) {
    assert.match(f.content, /client-id: \${{ secrets\.AUTOMERGE_APP_CLIENT_ID }}/);
    assert.match(f.content, /secrets\.AUTOMERGE_APP_PRIVATE_KEY/);
    // actions/create-github-app-token deprecated `app-id` in favour of
    // `client-id`; the deprecated input must not ship org-wide again.
    // Anchored to a `with:`-block key so the headers, which name the
    // deprecated input in prose, do not read as shipping it.
    assert.doesNotMatch(f.content, /^ *app-id:/m);
  }

  // Issue #77 moved the Dependabot REST-merge sweep out of
  // auto-enable-automerge.yml (where it was a second job firing on the
  // same workflow_run event as the rebase sweep, so one logical sweep
  // cost two billable jobs) and into auto-rebase-prs.yml's single job.
  // auto-enable-automerge.yml is now pull_request-only, which is why it
  // no longer carries the workflow_run trigger.
  assert.match(rebase.content, /workflows: \[no-back-merging-guard\]/);
  assert.doesNotMatch(automerge.content, /workflow_run:/);
  assert.doesNotMatch(automerge.content, /^ {2}dependabot-rest-merge:$/m);
  assert.match(rebase.content, /- name: REST-merge green Dependabot PRs/);
});

// Every fanned-out workflow's exact job set. Job count is a first-class
// constraint on this payload: GitHub bills a whole minute per JOB, rounded
// up, so a wrapper job doing three seconds of work costs a full minute
// while a check NAME costs nothing. Issue #77 collapsed the shapes that
// paid jobs for names, and this table is what stops a re-split.
//
// Each expected list is the fewest jobs its workflow can run as. Per
// workflow, why its list is what it is:
//   - dependency-install-gate: detect + gate + aggregator -> one job that
//     is also the required check.
//   - dependency-pinned-gate:  the same three -> one, likewise.
//   - codeql: detect + matrixed analyze + aggregator -> one ubuntu job
//     named `codeql-required` (the action takes a comma-separated language
//     list) plus `analyze-swift`, which runs on whatever non-ubuntu runner
//     the detect step resolved and so cannot fold into the ubuntu job.
//     Two is the floor here, not a leftover.
//   - auto-enable-automerge: lost `dependabot-rest-merge`, which fired on
//     the same workflow_run event as auto-rebase-prs' sweep and so cost a
//     second billable job for one logical sweep; it is now a step inside
//     auto-rebase-prs' existing job.
//   - no-back-merging-guard and auto-rebase-prs were already single-job
//     and are unchanged; they are listed so the table covers the whole
//     payload rather than only the workflows #77 edited.
//   - sweep (issue #92) is new and single-job by the same argument:
//     splitting "resolve the pin", "verify the tarball", and "run the
//     sweep" into separate jobs would triple the sweeper repo's per-tick
//     cost for isolation step ordering already provides.
//   - tag-on-version-merge is single-job by the same argument: comparing
//     the versions, reading the opt-in property and creating the tag are
//     steps, so a push that changes package.json bills one minute. A push
//     that leaves it alone starts no run.
const EXPECTED_JOBS = {
  ".github/workflows/dependency-install-gate.yml": ["install-gate-required"],
  ".github/workflows/dependency-pinned-gate.yml": ["pinned-gate-required"],
  ".github/workflows/no-back-merging-guard.yml": ["no-back-merging-guard"],
  ".github/workflows/codeql.yml": ["codeql-required", "analyze-swift"],
  ".github/workflows/auto-enable-automerge.yml": ["enable-automerge"],
  ".github/workflows/auto-rebase-prs.yml": ["rebase"],
  ".github/workflows/tag-on-version-merge.yml": ["tag"],
  [SWEEPER_WORKFLOW_PATH]: ["sweep"],
};

test("every fanned-out workflow renders exactly the jobs the collapse left it", () => {
  // Built as the sweeper repo, so the sweeper workflow is in the payload
  // and comes under the same constraint as every other one.
  const workflows = buildDesiredFiles(CTX, SWEEPER_OPTIONS).filter((f) =>
    f.path.startsWith(".github/workflows/"),
  );
  // A new workflow must not be able to escape the job-count constraint by
  // simply not appearing in the table above.
  assert.deepEqual(
    workflows.map((f) => f.path).sort(),
    Object.keys(EXPECTED_JOBS).sort(),
    "every rendered workflow has an entry in EXPECTED_JOBS",
  );
  for (const wf of workflows) {
    assert.deepEqual(workflowJobIds(wf.content), EXPECTED_JOBS[wf.path], `${wf.path} job set`);
  }
});

test("workflowJobIds counts jobs, not same-indent trigger or comment keys", () => {
  // Guards the helper itself against both ways an indent-only pattern
  // misreads a key as a job: `on:`'s own keys share the job indent (the
  // defect in the original "count two-space-indented keys" assertion this
  // replaced), and a jobs-block comment line can end in a colon.
  const sample = [
    "on:",
    "  push:",
    "    branches: [main]",
    "  schedule:",
    "    - cron: 0 0 * * *",
    "jobs:",
    "  # A COMMENT THAT ENDS IN A COLON:",
    "  real-job:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: true",
    "  second_job: # trailing comment",
    "    runs-on: ubuntu-latest",
    "permissions:",
    "  contents: read",
  ].join("\n");
  assert.deepEqual(workflowJobIds(sample), ["real-job", "second_job"]);
});

test("gate/guard workflows carry the per-repo default branch", () => {
  const files = buildDesiredFiles({ org: "O", repo: "r", defaultBranch: "trunk" });
  const workflows = files.filter((f) => f.path.startsWith(".github/workflows/"));
  for (const wf of workflows) {
    assert.match(wf.content, /branches: \[trunk\]/, `${wf.path}`);
  }
});

const CODEARTIFACT_ACTION_PATH = ".github/actions/codeartifact-auth/action.yml";

test("the codeartifact-auth action ships verbatim, non-executable, at the path its callers reference", () => {
  const files = buildDesiredFiles(CTX);
  const action = files.find((f) => f.path === CODEARTIFACT_ACTION_PATH);
  assert.ok(action, "codeartifact-auth action.yml present");
  // Verbatim: the action carries nothing per-repo, so it must be a
  // byte-for-byte copy of the asset (issue #39).
  assert.equal(action.content, readAssetText("codeartifact-auth-action.yml"));
  assert.equal(action.executable, false);
  assert.equal(action.honoredLocations, undefined);
  assert.match(action.content, /using: composite/);
});

test("the codeartifact-auth action carries no per-repo tokens to render", () => {
  const a = buildDesiredFiles({ org: "O", repo: "r", defaultBranch: "trunk" });
  const b = buildDesiredFiles({ org: "P", repo: "s", defaultBranch: "main" });
  const pick = (files) => files.find((f) => f.path === CODEARTIFACT_ACTION_PATH).content;
  assert.equal(pick(a), pick(b));
});

test("the install gate calls the codeartifact-auth action at the path it ships to", () => {
  const files = buildDesiredFiles(CTX);
  const gate = files.find((f) => f.path === ".github/workflows/dependency-install-gate.yml");
  assert.ok(gate, "dependency-install-gate.yml present");
  // The `uses:` path and the action's own target path must stay
  // consistent — a local composite action resolves by directory.
  assert.match(gate.content, /uses: \.\/\.github\/actions\/codeartifact-auth/);
  assert.equal(CODEARTIFACT_ACTION_PATH, ".github/actions/codeartifact-auth/action.yml");
  assert.ok(files.some((f) => f.path === CODEARTIFACT_ACTION_PATH));
  // The variable name is static because a composite action cannot read
  // the `vars` context; the value must therefore be passed in.
  assert.match(gate.content, /role: \$\{\{ vars\.CODEARTIFACT_ROLE \}\}/);
  // The auth step is skipped when no Node package manager is present.
  // Issue #77 collapsed the per-PM matrix into one job, so the guard is
  // no longer `matrix.pm != 'pip'` but a step-level condition off the
  // detect step's output. The guard itself is load-bearing either way:
  // the action configures only npm, pnpm, and, when CODEARTIFACT_ROLE
  // names no scope, yarn Berry, and without it a pip-only
  // repo would still perform a real role assumption and a real token
  // mint, so an AWS-side failure would redden a REQUIRED check on a repo
  // with no CodeArtifact dependency at all.
  assert.match(
    gate.content,
    /- name: Authenticate against CodeArtifact\n\s+if: \$\{\{ steps\.detect\.outputs\.node == 'true' \}\}\n/,
  );
  // And it must still run BEFORE the installs that consume the
  // credential it writes.
  const authAt = gate.content.indexOf("- name: Authenticate against CodeArtifact");
  const installAt = gate.content.indexOf(
    "- name: Strict install over every present package manager",
  );
  assert.ok(authAt > 0 && installAt > 0);
  assert.ok(authAt < installAt, "codeartifact-auth must precede the install loop");
});

test("the install gate grants id-token: write on its single job only", () => {
  const files = buildDesiredFiles(CTX);
  const gate = files.find((f) => f.path === ".github/workflows/dependency-install-gate.yml");
  const idTokenGrants = gate.content.match(/^\s*id-token: write$/gm) ?? [];
  assert.equal(idTokenGrants.length, 1, "exactly one id-token: write grant");

  // Issue #77 collapsed detect/gate/aggregator into the one
  // `install-gate-required` job, so the grant now sits on the job that
  // is also the required check. It must still be a JOB-level grant on
  // that job — never the workflow-level `permissions:` block, which
  // would extend it to any job added later.
  const at = (needle) => gate.content.indexOf(needle);
  const grantAt = gate.content.search(/^\s*id-token: write$/m);
  assert.deepEqual(
    workflowJobIds(gate.content),
    ["install-gate-required"],
    "the grant's job is the workflow's only job",
  );
  assert.ok(at("\n  install-gate-required:") < grantAt);
  assert.ok(grantAt < at("\n    steps:"), "grant is inside the job's permissions block");

  // The latent-grant rationale must travel with the grant: an auditor
  // seeing `id-token: write` on a repo with no CodeArtifact needs to
  // find the explanation in the file itself.
  assert.match(gate.content, /LATENT/);
  assert.match(gate.content, /no IAM role's trust policy/);
});

test("the install gate and the lockfile regen take Node from the repo, falling back to 22", () => {
  const files = buildDesiredFiles(CTX);
  const content = (path) => files.find((f) => f.path === path).content;
  const gate = content(".github/workflows/dependency-install-gate.yml");
  const rebase = content(".github/workflows/auto-rebase-prs.yml");

  // The detection passes the version itself, so setup-node never parses a
  // repo file, and where it sets none, setup-node installs Node 22.
  const setupNode =
    /- name: Set up Node\n(?:\s+(?:if|id|continue-on-error): .+\n)*\s+uses: actions\/setup-node@[0-9a-f]{40} # v\S+\n\s+with:\n\s+node-version: \$\{\{ steps\.node-version\.outputs\.version \|\| '22' \}\}\n/;
  for (const wf of [gate, rebase]) {
    assert.match(wf, setupNode);
    assert.doesNotMatch(wf, /node-version-file/);
    assert.doesNotMatch(wf, /^\s+node-version: 22$/m);
  }

  // Both read the version with the same step, so they can never disagree
  // about it: every line of it, from its `- name:` to its last, but its
  // `if:`, which guards it as its own job's `Set up Node` is.
  const detection = (wf) => {
    const lines = wf.split("\n");
    const start = lines.findIndex((line) => /^ +- name: Detect the Node version$/.test(line));
    assert.ok(start >= 0, "a Detect the Node version step");
    const body = " ".repeat(lines[start].indexOf("-") + 2);
    let end = start + 1;
    while (end < lines.length && (lines[end] === "" || lines[end].startsWith(body))) end++;
    while (lines[end - 1] === "") end--;
    return lines.slice(start, end).filter((line) => !line.startsWith(`${body}if: `));
  };
  assert.deepEqual(detection(rebase), detection(gate));
  const step = detection(gate);
  const run = step.findIndex((line) => /^ +run: \|$/.test(line));
  assert.ok(run > 0, "a run block");
  const indent = `${/^ +/.exec(step[run])[0]}  `;
  const script = step
    .slice(run + 1)
    .map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line))
    .join("\n");

  // Runs the detection step in a checkout holding `tree`, with `links`
  // (path to symlink target) and `dirs` created beside it, and returns its
  // exit status, stdout, stderr and what it wrote to $GITHUB_OUTPUT.
  const detect = (tree, { links = {}, dirs = [] } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "gh-repo-config-test-"));
    try {
      for (const [path, body] of Object.entries(tree)) {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), body);
      }
      for (const path of dirs) mkdirSync(join(dir, path), { recursive: true });
      for (const [path, target] of Object.entries(links)) {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        symlinkSync(target, join(dir, path));
      }
      const output = join(dir, "github-output");
      writeFileSync(output, "");
      const run = spawnSync("bash", ["-c", script], {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, GITHUB_OUTPUT: output },
      });
      return {
        status: run.status,
        stdout: run.stdout,
        stderr: run.stderr,
        output: readFileSync(output, "utf8"),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  // The step reports the version and publishes it as its `version` output,
  // and the candidate it came from, if any, as its `file` output.
  const installs = (tree, opts) => {
    const run = detect(tree, opts);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const version = /^version=(.*)\n(?:file=.+\n)?$/.exec(run.output)?.[1];
    assert.ok(version !== undefined, run.output);
    assert.equal(run.stdout, `Node version: ${version}\n`);
    return version;
  };
  // An accepted version below the Node 22 floor sets up Node 22, with a
  // warning naming the file, quoting the version and naming the floor.
  const floored = (file, tree, version) => {
    const run = detect(tree);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.equal(run.stderr, "", run.stderr);
    assert.equal(run.output, `version=22\nfile=${file}\n`);
    assert.equal(
      run.stdout,
      `::warning::${file} sets Node ${JSON.stringify(version)}, below the Node 22 floor; ` +
        "setting up Node 22 instead.\nNode version: 22\n",
    );
  };
  const FORMS = {
    plain: "one non-blank line holding a version",
    mise: "TOML whose [tools] node is a version",
    "tool-versions": "exactly one node or nodejs line",
  };
  // A rejected candidate never fails the step: it writes a warning naming
  // the file, quoting what it found and listing the accepted forms for its
  // kind, with no traceback, exits 0, and reports `rejected` with no
  // version, so `Set up Node` falls back to Node 22.
  const rejects = (file, kind, tree, found, opts) => {
    const run = detect(tree, opts);
    assert.equal(run.status, 0, JSON.stringify(tree) + run.stdout + run.stderr);
    assert.equal(run.stderr, "", run.stderr);
    assert.equal(run.output, "rejected=true\n");
    const head = `::warning::${file} specifies Node in no accepted form. Found: `;
    assert.ok(run.stdout.startsWith(head), run.stdout);
    if (found !== undefined) assert.ok(run.stdout.startsWith(head + found), run.stdout);
    assert.ok(run.stdout.includes(`. Accepted for ${file}: ${FORMS[kind]}`), run.stdout);
    assert.ok(run.stdout.includes("MAJOR.MINOR.PATCH"), run.stdout);
  };

  // No candidate specifies Node: Node 22, from no file.
  assert.equal(installs({}), "22");
  assert.equal(installs({ "package.json": JSON.stringify({ engines: { node: "20" } }) }), "22");
  assert.equal(detect({}).output, "version=22\n");
  assert.equal(detect({ "mise.toml": '[tools]\npython = "3.12"\n' }).output, "version=22\n");
  // A candidate that specifies Node is named as the version's file.
  assert.equal(detect({ ".nvmrc": "24\n" }).output, "version=24\nfile=.nvmrc\n");
  assert.equal(
    detect({ "mise.toml": '[tools]\npython = "3.12"\n', ".tool-versions": "nodejs 30\n" }).output,
    "version=30\nfile=.tool-versions\n",
  );
  assert.equal(
    detect({ ".config/mise/config.toml": '[tools]\nnode = "lts/*"\n' }).output,
    "version=lts/*\nfile=.config/mise/config.toml\n",
  );

  // .nvmrc and .node-version: one version line, nothing else but
  // surrounding whitespace.
  for (const file of [".nvmrc", ".node-version"]) {
    for (const [body, version] of [
      ["24\n", "24"],
      ["24", "24"],
      ["24.11\n", "24.11"],
      ["v24.11.0\r\n", "v24.11.0"],
      ["\n  22.1.0  \n\n", "22.1.0"],
      ["lts/*\n", "lts/*"],
      ["lts/jod\n", "lts/jod"],
      ["lts/krypton\n", "lts/krypton"],
    ]) {
      assert.equal(installs({ [file]: body }), version, body);
    }
    for (const [body, version] of [
      ["20\n", "20"],
      ["4\n", "4"],
      ["v5.12.0\n", "v5.12.0"],
      ["21.99.99\n", "21.99.99"],
      ["0\n", "0"],
      ["lts/argon\n", "lts/argon"],
      ["lts/iron\n", "lts/iron"],
    ]) {
      floored(file, { [file]: body }, version);
    }
    // The MAJOR is compared whatever its length or leading zeros.
    assert.equal(installs({ [file]: "022\n" }), "022");
    assert.equal(installs({ [file]: "100\n" }), "100");
    assert.equal(installs({ [file]: `${"9".repeat(5000)}\n` }), "9".repeat(5000));
    floored(file, { [file]: "0021\n" }, "0021");
    rejects(file, "plain", { [file]: "system\n" }, JSON.stringify("system\n"));
    for (const body of [
      "# 20\n",
      "# the LTS line\n20\n",
      "20\n21\n",
      "20 # LTS\n",
      "lts\n",
      "node\n",
      "node 20\n",
      "",
      "\n \n",
      ">=20\n",
      "^20\n",
      "20.x\n",
      "1.2.3.4\n",
      "v\n",
      "V20\n",
      "lts/Iron\n",
      "lts/iron-nightly\n",
      "lts/-1\n",
      "22-nightly\n",
      "٢٠\n",
      JSON.stringify({ volta: { node: "20" } }),
      '[tools]\nnode = "20"\n',
    ]) {
      rejects(file, "plain", { [file]: body }, JSON.stringify(body));
    }
  }

  // mise: parses as TOML, and `[tools] node` is a version string or a
  // table whose `version` is one.
  const mise = (body) => ({ "mise.toml": body });
  assert.equal(installs(mise('[tools]\nnode = "24"\n')), "24");
  assert.equal(installs(mise('[tools]\r\nnode = "v24.11.0"\r\n')), "v24.11.0");
  assert.equal(installs(mise('[tools]\nnode = { version = "lts/*" }\n')), "lts/*");
  assert.equal(installs(mise('[tools.node]\nversion = "22"\n')), "22");
  floored("mise.toml", mise('[tools]\nnode = "18"\n'), "18");
  floored("mise.toml", mise('[tools]\nnode = { version = "lts/hydrogen" }\n'), "lts/hydrogen");
  // A mise file that parses with no `[tools] node` does not specify Node.
  assert.equal(installs(mise('[tools]\npython = "3.12"\n')), "22");
  assert.equal(installs(mise("tools = 5\n")), "22");
  assert.equal(installs(mise("")), "22");
  assert.equal(
    installs({ "mise.toml": '[tools]\npython = "3.12"\n', ".tool-versions": "nodejs 24\n" }),
    "24",
  );
  rejects("mise.toml", "mise", mise('[tools]\nnode = "system"\n'), '[tools] node = "system"');
  rejects(
    "mise.toml",
    "mise",
    mise("[tools]\nnode = { version = 20 }\n"),
    '[tools] node = {"version": 20}',
  );
  for (const body of [
    "[tools]\nnode = 20\n",
    '[tools]\nnode = ""\n',
    '[tools]\nnode = "lts"\n',
    '[tools]\nnode = "latest"\n',
    '[tools]\nnode = "~20.11"\n',
    '[tools]\nnode = "ref:v20.11.0"\n',
    '[tools]\nnode = " 20"\n',
    '[tools]\nnode = ["20"]\n',
    "[tools]\nnode = {}\n",
    '[tools]\nnode = { version = "system" }\n',
  ]) {
    rejects("mise.toml", "mise", mise(body));
  }
  // A mise file that does not parse as TOML specifies Node, and is rejected.
  for (const body of ["[tools\nnode = 20\n", "20\n", '[tools]\nnode = "18"\nnode = "20"\n']) {
    rejects("mise.toml", "mise", mise(body), "text that does not parse as TOML");
  }
  rejects(
    "mise.toml",
    "mise",
    mise(Buffer.from([0x5b, 0xff, 0x5d])),
    "text that does not parse as TOML",
  );
  // A hex integer too long for json to write in decimal is quoted in hex.
  const hex = `0x${"f".repeat(5000)}`;
  rejects(
    "mise.toml",
    "mise",
    mise(`[tools]\nnode = ${hex}\n`),
    `[tools] node = ${hex.slice(0, 300)}...`,
  );
  rejects(
    "mise.toml",
    "mise",
    mise(`[tools]\nnode = { version = ${hex} }\n`),
    `[tools] node = {"version": ${hex.slice(0, 288)}...`,
  );
  // However deeply a [tools] node nests, the step rejects it with the message.
  for (const depth of [10, 100, 300, 1000, 5000]) {
    rejects(
      "mise.toml",
      "mise",
      mise(`[tools]\nnode = ${"[".repeat(depth)}${"]".repeat(depth)}\n`),
    );
  }

  // .tool-versions: a node or nodejs line specifies Node, and exactly one
  // such line, holding the word and one version, is accepted.
  const tv = (body) => ({ ".tool-versions": body });
  assert.equal(installs(tv("node 24.11.0\n")), "24.11.0");
  assert.equal(installs(tv("nodejs v24\n")), "v24");
  assert.equal(installs(tv("python 3.12.1\nnode 24 # the LTS line\n")), "24");
  assert.equal(installs(tv("python 3.12.1\r\nnodejs 24\r\n")), "24");
  assert.equal(installs(tv("  node\tlts/jod  \n")), "lts/jod");
  floored(".tool-versions", tv("nodejs 20.11.0\n"), "20.11.0");
  floored(".tool-versions", tv("  node\tlts/iron  \n"), "lts/iron");
  for (const body of ["python 3.12.1\n", "# node 20\n", "nodenv 1.0\n", "Node 20\n", ""]) {
    assert.equal(installs(tv(body)), "22", body);
  }
  rejects(".tool-versions", "tool-versions", tv("node 20\nnodejs 22\n"), '"node 20", "nodejs 22"');
  for (const body of [
    "node 20 18\n",
    "node\n",
    "node system\n",
    "nodejs 20.x\n",
    "node # 20\n",
    "node lts\n",
  ]) {
    rejects(".tool-versions", "tool-versions", tv(body));
  }

  // A symlink, a candidate reached through one, and a candidate that is
  // not a regular file are each rejected.
  rejects(".nvmrc", "plain", { real: "20\n" }, "a symlink", { links: { ".nvmrc": "real" } });
  rejects(".tool-versions", "tool-versions", { real: "node 20\n" }, "a symlink", {
    links: { ".tool-versions": "real" },
  });
  rejects(
    ".config/mise.toml",
    "mise",
    { "real/mise.toml": '[tools]\nnode = "20"\n' },
    "a symlink",
    { links: { ".config": "real" } },
  );
  rejects(".node-version", "plain", {}, "a symlink", { links: { ".node-version": "missing" } });
  rejects(".nvmrc", "plain", {}, "no regular file", { dirs: [".nvmrc"] });

  // Candidates are taken in order, and the first that specifies Node
  // decides: a later one is never read, even when it is in no accepted
  // form.
  assert.equal(installs({ ".nvmrc": "22\n", ".tool-versions": "nodejs 24\n" }), "22");
  assert.equal(installs({ ".node-version": "23\n", "mise.toml": '[tools]\nnode = "24"\n' }), "23");
  assert.equal(
    installs({ ".mise.toml": '[tools]\nnode = "23"\n', "mise.toml": '[tools]\nnode = "24"\n' }),
    "23",
  );
  assert.equal(installs({ ".config/mise/config.toml": '[tools]\nnode = "24"\n' }), "24");
  // A version below the floor is still the first candidate's: a later one
  // is never read.
  floored(".nvmrc", { ".nvmrc": "20\n", ".tool-versions": "nodejs 24\n" }, "20");
  rejects(".nvmrc", "plain", { ".nvmrc": "system\n", ".tool-versions": "nodejs 20\n" });
  rejects("mise.toml", "mise", {
    "mise.toml": '[tools]\nnode = "lts"\n',
    ".tool-versions": "nodejs 20\n",
  });

  // mise.local.toml, environment files and conf.d fragments are never read.
  for (const path of ["mise.local.toml", "mise.production.toml", ".config/mise/conf.d/node.toml"]) {
    assert.equal(installs({ [path]: '[tools]\nnode = "20"\n' }), "22", path);
    assert.equal(installs({ [path]: "[tools\n" }), "22", path);
  }

  // A rejection message is one workflow command line, its % and line ends
  // encoded.
  const encoded = detect(mise('[tools]\nnode = "50%\\nx"\n'));
  assert.equal(encoded.status, 0);
  assert.ok(encoded.stdout.includes('"50%25\\nx"'), encoded.stdout);
  assert.equal(encoded.stdout.trimEnd().split("\n").length, 1);

  // The regen job reads the version from the default-branch checkout:
  // after Checkout and before any pass checks out a PR head.
  const at = (needle) => rebase.indexOf(needle);
  assert.ok(at("- name: Checkout") < at("- name: Detect the Node version"));
  assert.ok(at("- name: Detect the Node version") < at("- name: Set up Node"));
  assert.ok(at("- name: Set up Node") < at("- name: Rebase eligible PRs"));
  assert.deepEqual(workflowJobIds(rebase), ["rebase"]);
  assert.deepEqual(workflowJobIds(gate), ["install-gate-required"]);
});

test("the install gate reads no Node version file unless a Node package manager is present", () => {
  const files = buildDesiredFiles(CTX);
  const gate = files.find(
    (f) => f.path === ".github/workflows/dependency-install-gate.yml",
  ).content;

  // The gate's steps, each from its `- name:` line to the next.
  const steps = gate.split(/\n(?=      - name: )/).slice(1);
  const step = (name) => {
    const found = steps.filter((s) => s.startsWith(`      - name: ${name}\n`));
    assert.equal(found.length, 1, name);
    return found[0];
  };

  // The detection text sits in one step only, and that step runs only
  // where the detect step finds a Node package manager.
  const reads = steps.filter((s) => s.includes("specifies Node in no accepted form"));
  assert.deepEqual(reads, [step("Detect the Node version")]);
  assert.match(
    reads[0],
    /^ {6}- name: Detect the Node version\n {8}id: node-version\n {8}if: \$\{\{ steps\.detect\.outputs\.node == 'true' \}\}\n {8}run: \|\n/,
  );
  // The install runs whatever the version file holds: `Set up Node` and the
  // install are guarded on the Node package manager alone, and nothing in
  // the gate reads `rejected`.
  assert.match(
    step("Set up Node"),
    /^ {6}- name: Set up Node\n {8}if: \$\{\{ steps\.detect\.outputs\.node == 'true' \}\}\n/,
  );
  assert.doesNotMatch(gate, /outputs\.rejected/);

  // A version file never blocks the gate: where a file sets a Node other
  // than 22 that setup-node cannot install, `Set up Node`'s failure is set
  // aside, a warning names the file and the version, and Node 22 is
  // installed in its place. Where `Set up Node` installs Node 22 itself,
  // its failure is not set aside.
  assert.match(
    step("Set up Node"),
    /\n {8}id: setup-node\n {8}continue-on-error: \$\{\{ steps\.node-version\.outputs\.file != '' && steps\.node-version\.outputs\.version != '22' \}\}\n/,
  );
  const warn = "Warn that the version file's Node cannot be set up";
  const fallback = "Fall back to Node 22";
  const failed = " {8}if: \\$\\{\\{ steps\\.setup-node\\.outcome == 'failure' \\}\\}\\n";
  assert.match(step(warn), new RegExp(`^ {6}- name: ${warn}\\n${failed}`));
  assert.match(
    step(fallback),
    new RegExp(
      `^ {6}- name: ${fallback}\\n${failed}` +
        " {8}uses: actions/setup-node@[0-9a-f]{40} # v\\S+\\n {8}with:\\n" +
        ' {10}node-version: "22"\\n {10}package-manager-cache: false\\n',
    ),
  );
  const gateAt = (name) => gate.indexOf(`      - name: ${name}\n`);
  assert.ok(gateAt("Set up Node") < gateAt(warn));
  assert.ok(gateAt(warn) < gateAt(fallback));
  for (const later of ["Set up pnpm", "Set up Corepack", "Authenticate against CodeArtifact"]) {
    assert.ok(gateAt(fallback) < gateAt(later), later);
  }
  const warning = runStep(
    step(warn)
      .split(/\n {8}run: \|\n/)[1]
      .split("\n")
      .map((line) => line.replace(/^ {10}/, ""))
      .join("\n"),
    {},
    { env: { VERSION_FILE: ".nvmrc", NODE_VERSION: "30" } },
  );
  assert.equal(warning.status, 0, warning.stdout + warning.stderr);
  assert.equal(
    warning.stdout,
    '::warning::.nvmrc sets Node "30", which actions/setup-node could not set up; ' +
      "setting up Node 22 instead.\n",
  );

  // The detect step's script, run in a checkout whose `--present` reports
  // `present` and whose .nvmrc is in no accepted form: it exits 0, and sets
  // `node` true exactly when a Node package manager is present.
  const script = step("Detect present package managers")
    .split(/\n {8}run: \|\n/)[1]
    .split("\n")
    .map((line) => line.replace(/^ {10}/, ""))
    .join("\n");
  const detect = (present) => {
    const dir = mkdtempSync(join(tmpdir(), "gh-repo-config-test-"));
    try {
      mkdirSync(join(dir, ".github/scripts"), { recursive: true });
      writeFileSync(
        join(dir, ".github/scripts/dependency-install-gate.sh"),
        `printf '%s\\n' '${JSON.stringify(present)}'\n`,
      );
      writeFileSync(join(dir, ".nvmrc"), "system\n");
      writeFileSync(join(dir, "output"), "");
      const run = spawnSync("bash", ["-c", script], {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, GITHUB_OUTPUT: join(dir, "output") },
      });
      assert.equal(run.status, 0, run.stdout + run.stderr);
      return /^node=(.*)$/m.exec(readFileSync(join(dir, "output"), "utf8"))[1];
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  assert.equal(detect([]), "false");
  assert.equal(detect(["pip"]), "false");
  for (const pm of ["npm", "pnpm", "yarn"]) {
    assert.equal(detect([pm, "pip"]), "true", pm);
  }
});

test("the regen job reads no Node version file unless the default branch tracks a Node lockfile, and otherwise sets up Node 22 and still regenerates", () => {
  const files = buildDesiredFiles(CTX);
  const rebase = files.find((f) => f.path === ".github/workflows/auto-rebase-prs.yml").content;
  const steps = rebase.split(/\n(?= {6}- name: )/).slice(1);
  const step = (name) => {
    const found = steps.filter((s) => s.startsWith(`      - name: ${name}\n`));
    assert.equal(found.length, 1, name);
    return found[0];
  };
  const at = (name) => rebase.indexOf(`      - name: ${name}\n`);
  const guard = " {8}if: \\$\\{\\{ steps\\.node-lockfile\\.outputs\\.present == 'true' \\}\\}\\n";

  // The detection text sits in one step only, and it runs only where the
  // lockfile detection, which runs first, finds one.
  const reads = steps.filter((s) => s.includes("specifies Node in no accepted form"));
  assert.deepEqual(reads, [step("Detect the Node version")]);
  assert.match(
    reads[0],
    new RegExp(
      `^ {6}- name: Detect the Node version\\n {8}id: node-version\\n${guard}` + ` {8}run: \\|\\n`,
    ),
  );
  // `Set up Node` runs unguarded, and continues on error, and the regen
  // pass is skipped on a rejected candidate or a failed Node or pnpm
  // setup: where the detection was skipped, `Set up Node` installs Node 22
  // and the regen runs, so a PR head adding the repo's first lockfile
  // still gets the regen pass.
  assert.match(
    step("Set up Node"),
    new RegExp(
      "^ {6}- name: Set up Node\\n {8}id: setup-node\\n {8}continue-on-error: true\\n" +
        " {8}uses: actions/setup-node@[0-9a-f]{40} # v\\S+\\n {8}with:\\n" +
        " {10}node-version: \\$\\{\\{ steps\\.node-version\\.outputs\\.version \\|\\| '22' \\}\\}\\n",
    ),
  );
  assert.match(
    step("Regenerate desynced lockfiles on gate-red PRs"),
    new RegExp(
      "^ {6}- name: Regenerate desynced lockfiles on gate-red PRs\\n {8}if: >-\\n" +
        " {10}steps\\.regen-script\\.outputs\\.path != '' &&\\n" +
        " {10}steps\\.node-version\\.outputs\\.rejected != 'true' &&\\n" +
        " {10}steps\\.setup-node\\.outcome == 'success' &&\\n" +
        " {10}steps\\.setup-pnpm\\.outcome != 'failure' &&\\n" +
        " {10}steps\\.setup-pnpm-latest\\.outcome != 'failure' &&\\n" +
        " {10}steps\\.codeartifact-auth\\.outcome != 'failure'\\n {8}env:\\n",
    ),
  );
  // No other step reads a setup or auth step's outcome, so a failed Node,
  // pnpm or CodeArtifact step never stops the rebase and REST-merge passes.
  assert.equal(
    (rebase.match(/steps\.(?:setup-[\w-]+|codeartifact-auth)\.outcome/g) ?? []).length,
    4,
  );
  // No other step reads `rejected`, so the rebase and REST-merge passes
  // run whatever the version file holds.
  assert.equal((rebase.match(/outputs\.rejected/g) ?? []).length, 1);
  assert.ok(at("Set up Node") < at("Regenerate desynced lockfiles on gate-red PRs"));
  assert.ok(at("Checkout") < at("Detect a tracked Node lockfile"));
  assert.ok(at("Detect a tracked Node lockfile") < at("Detect the Node version"));

  // The lockfile detection, run in a checkout whose .nvmrc is in no
  // accepted form, exits 0 and reports a lockfile exactly when one is
  // tracked.
  const present = (tree) => {
    const run = runStep(
      stepScript(rebase, "Detect a tracked Node lockfile"),
      { ".nvmrc": "system\n", ...tree },
      { setup: gitTrack },
    );
    assert.equal(run.status, 0, run.stdout + run.stderr);
    return run.outputs.present;
  };
  assert.equal(present({}), "false");
  assert.equal(
    present({ "requirements.txt": "requests==2.32.3\n", "package.json": "{}" }),
    "false",
  );
  for (const lockfile of ["package-lock.json", "apps/web/pnpm-lock.yaml", "yarn.lock"]) {
    assert.equal(present({ [lockfile]: "" }), "true", lockfile);
  }
  // A lockfile under node_modules, cdk.out or .build, the trees the
  // install gate's own discovery skips, is not counted.
  for (const lockfile of [
    "node_modules/left-pad/package-lock.json",
    "apps/web/node_modules/x/yarn.lock",
    "cdk.out/pnpm-lock.yaml",
    "infra/cdk.out/asset/package-lock.json",
    ".build/yarn.lock",
    "apps/.build/web/pnpm-lock.yaml",
  ]) {
    assert.equal(present({ [lockfile]: "" }), "false", lockfile);
  }
  // Nor is one whose path git would quote: a non-ASCII byte, a `"` or a
  // tab in it.
  for (const lockfile of [
    "node_modules/é/package-lock.json",
    'cdk.out/a"b/yarn.lock',
    "apps/.build/a\tb/pnpm-lock.yaml",
  ]) {
    assert.equal(present({ [lockfile]: "" }), "false", JSON.stringify(lockfile));
  }
  assert.equal(present({ "apps/é/package-lock.json": "" }), "true");
  assert.equal(
    present({ ".build/package-lock.json": "", "apps/api/package-lock.json": "" }),
    "true",
  );
  // A file whose name only ends in a lockfile's name is no lockfile.
  for (const file of ["old-package-lock.json", "apps/web/old-pnpm-lock.yaml", "my.yarn.lock"]) {
    assert.equal(present({ [file]: "" }), "false", file);
  }
});

// The step `- name: <name>` in a rendered workflow, from its `- name:`
// line to the next step's.
const stepBlock = (wf, name) => {
  const steps = wf.split(/\n(?= {6}- name: )/).slice(1);
  const found = steps.filter((s) => s.startsWith(`      - name: ${name}\n`));
  assert.equal(found.length, 1, name);
  return found[0];
};

// The `run:` script of the step `- name: <name>` in a rendered workflow,
// unindented.
const stepScript = (wf, name) => {
  return stepBlock(wf, name)
    .split(/\n {8}run: \|\n/)[1]
    .split("\n")
    .map((line) => line.replace(/^ {10}/, ""))
    .join("\n");
};

// Runs `script` with bash in a fresh directory holding `tree`, after
// `setup(dir)`, with `env` over the test's environment, and returns its
// exit status, stdout, stderr, and its $GITHUB_OUTPUT as an object of
// outputs.
const runStep = (script, tree = {}, { setup = () => {}, env = {} } = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "gh-repo-config-test-"));
  try {
    for (const [path, body] of Object.entries(tree)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), body);
    }
    setup(dir);
    const output = join(dir, "github-output");
    writeFileSync(output, "");
    const run = spawnSync("bash", ["-c", script], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, ...env, GITHUB_OUTPUT: output },
    });
    const outputs = Object.fromEntries(
      readFileSync(output, "utf8")
        .split("\n")
        .filter((line) => line.includes("="))
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    );
    return { status: run.status, stdout: run.stdout, stderr: run.stderr, outputs };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

// Tracks every file of the tree in a fresh git index.
const gitTrack = (dir) => {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["add", "-A"], { cwd: dir });
};

test("the install gate and the lockfile regen install pnpm with a SHA-pinned pnpm/action-setup, guarded, with no version input", () => {
  const files = buildDesiredFiles(CTX);
  const content = (path) => files.find((f) => f.path === path).content;
  const gate = content(".github/workflows/dependency-install-gate.yml");
  const rebase = content(".github/workflows/auto-rebase-prs.yml");

  // The step's whole body is its name, its guard, and the pinned `uses:`,
  // with, in the regen job, an id and `continue-on-error`, so a failure
  // skips only the regen pass: a following `with:` would carry a
  // `version` input, which would override the repo's own `packageManager`
  // pin.
  const regenOnly = (id) => (id ? ` {8}id: ${id}\\n` : "");
  const continues = (id) => (id ? " {8}continue-on-error: true\\n" : "");
  const step = (guard, id) =>
    new RegExp(
      `\\n {6}- name: Set up pnpm\\n${regenOnly(id)} {8}if: \\$\\{\\{ ${guard} == 'true' \\}\\}\\n` +
        continues(id) +
        " {8}uses: pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115 # v\\S+\\n\\n",
    );
  assert.match(gate, step("steps\\.detect\\.outputs\\.pnpm"));
  assert.match(rebase, step("steps\\.pnpm-present\\.outputs\\.pnpm", "setup-pnpm"));

  // The latest pnpm's step is the same action with a `version` input
  // naming the latest release, armed where the root pins no pnpm.
  const latest = (guard, id) =>
    new RegExp(
      `\\n {6}- name: Set up the latest pnpm\\n${regenOnly(id)} {8}if: \\$\\{\\{ ${guard} == 'true' \\}\\}\\n` +
        continues(id) +
        " {8}uses: pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115 # v\\S+\\n" +
        " {8}with:\\n {10}version: latest\\n\\n",
    );
  assert.match(gate, latest("steps\\.detect\\.outputs\\.pnpm_latest"));
  assert.match(rebase, latest("steps\\.pnpm-present\\.outputs\\.pnpm_latest", "setup-pnpm-latest"));

  for (const wf of [gate, rebase]) {
    assert.equal((wf.match(/uses: pnpm\/action-setup@/g) ?? []).length, 2);
    // pnpm/action-setup's bootstrap needs the Node `Set up Node` installs,
    // and resolves from the public registry, before the CodeArtifact step.
    for (const name of ["Set up pnpm", "Set up the latest pnpm"]) {
      assert.ok(wf.indexOf("- name: Set up Node") < wf.indexOf(`- name: ${name}\n`), name);
      assert.ok(
        wf.indexOf(`- name: ${name}\n`) < wf.indexOf("- name: Authenticate against CodeArtifact"),
        name,
      );
    }
  }

  // Both workflows classify the root package.json with the same text, and
  // the regen script classifies the PR head's with it too.
  const classification = (text, indent = 10) => {
    const m = /root_pm="\$\(node -e '\n([\s\S]+?)\n +'\)"/.exec(text);
    assert.ok(m, "a root package.json read");
    return m[1].replace(new RegExp(`^ {${indent}}`, "gm"), "");
  };
  assert.equal(classification(rebase), classification(gate));
  assert.equal(
    classification(readAssetText("auto-rebase-lockfile-regen.sh"), 0),
    classification(gate),
  );

  // The read exits 0 and names one of three classes, as
  // pnpm/action-setup@73e46992 reads the file: "unreadable" where the
  // action cannot read it (it exists and cannot be read, does not parse as
  // JSON, is null, or has a packageManager string starting "pnpm@" with no
  // version before any "+"), "pinned" where that string has a version
  // there, and "none" otherwise.
  // `undefined` writes no file and `null` a directory in its place.
  const read = classification(gate);
  const rootPm = (packageJson) => {
    const dir = mkdtempSync(join(tmpdir(), "gh-repo-config-test-"));
    try {
      if (packageJson === null) mkdirSync(join(dir, "package.json"));
      else if (packageJson !== undefined) writeFileSync(join(dir, "package.json"), packageJson);
      return execFileSync("node", ["-e", read], { cwd: dir, encoding: "utf8" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const deep = 200000;
  for (const [packageJson, expected] of [
    ['{"packageManager":"pnpm@9.15.0"}', "pinned"],
    ['{"packageManager":"pnpm@9.15.0+sha512.0123abcd"}', "pinned"],
    // Not ASCII, and still a pin the action reads as one.
    ['{"packageManager":"pnpm@9.15.0\\ud800"}', "pinned"],
    ['{"packageManager":"pnpm@9.15.0é"}', "pinned"],
    // JSON the action parses that Python's json module refuses.
    [`{"a":${"[".repeat(deep)}${"]".repeat(deep)},"packageManager":"pnpm@9.15.0"}`, "pinned"],
    [`{"a":${"9".repeat(5000)},"packageManager":"pnpm@9.15.0"}`, "pinned"],
    // A pnpm packageManager naming no version.
    ['{"packageManager":"pnpm@"}', "unreadable"],
    ['{"packageManager":"pnpm@+sha512.0123abcd"}', "unreadable"],
    ['{"packageManager":"pnpm"}', "none"],
    ['{"packageManager":5}', "none"],
    ['{"packageManager":"npm@10.0.0"}', "none"],
    ["{}", "none"],
    [undefined, "none"],
    // A root that is no object, which the action reads without error.
    ['["pnpm@9.15.0"]', "none"],
    ['"pnpm@9.15.0"', "none"],
    ["5", "none"],
    ["null", "unreadable"],
    ['{"a":NaN}', "unreadable"],
    ["[".repeat(deep), "unreadable"],
    [Buffer.from([0xff, 0xfe]), "unreadable"],
    ["﻿{}", "unreadable"],
    ["{", "unreadable"],
    [null, "unreadable"],
  ]) {
    assert.equal(rootPm(packageJson), `${expected}\n`, String(packageJson).slice(0, 60));
  }

  // The gate arms exactly one pnpm setup where pnpm is present: the pinned
  // one where the root package.json pins pnpm, the latest where it pins
  // none, and neither where pnpm/action-setup cannot read it, which
  // `pnpm_root_unreadable` reports.
  const gateDetect = (present, tree = {}) => {
    const run = runStep(stepScript(gate, "Detect present package managers"), {
      ...tree,
      ".github/scripts/dependency-install-gate.sh": `printf '%s\\n' '${JSON.stringify(present)}'\n`,
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    return run.outputs;
  };
  const pinned = { "package.json": '{"packageManager":"pnpm@9.15.0"}' };
  const nonAscii = { "package.json": '{"packageManager":"pnpm@9.15.0é"}' };
  const unpinned = { "package.json": '{"packageManager":"npm@10.0.0"}' };
  const array = { "package.json": '["pnpm@9.15.0"]' };
  const unparsable = { "package.json": "{" };
  const nullRoot = { "package.json": "null" };
  const noVersion = { "package.json": '{"packageManager":"pnpm@+sha512.0123abcd"}' };
  for (const [present, tree, pnpm, pnpmLatest, unreadable] of [
    [["pnpm"], pinned, "true", "false", "false"],
    [["pnpm"], nonAscii, "true", "false", "false"],
    [["pnpm", "npm"], unpinned, "false", "true", "false"],
    [["pnpm"], {}, "false", "true", "false"],
    [["pnpm"], array, "false", "true", "false"],
    [["pnpm"], unparsable, "false", "false", "true"],
    [["pnpm"], nullRoot, "false", "false", "true"],
    [["pnpm"], noVersion, "false", "false", "true"],
    [["npm"], pinned, "false", "false", "false"],
    [["npm"], unparsable, "false", "false", "false"],
    [[], {}, "false", "false", "false"],
  ]) {
    const outputs = gateDetect(present, tree);
    const label = JSON.stringify([present, tree]);
    assert.equal(outputs.pnpm, pnpm, label);
    assert.equal(outputs.pnpm_latest, pnpmLatest, label);
    assert.equal(outputs.pnpm_root_unreadable, unreadable, label);
  }

  // The regen job does the same off the pnpm lockfiles the default
  // branch tracks, with the regen script's exclusions.
  const rebaseDetect = (tree) => {
    const run = runStep(stepScript(rebase, "Detect a pinned pnpm"), tree, { setup: gitTrack });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    return run.outputs;
  };
  const lock = { "apps/web/pnpm-lock.yaml": "lockfileVersion: '9.0'\n" };
  for (const [tree, pnpm, pnpmLatest, unreadable] of [
    [{ ...lock, ...pinned }, "true", "false", "false"],
    [{ ...lock, ...nonAscii }, "true", "false", "false"],
    [{ ...lock, ...unpinned }, "false", "true", "false"],
    [lock, "false", "true", "false"],
    [{ ...lock, ...array }, "false", "true", "false"],
    [{ ...lock, ...unparsable }, "false", "false", "true"],
    [{ ...lock, ...nullRoot }, "false", "false", "true"],
    [{ ...lock, ...noVersion }, "false", "false", "true"],
    [pinned, "false", "false", "false"],
    [unparsable, "false", "false", "false"],
    [{ ...pinned, ".build/pnpm-lock.yaml": "" }, "false", "false", "false"],
    [{ ...pinned, "node_modules/é/pnpm-lock.yaml": "" }, "false", "false", "false"],
    [{ ...pinned, 'cdk.out/a"b/pnpm-lock.yaml': "" }, "false", "false", "false"],
    [{ ...pinned, "apps/é/pnpm-lock.yaml": "" }, "true", "false", "false"],
    [{ ...pinned, "apps/web/old-pnpm-lock.yaml": "" }, "false", "false", "false"],
  ]) {
    const outputs = rebaseDetect(tree);
    const label = JSON.stringify(tree);
    assert.equal(outputs.pnpm, pnpm, label);
    assert.equal(outputs.pnpm_latest, pnpmLatest, label);
    assert.equal(outputs.pnpm_root_unreadable, unreadable, label);
  }

  // Each workflow hands `pnpm_root_unreadable` to its script.
  assert.match(
    stepBlock(gate, "Strict install over every present package manager"),
    /\n {10}PNPM_ROOT_UNREADABLE: \$\{\{ steps\.detect\.outputs\.pnpm_root_unreadable \}\}\n/,
  );
  assert.match(
    stepBlock(rebase, "Regenerate desynced lockfiles on gate-red PRs"),
    /\n {10}PNPM_ROOT_UNREADABLE: \$\{\{ steps\.pnpm-present\.outputs\.pnpm_root_unreadable \}\}\n/,
  );

  // Told the root package.json is unreadable, the gate script fails each
  // pnpm manifest naming that file as the cause, and runs no pnpm.
  const gateDir = mkdtempSync(join(tmpdir(), "gh-repo-config-test-"));
  try {
    mkdirSync(join(gateDir, "apps/web"), { recursive: true });
    writeFileSync(join(gateDir, "apps/web/package.json"), "{}");
    writeFileSync(join(gateDir, "apps/web/pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    gitTrack(gateDir);
    const bin = join(gateDir, "bin");
    mkdirSync(bin);
    const pnpmCalls = join(gateDir, "pnpm-calls");
    writeFileSync(join(bin, "pnpm"), `#!/bin/bash\necho "pnpm $*" >> "${pnpmCalls}"\n`, {
      mode: 0o755,
    });
    writeFileSync(join(bin, "gate.sh"), readAssetText("dependency-install-gate.sh"));
    const run = spawnSync("bash", [join(bin, "gate.sh"), "pnpm"], {
      cwd: gateDir,
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, PNPM_ROOT_UNREADABLE: "true" },
    });
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(
      run.stdout,
      /^::error file=apps\/web\/pnpm-lock\.yaml::pnpm\/action-setup cannot read the root package\.json\b/m,
    );
    assert.ok(!existsSync(pnpmCalls), "no pnpm ran");
  } finally {
    rmSync(gateDir, { recursive: true, force: true });
  }

  // The regen job never provisions pnpm through Corepack.
  assert.doesNotMatch(rebase, /corepack/i);
});

test("the install gate installs each pnpm manifest with the pnpm its nearest packageManager pins, installing that pnpm with npm where it differs or none can be run", () => {
  // A fake pnpm that logs each call with its version and fails every call,
  // as a missing pnpm would, when FAKE_PNPM_VERSION is empty, and a fake
  // npm whose `install --global --prefix <dir> pnpm@<version>` writes a
  // pnpm into <dir>/bin that runs the fake as <version>, or fails when
  // FAKE_NPM_INSTALL_FAILS is set.
  const fakePnpm =
    "#!/usr/bin/env bash\n" +
    'echo "$PWD pnpm $* (version $FAKE_PNPM_VERSION)" >> "$FAKE_CALL_LOG"\n' +
    '[ -n "$FAKE_PNPM_VERSION" ] || exit 127\n' +
    'if [ "$1" = "--version" ]; then echo "$FAKE_PNPM_VERSION"; fi\n';
  const fakeNpm =
    "#!/usr/bin/env bash\n" +
    'echo "$PWD npm $*" >> "$FAKE_CALL_LOG"\n' +
    '[ -z "${FAKE_NPM_INSTALL_FAILS:-}" ] || exit 1\n' +
    'mkdir -p "$4/bin"\n' +
    'printf "#!/usr/bin/env bash\\nFAKE_PNPM_VERSION=%s exec %s \\"\\$@\\"\\n" ' +
    '"${5#pnpm@}" "$(dirname "$0")/pnpm" > "$4/bin/pnpm"\n' +
    'chmod +x "$4/bin/pnpm"\n';

  // Runs the gate's pnpm mode over `tree` with `installed` as the pnpm the
  // workflow set up ("" for none), and returns its status, stdout and the
  // calls the fakes logged.
  const gatePnpm = (tree, { installed = "10.4.1", npmFails = false } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "gh-repo-config-test-"));
    try {
      const repo = join(dir, "repo");
      for (const [path, body] of Object.entries(tree)) {
        mkdirSync(dirname(join(repo, path)), { recursive: true });
        writeFileSync(join(repo, path), body);
      }
      gitTrack(repo);
      const bin = join(dir, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "pnpm"), fakePnpm, { mode: 0o755 });
      writeFileSync(join(bin, "npm"), fakeNpm, { mode: 0o755 });
      const log = join(dir, "calls");
      writeFileSync(log, "");
      writeFileSync(join(dir, "gate.sh"), readAssetText("dependency-install-gate.sh"));
      const run = spawnSync("bash", [join(dir, "gate.sh"), "pnpm"], {
        cwd: repo,
        encoding: "utf8",
        env: {
          ...process.env,
          PWD: repo,
          PATH: `${bin}:${process.env.PATH}`,
          FAKE_CALL_LOG: log,
          FAKE_PNPM_VERSION: installed,
          ...(npmFails ? { FAKE_NPM_INSTALL_FAILS: "1" } : {}),
        },
      });
      const calls = readFileSync(log, "utf8").replaceAll(`${repo}/`, "").replaceAll(repo, ".");
      return { status: run.status, stdout: run.stdout + run.stderr, calls };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const lock = "lockfileVersion: '9.0'\n";
  const nested = (packageManager) => ({
    "package.json": "{}",
    "apps/web/package.json": JSON.stringify(packageManager ? { packageManager } : {}),
    "apps/web/pnpm-lock.yaml": lock,
  });
  const installedPinned =
    /^\/ npm install --global --prefix \S+\/9\.15\.0 pnpm@9\.15\.0 --ignore-scripts$/m;
  const ranPinned =
    /^apps\/web pnpm install --frozen-lockfile --ignore-scripts \(version 9\.15\.0\)$/m;

  // The root pins no pnpm, and a nested package.json pins another: the
  // manifest is installed with the pinned pnpm, which npm installs.
  const mismatch = gatePnpm(nested("pnpm@9.15.0+sha512.0123abcd"));
  assert.equal(mismatch.status, 0, mismatch.stdout);
  assert.match(mismatch.calls, installedPinned);
  assert.match(mismatch.calls, ranPinned);
  assert.doesNotMatch(mismatch.calls, / pnpm install .*\(version 10\.4\.1\)/);

  // The pin matches the installed pnpm: nothing is installed.
  const match = gatePnpm(nested("pnpm@10.4.1"));
  assert.equal(match.status, 0, match.stdout);
  assert.doesNotMatch(match.calls, / npm install/);
  assert.match(
    match.calls,
    /^apps\/web pnpm install --frozen-lockfile --ignore-scripts \(version 10\.4\.1\)$/m,
  );

  // The pinned pnpm cannot be installed: the manifest fails naming itself
  // and the pinned version, and no pnpm install runs.
  const failed = gatePnpm(nested("pnpm@9.15.0"), { npmFails: true });
  assert.equal(failed.status, 1, failed.stdout);
  assert.match(
    failed.stdout,
    /^::error file=apps\/web\/pnpm-lock\.yaml::Could not install pnpm 9\.15\.0, which packageManager pins for apps\/web\/pnpm-lock\.yaml\b/m,
  );
  assert.doesNotMatch(failed.calls, / pnpm install/);

  // No pnpm can be run, and the manifest pins one: it is installed with the
  // pinned pnpm.
  const nonePinned = gatePnpm(nested("pnpm@9.15.0"), { installed: "" });
  assert.equal(nonePinned.status, 0, nonePinned.stdout);
  assert.match(nonePinned.calls, installedPinned);
  assert.match(nonePinned.calls, ranPinned);

  // No pnpm can be run, and nothing pins one: the manifest fails naming
  // itself, and no pnpm install runs.
  const noneUnpinned = gatePnpm(nested(undefined), { installed: "" });
  assert.equal(noneUnpinned.status, 1, noneUnpinned.stdout);
  assert.match(
    noneUnpinned.stdout,
    /^::error file=apps\/web\/pnpm-lock\.yaml::No pnpm could be run for apps\/web\/pnpm-lock\.yaml\b/m,
  );
  assert.doesNotMatch(noneUnpinned.calls, / pnpm install/);
  assert.doesNotMatch(noneUnpinned.calls, / npm install/);
});

test("the install gate discovers a lockfile by its exact name at any depth, never by a name that only ends in one", () => {
  // Runs the gate's --present mode over `tree` and returns the package
  // managers it reports.
  const present = (tree) => {
    const dir = mkdtempSync(join(tmpdir(), "gh-repo-config-test-"));
    try {
      const repo = join(dir, "repo");
      for (const [path, body] of Object.entries(tree)) {
        mkdirSync(dirname(join(repo, path)), { recursive: true });
        writeFileSync(join(repo, path), body);
      }
      gitTrack(repo);
      writeFileSync(join(dir, "gate.sh"), readAssetText("dependency-install-gate.sh"));
      const run = spawnSync("bash", [join(dir, "gate.sh"), "--present"], {
        cwd: repo,
        encoding: "utf8",
      });
      assert.equal(run.status, 0, run.stdout + run.stderr);
      return JSON.parse(run.stdout);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  assert.deepEqual(
    present({
      "old-package-lock.json": "{}",
      "apps/web/old-pnpm-lock.yaml": "",
      "apps/api/old-yarn.lock": "",
    }),
    [],
  );
  assert.deepEqual(
    present({
      "package-lock.json": "{}",
      "apps/web/pnpm-lock.yaml": "",
      "apps/api/yarn.lock": "",
    }),
    ["npm", "pnpm", "yarn"],
  );
  // A manifest under node_modules, cdk.out or .build stays excluded where
  // git would quote its path, and one elsewhere is found by its real path.
  assert.deepEqual(
    present({
      "node_modules/é/package-lock.json": "{}",
      'cdk.out/a"b/pnpm-lock.yaml': "",
      "apps/.build/a\tb/yarn.lock": "",
      ".build/é/requirements.txt": "requests==2.32.3\n",
    }),
    [],
  );
  assert.deepEqual(present({ "apps/é/package-lock.json": "{}", 'apps/a"b/yarn.lock': "" }), [
    "npm",
    "yarn",
  ]);
});

test("the CodeQL language detection and the pin gate exclude a vendored path git would quote, and find one elsewhere by its real path", () => {
  // Runs the asset `name` with `args` in a git repo tracking `tree`.
  const run = (name, args, tree) => {
    const dir = mkdtempSync(join(tmpdir(), "gh-repo-config-test-"));
    try {
      const repo = join(dir, "repo");
      for (const [path, body] of Object.entries(tree)) {
        mkdirSync(dirname(join(repo, path)), { recursive: true });
        writeFileSync(join(repo, path), body);
      }
      gitTrack(repo);
      writeFileSync(join(dir, "script.sh"), readAssetText(name));
      return spawnSync("bash", [join(dir, "script.sh"), ...args], { cwd: repo, encoding: "utf8" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const languages = (tree) => {
    const r = run("codeql-language-present.sh", ["--list"], tree);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return r.stdout.split("\n").filter(Boolean);
  };
  const ecosystems = (tree) => {
    const r = run("dependency-pinned-gate.sh", ["--present"], tree);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return JSON.parse(r.stdout);
  };

  // A non-ASCII byte, a `"` and a tab each make git quote the path.
  assert.deepEqual(
    languages({
      "node_modules/é/a.py": "",
      'vendor/a"b/main.go': "",
      "apps/.build/a\tb/x.rb": "",
      "cdk.out/é/a.ts": "",
    }),
    ["actions"],
  );
  assert.deepEqual(languages({ "apps/é/a.py": "", 'svc/a"b/main.go': "" }), [
    "python",
    "go",
    "actions",
  ]);

  assert.deepEqual(
    ecosystems({
      "node_modules/é/package.json": "{}",
      'cdk.out/a"b/requirements.txt': "requests==2.32.3\n",
      "apps/.build/a\tb/go.mod": "module x\n",
      ".build/é/Dockerfile": "FROM node:22\n",
    }),
    [],
  );
  assert.deepEqual(ecosystems({ "apps/é/package.json": "{}", 'svc/a"b/go.mod': "module x\n" }), [
    "npm",
    "go",
  ]);

  // A run classifies a manifest at its real path, and a vendored
  // pnpm-workspace.yaml git would quote never nests under the root's.
  const npm = run("dependency-pinned-gate.sh", ["npm"], {
    "pnpm-workspace.yaml": "packages:\n  - 'apps/*'\n",
    "node_modules/é/pnpm-workspace.yaml": "packages: []\n",
    "apps/é/package.json": '{"dependencies":{"left-pad":"^1.3.0"}}',
  });
  assert.equal(npm.status, 1, npm.stdout + npm.stderr);
  assert.match(npm.stdout, /^OK: no nested pnpm workspace roots$/m);
  assert.match(
    npm.stdout,
    /^::error file=apps\/é\/package\.json::Pin check failed for apps\/é\/package\.json: non-exact\b/m,
  );
});

test("the gate and the regen run every pnpm install with --ignore-scripts and without --ignore-pnpmfile, and read pnpm's version from stdout alone", () => {
  for (const name of ["dependency-install-gate.sh", "auto-rebase-lockfile-regen.sh"]) {
    const script = readAssetText(name);
    // Every line that runs, or builds the arguments of, a pnpm install:
    // no comment, no message, no yarn install.
    const installs = script
      .split("\n")
      .filter((line) => /^[^#]*\binstall --(frozen-lockfile|lockfile-only)\b/.test(line))
      .filter((line) => !/^\s*echo /.test(line) && !/\byarn\b/.test(line));
    assert.ok(
      installs.some((line) => line.includes("--frozen-lockfile")),
      name,
    );
    for (const line of installs) {
      assert.match(line, /--ignore-scripts/, `${name}: ${line}`);
    }
    // Skipping the pnpmfile leaves pnpm 9 and 10 unable to compute the
    // lockfile's pnpmfileChecksum, so a frozen replay of an in-sync
    // lockfile fails wherever the repo has a pnpmfile.
    assert.doesNotMatch(script, /--ignore-pnpmfile/, name);
    const versions = script.split("\n").filter((line) => /pnpm["']? --version/.test(line));
    assert.ok(versions.length > 0, name);
    for (const line of versions) assert.doesNotMatch(line, /2>&1/, `${name}: ${line}`);
  }
  for (const name of ["auto-rebase-prs.yml", "dependency-install-gate.yml"]) {
    assert.doesNotMatch(readAssetText(name), /--ignore-pnpmfile/, name);
  }
});

test("the install gate installs Corepack for yarn where the Node it set up ships none", () => {
  const files = buildDesiredFiles(CTX);
  const gate = files.find(
    (f) => f.path === ".github/workflows/dependency-install-gate.yml",
  ).content;
  const at = (name) => gate.indexOf(`      - name: ${name}\n`);

  assert.match(
    gate,
    /\n {6}- name: Set up Corepack\n {8}if: \$\{\{ steps\.detect\.outputs\.yarn == 'true' \}\}\n {8}run: \|\n/,
  );
  assert.ok(at("Set up Node") < at("Set up Corepack"));
  assert.ok(at("Set up Corepack") < at("Authenticate against CodeArtifact"));
  assert.ok(at("Set up Corepack") < at("Strict install over every present package manager"));

  // The detect step arms it exactly where yarn is present.
  const detect = stepScript(gate, "Detect present package managers");
  for (const [present, yarn] of [
    [["yarn"], "true"],
    [["npm", "yarn", "pip"], "true"],
    [["npm", "pnpm"], "false"],
    [[], "false"],
  ]) {
    const run = runStep(detect, {
      ".github/scripts/dependency-install-gate.sh": `printf '%s\\n' '${JSON.stringify(present)}'\n`,
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.equal(run.outputs.yarn, yarn, JSON.stringify(present));
  }

  // Run with a fake `node` and `npm` and, unless the Node lacks it, a fake
  // `corepack`, on a PATH holding nothing else that could answer. The
  // fake npm prints its arguments, and installs the fake `corepack` unless
  // told to fail.
  const script = stepScript(gate, "Set up Corepack");
  const corepack = "#!/bin/bash\necho 0.34.0\n";
  const runCorepack = ({ ships, npmFails = false }) =>
    runStep(
      script,
      {},
      {
        setup: (dir) => {
          const bin = join(dir, "bin");
          mkdirSync(bin);
          const write = (name, body) => writeFileSync(join(bin, name), body, { mode: 0o755 });
          write("node", "#!/bin/bash\necho v25.0.0\n");
          write(
            "npm",
            '#!/bin/bash\necho "npm $*"\n' +
              (npmFails
                ? "exit 1\n"
                : `printf '%s' '${corepack}' > "$(dirname "$0")/corepack"\nchmod +x "$(dirname "$0")/corepack"\n`),
          );
          if (ships) write("corepack", corepack);
        },
        env: { PATH: "bin:/usr/bin:/bin" },
      },
    );

  const missing = runCorepack({ ships: false });
  assert.equal(missing.status, 0, missing.stdout + missing.stderr);
  assert.match(missing.stdout, /^Node v25\.0\.0 ships no Corepack; installing it\.$/m);
  assert.match(missing.stdout, /^npm install --global corepack --ignore-scripts$/m);
  assert.match(missing.stdout, /^Corepack 0\.34\.0$/m);

  const shipped = runCorepack({ ships: true });
  assert.equal(shipped.status, 0, shipped.stdout + shipped.stderr);
  assert.doesNotMatch(shipped.stdout, /^npm /m);
  assert.match(shipped.stdout, /^Corepack 0\.34\.0$/m);

  const failed = runCorepack({ ships: false, npmFails: true });
  assert.notEqual(failed.status, 0);
  assert.doesNotMatch(failed.stdout, /^Corepack /m);
});

test("the lockfile-regen pass authenticates against CodeArtifact and starts the regen without the AWS session, OIDC variables or App token", () => {
  const files = buildDesiredFiles(CTX);
  const rebase = files.find((f) => f.path === ".github/workflows/auto-rebase-prs.yml").content;
  const at = (needle) => rebase.indexOf(needle);

  // The workflow-level block stays empty; the job's own block replaces
  // it with exactly one grant.
  assert.match(rebase, /^permissions: \{\}$/m);
  assert.match(rebase, /\n {4}permissions:\n {6}id-token: write\n {4}steps:\n/);
  assert.equal((rebase.match(/^\s*id-token: write$/gm) ?? []).length, 1);
  assert.deepEqual(workflowJobIds(rebase), ["rebase"]);

  // The step runs the default-branch copy of the action: after the
  // checkout and before any pass checks out a PR head. It is armed only
  // when the default branch tracks a Node lockfile, and a failed role
  // assumption skips only the regen pass.
  assert.match(
    rebase,
    /- name: Authenticate against CodeArtifact\n\s+id: codeartifact-auth\n\s+if: \$\{\{ steps\.node-lockfile\.outputs\.present == 'true' \}\}\n\s+continue-on-error: true\n\s+uses: \.\/\.github\/actions\/codeartifact-auth\n\s+with:\n\s+role: \$\{\{ vars\.CODEARTIFACT_ROLE \}\}\n\n/,
  );
  // Only the Node, pnpm and CodeArtifact steps continue on error, each
  // skipping just the regen pass.
  assert.deepEqual(
    rebase
      .split(/\n(?= {6}- name: )/)
      .slice(1)
      .filter((s) => /^\s*continue-on-error:/m.test(s))
      .map((s) => /^ {6}- name: (.+)$/m.exec(s)[1]),
    ["Set up Node", "Set up pnpm", "Set up the latest pnpm", "Authenticate against CodeArtifact"],
  );
  assert.ok(at("- name: Checkout") < at("- name: Detect a tracked Node lockfile"));
  assert.ok(at("- name: Set up Node") < at("- name: Authenticate against CodeArtifact"));
  assert.ok(
    at("- name: Detect a tracked Node lockfile") < at("- name: Authenticate against CodeArtifact"),
  );
  assert.ok(at("- name: Authenticate against CodeArtifact") < at("- name: Rebase eligible PRs"));

  // The regen script is the one process that runs package managers on a
  // PR head's manifests, so it starts with every credential in its
  // environment but the package-manager configuration removed.
  const launch =
    /set \+e\n\s+env \\\n((?:\s+-u \w+ \\\n)+)\s+bash <\(printf '%s\\n' "\$REGEN_SCRIPT"\)\n/.exec(
      rebase,
    );
  assert.ok(launch, "the regen script is started through env -u");
  const scrubbed = [...launch[1].matchAll(/-u (\w+)/g)].map((m) => m[1]).sort();
  assert.deepEqual(scrubbed, [
    "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
    "ACTIONS_ID_TOKEN_REQUEST_URL",
    "AWS_ACCESS_KEY_ID",
    "AWS_DEFAULT_REGION",
    "AWS_REGION",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "GH_TOKEN",
  ]);
  assert.equal((rebase.match(/\bbash\b[^\n]*REGEN/g) ?? []).length, 1);
});

test("the lockfile-regen pass runs the default branch's copy of its script, taken before any PR head is checked out", () => {
  const files = buildDesiredFiles(CTX);
  const rebase = files.find((f) => f.path === ".github/workflows/auto-rebase-prs.yml").content;
  const at = (name) => rebase.indexOf(`      - name: ${name}\n`);
  const take = "Take the default branch's lockfile-regen script";

  // The copy is taken after the checkout and before the first pass that
  // checks out a PR head.
  assert.ok(at("Checkout") < at(take));
  assert.ok(at(take) < at("Rebase eligible PRs"));
  assert.ok(at("Rebase eligible PRs") < at("Regenerate desynced lockfiles on gate-red PRs"));

  // The regen runs that copy and never the working tree's.
  const regen = stepBlock(rebase, "Regenerate desynced lockfiles on gate-red PRs");
  assert.match(regen, /\n {10}REGEN: \$\{\{ steps\.regen-script\.outputs\.path \}\}\n/);
  assert.doesNotMatch(regen, /REGEN=/);
  assert.doesNotMatch(rebase, /GITHUB_WORKSPACE/);

  // Run in a checkout, the step copies the script out of the working tree
  // and reports the copy's path; a later change to the working tree's
  // script leaves the copy as it was.
  const runnerTemp = mkdtempSync(join(tmpdir(), "gh-repo-config-test-"));
  try {
    const script = ".github/scripts/auto-rebase-lockfile-regen.sh";
    const run = runStep(
      stepScript(rebase, take),
      { [script]: "echo default-branch\n" },
      {
        env: { RUNNER_TEMP: runnerTemp },
      },
    );
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.equal(run.outputs.path, join(runnerTemp, "auto-rebase-lockfile-regen.sh"));
    assert.equal(readFileSync(run.outputs.path, "utf8"), "echo default-branch\n");

    // Where the default branch has no such script, the step succeeds,
    // warns naming it, and reports no path, which skips the regen alone.
    const missing = runStep(stepScript(rebase, take), {}, { env: { RUNNER_TEMP: runnerTemp } });
    assert.equal(missing.status, 0, missing.stdout + missing.stderr);
    assert.match(
      missing.stdout,
      /^::warning::The default branch has no \.github\/scripts\/auto-rebase-lockfile-regen\.sh; skipping the lockfile-regen pass\.$/m,
    );
    assert.equal(missing.outputs.path, undefined);
  } finally {
    rmSync(runnerTemp, { recursive: true, force: true });
  }

  // Over two gate-red PRs, with a fake `gh` listing them and a fake `git`
  // that does nothing, the regen step runs the copy's text as it stood
  // when the step began for every PR, though the first PR's regen
  // rewrites the copy.
  const regenScript = [
    "echo regen: default-branch",
    `printf 'echo regen: rewritten\\nexit 3\\n' > "$REGEN"`,
    "exit 3",
    "",
  ].join("\n");
  const pr = (number) => ({
    number,
    isDraft: false,
    headRefName: `head-${number}`,
    headRepositoryOwner: { login: "owner" },
    labels: { nodes: [] },
    commits: {
      nodes: [
        {
          commit: {
            statusCheckRollup: {
              contexts: {
                nodes: [
                  {
                    __typename: "CheckRun",
                    name: "check",
                    conclusion: "FAILURE",
                    checkSuite: { workflowRun: { workflow: { name: "gate" } } },
                  },
                ],
              },
            },
          },
        },
      ],
    },
  });
  const graphql = JSON.stringify({
    data: { repository: { pullRequests: { nodes: [pr(1), pr(2)] } } },
  });
  // bash 3.2, macOS's, has no `mapfile`; this stands in for the step's
  // `mapfile -t`, which reads lines into a named array. The regen here
  // exits 3, so the step's NUL-delimited `mapfile -d ''` never runs.
  const hasMapfile = spawnSync("bash", ["-c", "type mapfile"]).status === 0;
  const mapfileShim = hasMapfile
    ? ""
    : 'mapfile() { local name="$2" line; eval "$name=()"; while IFS= read -r line; do eval "$name+=(\\"\\$line\\")"; done; }\n';
  const run = runStep(
    mapfileShim + stepScript(rebase, "Regenerate desynced lockfiles on gate-red PRs"),
    { "runner-temp/auto-rebase-lockfile-regen.sh": regenScript },
    {
      setup: (dir) => {
        const bin = join(dir, "bin");
        mkdirSync(bin);
        writeFileSync(join(bin, "gh"), `#!/bin/bash\nprintf '%s\\n' '${graphql}'\n`, {
          mode: 0o755,
        });
        writeFileSync(
          join(bin, "git"),
          '#!/bin/bash\nif [ "$1" = rev-parse ]; then echo 0000000; fi\n',
          { mode: 0o755 },
        );
      },
      env: {
        PATH: `bin:${process.env.PATH}`,
        GH_TOKEN: "token",
        REPO: "owner/name",
        EVENT_NAME: "schedule",
        BASE_BRANCH: "main",
        INSTALL_GATE_WORKFLOW: "gate",
        INSTALL_GATE_CHECK: "check",
        PNPM_ROOT_UNREADABLE: "false",
        REGEN: "runner-temp/auto-rebase-lockfile-regen.sh",
      },
    },
  );
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.equal((run.stdout.match(/^regen: default-branch$/gm) ?? []).length, 2, run.stdout);
  assert.doesNotMatch(run.stdout, /rewritten/);
  assert.equal((run.stdout.match(/: no lockfile desync to fix; leaving alone$/gm) ?? []).length, 2);
});

test("the install gate starts its script without the AWS session or the OIDC request variables", () => {
  const files = buildDesiredFiles(CTX);
  const gate = files.find(
    (f) => f.path === ".github/workflows/dependency-install-gate.yml",
  ).content;
  const script = stepScript(gate, "Strict install over every present package manager");
  assert.equal((gate.match(/dependency-install-gate\.sh "\$\{pm\}"/g) ?? []).length, 1);

  // A gate script that reports the credential variables it was started
  // with, and the package-manager configuration it keeps.
  const stripped = [
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_REGION",
    "AWS_DEFAULT_REGION",
    "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
    "ACTIONS_ID_TOKEN_REQUEST_URL",
  ];
  const kept = ["NPM_CONFIG_USERCONFIG", "YARN_NPM_AUTH_TOKEN"];
  // It reports on stderr, since the `--present` start's stdout is the
  // present set.
  const fake = `{\nprintf '%s' "$1"\n${[...stripped, ...kept]
    .map((name) => `printf ' ${name}=%s' "\${${name}-unset}"\n`)
    .join("")}echo\n} >&2\n`;
  const run = runStep(
    script,
    { ".github/scripts/dependency-install-gate.sh": fake },
    {
      env: {
        PM_CSV: "npm,pnpm",
        PNPM_ROOT_UNREADABLE: "false",
        ...Object.fromEntries([...stripped, ...kept].map((name) => [name, "secret"])),
        GITHUB_STEP_SUMMARY: "/dev/null",
      },
    },
  );
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const expected = `${stripped.map((name) => ` ${name}=unset`).join("")}${kept
    .map((name) => ` ${name}=secret`)
    .join("")}`;
  assert.match(run.stderr, new RegExp(`^npm${expected}$`, "m"));
  assert.match(run.stderr, new RegExp(`^pnpm${expected}$`, "m"));

  // The detect step's `--present` start is scrubbed the same way.
  const detect = runStep(
    stepScript(gate, "Detect present package managers"),
    { ".github/scripts/dependency-install-gate.sh": `${fake}echo '[]'\n` },
    {
      env: Object.fromEntries([...stripped, ...kept].map((name) => [name, "secret"])),
    },
  );
  assert.equal(detect.status, 0, detect.stdout + detect.stderr);
  assert.match(detect.stderr, new RegExp(`^--present${expected}$`, "m"));

  // Those two steps hold every start of the gate script.
  assert.equal(
    (gate.match(/\bbash \.github\/scripts\/dependency-install-gate\.sh\b/g) ?? []).length,
    2,
  );
});

test("the sweeper workflow is a payload under manual and auto, and under neither off nor a non-sweeper repo (issue #92)", () => {
  const has = (options) =>
    buildDesiredFiles(CTX, options).some((f) => f.path === SWEEPER_WORKFLOW_PATH);

  // Both policies that converge it. `manual` is also what an absent
  // policy key resolves to, so the bare-sweeperRepo case renders it.
  assert.equal(has({ ...SWEEPER_OPTIONS, sweeperUpdatePolicy: "manual" }), true);
  assert.equal(has({ ...SWEEPER_OPTIONS, sweeperUpdatePolicy: "auto" }), true);
  assert.equal(has(SWEEPER_OPTIONS), true);

  // `off` converges it nowhere, the sweeper repo included.
  assert.equal(has({ ...SWEEPER_OPTIONS, sweeperUpdatePolicy: "off" }), false);

  // A repo that is not the sweeper never gets it, under any policy —
  // including one whose bare NAME matches but whose owner does not.
  for (const policy of ["manual", "auto", "off"]) {
    assert.equal(
      has({ sweeperRepo: "TheVoskamps/other-repo", sweeperUpdatePolicy: policy }),
      false,
      policy,
    );
    assert.equal(
      has({ sweeperRepo: `OtherOrg/${CTX.repo}`, sweeperUpdatePolicy: policy }),
      false,
      policy,
    );
  }

  // No sweeper repo at all this tick.
  assert.equal(has({}), false);
  assert.equal(has({ sweeperUpdatePolicy: "auto" }), false);
});

test("the sweeper workflow is the ONLY payload difference between a sweeper repo and any other (issue #92)", () => {
  const sweeper = buildDesiredFiles(CTX, SWEEPER_OPTIONS);
  const plain = buildDesiredFiles(CTX);
  assert.deepEqual(
    sweeper.filter((f) => f.path !== SWEEPER_WORKFLOW_PATH),
    plain,
  );
  // And `gh-repo-config.json` is org-owned content, never a payload —
  // under any policy, on the sweeper repo or off it.
  for (const files of [sweeper, plain]) {
    assert.equal(
      files.some((f) => f.path.endsWith("gh-repo-config.json")),
      false,
    );
  }
});

test("the rendered sweeper workflow ships verbatim, non-executable, converge-and-overwrite (issue #92)", () => {
  const sweep = buildDesiredFiles(CTX, SWEEPER_OPTIONS).find(
    (f) => f.path === SWEEPER_WORKFLOW_PATH,
  );
  assert.ok(sweep, "sweeper workflow present");
  assert.equal(sweep.executable, false);
  // Not seed-if-absent: the anchor is converged, not merely seeded.
  assert.equal(sweep.honoredLocations, undefined);
  // It carries no per-repo placeholder today, so the render is the
  // identity — and it must still pass the token assertion.
  assert.equal(sweep.content, readAssetText("sweeper-sweep.yml"));
  assert.doesNotThrow(() => assertNoUnresolvedTokens(sweep.content, SWEEPER_WORKFLOW_PATH));
});

test("sweep-schedule replaces the sweeper workflow's whole schedule block and nothing else", () => {
  const schedule = ["0 18-23 * * 1-5", "0 0-7 * * 2-6", "__FOO__ * * * __GH_ORG__"];
  const build = (options) => buildDesiredFiles(CTX, { ...SWEEPER_OPTIONS, ...options });
  const scheduled = build({ sweepSchedule: schedule });
  const lines = scheduled.find((f) => f.path === SWEEPER_WORKFLOW_PATH).content.split("\n");

  // The asset's block: every line after `schedule:` through its cron entry.
  const asset = readAssetText("sweeper-sweep.yml").split("\n");
  const start = asset.indexOf("  schedule:") + 1;
  const end = asset.indexOf('    - cron: "0 12-20 * * 1-5"') + 1;
  assert.ok(start > 0 && end > start, "the asset carries its default schedule block");
  assert.deepEqual(lines, [
    ...asset.slice(0, start),
    "    # Set by `sweep-schedule` in gh-repo-config.json.",
    '    - cron: "0 18-23 * * 1-5"',
    '    - cron: "0 0-7 * * 2-6"',
    '    - cron: "__FOO__ * * * __GH_ORG__"',
    ...asset.slice(end),
  ]);

  const others = (files) => files.filter((f) => f.path !== SWEEPER_WORKFLOW_PATH);
  assert.deepEqual(others(scheduled), others(build({})));
  // A repo that is not the sweeper renders the same with the key as without.
  assert.deepEqual(buildDesiredFiles(CTX, { sweepSchedule: schedule }), buildDesiredFiles(CTX));
});

test("the sweeper workflow runs on a default-branch push of gh-repo-config.json, beside its schedule and dispatch", () => {
  const asset = readAssetText("sweeper-sweep.yml");
  const on = asset.slice(asset.indexOf("\non:\n"), asset.indexOf("\npermissions:"));
  assert.deepEqual(on.match(/^ {2}[a-z_]+:$/gm), [
    "  schedule:",
    "  push:",
    "  workflow_dispatch:",
  ]);
  assert.match(on, /^ {4}branches: \["\*\*"\]\n {4}paths: \[gh-repo-config\.json\]$/m);

  // The shared concurrency group admits the runs the job does, less dry
  // runs: one entering it would cancel a pending run that writes.
  const sweeps =
    "github.event_name != 'push' || github.ref_name == github.event.repository.default_branch";
  assert.ok(asset.includes(`\n  sweep:\n    if: ${sweeps}\n`));
  assert.ok(
    asset.includes(
      `\n  group: \${{ (${sweeps}) && !inputs.dry-run && 'sweep' || format('sweep-no-write-{0}', github.run_id) }}\n`,
    ),
  );
});

test("the sweeper workflow checks out the default branch's head, and the event's commit only on a dry run", () => {
  const asset = readAssetText("sweeper-sweep.yml");
  assert.equal(asset.match(/uses: actions\/checkout@/g)?.length, 1);
  // A branch ref makes actions/checkout fetch the branch's current head.
  // With no `ref:` it fetches the event's commit, which a re-run keeps.
  assert.deepEqual(asset.match(/^ {10}ref: .*$/gm), [
    "          ref: ${{ inputs.dry-run && github.sha" +
      " || github.event_name == 'schedule' && github.ref" +
      " || format('refs/heads/{0}', github.event.repository.default_branch) }}",
  ]);
  // The input that selects the event's commit is the one that stops writes.
  assert.match(asset, /^ {10}GH_REPO_CONFIG_DRY_RUN: \$\{\{ inputs\.dry-run \}\}$/m);
});

test("the sweeper workflow mints with client-id, SHA-pins its actions, and verifies before it unpacks (issue #92)", () => {
  const sweep = buildDesiredFiles(CTX, SWEEPER_OPTIONS).find(
    (f) => f.path === SWEEPER_WORKFLOW_PATH,
  );

  // actions/create-github-app-token deprecated `app-id` in favour of
  // `client-id`; the anchor must not ship org-wide already deprecated.
  // Anchored to a line-leading key so the header's prose does not read
  // as shipping the input.
  assert.match(sweep.content, /client-id: \$\{\{ secrets\.CONVERGER_APP_CLIENT_ID \}\}/);
  assert.doesNotMatch(sweep.content, /^ *app-id:/m);
  assert.match(sweep.content, /secrets\.CONVERGER_APP_PRIVATE_KEY/);

  // Every third-party action is pinned by 40-hex commit SHA.
  const uses = sweep.content.match(/^\s*uses: .*$/gm) ?? [];
  assert.ok(uses.length > 0, "the workflow uses at least one action");
  for (const line of uses) {
    assert.match(line, /uses: [^@\s]+@[0-9a-f]{40} # /, line);
  }

  // Nothing from the tarball is unpacked or executed before the
  // attestation verify passes.
  const at = (needle) => sweep.content.indexOf(needle);
  assert.ok(at("gh attestation verify") > 0, "the workflow verifies provenance");
  assert.ok(at("gh attestation verify") < at("tar -xzf"));
  assert.ok(at("tar -xzf") < at("bin/gh-repo-config.js"));

  // The identity and the config path the sweep is handed are the fixed
  // ones the converger's own env contract names.
  assert.match(sweep.content, /GH_REPO_CONFIG_SWEEPER_REPO: \$\{\{ github\.repository \}\}/);
  assert.match(sweep.content, /GH_REPO_CONFIG_FILE: gh-repo-config\.json/);
});

test("the sweeper workflow checks the converger App's permissions between the mint and the sweep", () => {
  const sweep = buildDesiredFiles(CTX, SWEEPER_OPTIONS).find(
    (f) => f.path === SWEEPER_WORKFLOW_PATH,
  );
  const steps = sweep.content.split(/^      - name: /m).slice(1);
  const names = steps.map((s) => s.split("\n")[0]);
  const mint = names.indexOf("Mint converger App installation token");
  const check = names.indexOf("Check converger App permissions");
  const run = names.indexOf("Run sweep");
  assert.ok(mint >= 0 && mint < check && check < run, names.join(" | "));
  assert.match(steps[check], /gh-repo-config\.js" preflight$/m);

  // Only the mint and the preflight receive the private key.
  const withKey = names.filter((_, i) => steps[i].includes("CONVERGER_APP_PRIVATE_KEY"));
  assert.deepEqual(withKey, [
    "Mint converger App installation token",
    "Check converger App permissions",
  ]);
});

const COMMUNITY_PATHS = ["CONTRIBUTORS", "LICENSE", "PATENTS", "PRIOR_ART.md"];

test("COMMUNITY_FILE_PATHS names exactly the community files, in payload order (issue #90)", () => {
  assert.deepEqual([...COMMUNITY_FILE_PATHS], COMMUNITY_PATHS);
});

test("community files ship the org's own content byte-for-byte at repo root, non-executable, seed-if-absent (issue #90)", () => {
  const files = buildDesiredFiles(CTX, { communityFiles: COMMUNITY_CONTENT });
  const community = files.filter((f) => COMMUNITY_PATHS.includes(f.path));
  assert.equal(community.length, COMMUNITY_PATHS.length);
  for (const f of community) {
    assert.equal(
      f.content,
      COMMUNITY_CONTENT[f.path],
      `${f.path} must be the org's content verbatim`,
    );
    assert.equal(f.executable, false, `${f.path} should not be executable`);
    assert.ok(
      Array.isArray(f.honoredLocations) && f.honoredLocations.length > 0,
      `${f.path} must carry honoredLocations`,
    );
  }
});

test("a community file the org does not carry produces no payload entry — no error, no empty file (issue #90)", () => {
  const withoutLicense = { ...COMMUNITY_CONTENT };
  delete withoutLicense.LICENSE;
  const files = buildDesiredFiles(CTX, { communityFiles: withoutLicense });
  const paths = files.map((f) => f.path);
  assert.equal(paths.includes("LICENSE"), false);
  for (const path of ["CONTRIBUTORS", "PATENTS", "PRIOR_ART.md"]) {
    assert.ok(paths.includes(path), `${path} still seeded`);
  }
  assert.equal(
    files.some((f) => f.content === ""),
    false,
    "no empty file emitted",
  );
});

test("no community content (org without a .github repo) or no options at all: no community payload, everything else unchanged (issue #90)", () => {
  const withAll = buildDesiredFiles(CTX, { communityFiles: COMMUNITY_CONTENT });
  const nonCommunity = (files) => files.filter((f) => !COMMUNITY_PATHS.includes(f.path));
  for (const files of [
    buildDesiredFiles(CTX, { communityFiles: {} }),
    buildDesiredFiles(CTX, {}),
    buildDesiredFiles(CTX),
  ]) {
    assert.equal(
      files.some((f) => COMMUNITY_PATHS.includes(f.path)),
      false,
    );
    assert.deepEqual(files, nonCommunity(withAll));
  }
});

test("only the known community paths are consulted; extra keys in the org's map are ignored (issue #90)", () => {
  const files = buildDesiredFiles(CTX, {
    communityFiles: { ...COMMUNITY_CONTENT, "SECURITY.md": "# Security\n" },
  });
  assert.equal(
    files.some((f) => f.path === "SECURITY.md"),
    false,
  );
});

test("community files honor .github/ and docs/ as alternate locations", () => {
  const files = buildDesiredFiles(CTX, { communityFiles: COMMUNITY_CONTENT });
  for (const path of COMMUNITY_PATHS) {
    const f = files.find((x) => x.path === path);
    assert.deepEqual(f.honoredLocations, [`.github/${path}`, `docs/${path}`]);
  }
});

test("every other (non-community) DesiredFile carries no honoredLocations", () => {
  const files = buildDesiredFiles(CTX, { communityFiles: COMMUNITY_CONTENT });
  for (const f of files) {
    if (COMMUNITY_PATHS.includes(f.path)) continue;
    assert.equal(f.honoredLocations, undefined, `${f.path} should not be seed-if-absent`);
  }
});
