/**
 * The file-convergence payload set (issue #14, extended by issue #16) —
 * which assets render to which target-repo paths, and how each is
 * produced.
 *
 * Issue #14 shipped the first payload set: `dependabot.yml` plus the two
 * dependency gates and the back-merge guard. Issue #16 (absorbing #17)
 * adds the CodeQL payload set — the advanced-setup workflow, its sibling
 * config, and the runtime language-detection script (+ its self-test).
 * Issue #25 adds the PR-automation payload set — the auto-merge and
 * auto-rebase workflows plus the lockfile-regen script (+ its
 * self-test), rendered via {@link renderPrAutomationTemplate} for their
 * extra fixed-constant and App-identity placeholders. The write path
 * (`writer.ts`) and the render pipeline (`render.ts`) are shared, so a
 * slice only adds entries here, not a new PR-per-concern. Issue #18 adds
 * the community/governance-files payload set — literal, verbatim
 * copies (never rendered) that seed **only when the target repo is
 * public and has no copy of its own** anywhere GitHub honors that file
 * kind (see {@link COMMUNITY_FILES} and `writer.ts`'s seed-if-absent branch);
 * issue #90 moves their content out of `assets/` and into the target
 * org's own `.github` repo, read at sweep time (see
 * {@link DesiredFilesOptions.communityFiles} and `community.ts`).
 * Issue #39 adds the `codeartifact-auth` composite action — the first
 * payload that is verbatim (no placeholders) yet lands at a bespoke
 * non-workflow path (see {@link VERBATIM_AT_PATH}). Issue #92 adds the
 * sweeper workflow — the first payload that is **conditional on which
 * repo is being converged**: it lands only on the org's sweeper repo,
 * and only when the org's `sweeper-update-policy` is not `off` (see
 * {@link SWEEPER_WORKFLOW_PATH}).
 *
 * Production modes:
 *
 * - **rendered `.yml` workflows** — the asset is a template with `__…__`
 *   placeholders; it is rendered per repo and its own text asserted
 *   free of unresolved tokens. Workflows land under `.github/workflows/`.
 * - **rendered `.yml` config at a fixed non-workflow path** — the same
 *   render + token assertion, but landing at a bespoke path (the CodeQL
 *   config lands at `.github/codeql/codeql-config.yml`, the path the
 *   workflow's `config-file:` line references), with the repo's own
 *   settings then put in the slots the asset carries
 *   (`repo-settings.ts`). `dependabot.yml` under `.github/` is the other
 *   bespoke-path rendered file, whose own render takes the ecosystems the
 *   repo has files for and the repo's npm directories.
 * - **verbatim file at a fixed non-workflow path** — shipped
 *   byte-for-byte, non-executable, at a bespoke path, because it carries
 *   nothing per-repo and so has nothing to render (see
 *   {@link VERBATIM_AT_PATH}).
 * - **`.sh` scripts** — shipped executable (mode `100755`) under
 *   `.github/scripts/`, byte-for-byte but for the repo's own settings a
 *   script carries a slot for (`repo-settings.ts`). Scripts are never
 *   token-asserted (a shell script may legitimately contain `__`-words).
 * - **verbatim community/governance files** — shipped byte-for-byte,
 *   non-executable, and — unlike every other payload above — never
 *   overwritten: they seed only when the target repo is public and has
 *   no copy of its own (see {@link DesiredFile.honoredLocations}). Also
 *   unlike every other payload, their content is not an asset of this
 *   repo: it is the target org's own, looked up in the org's `.github` repo at
 *   sweep time and passed in via
 *   {@link DesiredFilesOptions.communityFiles}. The org config and a
 *   repo's own settings only fill in parts of the other payloads.
 */
import { readAssetText } from "./assets.js";
import type { RepoConfig } from "../config/repo-config.js";
import { DEFAULT_SWEEPER_UPDATE_POLICY, type SweeperUpdatePolicy } from "../config/org-config.js";
import {
  assertNoUnresolvedTokens,
  presentEcosystems,
  renderAutoRebaseSchedule,
  renderDependabotYml,
  renderPrAutomationTemplate,
  renderSweepSchedule,
  renderTemplate,
  type OrgRenderOptions,
  type RepoContext,
} from "./render.js";
import { renderRepoSettings } from "./repo-settings.js";

/** One file the converger wants present in the target repo. */
export interface DesiredFile {
  /** Path in the target repo, relative to its root (POSIX separators). */
  readonly path: string;
  /** Full desired content. */
  readonly content: string;
  /**
   * Whether the file must be executable in the target repo. Scripts ship
   * `100755`; rendered YAML ships `100644`. A right-content-wrong-mode
   * script counts as *differing* (see `writer.ts`).
   */
  readonly executable: boolean;
  /**
   * When set, this file is a **seed-if-absent** community/governance
   * file (issue #18): the converger writes it only when the target
   * repo is public and has no copy of its own at
   * {@link DesiredFile.path} **or** at any of these other
   * basenames-locations GitHub honors for the same file kind. A target's existing copy is never overwritten, byte-
   * different or not. Every other `DesiredFile` (this field absent) is
   * converge-and-overwrite: written whenever its content/mode differs
   * from the target, per {@link DesiredFile.path} only.
   */
  readonly honoredLocations?: readonly string[];
}

/**
 * A `.sh` script: asset name (also its target basename) → it lands under
 * `.github/scripts/` executable, byte-for-byte but for the repo's own
 * settings, which {@link renderRepoSettings} puts in the slots it carries.
 */
const SCRIPTS: readonly string[] = [
  "dependency-install-gate.sh",
  "dependency-pinned-gate.sh",
  "test-dependency-pinned-gate.sh",
  "no-back-merging-guard.sh",
  "test-no-back-merging-guard.sh",
  // CodeQL runtime language-detection script + its self-test (issue #16).
  "codeql-language-present.sh",
  "test-codeql-language-present.sh",
  // PR-automation lockfile-regen script + its self-test (issue #25).
  "auto-rebase-lockfile-regen.sh",
  "test-auto-rebase-lockfile-regen.sh",
  // Shell half of the codeartifact-auth composite action + its self-test
  // (issue #39). All of the action's logic lives here so it is testable
  // without a runner; the action.yml is thin glue (see
  // {@link VERBATIM_AT_PATH}) and reaches this script relatively, via
  // `$GITHUB_ACTION_PATH/../../scripts/`.
  "codeartifact-auth.sh",
  "test-codeartifact-auth.sh",
  // Pinned dasel installer + its self-test. The install gate, the pinned
  // gate, auto-rebase-prs.yml and version-pr.yml run it ahead of
  // toolchain-versions.sh, and a repo's own CI may run it too.
  "install-dasel.sh",
  "test-install-dasel.sh",
  // Reporter of the Node, pnpm and Python versions a repo pins, for
  // workflows, buildspecs and developers alike, + its self-test. The
  // install gate, the pinned gate, auto-rebase-prs.yml and version-pr.yml
  // run it.
  "toolchain-versions.sh",
  "test-toolchain-versions.sh",
];

/**
 * A rendered `.yml` workflow: asset name (also its target basename) → it
 * renders per repo and lands under `.github/workflows/`.
 */
const RENDERED_WORKFLOWS: readonly string[] = [
  "dependency-install-gate.yml",
  "dependency-pinned-gate.yml",
  "no-back-merging-guard.yml",
  // The CodeQL advanced-setup workflow (issue #16). Carries only the
  // `__DEFAULT_BRANCH__` placeholder; its runtime detect step narrows
  // the analyzed set to the languages actually in the tracked tree
  // outside the repo's `codeql-paths-ignore` patterns (with `actions` as
  // an unconditional floor, so the set is never empty), so it ships
  // unconditionally like the guards.
  "codeql.yml",
];

/**
 * The one workflow whose `schedule:` entries
 * {@link OrgRenderOptions.autoRebaseSchedule} replaces.
 */
const AUTO_REBASE_WORKFLOW_ASSET = "auto-rebase-prs.yml";

/**
 * The workflows that run as the org's PR-automation App.
 * Rendered separately from {@link RENDERED_WORKFLOWS} because they carry
 * per-org App-identity placeholders, and some of them
 * {@link PR_AUTOMATION_CONSTANTS} (via {@link renderPrAutomationTemplate}),
 * not just the three plain per-repo tokens `renderTemplate` handles.
 */
const RENDERED_PR_AUTOMATION_WORKFLOWS: readonly string[] = [
  "auto-enable-automerge.yml",
  AUTO_REBASE_WORKFLOW_ASSET,
  // Tags a version change on the default branch. It reads the repo's
  // opt-in custom property when it runs, so it ships on every repo.
  "tag-on-version-merge.yml",
  // Opens the Version PR of a repo that uses changesets. It looks for
  // `.changeset/config.json` when it runs, so it ships on every repo.
  "version-pr.yml",
];

/**
 * The sweeper workflow's asset name (issue #92). Rendered through the
 * plain three-token {@link renderTemplate} path even though it carries
 * no placeholder today: a zero-placeholder template renders
 * byte-identical and trivially passes the unresolved-token assertion,
 * so adding a per-repo value later needs no plumbing change. Its
 * `schedule:` block is the one part an org replaces, through
 * {@link OrgRenderOptions.sweepSchedule}.
 */
const SWEEPER_WORKFLOW_ASSET = "sweeper-sweep.yml";

/**
 * Where the rendered sweeper workflow lands on the sweeper repo (issue
 * #92), and the one path {@link sweeperHumanApprovalPaths} reserves:
 * under `sweeper-update-policy: manual` a converger PR whose changed
 * files include it is opened as a draft and never merged by the sweep.
 *
 * The enforcement sites reach that rule through
 * {@link sweeperHumanApprovalPaths}, not through this constant — it is
 * exported for callers that need to address the payload itself, such as
 * the tests.
 */
export const SWEEPER_WORKFLOW_PATH = ".github/workflows/sweep.yml";

/**
 * Where {@link renderDependabotFile}'s content lands in a repo, a path
 * Dependabot reads its config from. `dependabotYmlIsCurrent` looks the
 * file up here too: a check at any other path than the one the converge
 * writes would find every repo out of date on every sweep.
 */
export const DEPENDABOT_YML_PATH = ".github/dependabot.yml";

/**
 * A rendered `.yml` asset that lands at a fixed non-workflow path (not
 * under `.github/workflows/`): the asset name maps to an explicit target
 * path. Rendered and token-asserted the same as a workflow, after which
 * {@link renderRepoSettings} puts the repo's own settings in the slots the
 * asset carries.
 *
 * The CodeQL config must land at exactly the path the workflow's
 * `config-file:` line references (`./.github/codeql/codeql-config.yml`);
 * the mapping below is the single source keeping the two consistent.
 * `dependabot.yml` is handled separately (its composite ecosystem
 * expansion is not a plain render), so it is not listed here.
 */
const RENDERED_AT_PATH: readonly { asset: string; path: string }[] = [
  { asset: "codeql-config.yml", path: ".github/codeql/codeql-config.yml" },
];

/**
 * A **verbatim** asset that lands at a fixed non-workflow path (issue
 * #39): shipped byte-for-byte and non-executable, with no render and no
 * token assertion. Distinct from {@link RENDERED_AT_PATH} because there
 * is genuinely nothing to substitute — routing a placeholder-free file
 * through the render path would advertise a per-repo variability it does
 * not have.
 *
 * Consumers call the `codeartifact-auth` composite action as
 * `uses: ./.github/actions/codeartifact-auth`, so the directory name is
 * part of its contract; the asset is stored under
 * the distinguishing flat name `codeartifact-auth-action.yml` because
 * `assets/` is a flat directory (see `assets.ts`'s `readAssetText`) and
 * a bare `action.yml` there would say nothing about which action it is.
 * The action deliberately carries no per-repo values: everything
 * repo-specific arrives at call time in its `role` input, fed from the
 * `CODEARTIFACT_ROLE` variable (org-level default, repo-level override).
 *
 * oxfmt formats each file under the nearest config above it, so the
 * config at `.github/.oxfmtrc.json` governs everything under `.github/`
 * whatever the repo's root config says, and it ignores every file there.
 * A repo's own style therefore never fails its format check on a payload
 * under `.github/`, and its formatter never rewrites one there.
 */
const VERBATIM_AT_PATH: readonly { asset: string; path: string }[] = [
  {
    asset: "codeartifact-auth-action.yml",
    path: ".github/actions/codeartifact-auth/action.yml",
  },
  { asset: "oxfmtrc.json", path: ".github/.oxfmtrc.json" },
];

/**
 * One community/governance file the converger seeds when the target repo
 * is public and has none of its own: its target path (a basename, landing
 * at repo root — also the path it is looked up under in the org's
 * `.github` repo), plus every other basename-location GitHub honors for
 * that file kind. `writer.ts`'s seed-if-absent branch skips the file
 * entirely — never overwrites — when the target already has a copy at
 * `path` **or** at any of `honoredLocations`.
 *
 * Adding a further community file (e.g. `CODE_OF_CONDUCT.md`,
 * `CONTRIBUTING.md`, `SECURITY.md`, `SUPPORT.md`, `GOVERNANCE.md`,
 * `FUNDING.yml`) is a matter of adding one entry here — no change to
 * the seeding logic in `writer.ts` or the lookup in `community.ts`; an
 * org that wants it seeded then puts its copy in its `.github` repo.
 *
 * GitHub's honored locations for these top-level community files are
 * repo root, `.github/`, and `docs/`, except `FUNDING.yml` (root and
 * `.github/` only — GitHub does not honor a `docs/FUNDING.yml`).
 */
const COMMUNITY_FILES: readonly {
  path: string;
  honoredLocations: readonly string[];
}[] = [
  {
    path: "CONTRIBUTORS",
    honoredLocations: [".github/CONTRIBUTORS", "docs/CONTRIBUTORS"],
  },
  {
    path: "LICENSE",
    honoredLocations: [".github/LICENSE", "docs/LICENSE"],
  },
  {
    path: "PATENTS",
    honoredLocations: [".github/PATENTS", "docs/PATENTS"],
  },
  {
    path: "PRIOR_ART.md",
    honoredLocations: [".github/PRIOR_ART.md", "docs/PRIOR_ART.md"],
  },
];

/**
 * The community-file paths the converger seeds, in payload order — the
 * set `community.ts` looks up in the org's `.github` repo and the only
 * keys {@link DesiredFilesOptions.communityFiles} is consulted for.
 */
export const COMMUNITY_FILE_PATHS: readonly string[] = COMMUNITY_FILES.map((f) => f.path);

/**
 * Community-file seed content by target path (issue #90): the org's own
 * copy of each {@link COMMUNITY_FILE_PATHS} entry, as found in its
 * `.github` repo. A path with no entry produces no payload — the "nothing
 * to seed" case: the org does not carry the file, or the map is the empty
 * one passed for a repo that is not public.
 */
export type CommunityFileContent = Readonly<Record<string, string>>;

/**
 * Which repo is the org's sweeper, and the org's policy for updating the
 * sweeper workflow there. Separate from {@link DesiredFilesOptions}
 * because {@link sweeperHumanApprovalPaths} and
 * {@link sweeperPolicyReleasesHold} decide the hold on a converger PR
 * without the render inputs or the community-file content. Pass them the
 * values {@link buildDesiredFiles} gets, so the hold matches the payload.
 */
export interface SweeperOptions {
  /**
   * The org's sweeper repo as `owner/repo` (issue #92), exactly as the
   * invoking workflow stated it in `GH_REPO_CONFIG_SWEEPER_REPO`. The
   * sweeper workflow is a payload for that one repo and no other, so
   * this is compared against the converging repo's own `owner/repo`.
   * Absent means no repo is the sweeper this tick and the workflow is
   * not a payload anywhere.
   */
  readonly sweeperRepo?: string;
  /**
   * The org's `sweeper-update-policy` (issue #92). `off` drops the
   * sweeper workflow from the payload set entirely; `manual` and `auto`
   * both render it, and differ only in whether the resulting PR may
   * merge unattended (see {@link sweeperHumanApprovalPaths}). Absent
   * takes {@link DEFAULT_SWEEPER_UPDATE_POLICY}, matching what the org
   * config parse applies to an absent key.
   */
  readonly sweeperUpdatePolicy?: SweeperUpdatePolicy;
}

/**
 * Everything {@link buildDesiredFiles} takes besides the per-repo
 * context: the per-org render inputs ({@link OrgRenderOptions}, each
 * with a baked default), the sweeper inputs ({@link SweeperOptions}),
 * the repo's own settings and file paths, and the community-file content,
 * which has NO baked default — its source is the target org's `.github`
 * repo, read at sweep time
 * (`community.ts`), and an absent or empty map simply seeds nothing.
 */
export interface DesiredFilesOptions extends OrgRenderOptions, SweeperOptions {
  /**
   * Every file path in the converging repo, relative to its root. They
   * decide which ecosystems `dependabot.yml` has an entry for
   * ({@link presentEcosystems}). Absent reads as a repo with no files.
   */
  readonly repoPaths?: readonly string[];
  /**
   * The org's community-file content by path (issue #90). Only the
   * paths in {@link COMMUNITY_FILE_PATHS} are consulted; a path absent
   * from the map yields no `DesiredFile`. Absent altogether means no
   * community file is seeded on this pass. {@link buildDesiredFiles} does
   * not know the repo's visibility, so for a repo that is not public the
   * caller passes an empty map.
   */
  readonly communityFiles?: CommunityFileContent;
  /**
   * The converging repo's own settings, so they differ between repos of an
   * org. Absent, or with a key absent, the files that key governs are the
   * standard payload. `requiredChecks` governs none.
   */
  readonly repoConfig?: RepoConfig;
}

/**
 * Whether the repo being converged gets the sweeper workflow: it must
 * be the repo named by `sweeperRepo`, and the policy must not be `off`.
 *
 * The `gh-repo-config.json` the workflow reads is org-owned content and
 * is deliberately absent from every payload under every policy — this
 * decides the workflow only.
 */
function shipsSweeperWorkflow(ctx: RepoContext, options: DesiredFilesOptions): boolean {
  const policy = options.sweeperUpdatePolicy ?? DEFAULT_SWEEPER_UPDATE_POLICY;
  if (policy === "off") {
    return false;
  }
  return options.sweeperRepo === `${ctx.org}/${ctx.repo}`;
}

/**
 * The paths a given repo's converger PRs must not reach the default
 * branch over without a human (issue #92) — the enforcement half of
 * `sweeper-update-policy`.
 *
 * Only the sweeper repo has any, and only under `manual`: the sweeper
 * workflow is where the attestation verify and the version pin live, so
 * letting the converger both render it and land it would let one
 * compromised release rewrite the org's trust anchor unattended. Under
 * `auto` the org has accepted that loop, and under `off` the workflow is
 * not a payload at all — neither reserves anything.
 *
 * The one definition both enforcement sites read: `writer.ts` opens (or
 * converts) the PR as a **draft** when it touches one of these paths,
 * and `sweep.ts` hands the same list to the merge pass, which settles
 * such a PR as `awaiting-human`. Draft state is what makes the hold
 * independent of any workflow's cooperation — a draft PR cannot be
 * REST-merged and cannot have GitHub's native auto-merge enabled — so
 * the reservation holds even on a first-tick sweeper repo where no
 * `protect-main` ruleset exists yet.
 *
 * A sweeper-repo PR that bundles the anchor with other payload changes
 * waits for the human as a whole. That is intended: those changes then
 * ride the same human-reviewed approval rather than a lower bar.
 */
export function sweeperHumanApprovalPaths(
  org: string,
  repo: string,
  options: SweeperOptions,
): readonly string[] {
  // Default the policy exactly as `shipsSweeperWorkflow` does, so the
  // render half and the hold half of one policy can never disagree about
  // what an absent key means: rendering the anchor while letting it
  // merge unattended is the loop the policy exists to break.
  const policy = options.sweeperUpdatePolicy ?? DEFAULT_SWEEPER_UPDATE_POLICY;
  if (policy !== "manual") {
    return [];
  }
  return options.sweeperRepo === `${org}/${repo}` ? [SWEEPER_WORKFLOW_PATH] : [];
}

/**
 * Whether a draft converger PR on this repo must be converted back to
 * ready-for-review (issue #92) — the release of the hold
 * {@link sweeperHumanApprovalPaths} states, and the other half of one
 * policy for the same reason those two halves live together here.
 *
 * The predicate is "this repo's policy no longer reserves the anchor
 * path", not "the policy is `auto`": on the sweeper repo both `auto`
 * (the org saying its converger PRs merge when green like any other)
 * and `off` (the anchor is not a payload at all) release it. A draft
 * left by an earlier `manual` tick is then a hold the sweep itself
 * placed and whose justification is gone, and only the sweep can lift
 * it — nothing else ever marks a converger PR ready. Without the
 * release, `manual`→`auto` would strand the sweeper repo's own trust
 * anchor as a draft forever, and `manual`→`off` would leave the sweep's
 * own litter blocking every later payload change on the same branch.
 *
 * The release rides on the tree the calling tick converges the work
 * branch to, and must keep doing so: under `off` the work branch stops
 * carrying the anchor only once it holds that tree on the default head,
 * whether a fresh commit reset it there or it already held it, so
 * marking a PR ready before then would offer an unattended merge exactly
 * the anchor the org just switched off. A tick with no diff against the
 * default branch builds no such tree, and closes the PR instead.
 *
 * The consequence a human must know: on the sweeper repo under `auto`
 * or `off`, hand-drafting a converger PR does not hold it — the next
 * tick with a diff marks it ready again. Holding one means flipping the
 * policy back to `manual`.
 */
export function sweeperPolicyReleasesHold(
  org: string,
  repo: string,
  options: SweeperOptions,
): boolean {
  const policy = options.sweeperUpdatePolicy ?? DEFAULT_SWEEPER_UPDATE_POLICY;
  if (policy === "manual") {
    return false;
  }
  return options.sweeperRepo === `${org}/${repo}`;
}

/**
 * Render a repo's `dependabot.yml`, the file {@link buildDesiredFiles}
 * emits at {@link DEPENDABOT_YML_PATH}. The render asserts its own
 * templates resolved: an org-config value or one of the repo's npm
 * directories, passed through verbatim, may hold a `__…__` run.
 *
 * @throws when {@link renderDependabotYml} does.
 */
export function renderDependabotFile(ctx: RepoContext, options: DesiredFilesOptions): string {
  return renderDependabotYml(
    readAssetText("dependabot.yml"),
    readAssetText("ecosystem-block.yml"),
    ctx,
    presentEcosystems(options.repoPaths ?? []),
    options,
    options.repoConfig?.dependabotNpmDirectories,
  );
}

/**
 * Build the full set of files the converger wants present in a target
 * repo, for the given per-repo context. Each rendered template's own
 * text is asserted free of unresolved tokens (an unresolved token
 * throws, failing the repo's converge), while an org-config value or a
 * repo setting it renders verbatim may still hold a `__…__` run; scripts
 * ship as they are but for the repo's settings.
 *
 * The returned list is stable-ordered (dependabot, then workflows, then
 * the sweeper workflow when this repo is the sweeper, then
 * rendered-at-path config, then verbatim-at-path files, then scripts,
 * then community files, each in declaration order) so a diff / commit is
 * deterministic.
 *
 * @param ctx the per-repo substitution values.
 * @param options the per-org inputs and the repo's own settings and file
 *   paths, which default to none:
 *   the render inputs pass through to the render pipeline, every one
 *   optional with a baked default, so omitting them yields the
 *   single-org rendered payload byte-for-byte; `communityFiles` is the
 *   org's own seed content and has no default — omit it and no
 *   community file is emitted.
 */
export function buildDesiredFiles(
  ctx: RepoContext,
  options: DesiredFilesOptions = {},
): DesiredFile[] {
  const files: DesiredFile[] = [];
  const repoConfig = options.repoConfig ?? {};

  // dependabot.yml — composite ecosystem expansion under .github/.
  files.push({
    path: DEPENDABOT_YML_PATH,
    content: renderDependabotFile(ctx, options),
    executable: false,
  });

  // Rendered workflows under .github/workflows/.
  for (const name of RENDERED_WORKFLOWS) {
    const rendered = renderTemplate(readAssetText(name), ctx);
    assertNoUnresolvedTokens(rendered, `.github/workflows/${name}`);
    files.push({
      path: `.github/workflows/${name}`,
      content: rendered,
      executable: false,
    });
  }

  // PR-automation workflows under .github/workflows/ (issue #25):
  // extra fixed-constant + per-org App-identity substitution via
  // renderPrAutomationTemplate, not the plain three-token render.
  // auto-rebase-prs.yml takes the org's own schedule entries, when it
  // sets any. The cron run is located on the raw template, and the token
  // pass and its assertion render only the text around it, so the run
  // replaced is the template's own whatever an identity value holds, and
  // an entry renders as the org wrote it, whatever `__…__` run it holds.
  for (const name of RENDERED_PR_AUTOMATION_WORKFLOWS) {
    const render = (text: string): string => {
      const rendered = renderPrAutomationTemplate(text, ctx, options);
      assertNoUnresolvedTokens(rendered, `.github/workflows/${name}`);
      return rendered;
    };
    const template = readAssetText(name);
    const content =
      name === AUTO_REBASE_WORKFLOW_ASSET && options.autoRebaseSchedule !== undefined
        ? renderAutoRebaseSchedule(template, options.autoRebaseSchedule, render)
        : render(template);
    files.push({
      path: `.github/workflows/${name}`,
      content,
      executable: false,
    });
  }

  // The sweeper workflow (issue #92): a payload for the org's sweeper
  // repo only, and only when the policy is `manual` or `auto`. It takes
  // the org's own schedule entries, when it sets any, held out of the
  // token pass as auto-rebase-prs.yml's are.
  if (shipsSweeperWorkflow(ctx, options)) {
    const render = (text: string): string => {
      const rendered = renderTemplate(text, ctx);
      assertNoUnresolvedTokens(rendered, SWEEPER_WORKFLOW_PATH);
      return rendered;
    };
    const template = readAssetText(SWEEPER_WORKFLOW_ASSET);
    files.push({
      path: SWEEPER_WORKFLOW_PATH,
      content:
        options.sweepSchedule !== undefined
          ? renderSweepSchedule(template, options.sweepSchedule, render)
          : render(template),
      executable: false,
    });
  }

  // Rendered config/YAML at fixed non-workflow paths (e.g. the CodeQL
  // config at .github/codeql/codeql-config.yml — the path the CodeQL
  // workflow's config-file: line references). The repo's settings go in
  // after the token pass and its assertion, so a setting renders as the
  // repo wrote it, whatever `__…__` run it holds.
  for (const { asset, path } of RENDERED_AT_PATH) {
    const rendered = renderTemplate(readAssetText(asset), ctx);
    assertNoUnresolvedTokens(rendered, path);
    files.push({
      path,
      content: renderRepoSettings(asset, rendered, repoConfig),
      executable: false,
    });
  }

  // Verbatim files at fixed non-workflow paths (e.g. the codeartifact-auth
  // composite action at .github/actions/codeartifact-auth/action.yml —
  // the exact path its `uses: ./.github/actions/codeartifact-auth`
  // callers reference). No render, nothing per-repo to substitute.
  for (const { asset, path } of VERBATIM_AT_PATH) {
    files.push({ path, content: readAssetText(asset), executable: false });
  }

  // Scripts under .github/scripts/, executable.
  for (const name of SCRIPTS) {
    files.push({
      path: `.github/scripts/${name}`,
      content: renderRepoSettings(name, readAssetText(name), repoConfig),
      executable: true,
    });
  }

  // Verbatim community/governance files (issue #18): seed-if-absent,
  // never rendered, never overwritten. Content is the org's own (issue
  // #90); a file the org does not carry is silently not a payload.
  for (const { path, honoredLocations } of COMMUNITY_FILES) {
    const content = options.communityFiles?.[path];
    if (content === undefined) {
      continue;
    }
    files.push({ path, content, executable: false, honoredLocations });
  }

  return files;
}
