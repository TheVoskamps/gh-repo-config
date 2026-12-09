import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

test("the install gate and the lockfile regen take Node from the repo's version file, falling back to 22", () => {
  const files = buildDesiredFiles(CTX);
  const content = (path) => files.find((f) => f.path === path).content;
  const gate = content(".github/workflows/dependency-install-gate.yml");
  const rebase = content(".github/workflows/auto-rebase-prs.yml");

  // setup-node takes node-version over node-version-file when both are
  // set, so exactly one of the two may be non-empty.
  const setupNode = (output) =>
    new RegExp(
      `- name: Set up Node\\n(?:\\s+if: .+\\n)?\\s+uses: actions/setup-node@[0-9a-f]{40} # v\\S+\\n\\s+with:\\n` +
        `\\s+node-version-file: \\$\\{\\{ ${output} \\}\\}\\n` +
        `\\s+node-version: \\$\\{\\{ ${output} == '' && '22' \\|\\| '' \\}\\}\\n`,
    );
  assert.match(gate, setupNode("steps\\.detect\\.outputs\\.node_version_file"));
  assert.match(rebase, setupNode("steps\\.node-version\\.outputs\\.file"));

  // Both choose the file with the same text, so they can never disagree
  // about which file pins Node: the candidate loop, from its reset to
  // the line that reports the choice.
  const detection = (wf) => {
    const m = /\n( +)node_version_file=""\n[\s\S]+?\n\1echo "Node version file: /.exec(wf);
    assert.ok(m, "a node_version_file detection block");
    return m[0];
  };
  assert.equal(detection(rebase), detection(gate));
  const block = detection(gate);
  assert.match(
    block,
    /for f in \.nvmrc \.node-version \.mise\.toml mise\.toml mise\/config\.toml \.mise\/config\.toml \\\n\s+\.config\/mise\.toml \.config\/mise\/mise\.toml \.config\/mise\/config\.toml \.tool-versions; do/,
  );
  assert.match(block, /git ls-files --stage -- "\$\{f\}"/);
  assert.match(block, /tomllib\.loads\(contents\)/);
  for (const wf of [gate, rebase]) {
    assert.doesNotMatch(wf, /node-version: 22$/m);
  }

  // A candidate is chosen only when it pins Node, and the step exits 0
  // whatever the candidates hold; with none chosen, Node 22 is used.
  const indent = /^\n( +)/.exec(block)[1];
  const script = block
    .replace(/\n +echo "Node version file: $/, "\n")
    .split("\n")
    .map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line))
    .join("\n");
  // `tree` and `links` (path to symlink target) are tracked, `untracked`
  // is written and never staged, and `outside` is written beside the
  // checkout, at `${OUTSIDE}/<name>`.
  const OUTSIDE = "<outside>";
  const chosenFrom = (tree, { links = {}, untracked = {}, outside = {} } = {}) => {
    const root = mkdtempSync(join(tmpdir(), "gh-repo-config-test-"));
    const dir = join(root, "checkout");
    const write = (path, body) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, typeof body === "string" ? body.replaceAll(OUTSIDE, root) : body);
    };
    try {
      mkdirSync(dir);
      execFileSync("git", ["init", "--quiet"], { cwd: dir });
      for (const [name, body] of Object.entries(outside)) write(join(root, name), body);
      for (const [path, body] of Object.entries(untracked)) write(join(dir, path), body);
      for (const [path, body] of Object.entries(tree)) {
        write(join(dir, path), body);
        // Stage the bytes as written, CRLF included, with no warning.
        execFileSync("git", ["-c", "core.autocrlf=false", "add", path], { cwd: dir });
      }
      for (const [path, target] of Object.entries(links)) {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        symlinkSync(target, join(dir, path));
        execFileSync("git", ["add", path], { cwd: dir });
      }
      return execFileSync(
        "bash",
        ["-c", `set -euo pipefail\n${script}\nprintf '%s' "\${node_version_file}"`],
        { cwd: dir, encoding: "utf8" },
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const chosen = (toolVersions) => chosenFrom({ ".tool-versions": toolVersions });
  // Whether the python3 the detection runs on has a tomllib that reads
  // TOML 1.1, as Python 3.15 and later do.
  let toml11 = true;
  try {
    execFileSync("python3", ["-c", "import tomllib; tomllib.loads('a = {b = 1,}')"], {
      stdio: "ignore",
    });
  } catch {
    toml11 = false;
  }

  // .tool-versions pins Node only when the first line actions/setup-node's
  // pattern matches, with CR, LF and CRLF each ending a line, is a `node`
  // or `nodejs` line.
  assert.equal(chosen("node 20.11.0\n"), ".tool-versions");
  assert.equal(chosen("nodejs v20.11.0\n"), ".tool-versions");
  assert.equal(chosen("python 3.12.1\nnode 20.11.0\n"), ".tool-versions");
  assert.equal(chosen("nodejs 20.11.0\r\n"), ".tool-versions");
  assert.equal(chosen("python 3.12.1\r\nnode 20.11.0\r\n"), ".tool-versions");
  assert.equal(chosen("python 3.12.1\rnode 20.11.0\r"), ".tool-versions");
  assert.equal(chosen("python 3.12.1\n"), "");
  assert.equal(chosen("# node 20.11.0\n"), "");
  assert.equal(chosen("node\n"), "");
  assert.equal(chosen("node # 20.11.0\n"), "");
  assert.equal(chosen("nodenv 1.0\n"), "");
  assert.equal(chosen("golang\nnode 20.11.0\n"), "");
  assert.equal(chosen("golang\r\nnode 20.11.0\r\n"), "");
  assert.equal(chosen("20.11.0\n"), "");
  assert.equal(chosen("v20.11.0\n"), "");
  assert.equal(chosen('[tools]\nnode = "20"\n'), "");
  assert.equal(chosen(JSON.stringify({ volta: { node: "20" } })), "");
  assert.equal(chosen(""), "");
  // A `node` line pins nothing in text that sets tools.node as TOML 1.1,
  // and does in text that sets none.
  assert.equal(chosen('x = """\nnode 20\n"""\ntools = { node = "18", }\n'), "");
  assert.equal(chosen('x = """\nnode 20\n"""\ny = { a = "18", }\n'), ".tool-versions");

  // A value actions/setup-node cannot resolve pins nothing, on every kind of
  // candidate.
  assert.equal(chosen("nodejs system\n"), "");
  assert.equal(chosen("nodejs lts\n"), "");
  assert.equal(chosen("nodejs ref:v1.0.2\n"), "");
  assert.equal(chosen("node lts-hydrogen\n"), "");
  assert.equal(chosen("node lts/*\n"), ".tool-versions");
  assert.equal(chosen("nodejs 20.x\n"), ".tool-versions");

  // .nvmrc and .node-version are read from the first line
  // actions/setup-node's pattern matches, or, with no such line, from the
  // whole text trimmed; a `#` line the pattern matches pins nothing, even
  // one setup-node would resolve.
  for (const file of [".nvmrc", ".node-version"]) {
    const pick = (body) => chosenFrom({ [file]: body });
    assert.equal(pick("20.11.0\n"), file);
    assert.equal(pick("v20.11.0\r\n"), file);
    assert.equal(pick("lts/iron"), file);
    assert.equal(pick("# the LTS line\n20\n"), file);
    assert.equal(pick("# the LTS line\r20\r"), file);
    assert.equal(pick("#lts\n20\n"), "");
    assert.equal(pick("#lts\r\n20\r\n"), "");
    assert.equal(pick("#lts\r20\r"), "");
    assert.equal(pick("#1-nightly\n"), "");
    assert.equal(pick("#1-v8-canary\n20\n"), "");
    // The whitespace after a `node` prefix can span line ends, and the line
    // tested is the one setup-node reads the value from.
    assert.equal(pick("node\n#1-nightly\n"), "");
    assert.equal(pick("node\r\n#1-nightly\r\n"), "");
    assert.equal(pick("nodejs\n\n  #1-nightly\n"), "");
    assert.equal(pick("node\n22-nightly\n"), file);
    assert.equal(pick("node 22-nightly\n"), file);
    assert.equal(pick("  20.11.0  \n"), file);
    assert.equal(pick(">=18 <22\n"), file);
    assert.equal(pick("^18 || ^20\r\n"), file);
    assert.equal(pick("# 20\n"), "");
    assert.equal(pick("# the LTS line\n"), "");
    assert.equal(pick("\n \r\n"), "");
    assert.equal(pick(""), "");
    assert.equal(pick(Buffer.from([0xff, 0x32, 0x30])), "");
    assert.equal(pick(`${"2".repeat(1 << 20)}\n`), "");
    assert.equal(pick("system\n"), "");
    assert.equal(pick("lts\n"), "");
    assert.equal(pick("ref:v1.0.2\n"), "");
    assert.equal(pick("node system\n"), "");
    assert.equal(pick(`${"2".repeat(257)}\n`), "");
    assert.equal(pick("node\n"), file);
    assert.equal(pick("lts/*\n"), file);
    assert.equal(pick(">=20\n"), file);
    assert.equal(pick("^20.11\n"), file);
    assert.equal(pick("22-nightly\n"), file);

    // TOML is tried on every candidate, between the JSON and line reads.
    assert.equal(pick('[tools]\nnode = "20"\n'), file);
    assert.equal(pick('[tools]\nnode = "system"\n'), "");

    // Text that sets tools.node only as TOML 1.1, which setup-node reads,
    // pins nothing where tomllib reads TOML 1.0 alone; where it reads TOML
    // 1.1, the file pins Node with that tools.node. Every other text that
    // tomllib rejects goes on to the line read, here of the line `20`.
    const lead = 'x = """\n20\n"""\n';
    for (const rest of [
      'tools = { node = "18", }\n',
      'tools = {\n  node = "18", # the LTS line\n}\n',
      '"\\x74ools" = { node = "18" }\n',
      'e = "\\e"\n[tools]\nnode = "18"\n',
      't = 07:32\n[tools]\nnode = "18"\n',
    ]) {
      assert.equal(pick(lead + rest), toml11 ? file : "", rest);
    }
    for (const rest of [
      'y = { a = "18", }\n',
      'tools = { node = "", }\n',
      'tools = { node = "18",, }\n',
      'tools = {\n  node\n  = "18"\n}\n',
      't = 07:32.5\n[tools]\nnode = "18"\n',
      '"\\x7" = 1\n[tools]\nnode = "18"\n',
    ]) {
      assert.equal(pick(lead + rest), file, rest);
    }

    // Ranges are read by node-semver 7.8.5, which setup-node bundles: an
    // x-range takes no number after an x, and a range has no length cap.
    for (const range of ["20.x.3", "1.x.3", ">=x.0", "x.1", "=20.11.0 - 22", "^9007199254740991"]) {
      assert.equal(pick(`${range}\n`), "", range);
    }
    for (const range of [
      "20.x",
      ">=20.x",
      "v20 - v22",
      "=20 - 22",
      "^9007199254740990",
      "20.0.0-rc.1",
    ]) {
      assert.equal(pick(`${range}\n`), file, range);
    }
    assert.equal(pick(`${">=20 ".repeat(60)}\n`), file);

    // A value holding `nightly` or `v8-canary` is read as that
    // distribution whatever else it holds, an `lts/` prefix included,
    // taking the version node-semver coerces out of its first part.
    assert.equal(pick("lts/5-nightly\n"), file);
    assert.equal(pick("lts/iron-nightly\n"), "");
    assert.equal(pick("20-v8-canary\n"), file);
    assert.equal(pick("01-nightly\n"), "");
    assert.equal(pick("9007199254740991-nightly\n"), "");
    assert.equal(pick("lts/iron-rc\n"), "");

    // An `lts/` alias is the text up to the next `lts/`, lowercased, and
    // pins Node only as `*`, a codename or what JavaScript's Number reads
    // as a negative integer.
    for (const alias of [
      "-1",
      "-1.0",
      "-1e0",
      "-1.",
      "-.1e1",
      "-10e-1",
      "Iron",
      "ironlts/x",
      "*lts/",
    ]) {
      assert.equal(pick(`lts/${alias}\n`), file, alias);
    }
    for (const alias of [
      "",
      "-0",
      "-1.5",
      "-1e400",
      "-Infinity",
      "-0x1",
      "-1_0",
      "-٣",
      "1",
      "constructor",
    ]) {
      assert.equal(pick(`lts/${alias}\n`), "", alias);
    }

    // A JSON object or array is read as setup-node reads a package.json:
    // it pins Node through the first of volta.node, a node
    // devEngines.runtime entry, engines.node and volta.extends that is set,
    // and through nothing else. A JSON scalar and text that is not JSON,
    // however deeply nested, fall back to the TOML and line reads.
    const json = (manifest) => pick(JSON.stringify(manifest));
    assert.equal(pick("{}"), "");
    assert.equal(pick("{}\n"), "");
    assert.equal(pick("[]\n"), "");
    assert.equal(pick('["20"]\n'), "");
    assert.equal(pick("20\n"), file);
    assert.equal(pick("NaN\n"), "");
    assert.equal(pick('{"x": [\n20\n]}\n'), "");
    // Deep enough to overflow the stack of json.loads under CAP.
    assert.equal(pick(`${"[".repeat(900000)} x\n20\n`), file);
    assert.equal(pick(`${"[".repeat(900000)} x\nsystem\n`), "");
    assert.equal(pick(`{"x": ${"[".repeat(5000)}${"]".repeat(5000)}, "y": [\n20\n]}\n`), "");
    assert.equal(pick(`{"x": ${"1".repeat(5000)}, "engines": {"node": "20"}}\n`), file);
    // Where the package.json read throws, setup-node goes on to the TOML
    // and line reads: on a devEngines.runtime entry before the node entry
    // that is null or whose name is neither null nor a string, and on a
    // volta.extends that is not a string.
    for (const head of [
      '"devEngines": {"runtime": [null, {"name": "node", "version": "20"}]}',
      '"devEngines": {"runtime": [{"name": 1}]}',
      '"volta": {"extends": 1}',
    ]) {
      assert.equal(pick(`{${head}, "x": [\n20\n]}\n`), file, head);
      assert.equal(pick(`{${head}, "x": [\nsystem\n]}\n`), "", head);
    }
    assert.equal(json({ volta: { node: "20.11.0" } }), file);
    // setup-node resolves `#0-nightly`, so the `#` line test alone keeps a
    // line holding it from pinning Node.
    assert.equal(json({ volta: { node: "#0-nightly" } }), file);
    assert.equal(pick("#0-nightly\n"), "");
    assert.equal(json({ volta: { node: 20 } }), "");
    assert.equal(json({ volta: { node: "" } }), "");
    assert.equal(json({ volta: { node: 20 }, engines: { node: "20" } }), "");
    assert.equal(json({ volta: { node: "" }, engines: { node: ">=20" } }), file);
    assert.equal(json({ engines: { node: "" } }), "");
    assert.equal(json({ devEngines: { runtime: { name: "node", version: "20" } } }), file);
    assert.equal(
      json({ devEngines: { runtime: [{ name: "bun" }, { name: "Node", version: "^20" }] } }),
      file,
    );
    assert.equal(json({ devEngines: { runtime: { name: "node" } } }), "");
    assert.equal(json({ devEngines: { runtime: [null, { name: "node", version: "20" }] } }), "");
    assert.equal(
      json({ devEngines: { runtime: [{ name: 1 }, { name: "node", version: "20" }] } }),
      "",
    );
    assert.equal(json({ devEngines: { runtime: [{ name: "node", version: "20" }, null] } }), file);
    assert.equal(json({ name: "app", version: "1.0.0" }), "");
    assert.equal(json({ volta: { node: "system" } }), "");
    assert.equal(json({ volta: { node: "system" }, engines: { node: "20" } }), "");
    assert.equal(json({ devEngines: { runtime: { name: "node", version: "lts" } } }), "");
    assert.equal(json({ engines: { node: "ref:v20" } }), "");
    assert.equal(json({ engines: { node: "^18.17 || >=20" } }), file);
    assert.equal(json({ engines: { node: "18 - 20" } }), file);
    // Number trims whitespace around the alias; the `*` and codename
    // lookups do not.
    assert.equal(json({ volta: { node: "lts/ -1 " } }), file);
    assert.equal(json({ volta: { node: "lts/ *" } }), "");
    assert.equal(json({ volta: { node: "lts/ iron" } }), "");
  }

  // Every read finishes in bounded time on a candidate up to the read cap:
  // an `lts/-` alias of digits ending in a character no number takes is
  // the input an ambiguous number pattern backtracks quadratically on.
  for (const body of [`lts/-${"1".repeat(1 << 19)}x\n`, `lts/-.${"1".repeat(1 << 19)}x\n`]) {
    const started = Date.now();
    assert.equal(chosenFrom({ ".nvmrc": body }), "");
    const took = Date.now() - started;
    assert.ok(took < 10000, `${body.length} bytes took ${took} ms`);
  }

  // volta.extends continues the read in a file relative to the one naming
  // it, which must be a regular file git tracks inside the checkout with no
  // symlink in its path. A path that does not exist or is a directory makes
  // setup-node go on to the TOML and line reads of the file naming it; any
  // other target, and a chain past eight hops, pins nothing, and the step
  // still exits 0.
  const extendsTo = (target, opts = {}) =>
    chosenFrom({ ".nvmrc": JSON.stringify({ volta: { extends: target } }), ...opts.tree }, opts);
  const pinned = JSON.stringify({ volta: { node: "20" } });
  assert.equal(extendsTo("package.json", { tree: { "package.json": pinned } }), ".nvmrc");
  assert.equal(extendsTo("./sub/../package.json", { tree: { "package.json": pinned } }), ".nvmrc");
  assert.equal(extendsTo("sub/.node-version", { tree: { "sub/.node-version": "20\n" } }), ".nvmrc");
  assert.equal(extendsTo("sub/.node-version", { tree: { "sub/.node-version": "# 20\n" } }), "");
  // The `#` skip tests the line read in the file the chain ends at.
  for (const body of ["#1-nightly\n", "node\n#1-nightly\n"]) {
    assert.equal(extendsTo("sub/.node-version", { tree: { "sub/.node-version": body } }), "", body);
    assert.equal(
      extendsTo("sub/a.json", {
        tree: {
          "sub/a.json": JSON.stringify({ volta: { extends: "../b" } }),
          b: body,
        },
      }),
      "",
      body,
    );
  }
  assert.equal(
    extendsTo("sub/.node-version", { tree: { "sub/.node-version": "node\n22-nightly\n" } }),
    ".nvmrc",
  );
  assert.equal(extendsTo("sub/.node-version", { tree: { "sub/.node-version": "system\n" } }), "");
  // The TOML 1.1 skip tests the file the chain ends at.
  assert.equal(
    extendsTo("sub/.node-version", {
      tree: { "sub/.node-version": 'x = """\n20\n"""\ntools = { node = "18", }\n' },
    }),
    toml11 ? ".nvmrc" : "",
  );
  assert.equal(
    extendsTo("package.json", {
      tree: { "package.json": JSON.stringify({ volta: { node: "lts" } }) },
    }),
    "",
  );
  assert.equal(extendsTo("mise.toml", { tree: { "mise.toml": '[tools]\nnode = "lts"\n' } }), "");
  assert.equal(
    extendsTo("sub/a.json", {
      tree: {
        "sub/a.json": JSON.stringify({ volta: { extends: "../package.json" } }),
        "package.json": pinned,
      },
    }),
    ".nvmrc",
  );
  assert.equal(
    extendsTo("mise.toml", { tree: { "mise.toml": '[tools]\nnode = "20"\n' } }),
    ".nvmrc",
  );
  assert.equal(extendsTo("package.json", { tree: { "package.json": "{}" } }), "");
  assert.equal(extendsTo("package.json", { untracked: { "package.json": pinned } }), "");
  assert.equal(extendsTo("missing.json"), "");
  assert.equal(extendsTo("../outside.json", { outside: { "outside.json": pinned } }), "");
  assert.equal(extendsTo(`${OUTSIDE}/outside.json`, { outside: { "outside.json": pinned } }), "");
  assert.equal(extendsTo("/dev/zero"), "");
  assert.equal(
    extendsTo("link.json", {
      tree: { "package.json": pinned },
      links: { "link.json": "package.json" },
    }),
    "",
  );
  assert.equal(
    extendsTo("linked/package.json", {
      tree: { "real/package.json": pinned },
      links: { linked: "real" },
    }),
    "",
  );
  assert.equal(extendsTo("sub", { tree: { "sub/package.json": pinned } }), "");
  assert.equal(extendsTo(".nvmrc"), "");
  const fallsThrough = (target, opts = {}) =>
    chosenFrom(
      {
        ".nvmrc": `{"volta": {"extends": ${JSON.stringify(target)}}, "x": [\n20\n]}\n`,
        ...opts.tree,
      },
      opts,
    );
  assert.equal(fallsThrough("missing.json"), ".nvmrc");
  assert.equal(fallsThrough("missing/package.json"), ".nvmrc");
  assert.equal(fallsThrough("sub", { tree: { "sub/package.json": "{}" } }), ".nvmrc");
  assert.equal(fallsThrough("."), ".nvmrc");
  assert.equal(fallsThrough("package.json", { untracked: { "package.json": "{}" } }), "");
  assert.equal(fallsThrough("../outside.json"), "");
  const chain = (hops) => {
    const tree = { [`h${hops}.json`]: pinned };
    for (let i = 1; i < hops; i++)
      tree[`h${i}.json`] = JSON.stringify({ volta: { extends: `h${i + 1}.json` } });
    return extendsTo("h1.json", { tree });
  };
  assert.equal(chain(8), ".nvmrc");
  assert.equal(chain(9), "");

  // mise: `[tools] node` must be a non-empty string or a table whose
  // `version` is one, holding a value actions/setup-node resolves; a file
  // that tomllib does not parse, or that sets no such `tools.node`, is
  // skipped, whatever line setup-node would read from it.
  const mise = (body) => chosenFrom({ "mise.toml": body });
  assert.equal(mise('[tools]\nnode = "20"\n'), "mise.toml");
  assert.equal(mise('[tools]\r\nnode = "20"\r\n'), "mise.toml");
  assert.equal(mise('[tools]\nnode = { version = "20" }\n'), "mise.toml");
  assert.equal(mise('[tools]\nnode = ""\n'), "");
  assert.equal(mise('[tools]\nnode = { version = "" }\n'), "");
  assert.equal(mise("[tools]\nnode = {}\n"), "");
  assert.equal(mise("[tools]\nnode = 20\n"), "");
  assert.equal(mise('[tools]\nnode = ["20"]\n'), "");
  assert.equal(mise('[tools]\npython = "3.12"\n'), "");
  assert.equal(mise("[tools\nnode = 20\n"), "");
  assert.equal(mise("20\n"), "");
  assert.equal(mise("[tools\n20\n"), "");
  assert.equal(mise('a = """\n20\n"""\n'), "");
  assert.equal(mise('[tools]\nnode = ""\nx = """\n20\n"""\n'), "");
  assert.equal(mise('[tools]\nnode = ["20"]\nx = """\n20\n"""\n'), "");
  assert.equal(mise(`a = ${"[".repeat(20000)}${"]".repeat(20000)}\n`), "");
  assert.equal(mise(Buffer.from([0xff, 0xfe, 0x00, 0x5b])), "");
  assert.equal(mise('[tools]\nnode = "system"\n'), "");
  assert.equal(mise('[tools]\nnode = "lts"\n'), "");
  assert.equal(mise('[tools]\nnode = "ref:v20.11.0"\n'), "");
  assert.equal(mise('[tools]\nnode = "prefix:20"\n'), "");
  assert.equal(mise('[tools]\nnode = { version = "system" }\n'), "");
  assert.equal(mise('[tools]\nnode = "latest"\n'), "mise.toml");
  assert.equal(mise('[tools]\nnode = "~20.11"\n'), "mise.toml");

  // Candidates are taken in order, and a skipped one passes to the next.
  assert.equal(
    chosenFrom({
      ".nvmrc": "# none\n",
      "mise.toml": '[tools]\nnode = ""\n',
      ".tool-versions": "nodejs 20\r\n",
    }),
    ".tool-versions",
  );
  assert.equal(chosenFrom({ ".nvmrc": "22\n", ".tool-versions": "nodejs 20\n" }), ".nvmrc");
  assert.equal(
    chosenFrom({
      ".nvmrc": "system\n",
      "mise.toml": '[tools]\nnode = "lts"\n',
      ".tool-versions": "nodejs 20\n",
    }),
    ".tool-versions",
  );
  assert.equal(
    chosenFrom({ ".config/mise/config.toml": '[tools]\nnode = "20"\n' }),
    ".config/mise/config.toml",
  );

  // A candidate's answer turns on its own content alone, whatever was
  // skipped before it.
  assert.equal(
    chosenFrom({ ".nvmrc": "system\n", "mise.toml": '[tools]\nnode = "20"\n' }),
    "mise.toml",
  );
  assert.equal(
    chosenFrom({
      ".nvmrc": "system\n",
      ".node-version": JSON.stringify({ volta: { node: "20" } }),
    }),
    ".node-version",
  );
  assert.equal(
    chosenFrom({
      ".nvmrc": "system\n",
      ".node-version": JSON.stringify({ volta: { extends: "package.json" } }),
      "package.json": pinned,
    }),
    ".node-version",
  );

  // The regen job reads the file from the default-branch checkout:
  // after Checkout and before any pass checks out a PR head.
  const at = (needle) => rebase.indexOf(needle);
  assert.ok(at("- name: Checkout") < at("- name: Detect the Node version file"));
  assert.ok(at("- name: Detect the Node version file") < at("- name: Set up Node"));
  assert.ok(at("- name: Set up Node") < at("- name: Rebase eligible PRs"));
  assert.deepEqual(workflowJobIds(rebase), ["rebase"]);
  assert.deepEqual(workflowJobIds(gate), ["install-gate-required"]);
});

test("the install gate and the lockfile regen install pnpm with a SHA-pinned pnpm/action-setup, guarded, with no version input", () => {
  const files = buildDesiredFiles(CTX);
  const content = (path) => files.find((f) => f.path === path).content;
  const gate = content(".github/workflows/dependency-install-gate.yml");
  const rebase = content(".github/workflows/auto-rebase-prs.yml");

  // The step's whole body is its name, its guard, and the pinned `uses:`:
  // a following `with:` would carry a `version` input, which would
  // override the repo's own `packageManager` pin.
  const step = (guard) =>
    new RegExp(
      `- name: Set up pnpm\\n\\s+if: \\$\\{\\{ ${guard} == 'true' \\}\\}\\n` +
        "\\s+uses: pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115 # v\\S+\\n\\n",
    );
  assert.match(gate, step("steps\\.detect\\.outputs\\.pnpm"));
  assert.match(rebase, step("steps\\.pnpm-present\\.outputs\\.pnpm"));

  for (const wf of [gate, rebase]) {
    assert.equal((wf.match(/uses: pnpm\/action-setup@/g) ?? []).length, 1);
    // pnpm/action-setup's bootstrap needs the Node `Set up Node` installs.
    assert.ok(wf.indexOf("- name: Set up Node") < wf.indexOf("- name: Set up pnpm"));
    // A root package.json that cannot be read, parsed or printed pins no
    // pnpm, and the read exits 0 rather than failing the step.
    const m = /root_pm="\$\(python3 -c '\n([\s\S]+?)\n +'\)"/.exec(wf);
    assert.ok(m, "a root packageManager read");
    const read = m[1].replace(/^ {10}/gm, "");
    const rootPm = (packageJson) => {
      const dir = mkdtempSync(join(tmpdir(), "gh-repo-config-test-"));
      try {
        if (packageJson !== undefined) writeFileSync(join(dir, "package.json"), packageJson);
        return execFileSync("python3", ["-c", read], { cwd: dir, encoding: "utf8" });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    assert.equal(rootPm('{"packageManager":"pnpm@9.15.0"}'), "pnpm@9.15.0\n");
    assert.equal(rootPm('{"packageManager":"pnpm@9.15.0\\ud800"}'), "\n");
    assert.equal(rootPm('{"packageManager":5}'), "\n");
    assert.equal(rootPm('["pnpm@9.15.0"]'), "\n");
    assert.equal(rootPm("[".repeat(200000)), "\n");
    assert.equal(rootPm(Buffer.from([0xff, 0xfe])), "\n");
    assert.equal(rootPm("{"), "\n");
    assert.equal(rootPm(undefined), "\n");
  }

  // The regen pass gets pnpm from `Set up pnpm` alone, never Corepack.
  assert.doesNotMatch(rebase, /corepack/i);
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
  // assumption fails the job.
  assert.match(
    rebase,
    /- name: Authenticate against CodeArtifact\n\s+if: \$\{\{ steps\.node-lockfile\.outputs\.present == 'true' \}\}\n\s+uses: \.\/\.github\/actions\/codeartifact-auth\n\s+with:\n\s+role: \$\{\{ vars\.CODEARTIFACT_ROLE \}\}\n\n/,
  );
  assert.match(rebase, /git ls-files '\*package-lock\.json' '\*pnpm-lock\.yaml' '\*yarn\.lock'/);
  assert.doesNotMatch(rebase, /^\s*continue-on-error:/m);
  assert.ok(at("- name: Checkout") < at("- name: Detect a tracked Node lockfile"));
  assert.ok(at("- name: Set up Node") < at("- name: Detect a tracked Node lockfile"));
  assert.ok(
    at("- name: Detect a tracked Node lockfile") < at("- name: Authenticate against CodeArtifact"),
  );
  assert.ok(at("- name: Authenticate against CodeArtifact") < at("- name: Rebase eligible PRs"));

  // The regen script is the one process that runs package managers on a
  // PR head's manifests, so it starts with every credential but the
  // package-manager configuration removed.
  const launch = /set \+e\n\s+env \\\n((?:\s+-u \w+ \\\n)+)\s+bash "\$REGEN"\n/.exec(rebase);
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
  assert.equal((rebase.match(/bash "\$REGEN"/g) ?? []).length, 1);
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
