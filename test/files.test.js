import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runInNewContext } from "node:vm";
import {
  buildDesiredFiles,
  assertNoUnresolvedTokens,
  renderDependabotYml,
  renderNamedGroupsBlock,
  NAMED_DEPENDABOT_GROUPS,
  COMMUNITY_FILE_PATHS,
  DEFAULT_PR_AUTOMATION_IDENTITY,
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

test("buildDesiredFiles emits dependabot + codeql + pr-automation workflow/config + gate/guard workflows + the codeartifact-auth action + the oxfmt config + scripts + community files", () => {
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
    ".github/workflows/version-pr.yml",
    ".github/codeql/codeql-config.yml",
    ".github/actions/codeartifact-auth/action.yml",
    ".github/.oxfmtrc.json",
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

test("the repo's file paths decide the ecosystems of dependabot.yml and nothing else", () => {
  const DEPENDABOT = ".github/dependabot.yml";
  const ecosystemsOf = (files) =>
    [
      ...files
        .find((f) => f.path === DEPENDABOT)
        .content.matchAll(/^ {2}- package-ecosystem: "(.*)"$/gm),
    ].map((m) => m[1]);
  const others = (files) => files.filter((f) => f.path !== DEPENDABOT);
  const bare = buildDesiredFiles(CTX);
  const repo = buildDesiredFiles(CTX, { repoPaths: ["README.md", "api/go.mod", "package.json"] });
  assert.deepEqual(ecosystemsOf(bare), ["github-actions"]);
  assert.deepEqual(ecosystemsOf(repo), ["github-actions", "gomod", "npm"]);
  assert.deepEqual(others(repo), others(bare));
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
    ".github/workflows/version-pr.yml",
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
  const repoPaths = ["package.json", "pyproject.toml"];
  const dependabotOf = (ctx) =>
    buildDesiredFiles(ctx, { ...options, repoPaths }).find(
      (f) => f.path === ".github/dependabot.yml",
    ).content;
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
      renderDependabotYml(readAssetText("dependabot.yml"), asTemplate, ctx, ["github-actions"], {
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

test("the only rendered steps calling the dasel installer are the `Install dasel` steps, each immediately before the toolchain read", () => {
  const files = buildDesiredFiles(CTX, SWEEPER_OPTIONS);
  const callers = [
    ".github/workflows/dependency-install-gate.yml",
    ".github/workflows/dependency-pinned-gate.yml",
    ".github/workflows/auto-rebase-prs.yml",
    ".github/workflows/version-pr.yml",
  ];
  for (const f of files) {
    if (f.path.endsWith(".sh") || callers.includes(f.path)) continue;
    assert.doesNotMatch(f.content, /install-dasel\.sh/, f.path);
  }
  for (const path of callers) {
    const wf = files.find((f) => f.path === path).content;
    // The `Install dasel` step's `run:` is the file's one line running it.
    // auto-rebase-prs.yml also copies it for the regen script, which runs
    // the copy on demand, but no step of its own runs that copy.
    assert.deepEqual(
      wf.split("\n").filter((l) => !/^\s*#/.test(l) && /\bbash\b.*install-dasel/.test(l)),
      ["        run: bash .github/scripts/install-dasel.sh"],
      path,
    );
    const install = stepBlock(wf, "Install dasel");
    assert.match(
      install,
      /^ {6}- name: Install dasel\n(?: {8}if: .+\n)?(?: {8}continue-on-error: true\n)? {8}run: bash \.github\/scripts\/install-dasel\.sh\n/,
      path,
    );
    // It runs under the toolchain read's own condition, as the step right
    // before it. The pinned gate's two run on every run.
    assert.equal(
      stepCondition(wf, "Install dasel"),
      stepCondition(wf, "Read the toolchain versions"),
      path,
    );
    assert.equal(
      stepCondition(wf, "Install dasel") === undefined,
      path === ".github/workflows/dependency-pinned-gate.yml",
      path,
    );
    const names = wf
      .split(/\n(?= {6}- name: )/)
      .slice(1)
      .map((s) => /^ {6}- name: (.+)\n/.exec(s)[1]);
    assert.equal(names[names.indexOf("Install dasel") + 1], "Read the toolchain versions", path);
  }
  // The regen job installs dasel from the default-branch checkout, before
  // any pass checks out a PR head.
  const rebase = files.find((f) => f.path === callers[2]).content;
  const at = (name) => rebase.indexOf(`      - name: ${name}\n`);
  assert.ok(at("Checkout") < at("Install dasel"));
  assert.ok(at("Install dasel") < at("Rebase eligible PRs"));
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
  const version = files.find((f) => f.path === ".github/workflows/version-pr.yml");
  assert.ok(version, "version-pr.yml present");

  for (const f of [automerge, rebase, tag, version]) {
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
  assert.match(rebase.content, /- name: REST-merge green Dependabot and Version PRs/);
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
//   - version-pr is single-job by the same argument: looking for pending
//     changesets, setting up the toolchain and opening the Version PR are
//     steps, so a push that changes `.changeset/` bills one job. A push
//     that leaves it alone starts no run.
const EXPECTED_JOBS = {
  ".github/workflows/dependency-install-gate.yml": ["install-gate-required"],
  ".github/workflows/dependency-pinned-gate.yml": ["pinned-gate-required"],
  ".github/workflows/no-back-merging-guard.yml": ["no-back-merging-guard"],
  ".github/workflows/codeql.yml": ["codeql-required", "analyze-swift"],
  ".github/workflows/auto-enable-automerge.yml": ["enable-automerge"],
  ".github/workflows/auto-rebase-prs.yml": ["rebase"],
  ".github/workflows/tag-on-version-merge.yml": ["tag"],
  ".github/workflows/version-pr.yml": ["version-pr"],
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

test("the oxfmt config ships verbatim on every repo and only ignores every file below .github/", () => {
  for (const ctx of [CTX, { org: "O", repo: "r", defaultBranch: "trunk" }]) {
    const config = buildDesiredFiles(ctx).find((f) => f.path === ".github/.oxfmtrc.json");
    assert.ok(config, ".github/.oxfmtrc.json present");
    assert.equal(config.content, readAssetText("oxfmtrc.json"));
    assert.equal(config.executable, false);
    assert.equal(config.honoredLocations, undefined);
    assert.deepEqual(JSON.parse(config.content), { ignorePatterns: ["**"] });
  }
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

test("the install gate and the lockfile regen take Node from toolchain-versions.sh and from no version file of their own", () => {
  const files = buildDesiredFiles(CTX);
  const content = (path) => files.find((f) => f.path === path).content;
  const gate = content(".github/workflows/dependency-install-gate.yml");
  const rebase = content(".github/workflows/auto-rebase-prs.yml");

  for (const [wf, guard, continues, needed] of [
    [
      gate,
      "steps\\.detect\\.outputs\\.pm_csv != ''",
      "",
      "steps\\.detect\\.outputs\\.node == 'true' && ",
    ],
    [
      rebase,
      "steps\\.node-lockfile\\.outputs\\.present == 'true'",
      " {8}continue-on-error: true\\n",
      "",
    ],
  ]) {
    // One step reads the versions, appending the script's stdout to
    // $GITHUB_OUTPUT, so each key it prints is a step output.
    assert.match(
      stepBlock(wf, "Read the toolchain versions"),
      new RegExp(
        `^ {6}- name: Read the toolchain versions\\n {8}id: toolchain\\n {8}if: \\$\\{\\{ ${guard} \\}\\}\\n` +
          continues +
          ' {8}run: bash \\.github/scripts/toolchain-versions\\.sh >> "\\$GITHUB_OUTPUT"\\n',
      ),
    );
    // `Set up Node` runs only where the script reports a version, and
    // installs that version as written.
    assert.match(
      stepBlock(wf, "Set up Node"),
      new RegExp(
        "^ {6}- name: Set up Node\\n(?: {8}id: setup-node\\n)?" +
          ` {8}if: \\$\\{\\{ ${needed}steps\\.toolchain\\.outputs\\.node != '' \\}\\}\\n` +
          "(?: {8}continue-on-error: true\\n)?" +
          " {8}uses: actions/setup-node@[0-9a-f]{40} # v\\S+\\n {8}with:\\n" +
          " {10}node-version: \\$\\{\\{ steps\\.toolchain\\.outputs\\.node \\}\\}\\n",
      ),
    );
    // Neither workflow parses a version file, has setup-node read one, or
    // sets up a Node of its own choosing.
    assert.equal((wf.match(/uses: actions\/setup-node@/g) ?? []).length, 1);
    assert.doesNotMatch(wf, /node-version-file/);
    assert.doesNotMatch(wf, /^\s+node-version: 22$/m);
    // Comment lines are left out: `Set up pnpm`'s comment names the
    // `devEngines` field pnpm/action-setup reads its pnpm pin from, not a
    // field any step reads Node from.
    assert.doesNotMatch(
      wf.replace(/^\s*#.*$/gm, ""),
      /\.nvmrc|\.node-version|\.tool-versions|\bmise\b|devEngines/,
    );
    assert.doesNotMatch(wf, /node -e|python3 -c/);
    const at = (name) => wf.indexOf(`      - name: ${name}\n`);
    assert.ok(at("Read the toolchain versions") < at("Set up Node"));
  }

  // Run in a checkout, the step's command publishes the version the repo
  // pins, whatever its MAJOR, and nothing where the repo pins none.
  const command = /\n {8}run: (bash .+)\n/.exec(stepBlock(gate, "Read the toolchain versions"))[1];
  assert.equal(
    command,
    /\n {8}run: (bash .+)\n/.exec(stepBlock(rebase, "Read the toolchain versions"))[1],
  );
  const read = (tree) => {
    const run = runStep(command, {
      ...tree,
      ".github/scripts/toolchain-versions.sh": readAssetText("toolchain-versions.sh"),
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    return run.outputs;
  };
  assert.deepEqual(read({ ".tool-versions": "node 20\n" }), {
    node: "20",
    node_source: ".tool-versions",
  });
  assert.deepEqual(read({ ".tool-versions": "node 24.11.0\n" }), {
    node: "24.11.0",
    node_source: ".tool-versions",
  });
  assert.deepEqual(read({}), {});
  assert.deepEqual(read({ ".tool-versions": "node >=22\n" }), { node_rejected: "true" });

  // The regen job reads the default-branch checkout: after Checkout and
  // the lockfile detection, and before any pass checks out a PR head.
  const at = (name) => rebase.indexOf(`      - name: ${name}\n`);
  assert.ok(at("Checkout") < at("Detect a tracked Node lockfile"));
  assert.ok(at("Detect a tracked Node lockfile") < at("Read the toolchain versions"));
  assert.ok(at("Set up Node") < at("Rebase eligible PRs"));
  assert.deepEqual(workflowJobIds(rebase), ["rebase"]);
  assert.deepEqual(workflowJobIds(gate), ["install-gate-required"]);
});

test("the install gate fails on a rejected version pin before any install, and reads no version unless a package manager is present", () => {
  const files = buildDesiredFiles(CTX);
  const gate = files.find(
    (f) => f.path === ".github/workflows/dependency-install-gate.yml",
  ).content;
  const at = (name) => gate.indexOf(`      - name: ${name}\n`);
  const fail = "Fail on a rejected version pin";

  const run = runStep(stepScript(gate, fail));
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.equal(
    run.stdout,
    "::error::toolchain-versions.sh rejected a version pin; its warning names the file\n",
  );
  assert.ok(at("Read the toolchain versions") < at(fail));
  for (const later of [
    "Set up Node",
    "Set up pnpm",
    "Set up Corepack",
    "Set up Python",
    "Authenticate against CodeArtifact",
    "Strict install over every present package manager",
  ]) {
    assert.ok(at(fail) < at(later), later);
  }
  // No step's failure is set aside, so a Node that cannot be set up fails
  // the job rather than falling back to another.
  assert.doesNotMatch(gate, /continue-on-error/);

  // The detect step's script, run in a checkout whose `--present` reports
  // `present`: `pm_csv`, which arms the read, is empty exactly when no
  // package manager is present, and `node` is set exactly when a Node
  // package manager is.
  const detect = (present) => {
    const outputs = runStep(stepScript(gate, "Detect present package managers"), {
      ".github/scripts/dependency-install-gate.sh": `printf '%s\\n' '${JSON.stringify(present)}'\n`,
    });
    assert.equal(outputs.status, 0, outputs.stdout + outputs.stderr);
    return outputs.outputs;
  };
  assert.equal(detect([]).pm_csv, "");
  assert.equal(detect([]).node, "false");
  assert.equal(detect(["pip"]).pm_csv, "pip");
  assert.equal(detect(["pip"]).node, "false");
  for (const pm of ["npm", "pnpm", "yarn"]) {
    const outputs = detect([pm, "pip"]);
    assert.equal(outputs.pm_csv, `${pm},pip`);
    assert.equal(outputs.node, "true", pm);
    assert.equal(outputs.pnpm, String(pm === "pnpm"), pm);
  }
  assert.deepEqual(Object.keys(detect(["pnpm"])).sort(), ["node", "pip", "pm_csv", "pnpm", "yarn"]);
});

const INSTALL_GATE_PATH = ".github/workflows/dependency-install-gate.yml";
const PINNED_GATE_PATH = ".github/workflows/dependency-pinned-gate.yml";
const REJECTED_PIN_STEP = "Fail on a rejected version pin";

// Runs the toolchain steps of the gate at `path` over a checkout holding
// `tree`, where the install gate's `--present` reports `present`, and
// returns whether the gate reads the versions, whether a rejected pin fails
// it, the toolchains it then sets up, the `python-version` it passes
// setup-python, and the read's stderr.
const gateToolchains = (path, { tree = {}, present = [] } = {}) => {
  const wf = buildDesiredFiles(CTX).find((f) => f.path === path).content;
  const outputs = {};
  if (path === INSTALL_GATE_PATH) {
    const detect = runStep(stepScript(wf, "Detect present package managers"), {
      ".github/scripts/dependency-install-gate.sh": `printf '%s\\n' '${JSON.stringify(present)}'\n`,
    });
    assert.equal(detect.status, 0, detect.stdout + detect.stderr);
    outputs.detect = detect.outputs;
  }
  const runs = (name) => {
    const condition = stepCondition(wf, name);
    return condition === undefined || evaluateExpression(condition, outputs) === true;
  };

  const reads = runs("Read the toolchain versions");
  let stderr = "";
  if (reads) {
    const command = /\n {8}run: (bash .+)\n/.exec(stepBlock(wf, "Read the toolchain versions"))[1];
    const read = runStep(command, {
      ...tree,
      ".github/scripts/toolchain-versions.sh": readAssetText("toolchain-versions.sh"),
    });
    assert.equal(read.status, 0, read.stdout + read.stderr);
    outputs.toolchain = read.outputs;
    stderr = read.stderr;
  }
  if (runs(REJECTED_PIN_STEP)) return { reads, fails: true, setUp: [], stderr };
  const setUp = ["Set up Node", "Set up pnpm", "Set up Python"].filter(
    (name) => wf.includes(`      - name: ${name}\n`) && runs(name),
  );
  const python = setUp.includes("Set up Python")
    ? evaluateExpression(stepInputs(wf, "Set up Python")["python-version"], outputs)
    : undefined;
  return { reads, fails: false, setUp, python, stderr };
};

test("both gates set up the Python the PR head pins, 3.11 only where no file specifies one, and fail where it cannot be set up", () => {
  const files = buildDesiredFiles(CTX);
  for (const path of [INSTALL_GATE_PATH, PINNED_GATE_PATH]) {
    const gate = (tree) => gateToolchains(path, { tree, present: ["pip"] });
    for (const [tree, python] of [
      [{ "mise.toml": '[tools]\npython = "3.13"\n' }, "3.13"],
      [{ ".tool-versions": "python 3.12.4\n" }, "3.12.4"],
      [{ "mise.toml": '[tools]\npython = "3"\n' }, "3"],
      [{}, "3.11"],
      [{ ".tool-versions": "node 22\n" }, "3.11"],
    ]) {
      const run = gate(tree);
      assert.deepEqual(
        [run.fails, run.setUp, run.python, run.stderr],
        [false, ["Set up Python"], python, ""],
        `${path} ${JSON.stringify(tree)}`,
      );
    }

    const wf = files.find((f) => f.path === path).content;
    // No failure is set aside, so a Python that cannot be set up fails the
    // job.
    assert.doesNotMatch(wf, /continue-on-error/, path);
    // The script is the one source of the version: the gate has one Python
    // setup, given only the version, and reads no version file itself.
    assert.equal((wf.match(/uses: actions\/setup-python@/g) ?? []).length, 1, path);
    assert.deepEqual(Object.keys(stepInputs(wf, "Set up Python")), ["python-version"], path);
    assert.doesNotMatch(wf, /python-version-file/, path);
    assert.doesNotMatch(
      wf.replace(/^\s*#.*$/gm, ""),
      /\.python-version|\.tool-versions|\bmise\b/,
      path,
    );
    // The versions are read from the PR head, and a rejected pin fails the
    // job before Python is set up.
    assert.equal(stepInputs(wf, "Checkout").ref, "${{ github.event.pull_request.head.sha }}", path);
    const at = (name) => wf.indexOf(`      - name: ${name}\n`);
    assert.ok(at("Checkout") < at("Install dasel"), path);
    assert.ok(at("Read the toolchain versions") < at(REJECTED_PIN_STEP), path);
    assert.ok(at(REJECTED_PIN_STEP) < at("Set up Python"), path);
  }

  const pinned = files.find((f) => f.path === PINNED_GATE_PATH).content;
  assert.ok(
    pinned.indexOf("- name: Set up Python\n") <
      pinned.indexOf("- name: Exact-version pin check over every present ecosystem\n"),
  );
  assert.doesNotMatch(pinned, /uses: (?:actions\/setup-node|pnpm\/action-setup)@/);
  const failed = runStep(stepScript(pinned, REJECTED_PIN_STEP));
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  assert.match(failed.stdout, /^::error::/);
});

test("a rejected pin fails a gate only where the gate needs that tool", () => {
  const rejected = {
    Node: { ".tool-versions": "node lts\n" },
    pnpm: { "package.json": '{"packageManager": "pnpm@latest"}' },
    Python: { ".tool-versions": "python 3.10\n" },
  };
  // The tools whose rejected pin fails the install gate, for each package
  // manager present.
  for (const [present, needs] of [
    [["npm"], ["Node"]],
    [["yarn"], ["Node"]],
    [["pnpm"], ["Node", "pnpm"]],
    [["pip"], ["Python"]],
    [
      ["npm", "pip"],
      ["Node", "Python"],
    ],
    [
      ["npm", "pnpm", "yarn", "pip"],
      ["Node", "pnpm", "Python"],
    ],
    [[], []],
  ]) {
    for (const [tool, tree] of Object.entries(rejected)) {
      const run = gateToolchains(INSTALL_GATE_PATH, { tree, present });
      assert.equal(run.fails, needs.includes(tool), `${tool} rejected, ${present} present`);
      assert.equal(run.reads, present.length > 0, `${present} present`);
    }
  }
  for (const [tool, tree] of Object.entries(rejected)) {
    const run = gateToolchains(PINNED_GATE_PATH, { tree });
    assert.equal(run.reads, true);
    assert.equal(run.fails, tool === "Python", `${tool} rejected, pinned gate`);
  }

  // With every tool pinned, the install gate sets up only the ones the
  // present package managers need.
  const tree = {
    ".tool-versions": "node 22\npython 3.13\n",
    "package.json": '{"packageManager": "pnpm@10.4.1"}',
  };
  for (const [present, setUp] of [
    [[], []],
    [["pip"], ["Set up Python"]],
    [["npm"], ["Set up Node"]],
    [
      ["pnpm", "pip"],
      ["Set up Node", "Set up pnpm", "Set up Python"],
    ],
  ]) {
    assert.deepEqual(gateToolchains(INSTALL_GATE_PATH, { tree, present }).setUp, setUp);
  }
});

test("the regen job reads the toolchain only where the default branch tracks a Node lockfile, and a rejected pin or failed setup skips only the regen", () => {
  const files = buildDesiredFiles(CTX);
  const rebase = files.find((f) => f.path === ".github/workflows/auto-rebase-prs.yml").content;
  const at = (name) => rebase.indexOf(`      - name: ${name}\n`);
  const report = "Report a rejected version pin";

  // A rejected pin writes the error and fails no step.
  assert.match(
    stepBlock(rebase, report),
    new RegExp(
      `^ {6}- name: ${report}\\n` +
        " {8}if: \\$\\{\\{ steps\\.toolchain\\.outputs\\.node_rejected == 'true' \\|\\| steps\\.toolchain\\.outputs\\.pnpm_rejected == 'true' \\}\\}\\n" +
        ' {8}run: echo "::error::toolchain-versions\\.sh rejected a version pin; its warning names the file"\\n',
    ),
  );
  const reported = runStep(/\n {8}run: (.+)\n/.exec(stepBlock(rebase, report))[1]);
  assert.equal(reported.status, 0, reported.stdout + reported.stderr);
  assert.equal(
    reported.stdout,
    "::error::toolchain-versions.sh rejected a version pin; its warning names the file\n",
  );
  assert.ok(at("Read the toolchain versions") < at(report));
  assert.ok(at(report) < at("Set up Node"));

  // The regen pass is skipped on a rejected pin or a failed read, setup or
  // auth step, and runs where they were skipped.
  assert.match(
    stepBlock(rebase, "Regenerate desynced lockfiles on gate-red PRs"),
    new RegExp(
      "^ {6}- name: Regenerate desynced lockfiles on gate-red PRs\\n {8}id: lockfile-regen\\n {8}if: >-\\n" +
        " {10}steps\\.regen-script\\.outputs\\.path != '' &&\\n" +
        " {10}steps\\.toolchain\\.outcome != 'failure' &&\\n" +
        " {10}steps\\.toolchain\\.outputs\\.node_rejected != 'true' &&\\n" +
        " {10}steps\\.toolchain\\.outputs\\.pnpm_rejected != 'true' &&\\n" +
        " {10}steps\\.setup-node\\.outcome != 'failure' &&\\n" +
        " {10}steps\\.setup-pnpm\\.outcome != 'failure' &&\\n" +
        " {10}steps\\.codeartifact-auth\\.outcome != 'failure'\\n {8}env:\\n",
    ),
  );
  // No other step reads a read, setup or auth step's outcome, and only
  // the report step above also reads a rejection, so neither ever stops
  // the rebase and REST-merge passes.
  assert.equal(
    (rebase.match(/steps\.(?:toolchain|setup-[\w-]+|codeartifact-auth)\.outcome/g) ?? []).length,
    4,
  );
  assert.equal((rebase.match(/outputs\.(?:node|pnpm)_rejected/g) ?? []).length, 4);
  assert.ok(at("Set up Node") < at("Regenerate desynced lockfiles on gate-red PRs"));

  // The lockfile detection, run in a checkout, reports a lockfile exactly
  // when one is tracked.
  const present = (tree) => {
    const run = runStep(stepScript(rebase, "Detect a tracked Node lockfile"), tree, {
      setup: gitTrack,
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    return run.outputs.present;
  };
  assert.equal(present({ ".nvmrc": "20\n" }), "false");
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

// The `if:` expression of the step `- name: <name>` in a rendered workflow,
// a folded one on one line, or undefined when it has none.
const stepCondition = (wf, name) => {
  const found = /\n {8}if: (?:>-\n((?: {10}.+\n)+)|(.+)\n)/.exec(stepBlock(wf, name));
  return found?.[1]?.trim().replace(/\n\s+/g, " ") ?? found?.[2];
};

// The value of an Actions expression over step outputs and quoted strings,
// joined by `==`, `!=`, `&&`, `||` and parentheses, with `outputs` holding
// each step id's outputs.
const evaluateExpression = (expression, outputs) =>
  runInNewContext(
    expression
      .replace(/^\$\{\{ (.+) \}\}$/, "$1")
      .replace(/steps\.([\w-]+)\.outputs\.(\w+)/g, (_, id, key) =>
        JSON.stringify(outputs[id]?.[key] ?? ""),
      ),
  );

// The `with:` inputs of the step `- name: <name>` in a rendered workflow,
// as an object of their values, a folded one on one line; `{}` when it has
// none.
const stepInputs = (wf, name) => {
  const block = stepBlock(wf, name);
  const at = block.search(/^ {8}with:\n/m);
  if (at === -1) return {};
  const inputs = {};
  const lines = block
    .slice(at)
    .replace(/>-((?:\n {12}\S.*)+)/g, (_, folded) => folded.trim().replace(/\n\s+/g, " "));
  for (const line of lines.split("\n").slice(1)) {
    const input = /^ {10}([\w-]+): (.*)$/.exec(line);
    if (!input) break;
    inputs[input[1]] = input[2];
  }
  return inputs;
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

test("the install gate and the lockfile regen set up the root's pnpm with a SHA-pinned pnpm/action-setup, run when toolchain-versions.sh reports a pnpm", () => {
  const files = buildDesiredFiles(CTX);
  const content = (path) => files.find((f) => f.path === path).content;
  const gate = content(".github/workflows/dependency-install-gate.yml");
  const rebase = content(".github/workflows/auto-rebase-prs.yml");

  // In the regen job the step carries an id and continues on error, so a
  // failure skips only the regen pass.
  for (const [wf, id, needed] of [
    [gate, "", "steps\\.detect\\.outputs\\.pnpm == 'true' && "],
    [rebase, "setup-pnpm", ""],
  ]) {
    assert.match(
      stepBlock(wf, "Set up pnpm"),
      new RegExp(
        `^ {6}- name: Set up pnpm\\n${id ? ` {8}id: ${id}\\n` : ""}` +
          ` {8}if: \\$\\{\\{ ${needed}steps\\.toolchain\\.outputs\\.pnpm != '' \\}\\}\\n` +
          (id ? " {8}continue-on-error: true\\n" : "") +
          " {8}uses: pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115 # v6\\.1\\.1\\n",
      ),
    );
    // The action is given no `version`: it reads the root package.json
    // itself. In the regen job it installs under the tool cache, where the
    // regen step finds the pnpm it copies for the unprivileged user the
    // regen runs pnpm as.
    assert.deepEqual(
      stepInputs(wf, "Set up pnpm"),
      id ? { dest: "${{ runner.tool_cache }}/setup-pnpm" } : {},
    );
    // It is the one pnpm setup, and no workflow installs the latest pnpm.
    assert.equal((wf.match(/uses: pnpm\/action-setup@/g) ?? []).length, 1);
    assert.doesNotMatch(wf, /pnpm_latest|Set up the latest pnpm|PNPM_ROOT_UNREADABLE/);
    // pnpm/action-setup's bootstrap needs the Node `Set up Node` installs,
    // and resolves from the public registry, before the CodeArtifact step.
    const at = (name) => wf.indexOf(`      - name: ${name}\n`);
    assert.ok(at("Read the toolchain versions") < at("Set up pnpm"));
    assert.ok(at("Set up Node") < at("Set up pnpm"));
    assert.ok(at("Set up pnpm") < at("Authenticate against CodeArtifact"));
  }

  // The install gate passes its script the PR head's root pnpm as
  // toolchain-versions.sh reports it. The regen passes its script no root
  // pnpm: the script reads each PR head's with the default branch's copy
  // of toolchain-versions.sh.
  assert.match(
    stepBlock(gate, "Strict install over every present package manager"),
    /^ {10}ROOT_PNPM_VERSION: \$\{\{ steps\.toolchain\.outputs\.pnpm \}\}$/m,
  );
  assert.match(
    stepBlock(gate, "Strict install over every present package manager"),
    /^ {10}ROOT_PNPM_SHA512: \$\{\{ steps\.toolchain\.outputs\.pnpm_sha512 \}\}$/m,
  );
  const regenStep = stepBlock(rebase, "Regenerate desynced lockfiles on gate-red PRs");
  assert.doesNotMatch(regenStep, /ROOT_PNPM_VERSION|steps\.toolchain\.outputs\.pnpm \}\}/);
  assert.match(regenStep, /^ {10}TOOLCHAIN: \$\{\{ steps\.regen-script\.outputs\.toolchain \}\}$/m);
  assert.doesNotMatch(readAssetText("auto-rebase-lockfile-regen.sh"), /ROOT_PNPM_VERSION/);

  // Neither script installs an unpinned pnpm or takes the root
  // package.json's state from the workflow.
  for (const name of ["dependency-install-gate.sh", "auto-rebase-lockfile-regen.sh"]) {
    assert.doesNotMatch(readAssetText(name), /pnpm@latest|PNPM_ROOT_UNREADABLE/, name);
  }

  // The regen job never provisions pnpm through Corepack.
  assert.doesNotMatch(rebase, /corepack/i);
});

// pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115's choice of
// pnpm (src/install-pnpm/run.ts, readTargetVersion), given its `version` and
// `package_json_file` inputs and the checkout's files: it passes over a
// package.json that does not exist and throws on one that is not JSON. It
// throws where `version` is set and `packageManager` names another pnpm, and
// otherwise takes `version`, then an object devEngines.packageManager's
// version, then packageManager's.
const pnpmActionTarget = ({ version, package_json_file: file = "package.json" }, tree) => {
  const manifest = file in tree ? JSON.parse(tree[file]) : {};
  const pm = manifest.packageManager;
  const pmVersion =
    typeof pm === "string" && pm.startsWith("pnpm@") ? pm.slice(5).split("+")[0] : undefined;
  if (version) {
    if (pmVersion && pmVersion !== version) {
      throw new Error("Multiple versions of pnpm specified");
    }
    return version;
  }
  const de = manifest.devEngines?.packageManager;
  if (de?.name === "pnpm" && de.version) return de.version;
  if (pmVersion) return pmVersion;
  throw new Error("No pnpm version is specified");
};

test("`Set up pnpm` installs the pnpm toolchain-versions.sh reports for a root whose devEngines.packageManager and packageManager disagree", () => {
  const files = buildDesiredFiles(CTX);
  const content = (path) => files.find((f) => f.path === path).content;
  const gate = content(".github/workflows/dependency-install-gate.yml");
  const rebase = content(".github/workflows/auto-rebase-prs.yml");

  const manifest = {
    devEngines: { packageManager: { name: "pnpm", version: "10.1.0" } },
    packageManager: "pnpm@latest",
  };
  const command = /\n {8}run: (bash .+)\n/.exec(stepBlock(gate, "Read the toolchain versions"))[1];
  const tree = {
    "package.json": JSON.stringify(manifest),
    ".github/scripts/toolchain-versions.sh": readAssetText("toolchain-versions.sh"),
  };
  const run = runStep(command, tree);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const outputs = run.outputs;
  assert.equal(outputs.pnpm, "10.1.0");
  assert.equal(outputs.pnpm_rejected, undefined);

  // A step input, with each `steps.toolchain.outputs.<key>` expression
  // replaced by the script's output.
  const evaluate = (value) =>
    value?.replace(/\$\{\{ steps\.toolchain\.outputs\.(\w+) \}\}/g, (_, key) => outputs[key] ?? "");

  for (const wf of [gate, rebase]) {
    // The step runs, and installs the devEngines.packageManager version,
    // the one the script reports and the gate passes as the root's pnpm.
    assert.match(
      stepBlock(wf, "Set up pnpm"),
      /if: \$\{\{ .*steps\.toolchain\.outputs\.pnpm != '' \}\}/,
    );
    const inputs = stepInputs(wf, "Set up pnpm");
    assert.equal(pnpmActionTarget({ version: evaluate(inputs.version) }, tree), outputs.pnpm);
  }

  // Passing the script's version as `version` makes the action throw for
  // this root.
  assert.throws(
    () => pnpmActionTarget({ version: evaluate("${{ steps.toolchain.outputs.pnpm }}") }, tree),
    /Multiple versions of pnpm specified/,
  );
});

test("the install gate installs each pnpm manifest with the pnpm its nearest packageManager pins, installing that pnpm with npm where it differs or none can be run", () => {
  // A fake pnpm that logs each call with its version and fails every call,
  // as a missing pnpm would, when FAKE_PNPM_VERSION is empty, and a fake
  // npm whose `pack pnpm@<version>` writes ./pnpm-<version>.tgz holding
  // `fake pnpm <version> tarball`, and whose
  // `install --global --prefix <dir> <spec>`, for `pnpm@<version>` or
  // `./pnpm-<version>.tgz`, writes a pnpm into <dir>/bin that runs the
  // fake as <version>; both fail when FAKE_NPM_INSTALL_FAILS is set.
  const fakePnpm =
    "#!/usr/bin/env bash\n" +
    'echo "$PWD pnpm $* (version $FAKE_PNPM_VERSION)" >> "$FAKE_CALL_LOG"\n' +
    '[ -n "$FAKE_PNPM_VERSION" ] || exit 127\n' +
    'if [ "$1" = "--version" ]; then echo "$FAKE_PNPM_VERSION"; fi\n';
  const fakeNpm =
    "#!/usr/bin/env bash\n" +
    'echo "$PWD npm $*" >> "$FAKE_CALL_LOG"\n' +
    '[ -z "${FAKE_NPM_INSTALL_FAILS:-}" ] || exit 1\n' +
    'if [ "$1" = pack ]; then\n' +
    '  printf "fake pnpm %s tarball" "${2#pnpm@}" > "pnpm-${2#pnpm@}.tgz"\n' +
    "  exit 0\n" +
    "fi\n" +
    'version="${5#pnpm@}"; version="${version#./pnpm-}"; version="${version%.tgz}"\n' +
    'mkdir -p "$4/bin"\n' +
    'printf "#!/usr/bin/env bash\\nFAKE_PNPM_VERSION=%s exec %s \\"\\$@\\"\\n" ' +
    '"$version" "$(dirname "$0")/pnpm" > "$4/bin/pnpm"\n' +
    'chmod +x "$4/bin/pnpm"\n';

  // Runs the gate's pnpm mode over `tree` with `installed` as the pnpm the
  // workflow set up ("" for none), `rootPnpm` and `rootSha512` as the
  // root's pnpm and its hash the workflow passes, and every npm call
  // failing where `npmFails` is set, and returns its status, its stdout
  // and stderr together as `stdout`, and the calls the fakes logged.
  const gatePnpm = (
    tree,
    { installed = "10.4.1", rootPnpm, rootSha512, npmFails = false } = {},
  ) => {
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
      const runnerTemp = join(dir, "runner-temp");
      mkdirSync(runnerTemp);
      const run = spawnSync("bash", [join(dir, "gate.sh"), "pnpm"], {
        cwd: repo,
        encoding: "utf8",
        env: {
          ...process.env,
          PWD: repo,
          RUNNER_TEMP: runnerTemp,
          PATH: `${bin}:${process.env.PATH}`,
          FAKE_CALL_LOG: log,
          FAKE_PNPM_VERSION: installed,
          ROOT_PNPM_VERSION: rootPnpm ?? "",
          ROOT_PNPM_SHA512: rootSha512 ?? "",
          ...(npmFails ? { FAKE_NPM_INSTALL_FAILS: "1" } : {}),
        },
      });
      const calls = readFileSync(log, "utf8")
        .replaceAll(`${repo}/`, "")
        .replaceAll(repo, ".")
        .replaceAll(runnerTemp, "RUNNER_TEMP");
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
  // Every npm call pins its user and global config files.
  const pinnedConfig = "--userconfig \\S+ --globalconfig \\S+\\/no-global-npmrc";
  const installedPinned = new RegExp(
    `^\\/ npm install --global --prefix \\S+\\/9\\.15\\.0 pnpm@9\\.15\\.0 --ignore-scripts ${pinnedConfig}$`,
    "m",
  );
  // The tarball is packed in a fresh directory under RUNNER_TEMP, with its
  // project config pinned to that directory.
  const packedPinned = new RegExp(
    `^(RUNNER_TEMP\\/pinned-pnpm\\.[^/\\s]+\\/pack\\.[^/\\s]+) npm pack pnpm@9\\.15\\.0 --prefix \\1 ${pinnedConfig}$`,
    "m",
  );
  const ranPinned =
    /^apps\/web pnpm install --frozen-lockfile --ignore-scripts \(version 9\.15\.0\)$/m;

  // The root pins no pnpm, and a nested package.json pins another: the
  // manifest is installed with the pinned pnpm, which npm installs.
  const mismatch = gatePnpm(nested("pnpm@9.15.0"));
  assert.equal(mismatch.status, 0, mismatch.stdout);
  assert.match(mismatch.calls, installedPinned);
  assert.match(mismatch.calls, ranPinned);
  assert.doesNotMatch(mismatch.calls, / pnpm install .*\(version 10\.4\.1\)/);

  // The pin carries a sha512 hash the packed tarball matches: that tarball
  // is installed, never `pnpm@<version>` from the registry, and installs
  // the manifest.
  const tarballSha512 = createHash("sha512").update("fake pnpm 9.15.0 tarball").digest("hex");
  const hashed = gatePnpm(nested(`pnpm@9.15.0+sha512.${tarballSha512}`));
  assert.equal(hashed.status, 0, hashed.stdout);
  assert.match(hashed.calls, packedPinned);
  assert.match(
    hashed.calls,
    new RegExp(
      `^\\S+ npm install --global --prefix \\S+ \\.\\/pnpm-9\\.15\\.0\\.tgz --ignore-scripts ${pinnedConfig}$`,
      "m",
    ),
  );
  assert.doesNotMatch(hashed.calls, / pnpm@9\.15\.0 --ignore-scripts/m);
  assert.match(hashed.calls, ranPinned);

  // The packed tarball does not match the pin's hash: the manifest fails
  // naming itself, the version and the mismatch, and no pnpm is installed
  // or run.
  const tampered = gatePnpm(nested(`pnpm@9.15.0+sha512.${"0".repeat(128)}`));
  assert.equal(tampered.status, 1, tampered.stdout);
  assert.match(
    tampered.stdout,
    /^::error file=apps\/web\/pnpm-lock\.yaml::The pnpm 9\.15\.0 tarball does not match the sha512 hash packageManager pins for apps\/web\/pnpm-lock\.yaml\b/m,
  );
  assert.doesNotMatch(tampered.calls, / npm install/);
  assert.doesNotMatch(tampered.calls, / pnpm install/);

  // The pin's sha512 hash is empty or not hex: the manifest fails naming
  // itself and the pin, and nothing is fetched, installed or run.
  for (const hash of ["", "not-hex"]) {
    const malformed = gatePnpm(nested(`pnpm@9.15.0+sha512.${hash}`));
    assert.equal(malformed.status, 1, malformed.stdout);
    assert.ok(
      malformed.stdout.includes(
        `::error file=apps/web/pnpm-lock.yaml::The packageManager pin pnpm@9.15.0+sha512.${hash} for apps/web/pnpm-lock.yaml carries a sha512 hash that is not +sha512.<hex>`,
      ),
      malformed.stdout,
    );
    assert.doesNotMatch(malformed.calls, / npm /);
    assert.doesNotMatch(malformed.calls, / pnpm install/);
  }

  // A version with a leading zero is no release: nothing is fetched,
  // installed or run.
  const leadingZero = gatePnpm(nested(`pnpm@010.0.0+sha512.${tarballSha512}`));
  assert.equal(leadingZero.status, 1, leadingZero.stdout);
  assert.match(
    leadingZero.stdout,
    /^::error file=apps\/web\/pnpm-lock\.yaml::Could not install pnpm 010\.0\.0, which packageManager pins for apps\/web\/pnpm-lock\.yaml\b/m,
  );
  assert.doesNotMatch(leadingZero.calls, / npm /);
  assert.doesNotMatch(leadingZero.calls, / pnpm install/);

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
  // itself and saying to pin pnpm, and no pnpm is installed or run.
  const noneUnpinned = gatePnpm(nested(undefined), { installed: "" });
  assert.equal(noneUnpinned.status, 1, noneUnpinned.stdout);
  assert.match(
    noneUnpinned.stdout,
    /^::error file=apps\/web\/pnpm-lock\.yaml::No pnpm could be run for apps\/web\/pnpm-lock\.yaml, and no packageManager pins one for it; pin pnpm in the root package\.json's packageManager\./m,
  );
  assert.doesNotMatch(noneUnpinned.calls, / pnpm install/);
  assert.doesNotMatch(noneUnpinned.calls, / npm install/);

  // The root pins pnpm in devEngines.packageManager, the version
  // toolchain-versions.sh reports and the workflow passes, and its
  // packageManager is a value that script passes over: the root manifest
  // and a nested one that pins nothing are installed with the root's pnpm,
  // and nothing is installed.
  const passedOver = {
    "package.json": JSON.stringify({
      packageManager: "pnpm@latest",
      devEngines: { packageManager: { name: "pnpm", version: "10.4.1" } },
    }),
    "pnpm-lock.yaml": lock,
    "apps/web/package.json": "{}",
    "apps/web/pnpm-lock.yaml": lock,
  };
  const rootPin = gatePnpm(passedOver, { rootPnpm: "10.4.1" });
  assert.equal(rootPin.status, 0, rootPin.stdout);
  assert.doesNotMatch(rootPin.calls, / npm install/);
  assert.match(
    rootPin.calls,
    /^\. pnpm install --frozen-lockfile --ignore-scripts \(version 10\.4\.1\)$/m,
  );
  assert.match(
    rootPin.calls,
    /^apps\/web pnpm install --frozen-lockfile --ignore-scripts \(version 10\.4\.1\)$/m,
  );

  // The root's pnpm is not the installed one: it is installed with npm and
  // used, and the root package.json's packageManager is never installed.
  const rootOther = gatePnpm(
    { ...passedOver, "package.json": JSON.stringify({ packageManager: "pnpm@8.0.0" }) },
    { rootPnpm: "9.15.0" },
  );
  assert.equal(rootOther.status, 0, rootOther.stdout);
  assert.match(rootOther.calls, installedPinned);
  assert.match(rootOther.calls, ranPinned);
  assert.doesNotMatch(rootOther.calls, /pnpm@8\.0\.0/);

  // The root's pin carries a sha512 hash the packed tarball matches: that
  // tarball is installed, never `pnpm@<version>` from the registry.
  const rootHashed = gatePnpm(passedOver, { rootPnpm: "9.15.0", rootSha512: tarballSha512 });
  assert.equal(rootHashed.status, 0, rootHashed.stdout);
  assert.match(rootHashed.calls, packedPinned);
  assert.doesNotMatch(rootHashed.calls, / pnpm@9\.15\.0 --ignore-scripts/m);
  assert.match(rootHashed.calls, ranPinned);

  // It does not match: every manifest under the root pin fails naming
  // itself and the mismatch, and no pnpm is installed or run.
  const rootTampered = gatePnpm(passedOver, { rootPnpm: "9.15.0", rootSha512: "0".repeat(128) });
  assert.equal(rootTampered.status, 1, rootTampered.stdout);
  for (const manifest of ["pnpm-lock\\.yaml", "apps\\/web\\/pnpm-lock\\.yaml"]) {
    assert.match(
      rootTampered.stdout,
      new RegExp(
        `^::error file=${manifest}::The pnpm 9\\.15\\.0 tarball does not match the sha512 hash the root package\\.json pins for ${manifest}\\b`,
        "m",
      ),
    );
  }
  assert.doesNotMatch(rootTampered.calls, / npm install/);
  assert.doesNotMatch(rootTampered.calls, / pnpm install/);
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
  // Only the dasel install, the toolchain read and the Node, pnpm and
  // CodeArtifact steps continue on error. A failure in any but the dasel
  // install skips only the regen pass. A dasel install that leaves no dasel
  // on PATH skips that pass too, and makes the REST-merge pass hold back
  // each Dependabot PR whose pnpm-workspace.yaml it has to read.
  assert.deepEqual(
    rebase
      .split(/\n(?= {6}- name: )/)
      .slice(1)
      .filter((s) => /^\s*continue-on-error:/m.test(s))
      .map((s) => /^ {6}- name: (.+)$/m.exec(s)[1]),
    [
      "Install dasel",
      "Read the toolchain versions",
      "Set up Node",
      "Set up pnpm",
      "Authenticate against CodeArtifact",
    ],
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

// A `sudo` for running the regen step: it creates the regen user, denies
// it cron and at, and answers that the write strip over the trees it is
// given succeeded, without running it; it makes the directory the
// toolchain is copied into as ./regen-root, and runs the step's chmod 755,
// mkdir, chown, cp, ln, every other find, and rm as the current user; it
// runs the command the step gives `env` as the regen user, the
// toolchain's copies, as the current user; it finds that the user can
// write nothing it checks, the paths on PATH and in the toolchain
// included, and cannot run sudo, and counts no process of the user's
// left.
const fakeRegenSudo =
  "#!/bin/bash\n" +
  'case " $* " in\n' +
  '  *" useradd "*) exit 0 ;;\n' +
  '  *" tee "*) cat > /dev/null; exit 0 ;;\n' +
  '  *" -exec chmod go-w {} + "*) exit 0 ;;\n' +
  '  *" pgrep -c "*) echo 0; exit 1 ;;\n' +
  '  " -n mktemp -d /lockfile-regen.XXXXXX ") mkdir regen-root && echo "$PWD/regen-root"; exit $? ;;\n' +
  '  " -n -u lockfile-regen -- env "*) shift 4; exec "$@" ;;\n' +
  '  " -n -u lockfile-regen -- xargs "*) cat > /dev/null; exit 0 ;;\n' +
  '  " -n chmod 755 "* | " -n mkdir "* | " -n chown "* | " -n cp "* | " -n ln "* | " -n rm -rf -- "* | " -n find "*)\n' +
  '    shift; exec "$@" ;;\n' +
  "esac\n" +
  "exit 1\n";

// Matches a line logging the regen step's write strip over `trees`, a
// regex source naming the trees the strip is given.
const stripCall = (trees) =>
  new RegExp(
    `^sudo -n find -H ${trees} ! -type l ! \\( -type d -perm -1000 \\) -exec chmod go-w \\{\\} \\+$`,
    "m",
  );

// Prepended to a regen step run with `bin:` first on PATH: makes that entry
// absolute, as a runner's PATH is, so the fakes in it still answer once the
// step changes directory.
const absoluteBin = 'export PATH="$PWD/bin:${PATH#bin:}"\n';

// Writes into `bin` a fake node and a fake npm, linked from bin/npm to
// bin/../npm/bin/npm-cli.js as a Node install links it, each printing a
// version, for the regen step to copy into the regen user's toolchain.
const writeFakeToolchain = (bin) => {
  writeFileSync(join(bin, "node"), "#!/bin/bash\necho v22.0.0\n", { mode: 0o755 });
  const npmBin = join(bin, "..", "npm", "bin");
  mkdirSync(npmBin, { recursive: true });
  writeFileSync(join(npmBin, "npm-cli.js"), "#!/bin/bash\necho 10.0.0\n", { mode: 0o755 });
  symlinkSync("../npm/bin/npm-cli.js", join(bin, "npm"));
};

test("the lockfile-regen pass runs the default branch's copies of its scripts, taken before any PR head is checked out", () => {
  const files = buildDesiredFiles(CTX);
  const rebase = files.find((f) => f.path === ".github/workflows/auto-rebase-prs.yml").content;
  const at = (name) => rebase.indexOf(`      - name: ${name}\n`);
  const take = "Take the default branch's lockfile-regen scripts";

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

  // Run in a checkout, the step copies the three scripts out of the
  // working tree and reports the copies' paths; a later change to the
  // working tree's scripts leaves the copies as they were.
  const regenPath = ".github/scripts/auto-rebase-lockfile-regen.sh";
  const toolchainPath = ".github/scripts/toolchain-versions.sh";
  const daselPath = ".github/scripts/install-dasel.sh";
  const scripts = {
    [regenPath]: "echo default-branch\n",
    [toolchainPath]: "echo toolchain\n",
    [daselPath]: "echo dasel\n",
  };
  const runnerTemp = mkdtempSync(join(tmpdir(), "gh-repo-config-test-"));
  try {
    const run = runStep(stepScript(rebase, take), scripts, {
      env: { RUNNER_TEMP: runnerTemp },
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.equal(run.outputs.path, join(runnerTemp, "auto-rebase-lockfile-regen.sh"));
    assert.equal(readFileSync(run.outputs.path, "utf8"), "echo default-branch\n");
    assert.equal(run.outputs.toolchain, join(runnerTemp, "toolchain-versions.sh"));
    assert.equal(readFileSync(run.outputs.toolchain, "utf8"), "echo toolchain\n");
    assert.equal(run.outputs.dasel, join(runnerTemp, "install-dasel.sh"));
    assert.equal(readFileSync(run.outputs.dasel, "utf8"), "echo dasel\n");

    // Where the default branch lacks any of the scripts, the step
    // succeeds, warns naming it, and reports no path, which skips the
    // regen alone.
    for (const absent of [regenPath, toolchainPath, daselPath]) {
      const tree = { ...scripts };
      delete tree[absent];
      const missing = runStep(stepScript(rebase, take), tree, {
        env: { RUNNER_TEMP: runnerTemp },
      });
      assert.equal(missing.status, 0, missing.stdout + missing.stderr);
      assert.ok(
        missing.stdout.includes(
          `::warning::The default branch has no ${absent}; skipping the lockfile-regen pass.\n`,
        ),
        missing.stdout,
      );
      assert.equal(missing.outputs.path, undefined);
      assert.equal(missing.outputs.toolchain, undefined);
      assert.equal(missing.outputs.dasel, undefined);
    }
  } finally {
    rmSync(runnerTemp, { recursive: true, force: true });
  }

  // Over two gate-red PRs, with a fake `gh` listing them and a fake `git`
  // that does nothing, the regen step runs the copy's text as it stood
  // when the step began for every PR, though the first PR's regen
  // rewrites the copy, and hands each PR's regen a fresh file under
  // RUNNER_TEMP holding the toolchain copy's text as it stood then, though
  // the first PR's regen rewrites the toolchain copy and its own file; so
  // too for the dasel installer's copy.
  const regenScript = [
    "echo regen: default-branch",
    'echo "regen user: $REGEN_USER"',
    'case "$TOOLCHAIN_VERSIONS" in "$RUNNER_TEMP"/*) echo "toolchain: in runner temp" ;; esac',
    'echo "toolchain: $(cat "$TOOLCHAIN_VERSIONS")"',
    'case "$INSTALL_DASEL" in "$RUNNER_TEMP"/*) echo "dasel: in runner temp" ;; esac',
    'echo "dasel: $(cat "$INSTALL_DASEL")"',
    `printf 'echo regen: rewritten\\nexit 3\\n' > "$REGEN"`,
    `printf 'rewritten\\n' > "$TOOLCHAIN"`,
    `printf 'rewritten\\n' > "$TOOLCHAIN_VERSIONS"`,
    `printf 'rewritten\\n' > "$DASEL_INSTALLER"`,
    `printf 'rewritten\\n' > "$INSTALL_DASEL"`,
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
    absoluteBin + mapfileShim + stepScript(rebase, "Regenerate desynced lockfiles on gate-red PRs"),
    {
      "runner-temp/auto-rebase-lockfile-regen.sh": regenScript,
      "runner-temp/toolchain-versions.sh": "default-branch toolchain\n",
      "runner-temp/install-dasel.sh": "default-branch dasel\n",
    },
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
        writeFileSync(join(bin, "sudo"), fakeRegenSudo, { mode: 0o755 });
        writeFakeToolchain(bin);
      },
      env: {
        PATH: `bin:${process.env.PATH}`,
        GH_TOKEN: "token",
        REPO: "owner/name",
        EVENT_NAME: "schedule",
        BASE_BRANCH: "main",
        INSTALL_GATE_WORKFLOW: "gate",
        INSTALL_GATE_CHECK: "check",
        REGEN: "runner-temp/auto-rebase-lockfile-regen.sh",
        TOOLCHAIN: "runner-temp/toolchain-versions.sh",
        DASEL_INSTALLER: "runner-temp/install-dasel.sh",
        RUNNER_TEMP: "runner-temp",
        RUNNER_TOOL_CACHE: "toolcache",
      },
    },
  );
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.equal((run.stdout.match(/^regen: default-branch$/gm) ?? []).length, 2, run.stdout);
  assert.equal((run.stdout.match(/^regen user: lockfile-regen$/gm) ?? []).length, 2, run.stdout);
  assert.equal((run.stdout.match(/^toolchain: in runner temp$/gm) ?? []).length, 2, run.stdout);
  assert.equal(
    (run.stdout.match(/^toolchain: default-branch toolchain$/gm) ?? []).length,
    2,
    run.stdout,
  );
  assert.equal((run.stdout.match(/^dasel: in runner temp$/gm) ?? []).length, 2, run.stdout);
  assert.equal((run.stdout.match(/^dasel: default-branch dasel$/gm) ?? []).length, 2, run.stdout);
  assert.doesNotMatch(run.stdout, /rewritten/);
  assert.equal((run.stdout.match(/: no lockfile desync to fix; leaving alone$/gm) ?? []).length, 2);
});

test("the rebase job persists no App token, hands it only to gh and to git's fetch and push, and runs git without hooks or user and system config from the regen on", () => {
  const files = buildDesiredFiles(CTX);
  const rebase = files.find((f) => f.path === ".github/workflows/auto-rebase-prs.yml").content;

  assert.equal(stepInputs(rebase, "Checkout")["persist-credentials"], "false");

  const passes = [
    "Rebase eligible PRs",
    "Regenerate desynced lockfiles on gate-red PRs",
    "REST-merge green Dependabot and Version PRs",
  ];
  for (const name of passes) {
    const code = stepScript(rebase, name)
      .split("\n")
      .filter((line) => !/^\s*#/.test(line))
      .join("\n");
    assert.match(code, /^export -n GH_TOKEN$/m, name);
    // Every fetch and push goes through remote_git.
    assert.doesNotMatch(code, /(?<!remote_)git (fetch|push)\b/, name);
  }
  // From the regen on, every git command ignores hooks and the user,
  // XDG and system git config.
  for (const name of passes.slice(1)) {
    assert.match(
      stepScript(rebase, name),
      /^git\(\) \{ GIT_CONFIG_GLOBAL=\/dev\/null GIT_CONFIG_NOSYSTEM=1 command git -c core\.hooksPath=\/dev\/null "\$@"; \}$/m,
      name,
    );
  }

  // Run with a fake `gh` listing one gate-red PR, a fake `git` logging
  // each call and whether its environment holds the token, and a regen
  // that finds nothing to do: every git call ignores hooks, only the
  // fetches carry the token, and the regen's environment has none of it.
  const pr = {
    number: 1,
    isDraft: false,
    headRefName: "head-1",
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
  };
  const graphql = JSON.stringify({ data: { repository: { pullRequests: { nodes: [pr] } } } });
  const hasMapfile = spawnSync("bash", ["-c", "type mapfile"]).status === 0;
  const mapfileShim = hasMapfile
    ? ""
    : 'mapfile() { local name="$2" line; eval "$name=()"; while IFS= read -r line; do eval "$name+=(\\"\\$line\\")"; done; }\n';
  const run = runStep(
    absoluteBin + mapfileShim + stepScript(rebase, "Regenerate desynced lockfiles on gate-red PRs"),
    {
      "runner-temp/auto-rebase-lockfile-regen.sh":
        'echo "regen env: ${GH_TOKEN:-none} ${APP_TOKEN:-none}"\nexit 3\n',
      "runner-temp/toolchain-versions.sh": "",
      "runner-temp/install-dasel.sh": "",
    },
    {
      setup: (dir) => {
        const bin = join(dir, "bin");
        mkdirSync(bin);
        writeFileSync(
          join(bin, "gh"),
          `#!/bin/bash\n[ "$GH_TOKEN" = token ] || exit 1\nprintf '%s\\n' '${graphql}'\n`,
          { mode: 0o755 },
        );
        writeFileSync(
          join(bin, "git"),
          '#!/bin/bash\necho "git $* {${GIT_CONFIG_GLOBAL:-unset} ${GIT_CONFIG_NOSYSTEM:-unset}} [${GH_TOKEN:-none} ${APP_TOKEN:-none}]" >&2\n',
          { mode: 0o755 },
        );
        writeFileSync(join(bin, "sudo"), fakeRegenSudo, { mode: 0o755 });
        writeFakeToolchain(bin);
      },
      env: {
        PATH: `bin:${process.env.PATH}`,
        GH_TOKEN: "token",
        REPO: "owner/name",
        EVENT_NAME: "schedule",
        BASE_BRANCH: "main",
        INSTALL_GATE_WORKFLOW: "gate",
        INSTALL_GATE_CHECK: "check",
        REGEN: "runner-temp/auto-rebase-lockfile-regen.sh",
        TOOLCHAIN: "runner-temp/toolchain-versions.sh",
        DASEL_INSTALLER: "runner-temp/install-dasel.sh",
        RUNNER_TEMP: "runner-temp",
        RUNNER_TOOL_CACHE: "toolcache",
      },
    },
  );
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /^regen env: none none$/m);
  const calls = run.stderr.split("\n").filter((line) => line.startsWith("git "));
  assert.ok(calls.length > 0, run.stderr);
  for (const call of calls) {
    assert.match(call, /^git -c core\.hooksPath=\/dev\/null /, call);
    assert.match(call, / \{\/dev\/null 1\} \[/, call);
    // `gh` alone sees GH_TOKEN; the fetches alone see the token, as
    // APP_TOKEN, and through the credential helper they are given.
    if (/ (fetch|push) /.test(call)) {
      assert.match(call, / -c credential\.helper= -c credential\.helper=!f\(\) /, call);
      assert.match(call, /\[none token\]$/, call);
    } else {
      assert.match(call, /\[none none\]$/, call);
    }
  }
  assert.ok(calls.some((call) => / fetch origin refs\/heads\/head-1:/.test(call)));
  assert.ok(calls.some((call) => / checkout -B auto-regen-1 /.test(call)));

  // Each pass's credential helper, run as git runs a `!` helper, hands
  // over the token for the github.com host alone, and only on `get`.
  const helpers = [...rebase.matchAll(/-c 'credential\.helper=!(f\(\) .*?; f)' \\$/gm)].map(
    (m) => m[1],
  );
  assert.equal(helpers.length, passes.length);
  for (const helper of helpers) {
    const ask = (operation, input) =>
      spawnSync("sh", ["-c", `${helper} "$@"`, helper, operation], {
        input,
        encoding: "utf8",
        env: { PATH: process.env.PATH, APP_TOKEN: "token" },
      });
    const github = ask("get", "protocol=https\nhost=github.com\n\n");
    assert.equal(github.status, 0, github.stderr);
    assert.equal(github.stdout, "username=x-access-token\npassword=token\n");
    for (const host of [
      "attacker.invalid",
      "github.com.attacker.invalid",
      "gist.github.com",
      "github.com:443",
    ]) {
      const other = ask("get", `protocol=https\nhost=${host}\npath=x=y\n\n`);
      assert.equal(other.status, 0, other.stderr);
      assert.equal(other.stdout, "", host);
    }
    assert.equal(ask("get", "protocol=https\n\n").stdout, "");
    assert.equal(ask("store", "protocol=https\nhost=github.com\n\n").stdout, "");
  }
});

// Runs the pass in the step `name` over four PRs behind main, and asserts
// that it deletes the branch of one its rebase leaves empty, unless the
// branch moved, and force-pushes any other. `author` is the PRs' author and
// `commitAuthor` their head commits', as GraphQL spells each login, and
// `pushed` matches the line the pass logs for the force-pushed PR #4.
const assertEmptyRebaseHandling = ({ name, author, commitAuthor, pushed }) => {
  const files = buildDesiredFiles(CTX);
  const rebase = files.find((f) => f.path === ".github/workflows/auto-rebase-prs.yml").content;
  const heads = ["landed", "moved", "locked", "live"];
  const ruleset = JSON.stringify({
    enforcement: "active",
    rules: [
      {
        type: "required_status_checks",
        parameters: { required_status_checks: [{ context: "check", integration_id: 1 }] },
      },
    ],
  });
  const hasMapfile = spawnSync("bash", ["-c", "type mapfile"]).status === 0;
  const mapfileShim = hasMapfile
    ? ""
    : 'mapfile() { local name="$2" line; eval "$name=()"; while IFS= read -r line; do eval "$name+=(\\"\\$line\\")"; done; }\n';
  const realGit = execFileSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const gitEnv = {
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };

  // Against a real origin holding, beside main, `landed`, `moved` and
  // `locked`, whose one change main also carries, and `live`, whose change
  // it does not. A fake `git` pushes a commit to `moved` just before the
  // step's own push to it reaches origin, origin refuses to delete
  // `locked`, and a fake `gh` lists the four PRs, each with its one
  // required check green, answers the ruleset reads, and prints every
  // other call it is given.
  const shas = {};
  const run = runStep(
    absoluteBin +
      "( " +
      mapfileShim +
      stepScript(rebase, name) +
      "\n)\nrc=$?\ngit --git-dir=origin.git for-each-ref --format='ref %(refname) %(objectname)' refs/heads\n" +
      "git --git-dir=origin.git log -1 --format='live parent %P' live\nexit \"$rc\"\n",
    {},
    {
      setup: (dir) => {
        const git = (...args) =>
          execFileSync("git", args, {
            cwd: dir,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            env: { ...process.env, ...gitEnv },
          }).trim();
        const commit = (file) => {
          writeFileSync(join(dir, file), `${file}\n`);
          git("add", file);
          git("commit", "-q", "-m", `Add ${file}`);
        };
        git("init", "-q", "--bare", "origin.git");
        git("init", "-q");
        git("remote", "add", "origin", join(dir, "origin.git"));
        git("checkout", "-q", "-b", "main");
        commit("base");
        for (const head of heads) {
          git("checkout", "-q", "-b", head, "main");
          commit(head);
          shas[head] = git("rev-parse", "HEAD");
        }
        git("checkout", "-q", "-b", "late", "moved");
        commit("late");
        shas.late = git("rev-parse", "HEAD");
        git("checkout", "-q", "main");
        commit("other");
        git("cherry-pick", "landed", "moved", "locked");
        shas.main = git("rev-parse", "HEAD");
        git("push", "-q", "origin", "main", ...heads, "late:refs/test/late");
        writeFileSync(
          join(dir, "origin.git", "hooks", "update"),
          '#!/bin/bash\n[ "$1" != refs/heads/locked ]\n',
          { mode: 0o755 },
        );

        const bin = join(dir, "bin");
        mkdirSync(bin);
        writeFileSync(
          join(bin, "git"),
          '#!/bin/bash\ncase " $* " in\n' +
            `  *" push "*:refs/heads/moved" ") "${realGit}" --git-dir=origin.git update-ref refs/heads/moved refs/test/late ;;\n` +
            `esac\nexec "${realGit}" "$@"\n`,
          { mode: 0o755 },
        );
        const graphql = JSON.stringify({
          data: {
            repository: {
              pullRequests: {
                nodes: heads.map((headRefName, i) => ({
                  number: i + 1,
                  isDraft: false,
                  mergeStateStatus: "BEHIND",
                  headRefName,
                  headRefOid: shas[headRefName],
                  headRepositoryOwner: { login: "owner" },
                  author: { login: author },
                  allCommits: {
                    totalCount: 1,
                    nodes: [
                      {
                        commit: {
                          author: { user: { login: commitAuthor } },
                          committer: { name: "GitHub", email: "noreply@github.com", user: null },
                        },
                      },
                    ],
                  },
                  commits: {
                    nodes: [
                      {
                        commit: {
                          statusCheckRollup: {
                            state: "SUCCESS",
                            contexts: {
                              nodes: [
                                {
                                  __typename: "CheckRun",
                                  name: "check",
                                  conclusion: "SUCCESS",
                                  status: "COMPLETED",
                                  checkSuite: { app: { databaseId: 1 } },
                                },
                              ],
                            },
                          },
                        },
                      },
                    ],
                  },
                  labels: { nodes: [] },
                })),
              },
            },
          },
        });
        writeFileSync(
          join(bin, "gh"),
          '#!/bin/bash\n[ "$GH_TOKEN" = token ] || exit 1\ncase "$1 $2" in\n' +
            `  "api graphql") printf '%s\\n' '${graphql}' ;;\n` +
            `  "api repos/owner/name/rulesets?includes_parents=false") echo '[{"id":1}]' ;;\n` +
            `  "api repos/owner/name/rulesets/1") printf '%s\\n' '${ruleset}' ;;\n` +
            '  *) echo "gh $*" ;;\nesac\n',
          { mode: 0o755 },
        );
      },
      env: {
        ...gitEnv,
        PATH: `bin:${process.env.PATH}`,
        GH_TOKEN: "token",
        REPO: "owner/name",
        EVENT_NAME: "schedule",
        BASE_BRANCH: "main",
        INSTALL_GATE_WORKFLOW: "gate",
        INSTALL_GATE_CHECK: "gate-check",
        NOT_REGENERABLE: "",
      },
    },
  );
  assert.equal(run.status, 0, run.stdout + run.stderr);

  // `landed` is gone, and its PR alone is commented on, then closed.
  const refs = Object.fromEntries(
    [...run.stdout.matchAll(/^ref refs\/heads\/(\S+) (\S+)$/gm)].map((m) => [m[1], m[2]]),
  );
  assert.deepEqual(Object.keys(refs).sort(), ["live", "locked", "main", "moved"]);
  assert.deepEqual(run.stdout.match(/^gh .*$/gm), [
    "gh pr comment 1 --repo owner/name --body The changes in this pull request are already on `main`, so this run deleted its branch and closed it.",
    "gh pr close 1 --repo owner/name",
  ]);
  assert.ok(
    run.stdout.indexOf("PR #1: its changes are already on main; deleted landed\n") <
      run.stdout.indexOf("gh pr comment 1 "),
    run.stdout,
  );

  // `moved` keeps the commit pushed during the run, and one line names the
  // PR, the commit read and that commit.
  assert.equal(refs.moved, shas.late);
  assert.deepEqual(
    run.stdout.split("\n").filter((line) => line.includes(shas.late) && !line.startsWith("ref ")),
    [`PR #2: moved moved during this run, from ${shas.moved} to ${shas.late}; not deleting it`],
  );

  // A deletion origin refuses is not reported as a move.
  assert.equal(refs.locked, shas.locked);
  assert.match(
    run.stdout,
    new RegExp(
      `^PR #3: deletion of locked rejected, though it still holds ${shas.locked}; skipping$`,
      "m",
    ),
  );

  // `live` is force-pushed with its commit on top of main.
  assert.equal(refs.main, shas.main);
  assert.match(run.stdout, new RegExp(`^live parent ${shas.main}$`, "m"));
  assert.match(run.stdout, pushed);
};

test("the rebase pass deletes the branch of a PR its rebase leaves empty, unless the branch moved, and force-pushes any other", () => {
  assertEmptyRebaseHandling({
    name: "Rebase eligible PRs",
    author: "someone",
    commitAuthor: "someone",
    pushed: /^PR #4: rebased and force-pushed$/m,
  });
});

test("the REST-merge pass deletes the branch of a PR its rebase leaves empty, unless the branch moved, and force-pushes any other", () => {
  assertEmptyRebaseHandling({
    name: "REST-merge green Dependabot and Version PRs",
    author: "dependabot",
    commitAuthor: "dependabot[bot]",
    pushed: /^PR #4: rebased onto main and force-pushed \([0-9a-f]{40}\); not merging -- /m,
  });
});

// The job's git identity in the rendered workflow, as `Configure git
// identity` sets it.
const jobIdentity = (rebase) => {
  const script = stepScript(rebase, "Configure git identity");
  return {
    name: /user\.name "(.+)"/.exec(script)[1],
    email: /user\.email "(.+)"/.exec(script)[1],
  };
};

test("the lockfile-regen pass's commit carries [dependabot skip] and the job's identity as author and committer", () => {
  const files = buildDesiredFiles(CTX);
  const rebase = files.find((f) => f.path === ".github/workflows/auto-rebase-prs.yml").content;
  const graphql = JSON.stringify({
    data: {
      repository: {
        pullRequests: {
          nodes: [
            {
              number: 1,
              isDraft: false,
              headRefName: "head-1",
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
            },
          ],
        },
      },
    },
  });
  // Stands in for both of the step's `mapfile` forms where bash has none.
  const hasMapfile = spawnSync("bash", ["-c", "type mapfile"]).status === 0;
  const mapfileShim = hasMapfile
    ? ""
    : 'mapfile() { local delim=$\'\\n\' name line; if [ "$1" = -d ]; then delim=; shift 2; fi; name="$2"; ' +
      'eval "$name=()"; while IFS= read -r -d "$delim" line; do eval "$name+=(\\"\\$line\\")"; done; }\n';

  // Against a real origin whose `head-1` holds a commit of Dependabot's, a
  // regen that rewrites the lockfile.
  const run = runStep(
    absoluteBin +
      "( " +
      stepScript(rebase, "Configure git identity") +
      "\n)\n( " +
      mapfileShim +
      stepScript(rebase, "Regenerate desynced lockfiles on gate-red PRs") +
      "\n)\nrc=$?\ngit --git-dir=origin.git log -1 --format='%an <%ae>%n%cn <%ce>%n%P%n%B' head-1 > pushed\n" +
      'git --git-dir=origin.git rev-parse main > main\necho "== pushed"\ncat pushed\nexit "$rc"\n',
    {
      "runner-temp/auto-rebase-lockfile-regen.sh": "echo regenerated > package-lock.json\nexit 0\n",
      "runner-temp/toolchain-versions.sh": "",
      "runner-temp/install-dasel.sh": "",
    },
    {
      setup: (dir) => {
        const git = (...args) =>
          execFileSync("git", args, {
            cwd: dir,
            stdio: ["ignore", "pipe", "pipe"],
            env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
          });
        git("init", "-q", "--bare", "origin.git");
        git("init", "-q");
        git("config", "user.name", "dependabot[bot]");
        git("config", "user.email", "dependabot@example.invalid");
        git("remote", "add", "origin", join(dir, "origin.git"));
        git("checkout", "-q", "-b", "main");
        writeFileSync(join(dir, "package-lock.json"), "desynced\n");
        git("add", "package-lock.json");
        git("commit", "-q", "-m", "Add the lockfile");
        git("push", "-q", "origin", "main", "main:head-1");

        const bin = join(dir, "bin");
        mkdirSync(bin);
        writeFileSync(join(bin, "gh"), `#!/bin/bash\nprintf '%s\\n' '${graphql}'\n`, {
          mode: 0o755,
        });
        writeFileSync(join(bin, "sudo"), fakeRegenSudo, { mode: 0o755 });
        writeFakeToolchain(bin);
      },
      env: {
        PATH: `bin:${process.env.PATH}`,
        GH_TOKEN: "token",
        REPO: "owner/name",
        EVENT_NAME: "schedule",
        BASE_BRANCH: "main",
        INSTALL_GATE_WORKFLOW: "gate",
        INSTALL_GATE_CHECK: "check",
        REGEN: "runner-temp/auto-rebase-lockfile-regen.sh",
        TOOLCHAIN: "runner-temp/toolchain-versions.sh",
        DASEL_INSTALLER: "runner-temp/install-dasel.sh",
        RUNNER_TEMP: "runner-temp",
        RUNNER_TOOL_CACHE: "toolcache",
      },
    },
  );
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /^PR #1: regenerated lockfile\(s\) committed and force-pushed$/m);
  const { name, email } = jobIdentity(rebase);
  const [author, committer, , ...message] = run.stdout.split("== pushed\n")[1].split("\n");
  assert.equal(author, `${name} <${email}>`);
  assert.equal(committer, `${name} <${email}>`);
  assert.equal(message[0], "Regenerate npm lockfile to match manifest (auto)");
  assert.ok(message.includes("[dependabot skip]"), run.stdout);
});

// Stands in for the steps' `mapfile -t` and `mapfile -d ''` where bash,
// macOS's 3.2, has none.
const mapfileStandIn = () =>
  spawnSync("bash", ["-c", "type mapfile"]).status === 0
    ? ""
    : 'mapfile() { local delim=$\'\\n\' name line; if [ "$1" = -d ]; then delim=; shift 2; fi; name="$2"; ' +
      'eval "$name=()"; while IFS= read -r -d "$delim" line; do eval "$name+=(\\"\\$line\\")"; done; }\n';

// Runs the pass in the step `name` over `prs`, each `{ author, commits }`
// numbered from 1, PR N's branch being head-N unless `headRefName` names
// another, and, unless its `state` and `contexts` say otherwise, green, with
// a fake `git` that answers whether a head is behind the base with `behind`,
// and returns its stdout, in which each `git push` and each `gh` call that
// writes is logged. `authorType` is the GraphQL type of a PR's author, and
// `isCrossRepository` whether its head is in a fork. A PR's `totalCount`
// is its commit count on GitHub, for one with more than `commits` holds. A
// query for a single PR gets the first. `env` is added to the step's
// environment, and `gh` to the fake `gh`, as the first arms of its `case`.
const runPassOver = (rebase, name, prs, behind, { env = {}, gh = "" } = {}) => {
  const green = [
    {
      __typename: "CheckRun",
      name: "check",
      conclusion: "SUCCESS",
      status: "COMPLETED",
      checkSuite: { app: { databaseId: 1 } },
    },
  ];
  const nodes = prs.map(
    (
      {
        author,
        authorType = "Bot",
        headRefName,
        isCrossRepository = false,
        commits,
        totalCount = commits.length,
        isDraft = false,
        labels = [],
        body = null,
        state = "SUCCESS",
        contexts = green,
      },
      i,
    ) => ({
      number: i + 1,
      state: "OPEN",
      isDraft,
      mergeStateStatus: "BEHIND",
      headRefName: headRefName ?? `head-${i + 1}`,
      headRefOid: `oid-${i + 1}`,
      isCrossRepository,
      headRepositoryOwner: { login: "owner" },
      baseRefName: "main",
      author: { __typename: authorType, login: author },
      body,
      allCommits: { totalCount, nodes: commits.map((commit) => ({ commit })) },
      commits: {
        nodes: [{ commit: { statusCheckRollup: { state, contexts: { nodes: contexts } } } }],
      },
      labels: { nodes: labels.map((label) => ({ name: label })) },
    }),
  );
  const graphql = JSON.stringify({
    data: { repository: { pullRequest: nodes[0], pullRequests: { nodes } } },
  });
  const ruleset = JSON.stringify({
    enforcement: "active",
    rules: [
      {
        type: "required_status_checks",
        parameters: { required_status_checks: [{ context: "check", integration_id: 1 }] },
      },
    ],
  });
  const run = runStep(
    absoluteBin + mapfileStandIn() + stepScript(rebase, name),
    { graphql, ruleset },
    {
      setup: (dir) => {
        const bin = join(dir, "bin");
        mkdirSync(bin);
        writeFileSync(
          join(bin, "gh"),
          '#!/bin/bash\ncase "$1 $2" in\n' +
            gh +
            '  "api graphql") cat graphql ;;\n' +
            `  "api repos/owner/name/rulesets?includes_parents=false") echo '[{"id":1}]' ;;\n` +
            '  "api repos/owner/name/rulesets/1") cat ruleset ;;\n' +
            `  "api repos/owner/name/pulls/"*) echo '{"title":"t","body":"b","html_url":"u"}' ;;\n` +
            '  *) echo "gh $*" ;;\nesac\n',
          { mode: 0o755 },
        );
        // `rev-parse` names head-N's branch oid-N, and any other ref as its
        // own commit.
        writeFileSync(
          join(bin, "git"),
          '#!/bin/bash\ncase " $* " in\n' +
            `  *" merge-base "*) exit ${behind ? 1 : 0} ;;\n` +
            '  *" rev-parse "*) echo "${!#}" | sed "s,^origin/head-,oid-," ;;\n' +
            '  *" push "*) args="$*"; echo "git push ${args#* push }" ;;\nesac\n',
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
        INSTALL_GATE_CHECK: "gate-check",
        NOT_REGENERABLE: "",
        ...env,
      },
    },
  );
  assert.equal(run.status, 0, run.stdout + run.stderr);
  return run.stdout;
};

const dependabotIdentity = {
  name: "dependabot[bot]",
  email: "49699333+dependabot[bot]@users.noreply.github.com",
  user: { login: "dependabot[bot]" },
};
const githubIdentity = { name: "GitHub", email: "noreply@github.com", user: null };
const personIdentity = {
  name: "someone",
  email: "someone@example.invalid",
  user: { login: "someone" },
};

// The commit lists of Dependabot PRs, in the rendered workflow `rebase`:
// `admitted` those whose every commit is Dependabot's or the job's, and
// `takenOver` those with a commit among them that is neither.
const dependabotCommitLists = (rebase) => {
  const job = { ...jobIdentity(rebase), user: null };
  const commit = (author, committer) => ({ author, committer });
  const bump = commit(dependabotIdentity, githubIdentity);
  const rebasedBump = commit(dependabotIdentity, job);
  const own = commit(job, job);
  const others = commit(personIdentity, personIdentity);
  return {
    admitted: [
      [bump],
      [commit(dependabotIdentity, dependabotIdentity)],
      [rebasedBump],
      [bump, own],
      [rebasedBump, own, own],
      [bump, bump, own],
      [own, bump],
      [own],
    ],
    takenOver: [
      [others],
      [bump, others],
      [others, bump],
      [bump, others, bump],
      [bump, others, own],
      [bump, own, others],
      // A person's amendment of a commit of Dependabot's or the job's.
      [commit(dependabotIdentity, personIdentity)],
      [bump, commit(job, personIdentity)],
      // A person's commit as GitHub, Dependabot or the job committed it.
      [bump, commit(personIdentity, githubIdentity)],
      [bump, commit(personIdentity, dependabotIdentity)],
      [bump, commit(personIdentity, job)],
      // The job's commit, committed by another, and look-alikes of the job.
      [bump, commit(job, githubIdentity)],
      [bump, commit(job, dependabotIdentity)],
      [bump, commit({ ...job, email: personIdentity.email }, job)],
      [bump, commit(job, { ...job, name: personIdentity.name })],
      // Look-alikes of Dependabot and GitHub.
      [commit({ ...dependabotIdentity, user: null }, githubIdentity)],
      [commit(dependabotIdentity, { ...githubIdentity, email: personIdentity.email })],
    ],
  };
};

const numbersIn = (stdout, pattern) => [...stdout.matchAll(pattern)].map((m) => Number(m[1]));
const deletions = /^git push --force-with-lease=head-(\d+):oid-\1 origin :refs\/heads\/head-\1$/gm;
const forcePushes =
  /^git push --force-with-lease=head-(\d+):oid-\1 origin HEAD:refs\/heads\/head-\1$/gm;
const mergeCalls = /^gh api --method PUT repos\/owner\/name\/pulls\/(\d+)\/merge /gm;
const groupedBody = "Bumps the npm-minor-and-patch group with 2 updates in the / directory";

// A check run of the install gate's check, as the tests' environment names
// it, with `conclusion`, null for one that has not completed.
const gateRun = (conclusion) => ({
  __typename: "CheckRun",
  name: "gate-check",
  conclusion,
  status: conclusion === null ? "IN_PROGRESS" : "COMPLETED",
  checkSuite: { app: { databaseId: 1 }, workflowRun: { workflow: { name: "gate" } } },
});

test("the REST-merge pass admits a Dependabot PR whose commits are all Dependabot's or the job's, and none with a person's commit, a draft or a do-not-merge label, and the rebase pass no Dependabot PR", () => {
  const files = buildDesiredFiles(CTX);
  const rebase = files.find((f) => f.path === ".github/workflows/auto-rebase-prs.yml").content;
  const { admitted, takenOver } = dependabotCommitLists(rebase);
  const [commits] = admitted;
  const prs = [
    ...[...admitted, ...takenOver].map((list) => ({ author: "dependabot", commits: list })),
    // More commits than the query returned.
    { author: "dependabot", commits, totalCount: 101 },
    { author: "dependabot", commits, isDraft: true },
    { author: "dependabot", commits, labels: ["do-not-merge"] },
    { author: "someone", commits },
  ].map((pr) => ({ ...pr, body: groupedBody }));
  const expected = admitted.map((_, i) => i + 1);
  const restMerge = "REST-merge green Dependabot and Version PRs";

  // A head current with the base is merged; one behind it is rebased and
  // force-pushed with a lease, and not merged.
  const current = runPassOver(rebase, restMerge, prs, false);
  assert.deepEqual(numbersIn(current, mergeCalls), expected);
  assert.doesNotMatch(current, /^git push |^gh pr /m);
  const behind = runPassOver(rebase, restMerge, prs, true);
  assert.deepEqual(numbersIn(behind, forcePushes), expected);
  assert.deepEqual(numbersIn(behind, mergeCalls), []);
  assert.doesNotMatch(behind, /^gh pr /m);

  // Red, the same PRs are closed, and no other is touched.
  const redPrs = prs.map((pr) => ({ ...pr, state: "FAILURE", contexts: [gateRun("SUCCESS")] }));
  const red = runPassOver(rebase, restMerge, redPrs, true);
  assert.deepEqual(numbersIn(red, deletions), expected);
  assert.deepEqual(numbersIn(red, /^git push .*head-(\d+)$/gm), expected);
  assert.deepEqual(numbersIn(red, /^gh pr comment (\d+) /gm), expected);
  assert.deepEqual(numbersIn(red, /^gh pr close (\d+) /gm), expected);

  const sweep = runPassOver(rebase, "Rebase eligible PRs", prs, true);
  assert.deepEqual(numbersIn(sweep, /^PR #(\d+): rebased and force-pushed$/gm), [prs.length]);
});

test("a /rebase comment rebases a Dependabot PR with a person's commit, and neither a draft nor one labeled do-not-merge", () => {
  const files = buildDesiredFiles(CTX);
  const rebase = files.find((f) => f.path === ".github/workflows/auto-rebase-prs.yml").content;
  const pr = { author: "dependabot", commits: dependabotCommitLists(rebase).takenOver[1] };
  const onComment = (overrides) =>
    runPassOver(rebase, "Rebase eligible PRs", [{ ...pr, ...overrides }], true, {
      env: { EVENT_NAME: "issue_comment", COMMENT_PR_NUMBER: "1", COMMENT_BODY: "/rebase" },
    });
  assert.deepEqual(numbersIn(onComment({}), forcePushes), [1]);
  for (const overrides of [{ isDraft: true }, { labels: ["do-not-merge"] }]) {
    const run = onComment(overrides);
    assert.match(run, /^No eligible PRs to rebase\.$/m);
    assert.doesNotMatch(run, /^git push /m);
  }
});

test("the REST-merge pass closes a red group-built Dependabot PR only once a lockfile regen is known not to repair it", () => {
  const files = buildDesiredFiles(CTX);
  const rebase = files.find((f) => f.path === ".github/workflows/auto-rebase-prs.yml").content;
  const [commits] = dependabotCommitLists(rebase).admitted;
  const build = { __typename: "CheckRun", name: "build", conclusion: "TIMED_OUT" };
  const lint = { __typename: "CheckRun", name: "lint", conclusion: "NEUTRAL" };
  const status = (context, state) => ({ __typename: "StatusContext", context, state });
  // Each case's `regen` is the head the lockfile-regen pass reported in
  // `not_regenerable`: `same` for the PR's own.
  const close = [
    ...["SUCCESS", "NEUTRAL", "SKIPPED"].map((c) => ({ gate: [c] })),
    { gate: ["SUCCESS"], state: "ERROR" },
    ...["FAILURE", "CANCELLED", "TIMED_OUT"].map((c) => ({ gate: [c], regen: "same" })),
    { gate: ["CANCELLED", "SUCCESS"], regen: "same" },
    { gate: ["SUCCESS"], body: "Bumps the codeql-action group with 1 update: [x](y)" },
  ];
  const keep = [
    // The regen pass was skipped, reached no answer or regenerated a lockfile.
    ...["FAILURE", "CANCELLED", "TIMED_OUT"].map((c) => ({ gate: [c] })),
    { gate: ["CANCELLED", "SUCCESS"] },
    // It examined another head.
    { gate: ["FAILURE"], regen: "oid-old" },
    // The check has not completed, or no run of it is on the head.
    { gate: [null] },
    { gate: ["FAILURE", null], regen: "same" },
    { gate: [] },
    { gate: ["SUCCESS"], state: "PENDING" },
    { gate: ["SUCCESS"], state: "EXPECTED" },
    { gate: ["SUCCESS"], state: null },
  ];
  const ungrouped = [
    "Bumps [foo](https://example.invalid) from 1 to 2.",
    "Note.\nBumps the npm-minor-and-patch group with 2 updates",
    "",
    null,
  ].map((body) => ({ gate: ["SUCCESS"], body }));
  const cases = [...close, ...keep, ...ungrouped];
  const prs = cases.map(({ gate, state = "FAILURE", body = groupedBody }) => ({
    author: "dependabot",
    commits,
    body,
    state,
    contexts: [
      ...gate.map(gateRun),
      build,
      lint,
      status("deploy", "ERROR"),
      status("docs", "SUCCESS"),
    ],
  }));
  const regens = cases.flatMap(({ regen }, i) =>
    regen ? [`${i + 1}@${regen === "same" ? `oid-${i + 1}` : regen}`] : [],
  );
  // `gh` fails to comment on PR #1 and to close PR #2.
  const out = runPassOver(rebase, "REST-merge green Dependabot and Version PRs", prs, true, {
    env: { NOT_REGENERABLE: regens.join(" ") },
    gh: '  "pr comment") echo "gh $*"; [ "$3" != 1 ]; exit ;;\n  "pr close") echo "gh $*"; [ "$3" != 2 ]; exit ;;\n',
  });
  const expected = close.map((_, i) => i + 1);
  assert.deepEqual(numbersIn(out, deletions), expected);
  assert.deepEqual(numbersIn(out, /^git push .*head-(\d+)$/gm), expected);
  assert.deepEqual(numbersIn(out, /^gh pr comment (\d+) /gm), expected);
  assert.deepEqual(numbersIn(out, /^gh pr close (\d+) /gm), expected);
  assert.deepEqual(numbersIn(out, mergeCalls), []);
  assert.match(out, /^::warning::PR #1: could not comment that its branch was deleted$/m);
  assert.match(out, /^::warning::PR #2: could not close it after deleting its branch$/m);

  const comment = (failing) =>
    `The auto-rebase-prs job closed this pull request and deleted its branch because its checks are red. Failing checks: ${failing}. ` +
    "Dependabot opens a new pull request for an update that is still needed. The `do-not-merge` label keeps this job from closing a pull request.";
  const lines = out.split("\n");
  assert.ok(
    lines.includes(`gh pr comment 1 --repo owner/name --body ${comment("`build`, `deploy`")}`),
    out,
  );
  assert.ok(
    lines.includes(
      `gh pr comment 5 --repo owner/name --body ${comment("`build`, `deploy`, `gate-check`")}`,
    ),
    out,
  );

  // Each PR built outside a group is named in one line of the log.
  for (const i of ungrouped.keys()) {
    const number = close.length + keep.length + i + 1;
    assert.deepEqual(
      lines.filter((line) => line.startsWith(`PR #${number}:`)),
      [
        `PR #${number}: red, and not built from a Dependabot group, so closing it would not bring the update back; leaving for a person.`,
      ],
    );
  }
});

test("the REST-merge pass closes a group-built Dependabot PR whose rebase conflicts, unless its branch moved, and leaves one built outside a group", () => {
  const files = buildDesiredFiles(CTX);
  const rebase = files.find((f) => f.path === ".github/workflows/auto-rebase-prs.yml").content;
  const [commits] = dependabotCommitLists(rebase).admitted;
  // Against a real origin: `grouped`, `ungrouped`, `moved` and `redmoved`
  // each change the line main changes, `failing` changes another file, and
  // so does `live`. A fake `git` pushes a commit to `moved` and `redmoved`
  // just before the step's own push to either reaches origin, and fails the
  // rebase of `failing` with no path in conflict.
  const heads = ["grouped", "ungrouped", "moved", "redmoved", "failing", "live"];
  const shas = {};
  const realGit = execFileSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const gitEnv = {
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
  const required = {
    enforcement: "active",
    rules: [
      {
        type: "required_status_checks",
        parameters: { required_status_checks: [{ context: "gate-check", integration_id: 1 }] },
      },
    ],
  };
  const run = runStep(
    absoluteBin +
      "( " +
      mapfileStandIn() +
      stepScript(rebase, "REST-merge green Dependabot and Version PRs") +
      "\n)\nrc=$?\ngit --git-dir=origin.git for-each-ref --format='ref %(refname) %(objectname)' refs/heads\n" +
      'echo "head: $(git rev-parse --abbrev-ref HEAD) $(git status --porcelain --untracked-files=no)"\nexit "$rc"\n',
    { ruleset: JSON.stringify(required) },
    {
      setup: (dir) => {
        const git = (...args) =>
          execFileSync("git", args, {
            cwd: dir,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            env: { ...process.env, ...gitEnv },
          }).trim();
        const commit = (file, text) => {
          writeFileSync(join(dir, file), `${text}\n`);
          git("add", file);
          git("commit", "-q", "-m", `Set ${file} to ${text}`);
          return git("rev-parse", "HEAD");
        };
        git("init", "-q", "--bare", "origin.git");
        git("init", "-q");
        git("remote", "add", "origin", join(dir, "origin.git"));
        git("checkout", "-q", "-b", "main");
        commit("version", "1");
        for (const head of heads) {
          git("checkout", "-q", "-b", head, "main");
          shas[head] = commit(["failing", "live"].includes(head) ? head : "version", head);
        }
        git("checkout", "-q", "-b", "late", "moved");
        shas.late = commit("late", "late");
        git("checkout", "-q", "main");
        shas.main = commit("version", "2");
        git("push", "-q", "origin", "main", ...heads, "late:refs/test/late");

        const nodes = heads.map((headRefName, i) => {
          const red = headRefName === "redmoved";
          return {
            number: i + 1,
            isDraft: false,
            author: { login: "dependabot" },
            body: headRefName === "ungrouped" ? "Bumps [foo](u) from 1 to 2." : groupedBody,
            headRefName,
            headRefOid: shas[headRefName],
            headRepositoryOwner: { login: "owner" },
            labels: { nodes: [] },
            allCommits: { totalCount: 1, nodes: commits.map((c) => ({ commit: c })) },
            commits: {
              nodes: [
                {
                  commit: {
                    statusCheckRollup: {
                      state: red ? "FAILURE" : "SUCCESS",
                      contexts: { nodes: [gateRun("SUCCESS")] },
                    },
                  },
                },
              ],
            },
          };
        });
        writeFileSync(
          join(dir, "graphql"),
          JSON.stringify({ data: { repository: { pullRequests: { nodes } } } }),
        );
        const bin = join(dir, "bin");
        mkdirSync(bin);
        writeFileSync(
          join(bin, "git"),
          '#!/bin/bash\ncase " $* " in\n' +
            ["moved", "redmoved"]
              .map(
                (head) =>
                  `  *" push "*:refs/heads/${head}" ") "${realGit}" --git-dir=origin.git update-ref refs/heads/${head} refs/test/late ;;\n`,
              )
              .join("") +
            `  *" rebase origin/main "*) [ "$("${realGit}" rev-parse HEAD)" != ${shas.failing} ] || exit 1 ;;\n` +
            `esac\nexec "${realGit}" "$@"\n`,
          { mode: 0o755 },
        );
        writeFileSync(
          join(bin, "gh"),
          '#!/bin/bash\ncase "$1 $2" in\n' +
            '  "api graphql") cat graphql ;;\n' +
            `  "api repos/owner/name/rulesets?includes_parents=false") echo '[{"id":1}]' ;;\n` +
            '  "api repos/owner/name/rulesets/1") cat ruleset ;;\n' +
            '  *) echo "gh $*" ;;\nesac\n',
          { mode: 0o755 },
        );
      },
      env: {
        ...gitEnv,
        PATH: `bin:${process.env.PATH}`,
        GH_TOKEN: "token",
        REPO: "owner/name",
        BASE_BRANCH: "main",
        INSTALL_GATE_WORKFLOW: "gate",
        INSTALL_GATE_CHECK: "gate-check",
        NOT_REGENERABLE: "",
      },
    },
  );
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const refs = Object.fromEntries(
    [...run.stdout.matchAll(/^ref refs\/heads\/(\S+) (\S+)$/gm)].map((m) => [m[1], m[2]]),
  );
  const { live, ...kept } = refs;
  assert.deepEqual(kept, {
    main: shas.main,
    ungrouped: shas.ungrouped,
    moved: shas.late,
    redmoved: shas.late,
    failing: shas.failing,
  });
  // The PRs after the conflicts are still handled: `live` is rebased.
  assert.notEqual(live, shas.live);
  assert.match(run.stdout, /^PR #6: rebased onto main and force-pushed /m);
  assert.match(run.stdout, /^head: HEAD $/m);

  // `grouped` alone is commented on and closed.
  assert.deepEqual(run.stdout.match(/^gh .*$/gm), [
    "gh pr comment 1 --repo owner/name --body The auto-rebase-prs job closed this pull request and deleted its branch because it conflicts with `main`. Dependabot opens a new pull request for an update that is still needed. The `do-not-merge` label keeps this job from closing a pull request.",
    "gh pr close 1 --repo owner/name",
  ]);
  const logged = (number) =>
    run.stdout.split("\n").filter((line) => line.startsWith(`PR #${number}:`));
  assert.deepEqual(logged(1), ["PR #1: its rebase onto main conflicts; deleted grouped"]);
  assert.deepEqual(logged(2), [
    "PR #2: its rebase onto main conflicts, and it was not built from a Dependabot group, so closing it would not bring the update back; leaving for a person.",
  ]);
  for (const [number, head] of [
    [3, "moved"],
    [4, "redmoved"],
  ]) {
    assert.deepEqual(logged(number), [
      `PR #${number}: ${head} moved during this run, from ${shas[head]} to ${shas.late}; not deleting it`,
    ]);
  }
  assert.deepEqual(logged(5), [
    "PR #5: rebase failed without a conflict; leaving for the next sweep.",
  ]);
});

// The slug of the default PR-automation App.
const appSlug = DEFAULT_PR_AUTOMATION_IDENTITY.appName;

// The commit lists of Version PRs, in the rendered workflow `rebase`:
// `admitted` those whose every commit is the App's or the job's, and
// `refused` those with a commit among them that is neither.
const versionCommitLists = (rebase) => {
  const job = { ...jobIdentity(rebase), user: null };
  const app = {
    name: `${appSlug}[bot]`,
    email: `1+${appSlug}[bot]@users.noreply.github.com`,
    user: { login: `${appSlug}[bot]` },
  };
  const commit = (author, committer) => ({ author, committer });
  return {
    admitted: [
      [commit(app, githubIdentity)],
      [commit(app, app)],
      [commit(app, job)],
      [commit(app, githubIdentity), commit(job, job)],
    ],
    refused: [
      [commit(app, personIdentity)],
      [commit(app, dependabotIdentity)],
      [commit(personIdentity, githubIdentity)],
      [commit(app, githubIdentity), commit(personIdentity, personIdentity)],
      [commit(job, githubIdentity)],
      [commit({ ...app, user: null }, githubIdentity)],
      [commit(dependabotIdentity, githubIdentity)],
    ],
  };
};

test("the REST-merge pass merges the green, current Version PR, and no PR that only resembles it", () => {
  const files = buildDesiredFiles(CTX);
  const rebase = files.find((f) => f.path === ".github/workflows/auto-rebase-prs.yml").content;
  const { admitted, refused } = versionCommitLists(rebase);
  const version = {
    author: appSlug,
    authorType: "Bot",
    headRefName: "changeset-release/main",
    body: groupedBody,
  };
  const [commits] = admitted;
  const prs = [
    ...[...admitted, ...refused].map((list) => ({ ...version, commits: list })),
    // More commits than the query returned.
    { ...version, commits, totalCount: 101 },
    { ...version, commits, isDraft: true },
    { ...version, commits, labels: ["do-not-merge"] },
    { ...version, commits, author: "someone", authorType: "User" },
    { ...version, commits, authorType: "User" },
    { ...version, commits, headRefName: "changeset-release/other" },
    { ...version, commits, isCrossRepository: true },
  ];
  const expected = admitted.map((_, i) => i + 1);
  const restMerge = "REST-merge green Dependabot and Version PRs";

  const current = runPassOver(rebase, restMerge, prs, false);
  assert.deepEqual(numbersIn(current, mergeCalls), expected);
  assert.doesNotMatch(current, /^git push |^gh pr /m);

  // One behind the base is rebased and pushed with a lease, and not merged.
  const behind = runPassOver(rebase, restMerge, prs, true);
  assert.deepEqual(
    numbersIn(
      behind,
      /^git push --force-with-lease=changeset-release\/main:oid-(\d+) origin HEAD:refs\/heads\/changeset-release\/main$/gm,
    ),
    expected,
  );
  assert.equal((behind.match(/^git push /gm) ?? []).length, expected.length);
  assert.deepEqual(numbersIn(behind, mergeCalls), []);

  // Red, it stays open, whatever its body and its install gate say.
  const redPrs = prs.map((pr) => ({ ...pr, state: "FAILURE", contexts: [gateRun("SUCCESS")] }));
  const red = runPassOver(rebase, restMerge, redPrs, true);
  assert.deepEqual(
    numbersIn(red, /^PR #(\d+): the Version PR is red; leaving it open\.$/gm),
    expected,
  );
  assert.doesNotMatch(red, /^git push |^gh /m);

  // The rebase pass keeps it current.
  const sweep = runPassOver(rebase, "Rebase eligible PRs", [{ ...version, commits }], true);
  assert.deepEqual(numbersIn(sweep, /^PR #(\d+): rebased and force-pushed$/gm), [1]);
});

// Runs the REST-merge pass, or, with `comment`, the rebase pass on a
// `/rebase` comment on PR #1, over `prs` against a real origin whose main holds
// the files `base`, or, with `late`, those and then the files `late`. PR N's
// branch head-N, cut from `base`, has a commit of Dependabot's that writes
// `files` and, for one with `own`, a commit of the job's that writes those.
// A PR is `kind: "version"` for the Version PR, whose branch is also
// changeset-release/main, and `green: false` for a red one. Returns the pass's
// stdout, main's commit, the `job` identity, and `heads`: per PR, undefined
// once head-N is deleted, else `sha`, the head the pass was given, and, of
// head-N after the pass, its tip's parent and message, its commits on top of
// main, the paths it changes against main, and its changeset file.
const runChangesetsOver = (prs, { base = {}, late, comment = false } = {}) => {
  const files = buildDesiredFiles(CTX);
  const rebase = files.find((f) => f.path === ".github/workflows/auto-rebase-prs.yml").content;
  const realGit = execFileSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const job = jobIdentity(rebase);
  const heads = prs.map((_, i) => `head-${i + 1}`);
  const isolated = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const show = heads
    .map(
      (head, i) =>
        `if o rev-parse -q --verify refs/heads/${head} > /dev/null; then\n` +
        `o log --reverse --format='@@ ${i} commit %an|%ae|%cn|%ce|%s' main..${head}\n` +
        `o log -1 --format='@@ ${i} parent %P' ${head}\n` +
        `o log -1 --format=%B ${head} | sed 's/^/@@ ${i} message /'\n` +
        `o diff --name-only main ${head} | sed 's/^/@@ ${i} path /'\n` +
        `o show ${head}:.changeset/dependabot-pr-${i + 1}.md 2> /dev/null | sed 's/^/@@ ${i} changeset /'\nfi\n`,
    )
    .join("");
  const shas = {};
  const run = runStep(
    absoluteBin +
      "( " +
      mapfileStandIn() +
      stepScript(
        rebase,
        comment ? "Rebase eligible PRs" : "REST-merge green Dependabot and Version PRs",
      ) +
      `\n)\nrc=$?\no() { "${realGit}" --git-dir=origin.git "$@"; }\n${show}` +
      `echo "tree: $("${realGit}" status --porcelain --untracked-files=no)"\nexit "$rc"\n`,
    {},
    {
      setup: (dir) => {
        const git = (...args) =>
          execFileSync("git", args, {
            cwd: dir,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            env: { ...process.env, ...isolated },
          }).trim();
        const commit = (tree, { name, email }) => {
          for (const [path, body] of Object.entries(tree)) {
            mkdirSync(dirname(join(dir, path)), { recursive: true });
            writeFileSync(join(dir, path), body);
            git("add", path);
          }
          git("-c", `user.name=${name}`, "-c", `user.email=${email}`, "commit", "-q", "-m", "Edit");
          return git("rev-parse", "HEAD");
        };
        git("init", "-q", "--bare", "origin.git");
        git("init", "-q");
        git("remote", "add", "origin", join(dir, "origin.git"));
        git("config", "user.name", job.name);
        git("config", "user.email", job.email);
        git("checkout", "-q", "-b", "main");
        commit({ base: "base\n", ...base }, personIdentity);
        const nodes = prs.map(
          ({ files: changed, own, title = "Bump foo from 1 to 2", kind, green = true }, i) => {
            git("checkout", "-q", "-b", heads[i], "main");
            shas[i] = commit(changed, dependabotIdentity);
            const jobs = { ...job, user: null };
            const app = { ...personIdentity, user: { login: `${appSlug}[bot]` } };
            const commits = [
              { author: kind === "version" ? app : dependabotIdentity, committer: githubIdentity },
            ];
            if (own) {
              shas[i] = commit(own, job);
              commits.push({ author: jobs, committer: jobs });
            }
            const headRefName = kind === "version" ? "changeset-release/main" : heads[i];
            if (kind === "version") git("branch", headRefName);
            return {
              number: i + 1,
              state: "OPEN",
              isDraft: false,
              mergeStateStatus: "BEHIND",
              baseRefName: "main",
              author: {
                __typename: "Bot",
                login: kind === "version" ? appSlug : "dependabot",
              },
              title,
              body: null,
              headRefName,
              headRefOid: shas[i],
              isCrossRepository: false,
              headRepositoryOwner: { login: "owner" },
              labels: { nodes: [] },
              allCommits: {
                totalCount: commits.length,
                nodes: commits.map((c) => ({ commit: c })),
              },
              commits: {
                nodes: [
                  {
                    commit: {
                      statusCheckRollup: {
                        state: green ? "SUCCESS" : "FAILURE",
                        contexts: { nodes: [gateRun("SUCCESS")] },
                      },
                    },
                  },
                ],
              },
            };
          },
        );
        git("checkout", "-q", "main");
        if (late) commit(late, personIdentity);
        shas.main = git("rev-parse", "HEAD");
        git("push", "-q", "origin", "--all");
        git("checkout", "-q", "--detach");

        writeFileSync(
          join(dir, "graphql"),
          JSON.stringify({
            data: { repository: { pullRequest: nodes[0], pullRequests: { nodes } } },
          }),
        );
        writeFileSync(
          join(dir, "ruleset"),
          JSON.stringify({
            enforcement: "active",
            rules: [
              {
                type: "required_status_checks",
                parameters: {
                  required_status_checks: [{ context: "gate-check", integration_id: 1 }],
                },
              },
            ],
          }),
        );
        const bin = join(dir, "bin");
        mkdirSync(bin);
        writeFileSync(
          join(bin, "git"),
          '#!/bin/bash\ncase " $* " in *" push "*) args="$*"; echo "git push ${args#* push }" ;; esac\n' +
            `exec "${realGit}" "$@"\n`,
          { mode: 0o755 },
        );
        writeFileSync(
          join(bin, "gh"),
          '#!/bin/bash\ncase "$1 $2" in\n' +
            '  "api graphql") cat graphql ;;\n' +
            `  "api repos/owner/name/rulesets?includes_parents=false") echo '[{"id":1}]' ;;\n` +
            '  "api repos/owner/name/rulesets/1") cat ruleset ;;\n' +
            `  "api repos/owner/name/pulls/"*) echo '{"title":"t","body":"b","html_url":"u"}' ;;\n` +
            '  *) echo "gh $*" ;;\nesac\n',
          { mode: 0o755 },
        );
      },
      env: {
        ...isolated,
        PATH: `bin:${process.env.PATH}`,
        GH_TOKEN: "token",
        REPO: "owner/name",
        EVENT_NAME: comment ? "issue_comment" : "schedule",
        COMMENT_PR_NUMBER: "1",
        COMMENT_BODY: "/rebase",
        BASE_BRANCH: "main",
        INSTALL_GATE_WORKFLOW: "gate",
        INSTALL_GATE_CHECK: "gate-check",
        NOT_REGENERABLE: "",
      },
    },
  );
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /^tree: $/m, "the pass leaves no change behind");
  const shown = (i, what) =>
    [...run.stdout.matchAll(new RegExp(`^@@ ${i} ${what} ?(.*)$`, "gm"))].map((m) => m[1]);
  return {
    stdout: run.stdout,
    main: shas.main,
    job,
    heads: prs.map((_, i) =>
      shown(i, "parent").length === 0
        ? undefined
        : {
            sha: shas[i],
            parent: shown(i, "parent")[0],
            commits: shown(i, "commit"),
            message: shown(i, "message").join("\n"),
            paths: shown(i, "path"),
            changeset: shown(i, "changeset").join("\n"),
          },
    ),
  };
};

const changesetsConfig = (config = {}) => ({ ".changeset/config.json": JSON.stringify(config) });
const versionedPackage = {
  "package.json": JSON.stringify({ name: "@acme/app", version: "1.0.0" }),
};
const lockfileBump = { "pnpm-lock.yaml": "bumped\n" };
const pushedHeads = (stdout) => numbersIn(stdout, forcePushesOfAnyHead);
const forcePushesOfAnyHead =
  /^git push --force-with-lease=head-(\d+):[0-9a-f]{40} origin HEAD:refs\/heads\/head-\1$/gm;

test("the REST-merge pass gives a green Dependabot PR its changeset in one commit of the job's, and merges one that needs none", () => {
  const title = 'Bump "foo" from 1 to 2: $(x) `y`';
  const own = { ".changeset/dependabot-pr-5.md": '---\n"@acme/app": patch\n---\n\nt\n' };
  const { stdout, heads, job } = runChangesetsOver(
    [
      { files: lockfileBump, title },
      { files: { ".github/workflows/ci.yml": "bumped\n" } },
      { files: { ...lockfileBump, ".github/workflows/ci.yml": "bumped\n" } },
      { files: { ...lockfileBump, ".changeset/mine.md": "---\n---\n" } },
      { files: lockfileBump, own },
      { files: lockfileBump, green: false },
      { files: { ...lockfileBump, "docs/.changeset/note.md": "x\n" } },
      { files: lockfileBump, kind: "version" },
    ],
    { base: { ...changesetsConfig(), ...versionedPackage } },
  );
  assert.deepEqual(pushedHeads(stdout), [1, 3, 7]);
  assert.equal((stdout.match(/^git push /gm) ?? []).length, 3, stdout);
  assert.deepEqual(numbersIn(stdout, mergeCalls), [2, 4, 5, 8]);

  // Dependabot's commit is kept as it was, with the job's on top.
  const [first] = heads;
  assert.equal(first.parent, first.sha);
  assert.equal(first.commits.length, 2);
  assert.equal(
    first.commits[1],
    `${job.name}|${job.email}|${job.name}|${job.email}|Add a patch changeset for this update (auto)`,
  );
  assert.ok(first.message.includes("[dependabot skip]"), first.message);
  assert.deepEqual(first.paths, [".changeset/dependabot-pr-1.md", "pnpm-lock.yaml"]);
  assert.equal(first.changeset, `---\n"@acme/app": patch\n---\n\n${title}`);
});

test("the REST-merge pass pushes a behind Dependabot PR's rebase and changeset at once, and closes one the rebase leaves nothing but the job's changeset", () => {
  const own = (number) => ({
    [`.changeset/dependabot-pr-${number}.md`]: '---\n"@acme/app": patch\n---\n\nt\n',
  });
  const { stdout, heads, main } = runChangesetsOver(
    [
      { files: lockfileBump },
      { files: { landed: "landed\n" }, own: own(2) },
      { files: lockfileBump, own: own(3) },
    ],
    {
      base: { ...changesetsConfig(), ...versionedPackage },
      late: { landed: "landed\n" },
    },
  );
  assert.deepEqual(pushedHeads(stdout), [1, 3]);
  assert.equal((stdout.match(/^git push /gm) ?? []).length, 3, stdout);
  assert.deepEqual(numbersIn(stdout, mergeCalls), []);
  assert.match(
    stdout,
    /^PR #1: rebased onto main, given a patch changeset for @acme\/app, and force-pushed \([0-9a-f]{40}\); not merging -- /m,
  );
  assert.match(
    stdout,
    /^PR #3: rebased onto main and force-pushed \([0-9a-f]{40}\); not merging -- /m,
  );
  for (const [i, number] of [
    [0, 1],
    [2, 3],
  ]) {
    assert.equal(heads[i].commits.length, 2);
    assert.deepEqual(heads[i].paths, [`.changeset/dependabot-pr-${number}.md`, "pnpm-lock.yaml"]);
  }
  assert.notEqual(heads[0].parent, main);

  assert.equal(heads[1], undefined);
  assert.deepEqual(stdout.match(/^gh pr .*$/gm), [
    "gh pr comment 2 --repo owner/name --body The changes in this pull request are already on `main`, so this run deleted its branch and closed it.",
    "gh pr close 2 --repo owner/name",
  ]);

  // A `/rebase` comment on such a PR closes it too, and rebases any other.
  const onComment = (files) =>
    runChangesetsOver([{ files, own: own(1) }], {
      base: { ...changesetsConfig(), ...versionedPackage },
      late: { landed: "landed\n" },
      comment: true,
    });
  const landed = onComment({ landed: "landed\n" });
  assert.equal(landed.heads[0], undefined, landed.stdout);
  assert.match(landed.stdout, /^gh pr close 1 /m);
  const live = onComment(lockfileBump);
  assert.deepEqual(pushedHeads(live.stdout), [1]);
  assert.equal(live.heads[0].commits.length, 2);
  assert.doesNotMatch(live.stdout, /^gh pr /m);
});

test("the REST-merge pass leaves a Dependabot PR without a changeset, and merges it, where changesets does not version the top-level package", () => {
  const manifest = (fields) => ({ "package.json": JSON.stringify(fields) });
  const named = { name: "@acme/app", version: "1.0.0" };
  const workspace = (text) => ({ "pnpm-workspace.yaml": text });
  const unversioned = {
    "no package.json": {},
    "no name": manifest({ version: "1.0.0" }),
    "no version": manifest({ name: "@acme/app" }),
    "outside the workspace": { ...manifest(named), ...workspace("packages:\n  - 'packages/*'\n") },
    "an empty workspace": { ...manifest(named), ...workspace("packages: []\n") },
    ignored: { ...manifest(named), ...changesetsConfig({ ignore: ["@acme/app"] }) },
    "ignored by a pattern": { ...manifest(named), ...changesetsConfig({ ignore: ["@acme/*"] }) },
    "private by default": manifest({ ...named, private: true }),
    "private, versioning off": {
      ...manifest({ ...named, private: true }),
      ...changesetsConfig({ privatePackages: { version: false, tag: true } }),
    },
    "private, privatePackages false": {
      ...manifest({ ...named, private: true }),
      ...changesetsConfig({ privatePackages: false }),
    },
  };
  const versioned = {
    "a workspace holding the root": {
      ...manifest(named),
      ...workspace("packages:\n  - .\n  - 'packages/*'\n"),
    },
    "no packages list": { ...manifest(named), ...workspace("minimumReleaseAge: 1\n") },
    "a comment-only workspace file": { ...manifest(named), ...workspace("# none\n") },
    "another package ignored": {
      ...manifest(named),
      ...changesetsConfig({ ignore: ["@acme/app-*", "*", "@acmeXapp"] }),
    },
    "a pattern taken back": {
      ...manifest(named),
      ...changesetsConfig({ ignore: ["@acme/*", "!@acme/app"] }),
    },
    "private, versioning on": {
      ...manifest({ ...named, private: true }),
      ...changesetsConfig({ privatePackages: { version: true, tag: false } }),
    },
    "private, privatePackages true": {
      ...manifest({ ...named, private: true }),
      ...changesetsConfig({ privatePackages: true }),
    },
  };
  const note =
    "PR #1: changesets does not version the top-level package, so it gets no changeset.\n";
  const over = (base) => runChangesetsOver([{ files: lockfileBump }], { base }).stdout;
  for (const [name, base] of Object.entries(unversioned)) {
    const stdout = over({ ...changesetsConfig(), ...base });
    assert.deepEqual(numbersIn(stdout, mergeCalls), [1], name);
    assert.equal(stdout.split(note).length, 2, `${name}: ${stdout}`);
    assert.doesNotMatch(stdout, /^git push /m, name);
  }
  for (const [name, base] of Object.entries(versioned)) {
    const stdout = over({ ...changesetsConfig(), ...base });
    assert.deepEqual(pushedHeads(stdout), [1], `${name}: ${stdout}`);
    assert.deepEqual(numbersIn(stdout, mergeCalls), [], name);
  }

  // A repo that does not use changesets gets no changeset and no line on it.
  const without = over(versionedPackage);
  assert.deepEqual(numbersIn(without, mergeCalls), [1]);
  assert.doesNotMatch(without, /^git push /m);
  assert.doesNotMatch(without, /changeset/);

  // One whose files cannot be read is neither pushed nor merged.
  const unreadable = over({ ...changesetsConfig(), "package.json": "{" });
  assert.match(
    unreadable,
    /^PR #1: could not read whether changesets versions the top-level package; leaving for the next sweep\.$/m,
  );
  assert.doesNotMatch(unreadable, /^git push |^gh /m);
});

const VERSION_PR_PATH = ".github/workflows/version-pr.yml";

test("the Version PR workflow ends before any setup unless a changeset is pending", () => {
  const wf = buildDesiredFiles(CTX).find((f) => f.path === VERSION_PR_PATH).content;
  assert.match(
    wf,
    /^on:\n {2}push:\n {4}branches: \[main\]\n {4}paths: \["\.changeset\/\*\*"\]\n {2}workflow_dispatch:\n/m,
  );
  assert.match(wf, /^concurrency:\n {2}group: version-pr\n {2}cancel-in-progress: false\n/m);

  const look = (tree) => {
    const run = runStep(stepScript(wf, "Look for pending changesets"), tree);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    return run.outputs;
  };
  const config = { ".changeset/config.json": "{}" };
  const changeset = { ".changeset/brave-dogs-run.md": "---\n---\n" };
  assert.deepEqual(look({ ...config, ...changeset }), { pending: "true" });
  assert.deepEqual(look({}), {});
  assert.deepEqual(look(changeset), {});
  assert.deepEqual(look(config), {});
  assert.deepEqual(look({ ...config, ".changeset/README.md": "x" }), {});

  // Nothing after that step runs without its `pending` output, as each
  // step's own condition reads it or an output of a step that does.
  const names = [...wf.matchAll(/^ {6}- name: (.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(names, [
    "Checkout",
    "Look for pending changesets",
    "Install dasel",
    "Read the toolchain versions",
    "Fail on a rejected version pin",
    "Set up Node",
    "Set up pnpm",
    "Authenticate against CodeArtifact",
    "Install the dependencies",
    "Mint App installation token",
    "Open or update the Version PR",
  ]);
  const runs = (outputs) =>
    names.slice(2).filter((name) => evaluateExpression(stepCondition(wf, name), outputs) === true);
  assert.deepEqual(runs({}), []);
  assert.deepEqual(
    runs({ changesets: { pending: "true" }, toolchain: { node: "22", pnpm: "10.0.0" } }),
    names.slice(2).filter((name) => name !== "Fail on a rejected version pin"),
  );
});

test("the Version PR workflow fails on a rejected Node or pnpm pin, before anything is installed", () => {
  const wf = buildDesiredFiles(CTX).find((f) => f.path === VERSION_PR_PATH).content;
  const condition = stepCondition(wf, REJECTED_PIN_STEP);
  for (const [toolchain, fails] of [
    [{ node_rejected: "true" }, true],
    [{ pnpm_rejected: "true" }, true],
    [{ python_rejected: "true" }, false],
    [{ node: "22", pnpm: "10.0.0" }, false],
  ]) {
    assert.equal(evaluateExpression(condition, { toolchain }), fails);
  }
  assert.equal(runStep(stepScript(wf, REJECTED_PIN_STEP)).status, 1);
  assert.doesNotMatch(wf, /continue-on-error/);
});

test("the Version PR workflow sets up the pnpm toolchain-versions.sh reports, on every root form the script accepts", () => {
  const wf = buildDesiredFiles(CTX).find((f) => f.path === VERSION_PR_PATH).content;
  const command = /\n {8}run: (bash .+)\n/.exec(stepBlock(wf, "Read the toolchain versions"))[1];
  const { version, ...inputs } = stepInputs(wf, "Set up pnpm");
  // No tracked file can be at this path, so the action finds none there.
  assert.deepEqual(inputs, { package_json_file: ".git/no-package.json" });

  const entry = { name: "pnpm", version: "10.1.0" };
  const array = { devEngines: { packageManager: [entry] } };
  const object = { devEngines: { packageManager: entry } };
  for (const packageJson of [
    JSON.stringify({ packageManager: "pnpm@10.1.0" }),
    JSON.stringify({ packageManager: `pnpm@10.1.0+sha512.${"0".repeat(128)}` }),
    JSON.stringify(object),
    JSON.stringify({ ...object, packageManager: "pnpm@9.15.0" }),
    JSON.stringify(array),
    JSON.stringify({ ...array, packageManager: "pnpm@9.15.0" }),
    `\ufeff${JSON.stringify({ packageManager: "pnpm@10.1.0" })}`,
  ]) {
    const tree = {
      "package.json": packageJson,
      ".github/scripts/toolchain-versions.sh": readAssetText("toolchain-versions.sh"),
    };
    const run = runStep(command, tree);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.equal(run.outputs.pnpm, "10.1.0", packageJson);
    const installed = pnpmActionTarget(
      { ...inputs, version: evaluateExpression(version, { toolchain: run.outputs }) },
      tree,
    );
    assert.equal(installed, "10.1.0", packageJson);
  }
});

test("the Version PR workflow installs without credentials and opens the PR as the App, publishing nothing", () => {
  const wf = buildDesiredFiles(CTX).find((f) => f.path === VERSION_PR_PATH).content;
  assert.deepEqual(stepInputs(wf, "Checkout"), {
    "fetch-depth": "0",
    "persist-credentials": "false",
  });
  assert.match(
    wf,
    /^permissions: \{\}\n[\s\S]*\n {4}permissions:\n {6}contents: read\n {6}id-token: write\n/m,
  );
  assert.match(
    stepBlock(wf, "Authenticate against CodeArtifact"),
    /\n {8}uses: \.\/\.github\/actions\/codeartifact-auth\n {8}with:\n {10}role: \$\{\{ vars\.CODEARTIFACT_ROLE \}\}\n/,
  );

  const stripped = [
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_REGION",
    "AWS_DEFAULT_REGION",
    "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
    "ACTIONS_ID_TOKEN_REQUEST_URL",
  ];
  const install = runStep(
    stepScript(wf, "Install the dependencies"),
    {},
    {
      setup: (dir) => {
        mkdirSync(join(dir, "bin"));
        writeFileSync(
          join(dir, "bin", "pnpm"),
          `#!/bin/bash\necho "pnpm $*"\n${[
            ...stripped,
            "NPM_CONFIG_USERCONFIG",
            "npm_config_manage_package_manager_versions",
          ]
            .map((name) => `echo "${name}=\${${name}-unset}"\n`)
            .join("")}`,
          { mode: 0o755 },
        );
      },
      env: {
        PATH: `./bin:${process.env.PATH}`,
        ...Object.fromEntries(
          [...stripped, "NPM_CONFIG_USERCONFIG"].map((name) => [name, "secret"]),
        ),
      },
    },
  );
  assert.equal(install.status, 0, install.stdout + install.stderr);
  assert.deepEqual(install.stdout.trim().split("\n"), [
    "pnpm install --frozen-lockfile --ignore-scripts",
    ...stripped.map((name) => `${name}=unset`),
    "NPM_CONFIG_USERCONFIG=secret",
    // pnpm 10 otherwise runs the version `packageManager` names instead of
    // the one set up.
    "npm_config_manage_package_manager_versions=false",
  ]);
  // The action's step alone is given the App token.
  assert.equal((wf.match(/steps\.app-token\.outputs\.token/g) ?? []).length, 1);
  assert.doesNotMatch(wf, /GITHUB_TOKEN:|GH_TOKEN:/);

  assert.match(
    stepBlock(wf, "Open or update the Version PR"),
    /\n {8}uses: changesets\/action@[0-9a-f]{40} # v\d+\.\d+\.\d+\n/,
  );
  const { "version-script": _, ...inputs } = stepInputs(wf, "Open or update the Version PR");
  assert.deepEqual(inputs, {
    "github-token": "${{ steps.app-token.outputs.token }}",
    "create-github-releases": "false",
    "push-git-tags": "false",
  });
});

test("the Version PR workflow starts `changeset version` without the AWS session, the OIDC request variables, the runner's token and the App token", () => {
  const wf = buildDesiredFiles(CTX).find((f) => f.path === VERSION_PR_PATH).content;
  const script = stepInputs(wf, "Open or update the Version PR")["version-script"];
  const stripped = [
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_REGION",
    "AWS_DEFAULT_REGION",
    "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
    "ACTIONS_ID_TOKEN_REQUEST_URL",
    "ACTIONS_RUNTIME_TOKEN",
    "GITHUB_TOKEN",
    "INPUT_GITHUB-TOKEN",
  ];
  const dir = mkdtempSync(join(tmpdir(), "gh-repo-config-test-"));
  try {
    // A Node stand-in, because a shell may drop `INPUT_GITHUB-TOKEN`, whose
    // name is no shell identifier, from the environment it passes on.
    writeFileSync(
      join(dir, "pnpm"),
      "#!/usr/bin/env node\n" +
        "console.log(JSON.stringify({ args: process.argv.slice(2), env: process.env }));\n",
      { mode: 0o755 },
    );
    const env = {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      ...Object.fromEntries([...stripped, "NPM_CONFIG_USERCONFIG"].map((name) => [name, "secret"])),
    };
    const start = (command, args) =>
      JSON.parse(execFileSync(command, args, { cwd: dir, encoding: "utf8", env }));
    const present = (started) => stripped.filter((name) => name in started.env);

    // The stand-in sees every one of them when nothing removes them.
    assert.deepEqual(present(start("pnpm", [])), stripped);

    // changesets/action splits the script at its spaces and starts it without
    // a shell.
    const [command, ...args] = script.split(" ");
    const started = start(command, args);
    assert.deepEqual(started.args, ["exec", "changeset", "version"]);
    assert.deepEqual(present(started), []);
    assert.equal(started.env.NPM_CONFIG_USERCONFIG, "secret");
    assert.equal(started.env.npm_config_manage_package_manager_versions, "false");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Runs the lockfile-regen pass over `prs`, each `{ commits, author,
// conclusions, exit, oid, isDraft, labels }` numbered from 1, whose install
// gate check has a run with each of `conclusions` and whose regen exits
// with `exit`. A fake `git` answers that PR N's branch is at oid-N, `oid`
// being the head the PR query reports, that a regen rewrote
// package-lock.json, and logs each push. `env` is added to the step's
// environment, and its `PUSH_FAILS` makes every push fail. Returns the
// step's run.
const runRegenOver = (rebase, prs, env = {}) => {
  const nodes = prs.map(
    (
      {
        commits,
        author = "dependabot",
        conclusions = ["FAILURE"],
        oid,
        isDraft = false,
        labels = [],
      },
      i,
    ) => ({
      number: i + 1,
      state: "OPEN",
      isDraft,
      author: { login: author },
      headRefName: `head-${i + 1}`,
      headRefOid: oid ?? `oid-${i + 1}`,
      headRepositoryOwner: { login: "owner" },
      baseRefName: "main",
      labels: { nodes: labels.map((name) => ({ name })) },
      allCommits: { totalCount: commits.length, nodes: commits.map((commit) => ({ commit })) },
      commits: {
        nodes: [
          { commit: { statusCheckRollup: { contexts: { nodes: conclusions.map(gateRun) } } } },
        ],
      },
    }),
  );
  const run = runStep(
    absoluteBin +
      mapfileStandIn() +
      stepScript(rebase, "Regenerate desynced lockfiles on gate-red PRs"),
    {
      "runner-temp/auto-rebase-lockfile-regen.sh":
        'n="$(cat current)"\necho "regen ran on #$n"\nexit "$(cat "exit-$n")"\n',
      "runner-temp/toolchain-versions.sh": "",
      "runner-temp/install-dasel.sh": "",
      graphql: JSON.stringify({
        data: { repository: { pullRequest: nodes[0], pullRequests: { nodes } } },
      }),
      ...Object.fromEntries(prs.map(({ exit = 3 }, i) => [`exit-${i + 1}`, `${exit}\n`])),
    },
    {
      setup: (dir) => {
        const bin = join(dir, "bin");
        mkdirSync(bin);
        writeFileSync(join(bin, "gh"), "#!/bin/bash\ncat graphql\n", { mode: 0o755 });
        writeFileSync(
          join(bin, "git"),
          '#!/bin/bash\nref="${!#}"\ncase " $* " in\n' +
            '  *" rev-parse "*) echo "oid-${ref##*-}" ;;\n' +
            '  *" checkout -B "*) echo "${ref##*-}" > current ;;\n' +
            "  *\" diff -z \"*) printf 'package-lock.json\\0' ;;\n" +
            '  *" commit "*) echo "git commit on #$(cat current)" ;;\n' +
            '  *" push "*) args="$*"; echo "git push ${args#* push }"; [ ! -e push-fails ] ;;\nesac\n',
          { mode: 0o755 },
        );
        writeFileSync(join(bin, "sudo"), fakeRegenSudo, { mode: 0o755 });
        writeFakeToolchain(bin);
        if (env.PUSH_FAILS) writeFileSync(join(dir, "push-fails"), "");
      },
      env: {
        PATH: `bin:${process.env.PATH}`,
        GH_TOKEN: "token",
        REPO: "owner/name",
        EVENT_NAME: "schedule",
        BASE_BRANCH: "main",
        INSTALL_GATE_WORKFLOW: "gate",
        INSTALL_GATE_CHECK: "gate-check",
        REGEN: "runner-temp/auto-rebase-lockfile-regen.sh",
        TOOLCHAIN: "runner-temp/toolchain-versions.sh",
        DASEL_INSTALLER: "runner-temp/install-dasel.sh",
        RUNNER_TEMP: "runner-temp",
        RUNNER_TOOL_CACHE: "toolcache",
        ...env,
      },
    },
  );
  assert.equal(run.status, 0, run.stdout + run.stderr);
  return run;
};
const regenRuns = /^regen ran on #(\d+)$/gm;

test("a sweep's lockfile-regen pass takes every PR whose install gate check failed, but a draft, a labeled one, and a Dependabot PR a person has taken over", () => {
  const files = buildDesiredFiles(CTX);
  const rebase = files.find((f) => f.path === ".github/workflows/auto-rebase-prs.yml").content;
  const { admitted, takenOver } = dependabotCommitLists(rebase);
  const [commits] = admitted;
  const taken = [
    ...admitted.map((list) => ({ commits: list })),
    { author: "someone", commits: takenOver[0] },
    ...["CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE"].map((c) => ({
      commits,
      conclusions: [c],
    })),
    { commits, conclusions: ["CANCELLED", "SUCCESS"] },
  ];
  const left = [
    ...takenOver.map((list) => ({ commits: list })),
    { commits, isDraft: true },
    { commits, labels: ["do-not-merge"] },
    ...[["SUCCESS"], ["NEUTRAL"], ["SKIPPED"], [null], []].map((conclusions) => ({
      commits,
      conclusions,
    })),
    // The branch moved after its commits were judged.
    { commits, oid: "oid-old" },
  ];
  const run = runRegenOver(rebase, [...taken, ...left]);
  assert.deepEqual(
    numbersIn(run.stdout, regenRuns),
    taken.map((_, i) => i + 1),
  );
  assert.match(
    run.stdout,
    /^PR #\d+: head-\d+ moved during this run, from oid-old to oid-\d+; skipping lockfile-regen$/m,
  );

  // A /rebase comment acts on a PR a person has taken over.
  const onComment = runRegenOver(rebase, [{ commits: takenOver[1] }], {
    EVENT_NAME: "issue_comment",
    COMMENT_PR_NUMBER: "1",
    COMMENT_BODY: "/rebase",
  });
  assert.deepEqual(numbersIn(onComment.stdout, regenRuns), [1]);
});

test("the lockfile-regen pass reports to the REST-merge pass only the heads it found no stale lockfile or an unfixable one on", () => {
  const files = buildDesiredFiles(CTX);
  const rebase = files.find((f) => f.path === ".github/workflows/auto-rebase-prs.yml").content;
  const [commits] = dependabotCommitLists(rebase).admitted;
  const prs = [0, 1, 2, 3, 5, 137].map((exit) => ({ commits, exit }));
  const run = runRegenOver(rebase, prs);
  assert.deepEqual(numbersIn(run.stdout, regenRuns), [1, 2, 3, 4, 5, 6]);
  assert.equal(run.outputs.not_regenerable, "2@oid-2 4@oid-4");
  // Only the regenerated lockfile is committed and pushed.
  assert.deepEqual(numbersIn(run.stdout, /^git commit on #(\d+)$/gm), [1]);
  assert.deepEqual(numbersIn(run.stdout, forcePushes), [1]);
  // Nor is a head reported whose regenerated lockfile did not land.
  const rejected = runRegenOver(rebase, [{ commits, exit: 0 }], { PUSH_FAILS: "1" });
  assert.match(rejected.stdout, /^PR #1: push rejected /m);
  assert.equal(rejected.outputs.not_regenerable, "");

  assert.match(
    stepBlock(rebase, "REST-merge green Dependabot and Version PRs"),
    /\n {10}NOT_REGENERABLE: \$\{\{ steps\.lockfile-regen\.outputs\.not_regenerable \}\}\n/,
  );
  assert.match(
    stepBlock(rebase, "Regenerate desynced lockfiles on gate-red PRs"),
    /\n {8}id: lockfile-regen\n/,
  );
});

test("the rebase pass acts on the PR a /rebase comment names only while it is open", () => {
  const files = buildDesiredFiles(CTX);
  const rebase = files.find((f) => f.path === ".github/workflows/auto-rebase-prs.yml").content;
  const hasMapfile = spawnSync("bash", ["-c", "type mapfile"]).status === 0;
  const mapfileShim = hasMapfile
    ? ""
    : 'mapfile() { local name="$2" line; eval "$name=()"; while IFS= read -r line; do eval "$name+=(\\"\\$line\\")"; done; }\n';
  // Runs the rebase step for a /rebase comment on a PR in `state`, with a
  // fake `gh` that answers only a query requesting `state`, and a fake
  // `git` that logs each call, reports an open PR's head as not behind the
  // base, and fails the fetch of any other PR's branch, as origin does once
  // the branch is deleted.
  const runRebase = (state) => {
    const graphql = JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            number: 1,
            state,
            isDraft: false,
            mergeStateStatus: "UNKNOWN",
            headRefName: "head-1",
            headRepositoryOwner: { login: "owner" },
            baseRefName: "main",
            author: { login: "someone" },
            labels: { nodes: [] },
          },
        },
      },
    });
    return runStep(
      absoluteBin + mapfileShim + stepScript(rebase, "Rebase eligible PRs"),
      {},
      {
        setup: (dir) => {
          const bin = join(dir, "bin");
          mkdirSync(bin);
          writeFileSync(
            join(bin, "gh"),
            `#!/bin/bash\ngrep -qw state <<< "$*" || exit 1\nprintf '%s\\n' '${graphql}'\n`,
            { mode: 0o755 },
          );
          writeFileSync(
            join(bin, "git"),
            '#!/bin/bash\necho "git $*"\n' +
              (state === "OPEN"
                ? ""
                : 'case "$*" in *" fetch origin refs/heads/head-1:"*) exit 128 ;; esac\n'),
            { mode: 0o755 },
          );
        },
        env: {
          PATH: `bin:${process.env.PATH}`,
          GH_TOKEN: "token",
          REPO: "owner/name",
          EVENT_NAME: "issue_comment",
          COMMENT_PR_NUMBER: "1",
          COMMENT_BODY: "/rebase",
          BASE_BRANCH: "main",
        },
      },
    );
  };

  const open = runRebase("OPEN");
  assert.equal(open.status, 0, open.stdout + open.stderr);
  assert.match(open.stdout, /^PR #1: not behind main, skipping rebase$/m);

  for (const state of ["CLOSED", "MERGED"]) {
    const run = runRebase(state);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /^No eligible PRs to rebase\.$/m);
    assert.doesNotMatch(run.stdout, /head-1/);
  }
});

test("the lockfile-regen pass acts on the PR a /rebase comment names only while it is open", () => {
  const files = buildDesiredFiles(CTX);
  const rebase = files.find((f) => f.path === ".github/workflows/auto-rebase-prs.yml").content;
  const hasMapfile = spawnSync("bash", ["-c", "type mapfile"]).status === 0;
  const mapfileShim = hasMapfile
    ? ""
    : 'mapfile() { local name="$2" line; eval "$name=()"; while IFS= read -r line; do eval "$name+=(\\"\\$line\\")"; done; }\n';
  // Runs the regen step for a /rebase comment on a gate-red PR in `state`,
  // with a fake `gh` that answers only a query requesting `state`, and a
  // fake `git` that logs each call and fails the fetch of a closed PR's
  // branch, as origin does once the branch is deleted.
  const runRegen = (state) => {
    const graphql = JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            number: 1,
            state,
            isDraft: false,
            headRefName: "head-1",
            headRepositoryOwner: { login: "owner" },
            baseRefName: "main",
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
          },
        },
      },
    });
    return runStep(
      absoluteBin +
        mapfileShim +
        stepScript(rebase, "Regenerate desynced lockfiles on gate-red PRs"),
      {
        "runner-temp/auto-rebase-lockfile-regen.sh": 'echo "regen ran"\nexit 3\n',
        "runner-temp/toolchain-versions.sh": "",
        "runner-temp/install-dasel.sh": "",
      },
      {
        setup: (dir) => {
          const bin = join(dir, "bin");
          mkdirSync(bin);
          writeFileSync(
            join(bin, "gh"),
            `#!/bin/bash\ngrep -qw state <<< "$*" || exit 1\nprintf '%s\\n' '${graphql}'\n`,
            { mode: 0o755 },
          );
          writeFileSync(
            join(bin, "git"),
            '#!/bin/bash\necho "git $*"\n' +
              (state === "OPEN"
                ? ""
                : 'case "$*" in *" fetch origin refs/heads/head-1:"*) exit 128 ;; esac\n'),
            { mode: 0o755 },
          );
          writeFileSync(join(bin, "sudo"), fakeRegenSudo, { mode: 0o755 });
          writeFakeToolchain(bin);
        },
        env: {
          PATH: `bin:${process.env.PATH}`,
          GH_TOKEN: "token",
          REPO: "owner/name",
          EVENT_NAME: "issue_comment",
          COMMENT_PR_NUMBER: "1",
          COMMENT_BODY: "/rebase",
          BASE_BRANCH: "main",
          INSTALL_GATE_WORKFLOW: "gate",
          INSTALL_GATE_CHECK: "check",
          REGEN: "runner-temp/auto-rebase-lockfile-regen.sh",
          TOOLCHAIN: "runner-temp/toolchain-versions.sh",
          DASEL_INSTALLER: "runner-temp/install-dasel.sh",
          RUNNER_TEMP: "runner-temp",
          RUNNER_TOOL_CACHE: "toolcache",
        },
      },
    );
  };

  const open = runRegen("OPEN");
  assert.equal(open.status, 0, open.stdout + open.stderr);
  assert.match(open.stdout, /^regen ran$/m);

  const closed = runRegen("CLOSED");
  assert.equal(closed.status, 0, closed.stdout + closed.stderr);
  assert.match(closed.stdout, /^No PRs with a failing gate check check; nothing to regenerate\.$/m);
  assert.doesNotMatch(closed.stdout, /refs\/heads\/head-1/);
});

test("the lockfile-regen pass runs the regen as a user it creates and checks, and stops on a regen it could not contain", () => {
  const files = buildDesiredFiles(CTX);
  const rebase = files.find((f) => f.path === ".github/workflows/auto-rebase-prs.yml").content;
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
  const hasMapfile = spawnSync("bash", ["-c", "type mapfile"]).status === 0;
  const mapfileShim = hasMapfile
    ? ""
    : 'mapfile() { local name="$2" line; eval "$name=()"; while IFS= read -r line; do eval "$name+=(\\"\\$line\\")"; done; }\n';
  // Runs the regen step over two gate-red PRs with `regen` as the regen
  // script and a fake `sudo` that logs each call to ./sudo.log and answers
  // as `sudo` says; git calls are logged to stdout, and once the step
  // ends, whether the checkout's .git is still there. `prelude` runs first.
  const runRegen = (regen, sudo, prelude = "") =>
    runStep(
      absoluteBin +
        'export SUDO_LOG="$PWD/sudo.log"\n' +
        prelude +
        "( " +
        mapfileShim +
        stepScript(rebase, "Regenerate desynced lockfiles on gate-red PRs") +
        '\n)\nrc=$?\nif [ -e .git ]; then echo "checkout .git: present"; else echo "checkout .git: gone"; fi\n' +
        'if [ -e regen-root ]; then echo "regen root: present"; else echo "regen root: gone"; fi\nexit "$rc"\n',
      {
        "runner-temp/auto-rebase-lockfile-regen.sh": regen,
        "runner-temp/toolchain-versions.sh": "",
        "runner-temp/install-dasel.sh": "",
        ".git/config": "[core]\n",
        "toolcache/node/x": "",
      },
      {
        setup: (dir) => {
          const bin = join(dir, "bin");
          mkdirSync(bin);
          writeFileSync(join(bin, "gh"), `#!/bin/bash\nprintf '%s\\n' '${graphql}'\n`, {
            mode: 0o755,
          });
          writeFileSync(join(bin, "git"), '#!/bin/bash\necho "git $*"\n', { mode: 0o755 });
          writeFileSync(
            join(bin, "sudo"),
            '#!/bin/bash\necho "sudo $*" >> "$SUDO_LOG"\n' + sudo.replace(/^#!\/bin\/bash\n/, ""),
            { mode: 0o755 },
          );
          writeFakeToolchain(bin);
        },
        env: {
          PATH: `bin:${process.env.PATH}`,
          GH_TOKEN: "token",
          REPO: "owner/name",
          EVENT_NAME: "schedule",
          BASE_BRANCH: "main",
          INSTALL_GATE_WORKFLOW: "gate",
          INSTALL_GATE_CHECK: "check",
          REGEN: "runner-temp/auto-rebase-lockfile-regen.sh",
          TOOLCHAIN: "runner-temp/toolchain-versions.sh",
          DASEL_INSTALLER: "runner-temp/install-dasel.sh",
          RUNNER_TEMP: "runner-temp",
          RUNNER_TOOL_CACHE: "toolcache",
        },
      },
    );
  const regenRan = (stdout) => (stdout.match(/^regen ran$/gm) ?? []).length;

  // The step creates the user, as a system user with no login shell,
  // denies it cron and at, checks it can write neither RUNNER_TEMP, the
  // checkout's .git, the regen's toolchain and work directory, /usr/bin,
  // /bin nor a PATH directory, nor any directory above one, and that it
  // cannot run sudo, before any PR's regen, whose first lines are the sudo
  // calls made before it.
  const contained = runRegen(
    'cat sudo.log\necho "toolchain: ${REGEN_TOOLCHAIN#"$PWD"/} ${REGEN_WORK_DIR#"$PWD"/}"\n' +
      'echo "toolchain holds: $(cd "$REGEN_TOOLCHAIN" && echo *)"\n' +
      'echo "toolchain node: $(PATH="$REGEN_TOOLCHAIN" node --version) npm: $(PATH="$REGEN_TOOLCHAIN" npm --version)"\n' +
      'echo "regen ran"\nexit 3\n',
    fakeRegenSudo,
  );
  assert.equal(contained.status, 0, contained.stdout + contained.stderr);
  assert.equal(regenRan(contained.stdout), 2, contained.stdout);
  const firstRegen = contained.stdout.indexOf("regen ran");
  const before = contained.stdout.slice(0, firstRegen);
  // The regen script is handed copies of node and npm in a directory of
  // their own, under the directory the step made as root, beside the work
  // directory, and that directory is removed when the step ends.
  assert.match(before, /^toolchain: regen-root\/toolchain regen-root\/work$/m);
  assert.match(before, /^toolchain holds: lib node npm$/m);
  assert.match(before, /^toolchain node: v22\.0\.0 npm: 10\.0\.0$/m);
  assert.match(before, /^sudo -n mktemp -d \/lockfile-regen\.XXXXXX$/m);
  assert.match(
    before,
    /^sudo -n -u lockfile-regen -- env -i PATH=\S+\/regen-root\/toolchain HOME=\/nonexistent node --version$/m,
  );
  assert.match(
    before,
    /^sudo -n -u lockfile-regen -- env -i PATH=\S+\/regen-root\/toolchain HOME=\/nonexistent npm --version$/m,
  );
  // The toolchain's links, and every path in it for the write check, are
  // listed as root.
  assert.match(before, /^sudo -n find \S+\/regen-root\/toolchain -type l -print0$/m);
  assert.match(before, /^sudo -n find \S+\/regen-root\/toolchain -print0$/m);
  assert.match(contained.stdout, /^regen root: gone$/m);
  assert.match(
    before,
    /^sudo -n useradd --system --user-group --no-create-home --home-dir \/nonexistent --shell \/usr\/sbin\/nologin lockfile-regen$/m,
  );
  assert.match(before, /^sudo -n tee -a \/etc\/cron\.deny \/etc\/at\.deny$/m);
  // Group and other write come off /opt, where the machine has one, and
  // the tool cache before the write check.
  const chmod = before.search(stripCall("(\\/opt )?toolcache"));
  assert.notEqual(chmod, -1, before);
  assert.ok(
    chmod < before.search(/^sudo -n -u lockfile-regen -- test -w (\S+\/)?runner-temp$/m),
    before,
  );
  for (const target of [
    "runner-temp",
    "bin",
    ".git/hooks",
    ".git/config",
    "regen-root/toolchain",
    "regen-root/work",
    "regen-root",
    "/usr/bin",
    "/bin",
    "/",
  ]) {
    assert.ok(
      before.split("\n").some((line) => {
        const m = /^sudo -n -u lockfile-regen -- test -w (.+)$/.exec(line);
        return m && (m[1] === target || m[1].endsWith(`/${target}`));
      }),
      `${target}\n${before}`,
    );
  }
  assert.match(before, /^sudo -n -u lockfile-regen -- sudo -n true$/m);
  assert.doesNotMatch(contained.stdout, /::error::/);
  assert.match(contained.stdout, /^checkout \.git: present$/m);

  // A copy the regen user cannot run as its original runs, a toolchain
  // file the regen user can write, or a toolchain listing that fails, skips
  // the pass.
  const copyDiffers = runRegen(
    'echo "regen ran"\nexit 3\n',
    fakeRegenSudo.replace(
      '  " -n -u lockfile-regen -- env "*) shift 4; exec "$@" ;;\n',
      '  " -n -u lockfile-regen -- env "*) echo other; exit 0 ;;\n',
    ),
  );
  assert.equal(copyDiffers.status, 0, copyDiffers.stdout + copyDiffers.stderr);
  assert.equal(regenRan(copyDiffers.stdout), 0, copyDiffers.stdout);
  assert.match(
    copyDiffers.stdout,
    /^::error::lockfile-regen cannot run the copy of node in \S+\/regen-root\/toolchain as its original runs; skipping the lockfile-regen pass\.$/m,
  );
  assert.match(copyDiffers.stdout, /^regen root: gone$/m);
  const toolchainWritable = runRegen(
    'echo "regen ran"\nexit 3\n',
    fakeRegenSudo.replace(
      '  " -n -u lockfile-regen -- xargs "*) cat > /dev/null; exit 0 ;;\n',
      () =>
        `  " -n -u lockfile-regen -- xargs "*) tr '\\0' '\\n' | grep -E '/regen-root/toolchain/npm$'; exit 0 ;;\n`,
    ),
  );
  assert.equal(toolchainWritable.status, 0, toolchainWritable.stdout + toolchainWritable.stderr);
  assert.equal(regenRan(toolchainWritable.stdout), 0, toolchainWritable.stdout);
  assert.match(
    toolchainWritable.stdout,
    /^::error::lockfile-regen can write \S+\/regen-root\/toolchain\/npm; skipping the lockfile-regen pass\.$/m,
  );
  const toolchainUnlisted = runRegen(
    'echo "regen ran"\nexit 3\n',
    fakeRegenSudo.replace(
      'case " $* " in\n',
      'case " $* " in\n  " -n find "*"/regen-root/toolchain -print0 ") exit 1 ;;\n',
    ),
  );
  assert.equal(toolchainUnlisted.status, 0, toolchainUnlisted.stdout + toolchainUnlisted.stderr);
  assert.equal(regenRan(toolchainUnlisted.stdout), 0, toolchainUnlisted.stdout);
  assert.match(
    toolchainUnlisted.stdout,
    /^::error::Could not check what lockfile-regen can write in \S+\/regen-root\/toolchain; skipping the lockfile-regen pass\.$/m,
  );

  // The pnpm `Set up pnpm` installed is copied with its install, without
  // the links its store keeps to the projects installed from it; any other
  // link out of the copy skips the pass.
  const pnpmSetup = (extra) =>
    'export RUNNER_TOOL_CACHE="$PWD/toolcache"\n' +
    'dest="$RUNNER_TOOL_CACHE/setup-pnpm/node_modules"\n' +
    'mkdir -p "$dest/@pnpm/exe" "$dest/.bin/bin" "$dest/.bin/store/v11/projects"\n' +
    "printf '#!/bin/bash\\necho 12.0.0\\n' > \"$dest/@pnpm/exe/pnpm\"\n" +
    'chmod 755 "$dest/@pnpm/exe/pnpm"\n' +
    'ln -s ../../@pnpm/exe/pnpm "$dest/.bin/bin/pnpm"\n' +
    'ln -s "$PWD" "$dest/.bin/store/v11/projects/abc"\n' +
    extra +
    'export PATH="$dest/.bin/bin:$PATH"\n';
  const withPnpm = runRegen(
    'echo "toolchain pnpm: $(PATH="$REGEN_TOOLCHAIN" pnpm --version)"\n' +
      'if [ -e "$REGEN_TOOLCHAIN/lib/pnpm/node_modules/.bin/store/v11/projects" ]; then echo "projects: kept"; fi\n' +
      'echo "regen ran"\nexit 3\n',
    fakeRegenSudo,
    pnpmSetup(""),
  );
  assert.equal(withPnpm.status, 0, withPnpm.stdout + withPnpm.stderr);
  assert.equal(regenRan(withPnpm.stdout), 2, withPnpm.stdout);
  assert.match(withPnpm.stdout, /^toolchain pnpm: 12\.0\.0$/m);
  assert.doesNotMatch(withPnpm.stdout, /^projects: kept$/m);
  assert.doesNotMatch(withPnpm.stdout, /::error::/);
  const linkOut = runRegen(
    'echo "regen ran"\nexit 3\n',
    fakeRegenSudo,
    pnpmSetup('ln -s "$PWD" "$dest/@pnpm/exe/out"\n'),
  );
  assert.equal(linkOut.status, 0, linkOut.stdout + linkOut.stderr);
  assert.equal(regenRan(linkOut.stdout), 0, linkOut.stdout);
  assert.match(
    linkOut.stdout,
    /^::error::\S+\/regen-root\/toolchain\/lib\/pnpm\/node_modules\/@pnpm\/exe\/out, in the regen's toolchain, leads out of \S+\/regen-root; skipping the lockfile-regen pass\.$/m,
  );
  // A listing of the copy's links that fails skips the pass, though it
  // listed none leading out.
  const linksUnlisted = runRegen(
    'echo "regen ran"\nexit 3\n',
    fakeRegenSudo.replace(
      'case " $* " in\n',
      'case " $* " in\n  *" -type l -print0 ") exit 1 ;;\n',
    ),
    pnpmSetup(""),
  );
  assert.equal(linksUnlisted.status, 0, linksUnlisted.stdout + linksUnlisted.stderr);
  assert.equal(regenRan(linksUnlisted.stdout), 0, linksUnlisted.stdout);
  assert.match(
    linksUnlisted.stdout,
    /^::error::Could not list the links in \S+\/regen-root\/toolchain; skipping the lockfile-regen pass\.$/m,
  );

  // A tool-cache tree whose write cannot be removed skips the pass.
  const chmodFails = runRegen(
    'echo "regen ran"\nexit 3\n',
    fakeRegenSudo.replace(
      '  *" -exec chmod go-w {} + "*) exit 0 ;;\n',
      '  *" -exec chmod go-w {} + "*) exit 1 ;;\n',
    ),
  );
  assert.equal(chmodFails.status, 0, chmodFails.stdout + chmodFails.stderr);
  assert.equal(regenRan(chmodFails.stdout), 0, chmodFails.stdout);
  assert.match(
    chmodFails.stdout,
    /^::error::Could not remove group and other write from (\/opt )?toolcache; skipping the lockfile-regen pass\.$/m,
  );

  // The paths on PATH the user can write are asked of it in one call, as
  // that user, with stdin naming each path, NUL-terminated; this fake
  // answers that the paths matching `writable`, an ERE, are writable until
  // the write strip has run, and prints each chmod.
  // Each replacement is a function's return, so its `$'` is not read as a
  // replacement pattern.
  const answersWritable = (writable) =>
    fakeRegenSudo.replace(
      'case " $* " in\n',
      () =>
        'case " $* " in\n' +
        '  *" -exec chmod go-w {} + "*) echo "sudo $*"; touch "${SUDO_LOG%/*}/stripped"; exit 0 ;;\n' +
        '  *" chmod go-w "*) echo "sudo $*"; exit 0 ;;\n' +
        '  " -n -u lockfile-regen -- xargs "*)\n' +
        `    if [ ! -e "\${SUDO_LOG%/*}/stripped" ]; then tr '\\0' '\\n' | grep -E '${writable}'; fi\n` +
        "    cat > /dev/null; exit 0 ;;\n",
    );

  // A user that can write a directory on PATH, or run sudo, skips the
  // pass before any PR's regen, naming why.
  const pathWritable = runRegen(
    'echo "regen ran"\nexit 3\n',
    fakeRegenSudo.replace(
      '  " -n -u lockfile-regen -- xargs "*) cat > /dev/null; exit 0 ;;\n',
      () =>
        `  " -n -u lockfile-regen -- xargs "*) tr '\\0' '\\n' | grep -E '/gh-repo-config-test-[^/]+/bin$'; exit 0 ;;\n`,
    ),
  );
  assert.equal(pathWritable.status, 0, pathWritable.stdout + pathWritable.stderr);
  assert.equal(regenRan(pathWritable.stdout), 0, pathWritable.stdout);
  const pathError =
    /^::error::lockfile-regen can write (.*); skipping the lockfile-regen pass\.$/m.exec(
      pathWritable.stdout,
    );
  assert.ok(pathError, pathWritable.stdout);
  for (const path of pathError[1].split(" ")) {
    assert.match(path, /^\/\S+\/gh-repo-config-test-[^/\s]+\/bin$/);
  }

  // Before the write check, group and other write come off the topmost
  // path on PATH the user can write, with everything under it, and off no
  // path below it on its own. The fake prints each write check of
  // runner-temp, which comes first in the write check.
  const pathTreeWritable = runRegen(
    'echo "regen ran"\nexit 3\n',
    answersWritable("/gh-repo-config-test-[^/]+(/bin)?$").replace(
      'case " $* " in\n',
      'case " $* " in\n  *" test -w runner-temp ") echo "sudo $*"; exit 1 ;;\n',
    ),
  );
  assert.equal(pathTreeWritable.status, 0, pathTreeWritable.stdout + pathTreeWritable.stderr);
  assert.equal(regenRan(pathTreeWritable.stdout), 2, pathTreeWritable.stdout);
  assert.doesNotMatch(pathTreeWritable.stdout, /::error::/);
  const chmods = pathTreeWritable.stdout.match(/^sudo -n .*chmod go-w .*$/gm) ?? [];
  assert.equal(chmods.length, 1, pathTreeWritable.stdout);
  const pathChmod = stripCall("(?:\\/opt )?toolcache (\\S+)").exec(chmods[0]);
  assert.ok(pathChmod, chmods[0]);
  assert.match(pathChmod[1], /^\/\S+\/gh-repo-config-test-[^/\s]+$/);
  assert.ok(
    pathTreeWritable.stdout.indexOf(chmods[0]) <
      pathTreeWritable.stdout.indexOf("sudo -n -u lockfile-regen -- test -w runner-temp"),
    pathTreeWritable.stdout,
  );

  // An entry in a directory on PATH that links into another tree, as
  // /usr/local/.ghcup/bin's entries link into the rest of /usr/local/.ghcup
  // on ubuntu-latest, has group and other write come off the topmost
  // directory above what it resolves to that the user can write, with
  // everything under it, and the write check covers what it resolves to:
  // where the chmod leaves it writable, the pass is skipped, naming it.
  const linkedTree =
    'mkdir -p linked/tree/bin\nprintf "#!/bin/sh\\n" > linked/tree/bin/tool-1\n' +
    "ln -s ../linked/tree/bin/tool-1 bin/tool\n";
  const linkWritable = "/gh-repo-config-test-[^/]+/linked/tree(/.*)?$";
  const linkStripped = runRegen(
    'echo "regen ran"\nexit 3\n',
    answersWritable(linkWritable),
    linkedTree,
  );
  assert.equal(linkStripped.status, 0, linkStripped.stdout + linkStripped.stderr);
  assert.equal(regenRan(linkStripped.stdout), 2, linkStripped.stdout);
  assert.doesNotMatch(linkStripped.stdout, /::error::/);
  const linkChmods = linkStripped.stdout.match(/^sudo -n .*chmod go-w .*$/gm) ?? [];
  assert.equal(linkChmods.length, 1, linkStripped.stdout);
  assert.match(
    linkChmods[0],
    stripCall("(?:\\/opt )?toolcache \\/\\S+\\/gh-repo-config-test-[^/\\s]+\\/linked\\/tree"),
  );
  const linkLeftWritable = runRegen(
    'echo "regen ran"\nexit 3\n',
    answersWritable(linkWritable).replace(
      '  *" -exec chmod go-w {} + "*) echo "sudo $*"; touch "${SUDO_LOG%/*}/stripped"; exit 0 ;;\n',
      "",
    ),
    linkedTree,
  );
  assert.equal(linkLeftWritable.status, 0, linkLeftWritable.stdout + linkLeftWritable.stderr);
  assert.equal(regenRan(linkLeftWritable.stdout), 0, linkLeftWritable.stdout);
  const linkError =
    /^::error::lockfile-regen can write (.*); skipping the lockfile-regen pass\.$/m.exec(
      linkLeftWritable.stdout,
    );
  assert.ok(linkError, linkLeftWritable.stdout);
  assert.ok(
    linkError[1]
      .split(" ")
      .some((p) => /\/gh-repo-config-test-[^/]+\/linked\/tree\/bin\/tool-1$/.test(p)),
    linkError[1],
  );

  // A directory link in the middle of an entry's link target is locked,
  // with the directory above it, as is what that link resolves to: where
  // the user can write either, it loses group and other write.
  const midLink =
    'mkdir -p a b/real\nprintf "#!/bin/sh\\n" > b/real/tool\n' +
    "ln -s ../b/real a/linkdir\nln -s ../a/linkdir/tool bin/tool\n";
  const midLinkStripped = runRegen(
    'echo "regen ran"\nexit 3\n',
    answersWritable("/gh-repo-config-test-[^/]+/a(/linkdir)?$"),
    midLink,
  );
  assert.equal(midLinkStripped.status, 0, midLinkStripped.stdout + midLinkStripped.stderr);
  assert.equal(regenRan(midLinkStripped.stdout), 2, midLinkStripped.stdout);
  assert.doesNotMatch(midLinkStripped.stdout, /::error::/);
  assert.match(
    midLinkStripped.stdout,
    stripCall(
      "(?:\\/opt )?toolcache \\/\\S+\\/gh-repo-config-test-[^/\\s]+\\/a \\/\\S+\\/gh-repo-config-test-[^/\\s]+\\/b\\/real",
    ),
  );
  const sudoAllowed = runRegen(
    'echo "regen ran"\nexit 3\n',
    fakeRegenSudo.replace('case " $* " in\n', 'case " $* " in\n  *" sudo -n true ") exit 0 ;;\n'),
  );
  assert.equal(sudoAllowed.status, 0, sudoAllowed.stdout + sudoAllowed.stderr);
  assert.equal(regenRan(sudoAllowed.stdout), 0, sudoAllowed.stdout);
  assert.match(
    sudoAllowed.stdout,
    /^::error::lockfile-regen can run sudo; skipping the lockfile-regen pass\.$/m,
  );

  // A regen that could not be contained fails the step at once: the
  // checkout's .git is deleted, no git command runs after it, and the
  // second PR's regen never runs.
  const uncontainedMessage =
    /^::error::PR #1: the regen could not be contained \(the output above says why\); deleting the checkout's \.git, running no further git command and failing the job\.$/m;
  const uncontained = runRegen('echo "regen ran"\nexit 4\n', fakeRegenSudo);
  assert.notEqual(uncontained.status, 0, uncontained.stdout + uncontained.stderr);
  assert.equal(regenRan(uncontained.stdout), 1, uncontained.stdout);
  assert.match(uncontained.stdout, uncontainedMessage);
  assert.doesNotMatch(uncontained.stdout.slice(uncontained.stdout.indexOf("regen ran")), /^git /m);
  assert.match(uncontained.stdout, /^checkout \.git: gone$/m);

  // Whatever the regen's exit, a signal's included, the step itself kills
  // the user's processes before its next git command, and fails as for
  // exit 4 where one is still counted, or none can be counted.
  for (const [name, pgrep] of [
    ["survivor", '  *" pgrep -c "*) echo 1; exit 0 ;;\n'],
    ["failed count", '  *" pgrep -c "*) exit 1 ;;\n'],
  ]) {
    const killed = runRegen(
      'echo "regen ran"\nkill -s KILL $$\n',
      fakeRegenSudo.replace('  *" pgrep -c "*) echo 0; exit 1 ;;\n', pgrep),
    );
    assert.notEqual(killed.status, 0, `${name}\n${killed.stdout}${killed.stderr}`);
    assert.equal(regenRan(killed.stdout), 1, killed.stdout);
    assert.match(
      killed.stdout,
      /^::error::PR #1: a process lockfile-regen owns may still be running after the regen\.$/m,
    );
    assert.match(killed.stdout, uncontainedMessage);
    const after = killed.stdout.slice(killed.stdout.indexOf("regen ran"));
    assert.doesNotMatch(after, /^git /m, name);
    assert.match(killed.stdout, /^checkout \.git: gone$/m);
  }
  const killedContained = runRegen('echo "regen ran"\nkill -s KILL $$\n', fakeRegenSudo);
  assert.equal(killedContained.status, 0, killedContained.stdout + killedContained.stderr);
  assert.equal(regenRan(killedContained.stdout), 2, killedContained.stdout);
  assert.match(
    killedContained.stdout,
    /: the lockfile-regen script failed with exit 137; committing nothing and leaving the PR to a later run$/m,
  );
});

test("the lockfile-regen pass's write strip keeps every sticky directory's own write bits and follows no link", () => {
  const files = buildDesiredFiles(CTX);
  const rebase = files.find((f) => f.path === ".github/workflows/auto-rebase-prs.yml").content;
  const step = stepScript(rebase, "Regenerate desynced lockfiles on gate-red PRs");
  const strip =
    /sudo -n (find -H "\$\{toolchain_trees\[@\]\}"[^\n]*\\\n[^\n]*?-exec chmod go-w \{\} \+)/.exec(
      step,
    );
  assert.ok(strip, "the step strips write with find -H over toolchain_trees");

  // Run as the owner of a scratch tree, the strip removes group and other
  // write from the tree and everything in it, a directory inside a nested
  // sticky directory included, but from no sticky directory, and leaves
  // what a link in the tree leads to as it was.
  const dir = mkdtempSync(join(tmpdir(), "gh-repo-config-test-"));
  try {
    const tree = join(dir, "tree");
    const at = (...parts) => join(tree, ...parts);
    mkdirSync(at("shared", "plain"), { recursive: true });
    mkdirSync(at("open"));
    writeFileSync(at("open", "file"), "");
    writeFileSync(join(dir, "outside"), "");
    symlinkSync(join(dir, "outside"), at("out"));
    for (const [path, mode] of [
      [tree, 0o777],
      [at("open"), 0o777],
      [at("open", "file"), 0o666],
      [at("shared"), 0o1777],
      [at("shared", "plain"), 0o777],
      [join(dir, "outside"), 0o666],
    ]) {
      chmodSync(path, mode);
    }
    const run = spawnSync("bash", ["-c", `toolchain_trees=("$1")\n${strip[1]}`, "bash", tree], {
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const mode = (path) => statSync(path).mode & 0o7777;
    assert.equal(mode(tree), 0o755);
    assert.equal(mode(at("open")), 0o755);
    assert.equal(mode(at("open", "file")), 0o644);
    assert.equal(mode(at("shared")), 0o1777);
    assert.equal(mode(at("shared", "plain")), 0o755);
    assert.equal(mode(join(dir, "outside")), 0o666);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Creates a user, copies node, npm and pnpm into a directory it makes under
// /, and removes group and other write from /opt, the tool cache and the
// directories on PATH the user can write, on the machine it runs on, so it
// runs only where CI sets LOCKFILE_REGEN_LIVE, on a hosted runner with Node
// and pnpm set up in the tool cache as the rebase job sets them up.
test(
  "the lockfile-regen pass is not skipped on a hosted runner",
  { skip: process.env.LOCKFILE_REGEN_LIVE !== "1" && "LOCKFILE_REGEN_LIVE is not 1" },
  () => {
    const files = buildDesiredFiles(CTX);
    const rebase = files.find((f) => f.path === ".github/workflows/auto-rebase-prs.yml").content;
    const graphql = JSON.stringify({
      data: {
        repository: {
          pullRequests: {
            nodes: [
              {
                number: 1,
                isDraft: false,
                headRefName: "head-1",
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
              },
            ],
          },
        },
      },
    });
    try {
      const run = runStep(
        absoluteBin + stepScript(rebase, "Regenerate desynced lockfiles on gate-red PRs"),
        {
          "runner-temp/auto-rebase-lockfile-regen.sh": 'echo "regen ran"\nexit 3\n',
          "runner-temp/toolchain-versions.sh": "",
          "runner-temp/install-dasel.sh": "",
        },
        {
          setup: (dir) => {
            const bin = join(dir, "bin");
            mkdirSync(bin);
            writeFileSync(join(bin, "gh"), `#!/bin/bash\nprintf '%s\\n' '${graphql}'\n`, {
              mode: 0o755,
            });
            writeFileSync(join(bin, "git"), '#!/bin/bash\necho "git $*"\n', { mode: 0o755 });
          },
          env: {
            PATH: `bin:${process.env.PATH}`,
            GH_TOKEN: "token",
            REPO: "owner/name",
            EVENT_NAME: "schedule",
            BASE_BRANCH: "main",
            INSTALL_GATE_WORKFLOW: "gate",
            INSTALL_GATE_CHECK: "check",
            REGEN: "runner-temp/auto-rebase-lockfile-regen.sh",
            TOOLCHAIN: "runner-temp/toolchain-versions.sh",
            DASEL_INSTALLER: "runner-temp/install-dasel.sh",
          },
        },
      );
      assert.equal(run.status, 0, run.stdout + run.stderr);
      assert.doesNotMatch(run.stdout, /skipping the lockfile-regen pass/, run.stdout + run.stderr);
      assert.doesNotMatch(run.stdout, /::error::/, run.stdout + run.stderr);
      assert.match(run.stdout, /^regen ran$/m, run.stdout + run.stderr);
    } finally {
      spawnSync("sudo", ["-n", "userdel", "lockfile-regen"]);
    }
  },
);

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
