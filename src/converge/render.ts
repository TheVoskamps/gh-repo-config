/**
 * The template render pipeline (issue #14) — `__PLACEHOLDER__` string
 * substitution plus the composite `dependabot.yml` ecosystem expansion.
 *
 * Later file-rendering slices reuse this pipeline (issue #16's CodeQL
 * payload already does; issue #25 next), so its contract is deliberately
 * small:
 *
 * - {@link renderTemplate} does whole-string `__TOKEN__` replacement of
 *   the three per-repo tokens (`__GH_ORG__`, `__GH_REPO__`,
 *   `__DEFAULT_BRANCH__`). A template with zero tokens is a valid
 *   identity render.
 * - {@link assertNoUnresolvedTokens} enforces that a **rendered
 *   template** carries no remaining `__…__` tokens; it is called on
 *   rendered templates only, never on scripts (a shell script may
 *   legitimately contain `__`-delimited words).
 * - {@link renderDependabotYml} performs the composite expansion of
 *   `__DEPENDABOT_ECOSYSTEMS__`: one rendered copy of
 *   `ecosystem-block.yml` per ecosystem {@link presentEcosystems} finds in
 *   the repo's file list, with the variant parts resolved per ecosystem
 *   *class* by {@link renderEcosystemBlock}.
 * - {@link renderPrAutomationTemplate} (issue #25) substitutes the
 *   PR-automation payload's placeholders: the three per-repo tokens
 *   {@link renderTemplate} already handles, {@link PR_AUTOMATION_CONSTANTS}
 *   (the org-agnostic contract constants), the App-identity slice
 *   ({@link PrAutomationIdentity} — per-org, defaulting to
 *   {@link DEFAULT_PR_AUTOMATION_IDENTITY}), and `__BOT_SLUG__` (per-repo,
 *   derived from the identity's `botSlug` pattern and the repo name).
 * - {@link renderAutoRebaseSchedule} replaces the `- cron:` items under a
 *   workflow template's `schedule:` key with an org's own entries, and
 *   {@link renderSweepSchedule} replaces the comment above them too.
 *
 * Org-specific content is injected through {@link OrgRenderOptions}
 * (issue #87's multi-org fanout): every field is optional, and an
 * absent field renders the baked TheVoskamps default byte-for-byte, so
 * a caller that passes nothing gets exactly the single-org output. The
 * npm directories a repo's own settings file lists are a separate
 * parameter of {@link renderDependabotYml}. The other settings that file
 * holds never pass through this module.
 */
import { quoteScalar } from "./repo-settings.js";

/**
 * Optional per-org inputs to the render pipeline. Each field defaults
 * to the value baked into this module when absent, so `{}` (or no
 * options at all) renders exactly as the single-org converger did. The
 * per-org sweeper's config file (`../config/org-config.ts`) is the
 * source of these values; this module only defines the seam.
 */
export interface OrgRenderOptions {
  /**
   * The org's named Dependabot groups (issue #88), rendered into every
   * rendered ecosystem's `groups:` map ahead of the `*-minor-and-patch`
   * and {@link ACTIONS_MAJOR_GROUP} catch-alls. Defaults to
   * {@link DEFAULT_NAMED_DEPENDABOT_GROUPS}. An empty map renders no named
   * groups at all; a group whose pattern list is empty makes the render
   * throw (see {@link renderGroupsWithExclude}).
   */
  readonly namedDependabotGroups?: NamedDependabotGroups;
  /**
   * Groups rendered into every rendered ecosystem's `groups:` map ahead
   * of the effective named groups, which they add to rather than replace.
   * They come first because Dependabot puts a dependency in the first
   * group it matches, so an added group takes a dependency a named group
   * also matches. Checked by {@link assertAdditionalDependabotGroups}.
   * Absent or empty adds none; a group whose pattern list is empty makes
   * the render throw.
   */
  readonly additionalDependabotGroups?: NamedDependabotGroups;
  /**
   * The org's PR-automation App identity (issue #89): the App the
   * rendered `auto-enable-automerge.yml` / `auto-rebase-prs.yml` /
   * `tag-on-version-merge.yml` / `version-pr.yml` run as, the org secrets
   * that carry its credentials, and the git identity its rebase commits
   * use. Defaults to {@link DEFAULT_PR_AUTOMATION_IDENTITY}. Every org
   * that runs its own PR-automation App (which is every org other than
   * the default's owner — an App's owner holds its private key) must
   * supply this.
   */
  readonly prAutomationIdentity?: PrAutomationIdentity;
  /**
   * The cron entries the rendered `auto-rebase-prs.yml` schedules on, in
   * order (see {@link renderAutoRebaseSchedule}). Absent renders the
   * template's own default entries.
   */
  readonly autoRebaseSchedule?: readonly string[];
  /**
   * The cron entries the sweeper repo's rendered `sweep.yml` schedules on,
   * in order (see {@link renderSweepSchedule}). Absent renders the asset
   * byte-for-byte. No other repo's payload reads it.
   */
  readonly sweepSchedule?: readonly string[];
  /**
   * The org's private Dependabot registries, rendered into the top-level
   * `registries:` block and into the `registries:` list of every
   * ecosystem a registry's `type` serves (see
   * {@link DEPENDABOT_REGISTRY_ECOSYSTEMS}). Absent or empty renders
   * neither.
   */
  readonly dependabotRegistries?: DependabotRegistries;
  /**
   * Dependency-name patterns Dependabot never updates: each renders as
   * an `ignore:` entry with no `update-types` in every ecosystem block,
   * and as an `exclude-patterns:` item on every group, since a grouped
   * update bypasses an ecosystem-level `ignore:`. Checked by
   * {@link assertDependabotIgnore}. Absent renders neither.
   */
  readonly dependabotIgnore?: readonly string[];
  /**
   * Dependency-name patterns the cooldown does not delay, rendered as
   * `exclude:` in every ecosystem's `cooldown:` block. The cooldown
   * otherwise delays every dependency, the packages an org publishes
   * itself included. Checked by {@link assertDependabotCooldownExclude}.
   * Absent renders no `exclude:`.
   */
  readonly dependabotCooldownExclude?: readonly string[];
}

/**
 * The App-identity slice of the PR-automation templates' placeholders
 * (issue #89): the values that name WHICH GitHub App the rendered
 * workflows act as. Each managed org registers and owns its own App, so
 * these differ per org — unlike {@link PR_AUTOMATION_CONSTANTS}, which
 * are the converger's contract with its own gates and stay fixed.
 */
export interface PrAutomationIdentity {
  /**
   * The App's slug — substitutes `__APP_NAME__`. It is also the slug the
   * sweep ensures as a bypass actor of the rulesets it converges
   * (`src/sweep.ts`), so an org's own `appName` reaches both the rendered
   * workflows and the rulesets.
   */
  readonly appName: string;
  /**
   * Secret holding the App's **Client ID** — substitutes
   * `__APP_CLIENT_ID_SECRET__`. The templates mint through
   * `actions/create-github-app-token`'s `client-id:` input, and the
   * `app-id:` input it replaces carries an upstream
   * `deprecationMessage`, so shipping `app-id:` would warn on every
   * managed repo on every run. An App's Client ID and its numeric App
   * ID are different values, so this names a secret of its own rather
   * than reusing whatever secret carries the App ID.
   *
   * Both secrets this identity names — this one and
   * {@link PrAutomationIdentity.appPrivateKeySecret} — must be
   * provisioned as ORG secrets with all-repositories visibility,
   * present in BOTH org secret stores, the Actions one and the
   * Dependabot one. The `assets/auto-enable-automerge.yml` header
   * carries the one full statement of why.
   */
  readonly appClientIdSecret: string;
  /**
   * Secret holding the App private key — substitutes
   * `__APP_PRIVATE_KEY_SECRET__`. Provisioned exactly like
   * {@link PrAutomationIdentity.appClientIdSecret}, whose doc states the
   * scope and store requirement both secrets carry.
   */
  readonly appPrivateKeySecret: string;
  /**
   * The git identity the rebase sweep commits as — substitutes
   * `__BOT_SLUG__`. This is a PATTERN, not a literal: it may carry the
   * per-repo tokens {@link renderTemplate} resolves (`__GH_ORG__`,
   * `__GH_REPO__`, `__DEFAULT_BRANCH__`), which are substituted after
   * it is spliced in. The default, `__GH_REPO__-auto-rebase[bot]`, is
   * how the historical `<repo>-auto-rebase[bot]` per-repo derivation is
   * expressed; an org whose bot identity is fixed supplies a plain
   * string with no token. `parseOrgConfig` accepts this and every other
   * identity value only when it renders with no `__…__` run for every
   * org name GitHub admits, which holds no `_`, and every repo and
   * branch name that itself holds no run — the check
   * {@link unresolvedTokenWitness} makes.
   */
  readonly botSlug: string;
}

/**
 * The default {@link PrAutomationIdentity} — the App identity baked in
 * before issue #89 made it a per-org input, carrying the same App slug
 * and the same `<repo>-auto-rebase[bot]` per-repo derivation the
 * hardcoded values had.
 */
export const DEFAULT_PR_AUTOMATION_IDENTITY: PrAutomationIdentity = {
  appName: "thevoskamps-pr-automations",
  appClientIdSecret: "AUTOMERGE_APP_CLIENT_ID",
  appPrivateKeySecret: "AUTOMERGE_APP_PRIVATE_KEY",
  botSlug: "__GH_REPO__-auto-rebase[bot]",
};

/**
 * The placeholder → value map a {@link PrAutomationIdentity} substitutes.
 * The `__BOT_SLUG__` value is the identity's pattern, still carrying any
 * per-repo tokens; {@link renderPrAutomationTemplate} resolves those in
 * its final {@link renderTemplate} pass.
 */
export function prAutomationIdentityTokens(
  identity: PrAutomationIdentity,
): Readonly<Record<string, string>> {
  return {
    __APP_NAME__: identity.appName,
    __APP_CLIENT_ID_SECRET__: identity.appClientIdSecret,
    __APP_PRIVATE_KEY_SECRET__: identity.appPrivateKeySecret,
    __BOT_SLUG__: identity.botSlug,
  };
}

/** Per-target-repo values the `__…__` tokens substitute to. */
export interface RepoContext {
  /** Owning org/user — substitutes `__GH_ORG__`. */
  readonly org: string;
  /** Repo name without owner — substitutes `__GH_REPO__`. */
  readonly repo: string;
  /** Default branch — substitutes `__DEFAULT_BRANCH__`. */
  readonly defaultBranch: string;
}

/**
 * The per-repo tokens {@link renderTemplate} resolves, keyed by the
 * {@link RepoContext} field each substitutes to, in the order it
 * substitutes them.
 */
export const REPO_CONTEXT_TOKENS: Readonly<Record<keyof RepoContext, string>> = {
  org: "__GH_ORG__",
  repo: "__GH_REPO__",
  defaultBranch: "__DEFAULT_BRANCH__",
};

/**
 * An unresolved `__…__` token, as {@link assertNoUnresolvedTokens}
 * finds it: `__` + one-or-more of `[A-Z0-9_]` + `__`. Global, for
 * `String.prototype.match`, which resets `lastIndex` on each call.
 */
export const UNRESOLVED_TOKEN_PATTERN = /__[A-Z0-9_]+__/g;

/**
 * Substitute the three per-repo tokens in a template string. Every
 * occurrence of each token is replaced (a template may carry a token
 * more than once, e.g. `__DEFAULT_BRANCH__` in both `on:` and a
 * comment). A template with none of the tokens renders to itself.
 */
export function renderTemplate(template: string, ctx: RepoContext): string {
  let rendered = template;
  for (const field of ["org", "repo", "defaultBranch"] as const) {
    rendered = rendered.split(REPO_CONTEXT_TOKENS[field]).join(ctx[field]);
  }
  return rendered;
}

/**
 * Repo and branch names that each hold no unresolved-token run but can
 * complete one with the `[A-Z0-9_]` text beside them: `-` breaks a run,
 * `Z__Q` and `_Q__Z` close one opened before them, `Q__Z` and `Z__Q_`
 * open one closed after them. A value renders clean for every repo and
 * branch name holding no run exactly when it renders clean for every
 * assignment of these.
 */
const ADVERSARIAL_NAMES = ["-", "Z__Q", "_Q__Z", "Q__Z", "Z__Q_"] as const;

/**
 * Org names standing for every name GitHub admits, which holds letters,
 * digits and hyphens and never an `_`. Holding no `_`, an org name can
 * neither open nor close a run: it breaks one, lies inside one, or
 * completes a `__GH_REPO__` or `__DEFAULT_BRANCH__` token that the later
 * substitutions resolve. `z` stands for every name holding a character
 * outside `[A-Z0-9]`, and `Z` for every name of `[A-Z0-9]` alone that
 * completes no such token. Every `_`-free piece of those two tokens is a
 * name that can complete one, and each is tried as itself.
 */
const ADVERSARIAL_ORG_NAMES: readonly string[] = [
  ...new Set([
    "z",
    "Z",
    ...[REPO_CONTEXT_TOKENS.repo, REPO_CONTEXT_TOKENS.defaultBranch].flatMap((token) =>
      token
        .split("_")
        .flatMap((segment) =>
          [...segment].flatMap((_, start) =>
            Array.from({ length: segment.length - start }, (_, i) =>
              segment.slice(start, start + i + 1),
            ),
          ),
        ),
    ),
  ]),
];

/**
 * Find a {@link RepoContext} — its org a name GitHub admits, holding no
 * `_`, and its repo and branch each holding no
 * {@link UNRESOLVED_TOKEN_PATTERN} run — under which `value` renders an
 * unresolved token, and the tokens it renders; `undefined` when `value`
 * renders clean for every such context.
 *
 * A run the value's own text does not already hold is born only where a
 * name meets the `[A-Z0-9_]` text beside it: text before the name that
 * holds `__` or ends with `_`, text after it that holds `__` or starts
 * with `_`, or a second name with only `[A-Z0-9_]` text between the
 * two. One of {@link ADVERSARIAL_NAMES} completes a run at each of
 * those for a repo or branch name, and one of
 * {@link ADVERSARIAL_ORG_NAMES} stands for each way an org name meets
 * them. A value with none of them renders a run for no name, so trying
 * every assignment of those names decides the question exactly.
 */
export function unresolvedTokenWitness(
  value: string,
): { readonly ctx: RepoContext; readonly tokens: readonly string[] } | undefined {
  for (const org of ADVERSARIAL_ORG_NAMES) {
    for (const repo of ADVERSARIAL_NAMES) {
      for (const defaultBranch of ADVERSARIAL_NAMES) {
        const ctx = { org, repo, defaultBranch };
        const tokens = renderTemplate(value, ctx).match(UNRESOLVED_TOKEN_PATTERN);
        if (tokens !== null) {
          return { ctx, tokens: [...new Set(tokens)] };
        }
      }
    }
  }
  return undefined;
}

/**
 * Assert a **rendered template** contains no unresolved `__…__` tokens.
 * Throws with the offending token names when any remain, which fails the
 * repo's converge (per the issue's "assert and fail otherwise" rule).
 *
 * The token shape mirrors the payload convention (double-underscore
 * delimited UPPER_SNAKE_CASE): `__` + one-or-more of `[A-Z0-9_]` + `__`.
 * This is only ever applied to rendered `.yml` templates — never to the
 * `.sh` scripts, which may legitimately contain `__`-delimited
 * identifiers.
 *
 * @param rendered the post-substitution template content.
 * @param label a human-readable name for the template, for the error.
 */
export function assertNoUnresolvedTokens(rendered: string, label: string): void {
  const matches = rendered.match(UNRESOLVED_TOKEN_PATTERN);
  if (matches && matches.length > 0) {
    const unique = [...new Set(matches)];
    throw new Error(
      `Template ${label} has unresolved placeholder(s) after render: ${unique.join(", ")}`,
    );
  }
}

/**
 * The label that opts a pull request out of the PR automation. The rendered
 * workflows test it and the sweep creates it on each managed repo, so both
 * read this one definition.
 */
export const DO_NOT_MERGE_LABEL = "do-not-merge";

/**
 * The fixed, org-agnostic constants the PR-automation templates
 * (`auto-enable-automerge.yml`, `auto-rebase-prs.yml`) substitute,
 * pinned by issue #25's placeholder table: merge method, do-not-merge
 * label, and the names of the gate/guard workflows and check the
 * automation keys off. These are the converger's contract with its own
 * gates — the converged standard across every managed repo in every
 * org — so nothing here is per-repo, per-org, or open to
 * interpretation, and there is deliberately no way to override them.
 *
 * No single template carries every constant: `auto-rebase-prs.yml` owns
 * the sweep-side ones and `auto-enable-automerge.yml` the
 * native-auto-merge `__MERGE_METHOD__`. `test/render.test.js` therefore
 * asserts substitution over the UNION of the two templates, and asserts
 * that union is complete — a constant used by neither template is a
 * dead entry here, not a silently-skipped assertion.
 *
 * NOT in this map: the App-identity slice (`__APP_NAME__`,
 * `__APP_CLIENT_ID_SECRET__`, `__APP_PRIVATE_KEY_SECRET__`,
 * `__BOT_SLUG__`),
 * which issue #89 split out into {@link PrAutomationIdentity} because
 * each org owns its own App; and `__DEFAULT_BRANCH__`, which is per-repo
 * (handled by {@link renderTemplate}'s `RepoContext`).
 */
export const PR_AUTOMATION_CONSTANTS: Readonly<Record<string, string>> = {
  __MERGE_METHOD__: "MERGE",
  __REST_MERGE_METHOD__: "merge",
  __DO_NOT_MERGE_LABEL__: DO_NOT_MERGE_LABEL,
  __REQUIRED_CHECK_WORKFLOW__: "no-back-merging-guard",
  __INSTALL_GATE_WORKFLOW__: "dependency-install-gate",
  // The install gate's single required-check job. It was the per-PM
  // matrix leg's check until issue #77 collapsed that workflow to one
  // job, at which point no per-PM check run exists to key on. Widening
  // the pre-filter is safe: the lockfile-regen script that consumes it
  // re-confirms the failure is a lockfile-only npm or pnpm desync before
  // it changes anything.
  __INSTALL_GATE_CHECK__: "install-gate-required",
};

/**
 * Render a PR-automation template (`auto-enable-automerge.yml`,
 * `auto-rebase-prs.yml`, `tag-on-version-merge.yml` or `version-pr.yml`):
 * substitute the fixed {@link PR_AUTOMATION_CONSTANTS}, the org's
 * {@link PrAutomationIdentity} (including its `__BOT_SLUG__` pattern),
 * and — last, so a token inside the bot-slug pattern resolves too — the
 * three tokens {@link renderTemplate} already resolves
 * (`__GH_ORG__`/`__GH_REPO__`/`__DEFAULT_BRANCH__`).
 *
 * The full surface always renders, with no conditional-drop logic: the
 * `workflow_run` trigger and the lockfile-regen pass key off the gate
 * and guard workflows `src/converge/files.ts` ships in the same
 * per-repo converger PR, so every placeholder always resolves.
 *
 * @param options per-org inputs; `prAutomationIdentity` defaults to
 *   {@link DEFAULT_PR_AUTOMATION_IDENTITY} when absent.
 */
export function renderPrAutomationTemplate(
  template: string,
  ctx: RepoContext,
  options: OrgRenderOptions = {},
): string {
  const identity = options.prAutomationIdentity ?? DEFAULT_PR_AUTOMATION_IDENTITY;
  let rendered = template;
  for (const [token, value] of Object.entries({
    ...PR_AUTOMATION_CONSTANTS,
    ...prAutomationIdentityTokens(identity),
  })) {
    rendered = rendered.split(token).join(value);
  }
  return renderTemplate(rendered, ctx);
}

/**
 * Replace the `- cron:` items under a workflow template's one
 * `schedule:` key with one `- cron: "<entry>"` line per entry, in order,
 * at the indent of the first item replaced. The run replaced is every
 * contiguous `- cron:` line starting at the first one after `schedule:`,
 * comment and blank lines between the key and that first item skipped
 * and kept; nothing reads the default entries' values.
 *
 * The key and the run are located on the template's own lines. Only then
 * is `renderRest` applied, once to the lines before the run and once to
 * the lines after it, so whatever text a value it substitutes holds, the
 * run replaced is the template's own; the entries never pass through it.
 * A caller whose token pass and {@link assertNoUnresolvedTokens} check
 * run in `renderRest` leaves each entry written as given.
 *
 * @param renderRest renders the template text around the run; defaults
 *   to returning it unchanged.
 * @throws when the template has no `schedule:` key or more than one,
 *   when no `- cron:` item follows the key, or when `schedule` is empty.
 */
export function renderAutoRebaseSchedule(
  template: string,
  schedule: readonly string[],
  renderRest: (text: string) => string = (text) => text,
): string {
  const { lines, first, end, entries } = locateSchedule("auto-rebase schedule", template, schedule);
  return spliceLines(lines, first, end, entries, renderRest);
}

/**
 * Replace the whole block under the sweeper workflow's one `schedule:`
 * key — the comment describing the default window, then the `- cron:`
 * items — with a one-line comment naming `sweep-schedule` as the source
 * and one `- cron: "<entry>"` line per entry, in order, at the indent of
 * the first item replaced. The comment goes with the items because it
 * describes the default window, which the org's entries are not.
 *
 * The asset carries no token for this: sweeper repos bootstrap from a
 * verbatim copy of it, so it must be a valid workflow unrendered.
 *
 * @param renderRest renders the text around the block, as in
 *   {@link renderAutoRebaseSchedule}; the entries never pass through it.
 * @throws as {@link renderAutoRebaseSchedule} does.
 */
export function renderSweepSchedule(
  template: string,
  schedule: readonly string[],
  renderRest: (text: string) => string = (text) => text,
): string {
  const { lines, key, end, indent, entries } = locateSchedule("sweep schedule", template, schedule);
  const comment = `${indent}# Set by \`sweep-schedule\` in gh-repo-config.json.`;
  return spliceLines(lines, key + 1, end, [comment, ...entries], renderRest);
}

/**
 * Find the `- cron:` run under a workflow template's one `schedule:` key,
 * and render the lines that replace it. `key` is the index of the key's
 * line, `first` that of the run's first item, and `end` the index just
 * past the run; comment and blank lines between the key and the first
 * item are skipped.
 *
 * @param label opens every error message, naming the schedule at fault.
 */
function locateSchedule(
  label: string,
  template: string,
  schedule: readonly string[],
): {
  readonly lines: readonly string[];
  readonly key: number;
  readonly first: number;
  readonly end: number;
  readonly indent: string;
  readonly entries: readonly string[];
} {
  if (schedule.length === 0) {
    throw new Error(`${label}: at least one cron entry is required`);
  }
  const lines = template.split("\n");
  const keys = lines.flatMap((line, i) => (/^\s*schedule:\s*(#.*)?$/.test(line) ? [i] : []));
  if (keys.length !== 1) {
    throw new Error(
      `${label}: the template must carry exactly one schedule: key, found ${keys.length}`,
    );
  }
  const key = keys[0];
  let first = key + 1;
  while (
    first < lines.length &&
    (lines[first].trim() === "" || lines[first].trimStart().startsWith("#"))
  ) {
    first++;
  }
  const cronItem = /^(\s*)- cron:/;
  const indent = cronItem.exec(lines[first] ?? "")?.[1];
  if (indent === undefined) {
    throw new Error(`${label}: the template has no - cron: item under schedule:`);
  }
  let end = first;
  while (end < lines.length && cronItem.test(lines[end])) {
    end++;
  }
  const entries = schedule.map((entry) => `${indent}- cron: ${JSON.stringify(entry)}`);
  return { lines, key, first, end, indent, entries };
}

/**
 * Join `lines` with those from `start` up to `end` replaced by
 * `replacement`, applying `renderRest` once to the text before them and
 * once to the text after. `start` is past the `schedule:` key, so at
 * least one line comes before it; an `end` past the last line means the
 * replaced lines end the template with no newline.
 */
function spliceLines(
  lines: readonly string[],
  start: number,
  end: number,
  replacement: readonly string[],
  renderRest: (text: string) => string,
): string {
  const after = end < lines.length ? [renderRest(lines.slice(end).join("\n"))] : [];
  return [renderRest(lines.slice(0, start).join("\n")), ...replacement, ...after].join("\n");
}

/**
 * Each Dependabot ecosystem the converger renders → the pattern a
 * repo-relative path matches when it is one of that ecosystem's files, or
 * `null` for the one every repo is taken to have. The keys are sorted, and
 * entries render in key order, so a render is deterministic.
 */
const ECOSYSTEM_FILES: Readonly<Record<string, RegExp | null>> = {
  bundler: /(^|\/)(Gemfile|gems\.rb|[^/]*\.gemspec)$/,
  cargo: /(^|\/)Cargo\.toml$/,
  composer: /(^|\/)composer\.json$/,
  docker: /(^|\/)([^/]*Dockerfile(\.[^/]*)?|[^/]*\.dockerfile|Containerfile)$/,
  "github-actions": null,
  gomod: /(^|\/)go\.(mod|work)$/,
  gradle: /(^|\/)build\.gradle(\.kts)?$/,
  maven: /(^|\/)pom\.xml$/,
  npm: /(^|\/)package\.json$/,
  // A requirements file is matched on its whole path, so that
  // `requirements/dev.txt` is one.
  pip: /(^|\/)(pyproject\.toml|Pipfile|setup\.(py|cfg))$|requirements.*\.(txt|in)$/s,
  terraform: /\.(tf|hcl)$/,
};

/**
 * Every Dependabot ecosystem {@link presentEcosystems} can find in a repo,
 * sorted. The list is read off the table {@link presentEcosystems} matches
 * files against, so that {@link assertAdditionalDependabotGroups} reserves
 * the catch-all group names of every ecosystem that can render.
 */
export const DEPENDABOT_ECOSYSTEMS: readonly string[] = Object.keys(ECOSYSTEM_FILES);

/**
 * Generated and vendored trees, whose files say nothing about the repo's
 * own ecosystems. `assets/dependency-pinned-gate.sh`'s `EXCLUDE_RE` holds
 * the same directories.
 */
const EXCLUDED_DIRECTORIES = /(^|\/)(node_modules|cdk\.out|\.build)\//;

/**
 * The {@link DEPENDABOT_ECOSYSTEMS} a repo has at least one file for, in
 * that order, `github-actions` always among them. Dependabot fails a run
 * for an entry whose ecosystem has no file in the repo.
 *
 * @param paths the repo's file paths, relative to its root.
 */
export function presentEcosystems(paths: readonly string[]): string[] {
  const own = paths.filter((path) => !EXCLUDED_DIRECTORIES.test(path));
  return Object.entries(ECOSYSTEM_FILES)
    .filter(([, files]) => files === null || own.some((path) => files.test(path)))
    .map(([ecosystem]) => ecosystem);
}

/**
 * A set of Dependabot private registries: registry name → its
 * Dependabot registry definition, a flat map of field name to value
 * that always carries `type`. Every value renders verbatim, a string as
 * a double-quoted scalar and a boolean as a bare YAML boolean.
 */
export type DependabotRegistries = Readonly<
  Record<string, Readonly<Record<string, string | boolean>>>
>;

/**
 * Each Dependabot registry `type` this converger accepts → the
 * ecosystems whose `updates:` block lists a registry of that type.
 */
export const DEPENDABOT_REGISTRY_ECOSYSTEMS: Readonly<Record<string, readonly string[]>> = {
  "cargo-registry": ["cargo"],
  "composer-repository": ["composer"],
  "docker-registry": ["docker"],
  "goproxy-server": ["gomod"],
  "maven-repository": ["gradle", "maven"],
  "npm-registry": ["npm"],
  "python-index": ["pip"],
  "rubygems-server": ["bundler"],
  "terraform-registry": ["terraform"],
};

/**
 * The ecosystems a registry `type` serves, or `undefined` for a type
 * that is not an own key of {@link DEPENDABOT_REGISTRY_ECOSYSTEMS}, so an
 * inherited property such as `toString` is never mistaken for one.
 */
export function dependabotRegistryEcosystems(type: unknown): readonly string[] | undefined {
  return typeof type === "string" && Object.hasOwn(DEPENDABOT_REGISTRY_ECOSYSTEMS, type)
    ? DEPENDABOT_REGISTRY_ECOSYSTEMS[type]
    : undefined;
}

/**
 * Renders one org-config string as a YAML double-quoted scalar.
 */
type QuoteScalar = (value: string) => string;

/**
 * The registry names in render order: names that are canonical
 * non-negative integers, such as `123`, first in ascending numeric
 * order, then every other name in the order the object holds it, which
 * for an object `JSON.parse` built is the org config's order.
 *
 * `Object.keys` alone does not give this order: it lists first only the
 * integer names below 2^32 − 1, and holds every larger one among the
 * other names in insertion order.
 */
function orderedRegistryNames(registries: DependabotRegistries): string[] {
  const isCanonicalInteger = (name: string): boolean => /^(0|[1-9][0-9]*)$/.test(name);
  const names = Object.keys(registries);
  // With no leading zero, a longer digit string is the larger number, so
  // length then digits compares them at any size.
  const integers = names
    .filter(isCanonicalInteger)
    .sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0));
  return [...integers, ...names.filter((name) => !isCanonicalInteger(name))];
}

/**
 * Render the value `__REGISTRIES_BLOCK__` substitutes to: a top-level
 * `registries:` map holding every registry, in the order
 * {@link orderedRegistryNames} gives. Each name, field name and string
 * value is rendered by `quote`, so a name such as `true` or `123` stays a
 * string; a boolean value renders bare. An empty set renders the empty
 * string.
 */
function renderRegistriesBlock(registries: DependabotRegistries, quote: QuoteScalar): string {
  const names = orderedRegistryNames(registries);
  if (names.length === 0) {
    return "";
  }
  const lines = ["registries:"];
  for (const name of names) {
    lines.push(`  ${quote(name)}:`);
    for (const [field, value] of Object.entries(registries[name])) {
      lines.push(
        `    ${quote(field)}: ${typeof value === "boolean" ? String(value) : quote(value)}`,
      );
    }
  }
  return lines.join("\n");
}

/**
 * The registry names whose `type` serves `ecosystem`, in the order
 * {@link orderedRegistryNames} gives.
 *
 * @throws when a registry's `type` is not one
 *   {@link DEPENDABOT_REGISTRY_ECOSYSTEMS} maps.
 */
function registriesServing(registries: DependabotRegistries, ecosystem: string): string[] {
  return orderedRegistryNames(registries).filter((name) => {
    const type = registries[name].type;
    const ecosystems = dependabotRegistryEcosystems(type);
    if (ecosystems === undefined) {
      throw new Error(
        `Dependabot registry ${JSON.stringify(name)} has an unsupported type ${JSON.stringify(type)}`,
      );
    }
    return ecosystems.includes(ecosystem);
  });
}

/**
 * A registry of named Dependabot groups: group name → the
 * `patterns:` list Dependabot matches dependencies against, in the
 * order the groups are rendered (first-match-wins, see
 * {@link DEFAULT_NAMED_DEPENDABOT_GROUPS}).
 */
export type NamedDependabotGroups = Readonly<Record<string, readonly string[]>>;

/**
 * The default registry of named Dependabot groups (issue #36):
 * lockstep/stack families whose members must move together because they
 * share a runtime compatibility contract (same-repo sub-actions/packages
 * exchanging versioned state, a framework + its plugin family, or an SDK
 * core + pinned transitives). A family split across PRs leaves its
 * members at different versions between merges: `github/codeql-action/init`
 * and `analyze` at different versions fail the required CodeQL check.
 *
 * This is org-specific content (issue #88): a different org supplies
 * its own registry through {@link OrgRenderOptions.namedDependabotGroups}
 * and this default is what renders when it does not.
 *
 * Rendered as ONE union block, identically, into every rendered
 * ecosystem's `groups:` — not scoped per ecosystem, so every managed repo
 * of an org carries the same groups.
 * A group whose patterns match nothing in a given ecosystem is inert
 * there (no PR, no error).
 *
 * Named groups cover ALL update types (a lockstep family must move
 * together on majors too, unlike the `*-minor-and-patch` catch-alls).
 * Listed before the catch-alls in the rendered `groups:` map so
 * Dependabot's first-match-wins group resolution puts a dependency that
 * matches both a named group and a catch-all into the named group.
 */
export const DEFAULT_NAMED_DEPENDABOT_GROUPS: NamedDependabotGroups = {
  "codeql-action": ["github/codeql-action/*"],
  "aws-cdk": ["aws-cdk", "aws-cdk-lib", "@aws-cdk/*", "constructs"],
  "vite-toolchain": [
    "vite",
    "@vitejs/*",
    "rollup",
    "typescript",
    "vue",
    "@vue/*",
    "@vitest/*",
    "vitest",
  ],
  "fastapi-stack": [
    "fastapi",
    "starlette",
    "pydantic",
    "pydantic-*",
    "pydantic_*",
    "uvicorn",
    "uvicorn-*",
  ],
  "sqlalchemy-stack": [
    "sqlalchemy",
    "alembic",
    "asyncpg",
    "psycopg",
    "psycopg2",
    "psycopg2-binary",
  ],
  "auth-stack": ["authlib", "python-jose", "python-jose[*]", "pyjwt", "cryptography"],
  "aws-sdk": ["boto3", "botocore", "aiobotocore", "s3transfer"],
  "test-stack": ["pytest", "pytest-*"],
};

/**
 * Render a {@link NamedDependabotGroups} registry into the multi-line
 * value `__NAMED_GROUPS_BLOCK__` substitutes to when no additional
 * groups render ahead of it. Group keys sit at the `groups:` map's key
 * indent (6 spaces under `updates:` — siblings of `*-minor-and-patch`),
 * `patterns:` at 8, list items at 10. Per the block-placeholder
 * convention ({@link renderEcosystemBlock}), the first line carries no
 * leading indent — the template's placeholder line supplies it — and
 * continuation lines carry their own absolute indent. An empty
 * registry renders the empty string. Each group gets an
 * `exclude-patterns:` list of `excludePatterns` after its patterns, and
 * none when that list is empty. Group names render bare and every
 * pattern double-quoted, through {@link renderGroupsWithExclude}.
 *
 * @throws when any group's pattern list is empty.
 */
export function renderNamedGroupsBlock(
  groups: NamedDependabotGroups,
  excludePatterns: readonly string[] = [],
): string {
  return renderGroupsWithExclude(
    groups,
    renderExcludePatternsBlock(excludePatterns, JSON.stringify),
  );
}

/**
 * Render one map of groups in the layout {@link renderNamedGroupsBlock}
 * describes, placing `exclude` after each group's patterns: an
 * `exclude-patterns:` list as {@link renderExcludePatternsBlock} renders
 * it, or the empty string for none. Each group name renders bare and
 * each pattern double-quoted. {@link renderNamedGroupsBlock} renders its
 * registry through it, and {@link renderDependabotYml} joins its output
 * for the additional and the named groups into the value
 * `__NAMED_GROUPS_BLOCK__` substitutes to.
 *
 * A group whose pattern list is empty is rejected, not rendered: the
 * only thing it could emit is a valueless `patterns:` key, which is not
 * the list shape Dependabot's parser accepts, so shipping it would break
 * updates on every repo the block reaches. Same fail-loud posture as
 * {@link assertNoUnresolvedTokens} — an org registry that carries such
 * a group is a defect in the registry, and the sweep must say so rather
 * than render it.
 *
 * @throws when any group's pattern list is empty.
 */
function renderGroupsWithExclude(groups: NamedDependabotGroups, exclude: string): string {
  const empty = Object.entries(groups)
    .filter(([, patterns]) => patterns.length === 0)
    .map(([name]) => name);
  if (empty.length > 0) {
    throw new Error(`Named Dependabot group(s) with an empty pattern list: ${empty.join(", ")}`);
  }
  return Object.entries(groups)
    .map(([name, patterns], i) => {
      const key = `${i === 0 ? "" : "      "}${name}:`;
      const items = patterns.map((p) => `          - ${JSON.stringify(p)}`);
      return [
        key,
        "        patterns:",
        ...items,
        ...(exclude === "" ? [] : [`        ${exclude}`]),
      ].join("\n");
    })
    .join("\n");
}

/**
 * Render the `exclude-patterns:` list a group's `__EXCLUDE_PATTERNS_BLOCK__`
 * substitutes to: the key with no leading indent, its items at 10
 * spaces, the indent of a group's list items, each rendered by `quote`.
 * No pattern renders the empty string.
 */
function renderExcludePatternsBlock(patterns: readonly string[], quote: QuoteScalar): string {
  if (patterns.length === 0) {
    return "";
  }
  return ["exclude-patterns:", ...patterns.map((p) => `          - ${quote(p)}`)].join("\n");
}

/**
 * Check a `dependabot-ignore` pattern list against the groups it renders
 * beside: a pattern listed twice, or one that appears verbatim in a
 * named or additional group's patterns, is rejected. Both
 * `parseOrgConfig` and {@link renderDependabotYml} run this, so a caller
 * that renders without parsing cannot emit what the parse rejects.
 *
 * @param namedGroups the effective named groups: the org's own, or
 *   {@link DEFAULT_NAMED_DEPENDABOT_GROUPS} when it sets none.
 * @param additionalGroups the org's `additional-dependabot-groups`.
 * @throws naming `dependabot-ignore` and the pattern, and for an overlap
 *   the group and the key it belongs to: `additional-dependabot-groups`,
 *   or `named-dependabot-groups` for an effective named group. A pattern
 *   in groups of both names the additional one.
 */
export function assertDependabotIgnore(
  patterns: readonly string[],
  namedGroups: NamedDependabotGroups,
  additionalGroups: NamedDependabotGroups = {},
): void {
  const groupsByKey = {
    "additional-dependabot-groups": additionalGroups,
    "named-dependabot-groups": namedGroups,
  };
  const seen = new Set<string>();
  for (const pattern of patterns) {
    if (seen.has(pattern)) {
      throw new Error(
        `org config "dependabot-ignore": pattern ${JSON.stringify(pattern)} is listed more than once`,
      );
    }
    seen.add(pattern);
    for (const [key, groups] of Object.entries(groupsByKey)) {
      for (const [group, groupPatterns] of Object.entries(groups)) {
        if (groupPatterns.includes(pattern)) {
          throw new Error(
            `org config "dependabot-ignore": pattern ${JSON.stringify(pattern)} appears in "${key}" group ${JSON.stringify(group)}`,
          );
        }
      }
    }
  }
}

/** The most patterns Dependabot accepts in a `cooldown.exclude` list. */
const MAX_COOLDOWN_EXCLUDE = 150;

/**
 * Check a `dependabot-cooldown-exclude` pattern list: it holds at least
 * one pattern and at most {@link MAX_COOLDOWN_EXCLUDE}, none empty and
 * none listed twice. The maximum is Dependabot's own. An empty list would
 * render a valueless `exclude:` key, and an empty or repeated pattern
 * excludes nothing more, so each is a mistake in the org config. Both
 * `parseOrgConfig` and {@link renderDependabotYml} run this, so a caller
 * that renders without parsing cannot emit what the parse rejects.
 *
 * @throws naming `dependabot-cooldown-exclude`, and the pattern when it is
 *   a repeat.
 */
export function assertDependabotCooldownExclude(patterns: readonly string[]): void {
  if (patterns.length === 0 || patterns.length > MAX_COOLDOWN_EXCLUDE) {
    throw new Error(
      `org config "dependabot-cooldown-exclude": must hold between 1 and ${MAX_COOLDOWN_EXCLUDE} dependency-name patterns, got ${patterns.length}`,
    );
  }
  const seen = new Set<string>();
  for (const pattern of patterns) {
    if (pattern === "") {
      throw new Error(
        'org config "dependabot-cooldown-exclude": every pattern must be a non-empty string',
      );
    }
    if (seen.has(pattern)) {
      throw new Error(
        `org config "dependabot-cooldown-exclude": pattern ${JSON.stringify(pattern)} is listed more than once`,
      );
    }
    seen.add(pattern);
  }
}

/**
 * The catch-all group for major version updates, rendered on
 * github-actions alone: a grouped update bypasses the `ignore:` entry that
 * drops major versions on every other ecosystem.
 */
const ACTIONS_MAJOR_GROUP = "github-actions-major";

/**
 * Check that no `additional-dependabot-groups` name is one another
 * rendered group uses: an effective named group, the `-minor-and-patch`
 * or `-security` catch-all of any of {@link DEPENDABOT_ECOSYSTEMS},
 * {@link ACTIONS_MAJOR_GROUP}, or another additional group. A repeated
 * name would be a duplicate key in the `groups:` map. Every ecosystem
 * counts, whichever a repo has, so a name is valid for all repos or none.
 * Both `parseOrgConfig` and {@link renderDependabotYml} run this.
 *
 * @param namedGroups the effective named groups, as in
 *   {@link assertDependabotIgnore}.
 * @param resolveName maps a configured name to the name it renders as.
 *   {@link renderDependabotYml} resolves per-repo tokens with it, so an
 *   additional name that renders as another group's name on a repo is
 *   rejected there; the default compares names as configured.
 * @throws naming `additional-dependabot-groups` and the group, by its
 *   configured name.
 */
export function assertAdditionalDependabotGroups(
  additionalGroups: NamedDependabotGroups,
  namedGroups: NamedDependabotGroups,
  resolveName: (name: string) => string = (name) => name,
): void {
  const taken = new Set([
    ...Object.keys(namedGroups).map(resolveName),
    ...DEPENDABOT_ECOSYSTEMS.flatMap((eco) => [`${eco}-minor-and-patch`, `${eco}-security`]),
    ACTIONS_MAJOR_GROUP,
  ]);
  for (const name of Object.keys(additionalGroups)) {
    const rendered = resolveName(name);
    if (taken.has(rendered)) {
      throw new Error(
        `org config "additional-dependabot-groups": group name ${JSON.stringify(name)} is already used by another rendered group`,
      );
    }
    taken.add(rendered);
  }
}

/**
 * The rendered form of {@link DEFAULT_NAMED_DEPENDABOT_GROUPS} — the
 * exact text every ecosystem block's named groups carry when neither a
 * per-org named-group registry nor a `dependabot-ignore` list is
 * supplied. Kept as an export so a caller can compare against the
 * default without re-rendering it.
 */
export const NAMED_DEPENDABOT_GROUPS: string = renderNamedGroupsBlock(
  DEFAULT_NAMED_DEPENDABOT_GROUPS,
);

/** The three ecosystem classes that drive the block-variant resolution. */
type EcosystemClass = "npm-pip" | "github-actions" | "other";

function ecosystemClass(ecosystem: string): EcosystemClass {
  if (ecosystem === "npm" || ecosystem === "pip") {
    return "npm-pip";
  }
  if (ecosystem === "github-actions") {
    return "github-actions";
  }
  return "other";
}

/**
 * Strip the leading comment block from a payload template. Both
 * `ecosystem-block.yml` and the outer `dependabot.yml` carry a leading
 * comment header that documents the placeholders; only the YAML body is
 * rendered. The body begins at the first line that is neither blank nor
 * a `#` comment.
 *
 * The source assets are ordinary text files and so end with a trailing
 * newline; a bare `split("\n")` on such a file yields a trailing empty
 * element, which would otherwise surface as an extra blank line at the
 * end of the returned body. Strip exactly one trailing newline (never
 * more — callers care whether the body genuinely ends in a blank line
 * vs. just the file's own terminator) so both {@link renderEcosystemBlock}
 * and the outer-template body it feeds render without that artifact.
 */
function stripLeadingComments(text: string): string {
  const lines = text.split("\n");
  let start = 0;
  while (start < lines.length) {
    const line = lines[start];
    if (line.trim() === "" || line.trimStart().startsWith("#")) {
      start++;
      continue;
    }
    break;
  }
  const body = lines.slice(start).join("\n");
  return body.endsWith("\n") ? body.slice(0, -1) : body;
}

/**
 * Render one ecosystem's `updates:` block from the (comment-stripped)
 * `ecosystem-block.yml` body, resolving the class-varying placeholders.
 *
 * The block placeholders (`__DIRECTORY_BLOCK__`,
 * `__VERSIONING_STRATEGY_BLOCK__`, `__COOLDOWN_BLOCK__`,
 * `__IGNORE_BLOCK__`, `__NAMED_GROUPS_BLOCK__`,
 * `__REGISTRIES_LIST_BLOCK__`, `__EXCLUDE_PATTERNS_BLOCK__`,
 * `__MAJOR_GROUP_BLOCK__`) each sit
 * alone on an indented line. The substituted value's first line carries
 * no leading indent (the template's own indent supplies it) and
 * continuation lines carry their own absolute indent. When a block is
 * empty for a class (`__VERSIONING_STRATEGY_BLOCK__` off npm/pip,
 * `__IGNORE_BLOCK__` on github-actions with no `dependabot-ignore`
 * pattern, or `__NAMED_GROUPS_BLOCK__` for an org whose named-group
 * registry is empty and that adds no group), the whole placeholder line
 * is dropped so no whitespace-only line remains.
 * `__NAMED_GROUPS_BLOCK__` renders the same `namedGroupsBlock` (already
 * rendered by {@link renderGroupsWithExclude}) into every ecosystem.
 * `__REGISTRIES_LIST_BLOCK__` renders a `registries:` list of the
 * registries serving this ecosystem, and is dropped when none does.
 * Each `__EXCLUDE_PATTERNS_BLOCK__` renders the same
 * `excludePatternsBlock` into its group, and is dropped when it is empty.
 * `__MAJOR_GROUP_BLOCK__` renders {@link ACTIONS_MAJOR_GROUP}, ending with
 * the same `excludePatternsBlock`, and is dropped off github-actions.
 * `__COOLDOWN_BLOCK__` ends with an `exclude:` list of `cooldownExclude`,
 * and carries none when that list is empty.
 * Registry names, `dependabot-ignore` patterns and `cooldownExclude`
 * patterns are rendered by `quote`. `npmDirectories`, each item already a
 * rendered scalar, is the whole `directories:` list of the npm block, and
 * touches no other.
 */
function renderEcosystemBlock(
  blockTemplate: string,
  ecosystem: string,
  ctx: RepoContext,
  namedGroupsBlock: string,
  registries: DependabotRegistries,
  ignorePatterns: readonly string[],
  excludePatternsBlock: string,
  cooldownExclude: readonly string[],
  quote: QuoteScalar,
  npmDirectories: readonly string[] | undefined,
): string {
  const cls = ecosystemClass(ecosystem);

  const serving = registriesServing(registries, ecosystem);
  const registriesListBlock =
    serving.length === 0
      ? null
      : ["registries:", ...serving.map((name) => `      - ${quote(name)}`)].join("\n");

  // __SCHEDULE_INTERVAL__: every ecosystem class runs daily. The
  // cooldown (`__COOLDOWN_BLOCK__`) is what governs which versions are
  // eligible; the schedule interval only governs how often Dependabot
  // looks, so there is no reason for github-actions to look less often.
  const scheduleInterval = "daily";

  // __DIRECTORY_BLOCK__: github-actions uses a singular fixed directory;
  // every other ecosystem uses a recursing root globstar, which a repo's
  // own list replaces on npm.
  const directories = (ecosystem === "npm" ? npmDirectories : undefined) ?? ['"**/*"'];
  const directoryBlock =
    cls === "github-actions"
      ? 'directory: "/"'
      : ["directories:", ...directories.map((d) => `      - ${d}`)].join("\n");

  // __VERSIONING_STRATEGY_BLOCK__: npm/pip only; empty (line dropped)
  // elsewhere.
  const versioningBlock = cls === "npm-pip" ? "versioning-strategy: increase" : null;

  // __COOLDOWN_BLOCK__: npm/pip get per-semver tiers; every other
  // ecosystem gets default-days only (semver tiers are rejected there).
  // `exclude:` is accepted on all of them.
  const cooldownBlock = [
    cls === "npm-pip"
      ? "cooldown:\n      semver-major-days: 14\n      semver-minor-days: 7\n      semver-patch-days: 7\n      default-days: 7"
      : "cooldown:\n      default-days: 7",
    ...(cooldownExclude.length === 0 ? [] : ["      exclude:"]),
    ...cooldownExclude.map((p) => `        - ${quote(p)}`),
  ].join("\n");

  // __IGNORE_BLOCK__: every ecosystem but github-actions ignores
  // semver-major version updates; github-actions takes them after the
  // cooldown, since an action's major release is mostly a runtime move
  // (Node.js 20 to 24) that leaves a pin on a deprecated runtime when
  // skipped. Each `dependabot-ignore` pattern follows as an entry with no
  // `update-types`, which ignores every version. Empty (line dropped) for
  // github-actions when no pattern is configured.
  const ignoreEntries = [
    ...(cls === "github-actions"
      ? []
      : [
          '      - dependency-name: "*"\n        update-types:\n          - "version-update:semver-major"',
        ]),
    ...ignorePatterns.map((p) => `      - dependency-name: ${quote(p)}`),
  ];
  const ignoreBlock = ignoreEntries.length === 0 ? null : ["ignore:", ...ignoreEntries].join("\n");

  // __MAJOR_GROUP_BLOCK__: github-actions only; empty (line dropped)
  // elsewhere.
  const majorGroupBlock =
    cls === "github-actions"
      ? [
          `${ACTIONS_MAJOR_GROUP}:`,
          "        update-types:",
          '          - "major"',
          ...(excludePatternsBlock === "" ? [] : [`        ${excludePatternsBlock}`]),
        ].join("\n")
      : null;

  const lines = blockTemplate.split("\n");
  const out: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "__VERSIONING_STRATEGY_BLOCK__") {
      // Empty-block collapse: drop the whole line when there is no value.
      if (versioningBlock !== null) {
        out.push(substituteBlockLine(line, versioningBlock));
      }
      continue;
    }
    if (trimmed === "__IGNORE_BLOCK__") {
      if (ignoreBlock !== null) {
        out.push(substituteBlockLine(line, ignoreBlock));
      }
      continue;
    }
    if (trimmed === "__EXCLUDE_PATTERNS_BLOCK__") {
      if (excludePatternsBlock !== "") {
        out.push(substituteBlockLine(line, excludePatternsBlock));
      }
      continue;
    }
    if (trimmed === "__MAJOR_GROUP_BLOCK__") {
      if (majorGroupBlock !== null) {
        out.push(substituteBlockLine(line, majorGroupBlock));
      }
      continue;
    }
    if (trimmed === "__REGISTRIES_LIST_BLOCK__") {
      if (registriesListBlock !== null) {
        out.push(substituteBlockLine(line, registriesListBlock));
      }
      continue;
    }
    if (trimmed === "__DIRECTORY_BLOCK__") {
      out.push(substituteBlockLine(line, directoryBlock));
      continue;
    }
    if (trimmed === "__COOLDOWN_BLOCK__") {
      out.push(substituteBlockLine(line, cooldownBlock));
      continue;
    }
    if (trimmed === "__NAMED_GROUPS_BLOCK__") {
      // Same empty-block collapse as the versioning strategy: an org
      // with no named or additional groups gets no whitespace-only line.
      if (namedGroupsBlock !== "") {
        out.push(substituteBlockLine(line, namedGroupsBlock));
      }
      continue;
    }
    // Scalar placeholders on ordinary lines.
    out.push(
      line
        .split("__ECOSYSTEM__")
        .join(ecosystem)
        .split("__SCHEDULE_INTERVAL__")
        .join(scheduleInterval)
        .split("__DEFAULT_BRANCH__")
        .join(ctx.defaultBranch),
    );
  }
  return out.join("\n");
}

/**
 * Replace a lone block-placeholder line with a multi-line value,
 * preserving the placeholder line's leading indent for the value's
 * first line. Continuation lines in `value` already carry their own
 * absolute indent.
 */
function substituteBlockLine(placeholderLine: string, value: string): string {
  const indent = placeholderLine.slice(
    0,
    placeholderLine.length - placeholderLine.trimStart().length,
  );
  const valueLines = value.split("\n");
  return valueLines.map((vl, i) => (i === 0 ? indent + vl : vl)).join("\n");
}

/**
 * Render the full `dependabot.yml` for a repo: expand
 * `__DEPENDABOT_ECOSYSTEMS__` in the outer template into one rendered
 * `ecosystem-block.yml` copy per ecosystem in `ecosystems`, then
 * substitute any per-repo tokens in the outer template, and assert the
 * result free of unresolved tokens (via {@link assertNoUnresolvedTokens}).
 *
 * Every registry name, field name and string value, every
 * `dependabot-ignore` and `dependabot-cooldown-exclude` pattern, and every
 * one of the repo's own npm directories, is held out of both the per-repo
 * substitution and that assertion: each renders as a placeholder that
 * neither matches, and the placeholders are replaced last, each value
 * double-quoted. So such a value renders verbatim on every repo, whatever
 * `__…__` run it holds. A named or additional group's name and patterns
 * are not held out: they pass through both, so a per-repo token in one
 * resolves per repo and any other `__…__` run fails the render.
 *
 * @param outerTemplate raw `dependabot.yml` payload (with comment header).
 * @param blockTemplate raw `ecosystem-block.yml` payload (with header).
 * @param ctx per-repo substitution values.
 * @param ecosystems the ecosystems to render an entry for, in order: the
 *   repo's {@link presentEcosystems}.
 * @param options per-org inputs; `namedDependabotGroups` defaults to
 *   {@link DEFAULT_NAMED_DEPENDABOT_GROUPS} when absent, and every other
 *   one read here to none.
 * @param npmDirectories the repo's own `directories` for the npm entry, in
 *   place of the recursive default. Absent keeps that default.
 * @throws when `dependabotIgnore` fails {@link assertDependabotIgnore},
 *   `dependabotCooldownExclude` fails
 *   {@link assertDependabotCooldownExclude}, or
 *   `additionalDependabotGroups` fails
 *   {@link assertAdditionalDependabotGroups}; when a
 *   `dependabotRegistries` entry's `type` is not one
 *   {@link DEPENDABOT_REGISTRY_ECOSYSTEMS} maps; when a named or
 *   additional group's pattern list is empty; or when a token is left
 *   unresolved.
 */
export function renderDependabotYml(
  outerTemplate: string,
  blockTemplate: string,
  ctx: RepoContext,
  ecosystems: readonly string[],
  options: OrgRenderOptions = {},
  npmDirectories?: readonly string[],
): string {
  const namedGroups = options.namedDependabotGroups ?? DEFAULT_NAMED_DEPENDABOT_GROUPS;
  const additionalGroups = options.additionalDependabotGroups ?? {};
  const groupMaps = [additionalGroups, namedGroups];
  // An index delimited by a NUL run longer than any in the text rendered
  // unheld — the templates and the group names, since a pattern renders
  // JSON-quoted and so with its NULs escaped, and no org, repo or branch
  // name GitHub admits holds a NUL — so only a placeholder matches.
  const longestNulRun = Math.max(
    0,
    ...[
      outerTemplate,
      blockTemplate,
      ...groupMaps.flatMap((groups) => Object.keys(groups)),
    ].flatMap((text) => (text.match(/\0+/g) ?? []).map((run) => run.length)),
  );
  const delimiter = "\0".repeat(longestNulRun + 1);
  const verbatim: string[] = [];
  const holdOut = (scalar: string): string => {
    verbatim.push(scalar);
    return `${delimiter}${verbatim.length - 1}${delimiter}`;
  };
  const quote: QuoteScalar = (value) => holdOut(JSON.stringify(value));
  const directories = npmDirectories?.map((directory) => holdOut(quoteScalar(directory)));
  const ignorePatterns = options.dependabotIgnore ?? [];
  assertAdditionalDependabotGroups(additionalGroups, namedGroups, (name) =>
    renderTemplate(name, ctx),
  );
  assertDependabotIgnore(ignorePatterns, namedGroups, additionalGroups);
  if (options.dependabotCooldownExclude !== undefined) {
    assertDependabotCooldownExclude(options.dependabotCooldownExclude);
  }
  const excludePatternsBlock = renderExcludePatternsBlock(ignorePatterns, quote);
  // Dependabot puts a dependency in the first group it matches, so the
  // additional groups come first. The two maps render separately because
  // one merged object would list an integer name such as `123` ahead of
  // every other, whichever map it came from.
  const namedGroupsBlock = groupMaps
    .map((groups) => renderGroupsWithExclude(groups, excludePatternsBlock))
    .filter((block) => block !== "")
    .join("\n      ");
  const registries = options.dependabotRegistries ?? {};
  const blockBody = stripLeadingComments(blockTemplate);
  const renderedBlocks = ecosystems.map((eco) =>
    renderEcosystemBlock(
      blockBody,
      eco,
      ctx,
      namedGroupsBlock,
      registries,
      ignorePatterns,
      excludePatternsBlock,
      options.dependabotCooldownExclude ?? [],
      quote,
      directories,
    ),
  );
  // Each block body already ends without a trailing newline; join with a
  // newline so the blocks concatenate cleanly under `updates:`.
  const updates = renderedBlocks.join("\n");

  // `__REGISTRIES_BLOCK__` sits alone on its line, which is dropped when
  // no registry is configured.
  const registriesBlock = renderRegistriesBlock(registries, quote);
  const outerBody = stripLeadingComments(outerTemplate)
    .split("\n")
    .flatMap((line) => {
      if (line.trim() !== "__REGISTRIES_BLOCK__") {
        return [line];
      }
      return registriesBlock === "" ? [] : [substituteBlockLine(line, registriesBlock)];
    })
    .join("\n");
  const withEcosystems = outerBody.split("__DEPENDABOT_ECOSYSTEMS__").join(updates);
  // The outer template may also carry the plain per-repo tokens.
  const rendered = renderTemplate(withEcosystems, ctx);
  assertNoUnresolvedTokens(rendered, ".github/dependabot.yml");
  const spliced = rendered.replace(
    new RegExp(`${delimiter}(\\d+)${delimiter}`, "g"),
    (_, i: string) => verbatim[Number(i)],
  );
  // Guarantee a single trailing newline.
  return spliced.endsWith("\n") ? spliced : spliced + "\n";
}
