/**
 * The `protect-main` ruleset convergence step (issue #16). Pure API
 * mutation — no files, no PR. Creates or converges (in place) the
 * repo-level `protect-main` ruleset to the canonical shape carried in
 * `assets/protect-main-ruleset.json`, plus the `required-checks` of the
 * repo's own settings file, or defers (and deletes the repo copy) when an
 * org-level ruleset already governs the default branch.
 *
 * The decision logic (build the desired body, detect an org ruleset,
 * semantic-compare desired vs existing) is factored into pure functions
 * so the sweep's unit tests can exercise create / update / unchanged /
 * org-governed / bypass-union / code_quality-retry without a live API.
 * {@link convergeProtectMainRuleset} is the thin I/O orchestration on
 * top.
 *
 * Also the `protect-automerge-branches` ruleset, which lets only the Apps
 * that own the branches whose pull requests merge unattended create or push
 * to them ({@link convergeProtectAutomergeBranches}).
 */
import { readAssetText } from "./assets.js";
import type {
  BypassActor,
  ExistingRuleset,
  RulesetBody,
  RulesetRule,
  RulesetSummary,
  RulesetsClient,
} from "../github/rulesets.js";

/** The name of the default-branch ruleset this converger owns. */
export const RULESET_NAME = "protect-main";

/**
 * The name of the ruleset this converger owns on the automated-merge
 * branches. A repo's existing copy is found by this name alone, so it must
 * equal the `name` in `assets/protect-automerge-branches-ruleset.json`: a
 * copy created under another name would never be found again.
 */
export const AUTOMERGE_RULESET_NAME = "protect-automerge-branches";

/** GitHub's symbolic ref for a repo's default branch. */
const DEFAULT_BRANCH_SYMBOLIC = "~DEFAULT_BRANCH";

/** How one repo's ruleset convergence settled. */
export type RulesetOutcome =
  | "created"
  | "updated"
  | "unchanged"
  /** An org-level ruleset governs the default branch; repo copy deleted/deferred. */
  | "org-governed";

/** Full result of converging one of a repo's rulesets. */
export interface RulesetConvergeResult {
  readonly outcome: RulesetOutcome;
  /** For `updated`: the field names that differed. */
  readonly changedFields?: readonly string[];
  /** Apps that could not be resolved to an installed app_id (omitted from bypass). */
  readonly uninstalledApps?: readonly string[];
  /** Set when the `code_quality` rule was dropped after a 422. */
  readonly codeQualitySkipped?: boolean;
  /** Human-readable notes (e.g. org-governed rationale, deleted repo copy). */
  readonly reason?: string;
}

/** An App to ensure as a `pull_request` bypass actor, by slug. */
export interface AppBypass {
  readonly slug: string;
  /** The resolved app_id, or `undefined` when the App is not installed. */
  readonly appId: number | undefined;
}

/**
 * Read the canonical ruleset shape from `assets/protect-main-ruleset.json`
 * and specialize it for one repo: resolve `~DEFAULT_BRANCH` (kept
 * symbolic so the ruleset follows a default-branch rename), union the
 * App bypass actors onto the template's admin entry, and require the
 * repo's own checks after the template's.
 *
 * The template already carries the admin PR-only entry and the four
 * required aggregator checks; this only augments the bypass list with the
 * resolved Apps (each `{ app_id, "Integration", "pull_request" }`) and the
 * check list with `requiredChecks`. An App whose `appId` is `undefined`
 * (not installed) is omitted.
 *
 * @param requiredChecks the repo's own check names. They only ever add to
 *   the template's: one the template lists already is not repeated.
 */
export function buildDesiredRuleset(
  appBypass: readonly AppBypass[],
  requiredChecks: readonly string[] = [],
): RulesetBody {
  const template = JSON.parse(readAssetText("protect-main-ruleset.json")) as RulesetBody;
  const appActors: BypassActor[] = appBypass
    .filter((a): a is AppBypass & { appId: number } => a.appId !== undefined)
    .map((a) => ({
      actor_id: a.appId,
      actor_type: "Integration",
      bypass_mode: "pull_request",
    }));
  return {
    ...template,
    bypass_actors: [...template.bypass_actors, ...appActors],
    rules: template.rules.map((rule) =>
      rule.type === "required_status_checks" ? withRequiredChecks(rule, requiredChecks) : rule,
    ),
  };
}

/** The checks a `required_status_checks` rule requires. */
function ruleChecks(rule: RulesetRule | undefined): readonly { readonly context: string }[] {
  return (
    (rule?.parameters?.required_status_checks as readonly { context: string }[] | undefined) ?? []
  );
}

/** `rule` also requiring each of `names` it does not require already, once. */
function withRequiredChecks(rule: RulesetRule, names: readonly string[]): RulesetRule {
  const checks = ruleChecks(rule);
  const required = new Set(checks.map((check) => check.context));
  const added = [...new Set(names)].filter((name) => !required.has(name));
  return {
    ...rule,
    parameters: {
      ...rule.parameters,
      required_status_checks: [...checks, ...added.map((context) => ({ context }))],
    },
  };
}

/**
 * A canonical, order-independent key for a bypass actor: an App is keyed
 * by its `app_id` under `actor_type: Integration`; every other actor by
 * `actor_id`. Includes `bypass_mode` so a mode change is a difference.
 */
function bypassKey(actor: BypassActor): string {
  return `${actor.actor_type}:${actor.actor_id}:${actor.bypass_mode}`;
}

/**
 * Union the desired bypass actors onto the existing ones: preserve every
 * actor the repo already has, and ensure each desired actor is present.
 * Never drops an existing actor (clearing a bypass is an operator
 * posture change). Returns `existing ∪ desired` de-duplicated by
 * {@link bypassKey}.
 */
export function unionBypassActors(
  existing: readonly BypassActor[],
  desired: readonly BypassActor[],
): BypassActor[] {
  const seen = new Set<string>();
  const out: BypassActor[] = [];
  for (const actor of [...existing, ...desired]) {
    const key = bypassKey(actor);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(actor);
    }
  }
  return out;
}

/**
 * Whether an active org-sourced branch ruleset governs the repo's
 * default branch. "Governs" = an `active`, `source_type: "Organization"`,
 * `target: "branch"` ruleset is present in the repo's inherited ruleset
 * list. The list endpoint already resolves ref-name conditions to the
 * repo (an org ruleset only appears here when its include-minus-exclude
 * conditions cover this repo), so an inherited org **branch** ruleset's
 * presence is itself the "covers the default branch" signal — but the
 * list is NOT filtered by target type, so an org-level `tag` or `push`
 * ruleset also appears here and must be excluded explicitly, or it would
 * be misclassified as governing and cause the converger to delete the
 * repo-level `protect-main` branch ruleset. `enforcement` is required to
 * be exactly `"active"` (not merely absent) since the live list summary
 * always carries the field — an `undefined` fallback would over-match a
 * response shape that doesn't occur in practice.
 */
export function orgRulesetGoverns(rulesets: readonly RulesetSummary[]): boolean {
  return rulesets.some(
    (r) => r.source_type === "Organization" && r.target === "branch" && r.enforcement === "active",
  );
}

/** The `required_status_checks` context set of a ruleset body, or empty. */
function requiredContexts(body: RulesetBody): Set<string> {
  return new Set(ruleChecks(findRule(body, "required_status_checks")).map((c) => c.context));
}

/** The set of rule types present in a ruleset body. */
function ruleTypes(body: RulesetBody): Set<string> {
  return new Set(body.rules.map((r) => r.type));
}

function setEquals(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) {
    return false;
  }
  for (const v of a) {
    if (!b.has(v)) {
      return false;
    }
  }
  return true;
}

/** Find a rule of a given type in a body's `rules` array, or `undefined`. */
function findRule(body: RulesetBody, type: string): RulesetRule | undefined {
  return body.rules.find((r) => r.type === type);
}

/**
 * Deep-equal on plain JSON-shaped values (objects/arrays/primitives) —
 * sufficient for comparing rule `parameters` sub-fields, which are all
 * plain JSON from the REST API. Not a general-purpose deep-equal (no
 * `Map`/`Set`/cyclic handling), which the ruleset parameter shapes never
 * need.
 */
function jsonEquals(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }
  if (typeof a !== typeof b || a === null || b === null) {
    return a === b;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    return a.every((v, i) => jsonEquals(v, b[i]));
  }
  if (typeof a === "object" && typeof b === "object") {
    const aKeys = Object.keys(a as Record<string, unknown>);
    const bKeys = Object.keys(b as Record<string, unknown>);
    if (aKeys.length !== bKeys.length) {
      return false;
    }
    return aKeys.every((k) =>
      jsonEquals((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
    );
  }
  return false;
}

/**
 * Compare one named field of two rules' `parameters`, appending
 * `<type>.<field>` to `changed` when it differs. Both `desired` and
 * `existing` are the full rule (or `undefined` if the side lacks the
 * rule entirely) — the caller only invokes this when both sides carry
 * the rule, so a missing rule never reports a spurious parameter diff
 * (see the `code_quality`-absent-on-server case).
 */
function compareRuleParam(
  changed: string[],
  desired: RulesetRule,
  existing: RulesetRule,
  field: string,
): void {
  const desiredValue = desired.parameters?.[field];
  const existingValue = existing.parameters?.[field];
  if (!jsonEquals(desiredValue, existingValue)) {
    changed.push(`${desired.type}.${field}`);
  }
}

/**
 * Compare **every** parameter the canonical `desired` rule carries
 * against the `existing` (server) rule, appending `<type>.<field>` to
 * `changed` for each that differs.
 *
 * This is the single mechanism by which rule parameters are governed:
 * the canonical asset's own key set *is* the compare set, so adding a
 * parameter to a rule in `assets/protect-main-ruleset.json` puts it
 * under comparison with no edit here. The server's keys are never
 * iterated — a key the asset does not model can never be set by the
 * canonical PUT, so reporting it would churn forever with no way to
 * converge.
 *
 * `skipKeys` names canonical keys compared elsewhere under different
 * semantics — the caller passes this rule type's entry from
 * {@link PARAM_COMPARE_SKIPS}, which documents the single case.
 */
function compareRuleParams(
  changed: string[],
  desired: RulesetRule,
  existing: RulesetRule,
  skipKeys: readonly string[] = [],
): void {
  for (const field of Object.keys(desired.parameters ?? {})) {
    if (skipKeys.includes(field)) {
      continue;
    }
    compareRuleParam(changed, desired, existing, field);
  }
}

/**
 * Canonical parameter keys that are compared elsewhere under different
 * semantics, keyed by the rule type that carries them. Keyed by rule
 * type (rather than a flat key list) so the parameter compare can stay
 * one uniform loop over whatever rules the canonical asset carries.
 *
 * There is exactly one entry: `required_status_checks`'s own
 * `required_status_checks` list, compared as a context-name set by
 * {@link requiredContexts} so the server-supplied `integration_id`
 * inside each entry is ignored. A direct compare would report that
 * response-only field as permanent drift.
 */
const PARAM_COMPARE_SKIPS: Readonly<Record<string, readonly string[]>> = {
  required_status_checks: ["required_status_checks"],
};

/**
 * Whether the existing `ref_name.include` is already converged for the
 * given default branch. Converged when it contains the symbolic
 * `~DEFAULT_BRANCH` or the concrete `refs/heads/<default>` (a superset is
 * fine — the reference repo stores both). Do not re-PUT merely to strip a
 * redundant concrete entry; that churn is a spurious write.
 */
function refNameConverged(existing: readonly string[], defaultBranch: string): boolean {
  const concrete = `refs/heads/${defaultBranch}`;
  return existing.includes(DEFAULT_BRANCH_SYMBOLIC) || existing.includes(concrete);
}

/** Result of {@link rulesetSemanticDiff}: the drift to correct. */
export interface RulesetSemanticDiffResult {
  /** Field names that differ after normalization — drives the PUT. */
  readonly changed: string[];
}

/**
 * Semantic diff of the desired ruleset against an existing one — the
 * field names that differ after normalization (empty when converged).
 *
 * **Posture: canonical-authoritative.** The converger's purpose is to
 * guarantee the canonical ruleset (as carried in
 * `assets/protect-main-ruleset.json`, plus the checks the repo's own
 * settings file requires) on every managed repo. A repo's
 * existing ruleset state is not operator intent to preserve — it is
 * exactly the variance this converger exists to eliminate. The single
 * deliberate exception is bypass actors (see below); every other field,
 * including rule parameters, is compared against the canonical shape
 * and any difference is reported as drift, to be corrected by the
 * existing PUT of the canonical body. There are no preservation
 * heuristics beyond what issue #16 §3 specifies.
 *
 * Normalizes per the issue's compare rules:
 *
 * - `ref_name.include`: converged when it contains `~DEFAULT_BRANCH` (or
 *   the concrete `refs/heads/<default>`), superset ok.
 * - `ref_name.exclude`: compared directly against the canonical value
 *   (`[]`) — any non-empty exclude is drift.
 * - required checks: the `context` set compared by name only (ignore
 *   `integration_id`).
 * - rule parameters: for every rule the canonical body carries, every
 *   parameter key that rule carries is compared directly against the
 *   canonical value (exact compare — no union or preservation of e.g.
 *   extra `code_scanning` tools). A rule the *server* lacks is skipped
 *   entirely, so a `code_quality` rule absent on the server (e.g. after
 *   a prior 422-retry drop) yields no parameter diff and the existing
 *   `codeQualitySkipped` retry path is unaffected.
 * - bypass actors: converged when the existing set **contains** every
 *   desired actor (set-containment on the `(actor_id/app_id, actor_type,
 *   bypass_mode)` tuple) — the one deliberate preservation surface
 *   (issue #16 §3.4): an operator's own extra bypass actors are never
 *   reported as drift.
 * - rule types compared as an exact set — an extra rule type on the
 *   server is drift, and the canonical PUT strips it.
 * - enforcement compared directly.
 *
 * **Only what the asset carries.** The parameter compare is one
 * mechanism driven end-to-end by the canonical body: one loop over
 * *every rule* `desired` carries, each running
 * {@link compareRuleParams} over that rule's *own* parameter keys. So
 * both a parameter added to an existing rule and a whole rule added to
 * `assets/protect-main-ruleset.json` come under comparison with no edit
 * here. Neither the server's rules nor its parameter keys are ever
 * iterated. The one subtraction is {@link PARAM_COMPARE_SKIPS}, whose
 * single entry is `required_status_checks`'s own
 * `required_status_checks` list, compared above as a context-name set
 * so the server-supplied `integration_id` inside each entry is ignored.
 * Do not reintroduce a hardcoded rule-name or parameter-name list here:
 * whatever such a list missed would silently go uncompared.
 * `test/ruleset.test.js` derives its expectations from the asset and
 * pins the added-parameter and added-rule cases, to catch exactly that.
 *
 * A parameter key the canonical asset does not model — e.g. a
 * GitHub-supplied `pull_request.dismissal_restriction` default — is,
 * by the converger's own contract, deliberately ungoverned: the
 * canonical PUT could never set a key it has no concept of, so such a
 * key is neither drift nor a warning. GitHub adds rule parameters over
 * time, so surfacing them would produce a channel with content on every
 * repo on every tick, forever, and nothing an operator could act on
 * from a log line. Do not reintroduce a pass over the server's rules or
 * their parameter keys, value-aware or otherwise.
 *
 * @param desired the desired body (bypass actors already unioned in).
 * @param existing the ruleset read from the server.
 * @param defaultBranch the repo's default branch, for the ref-name compare.
 */
export function rulesetSemanticDiff(
  desired: RulesetBody,
  existing: ExistingRuleset,
  defaultBranch: string,
): RulesetSemanticDiffResult {
  const changed: string[] = [];

  if (existing.enforcement !== desired.enforcement) {
    changed.push("enforcement");
  }

  if (!refNameConverged(existing.conditions.ref_name.include, defaultBranch)) {
    changed.push("conditions.ref_name.include");
  }

  if (!jsonEquals(existing.conditions.ref_name.exclude, desired.conditions.ref_name.exclude)) {
    changed.push("conditions.ref_name.exclude");
  }

  // Bypass actors: converged when existing contains every desired actor.
  // Deliberate preservation surface — an operator's extra actors are
  // never reported as drift (issue #16 §3.4).
  const existingKeys = new Set(existing.bypass_actors.map(bypassKey));
  const missingActor = desired.bypass_actors.some((a) => !existingKeys.has(bypassKey(a)));
  if (missingActor) {
    changed.push("bypass_actors");
  }

  if (!setEquals(ruleTypes(desired), ruleTypes(existing))) {
    changed.push("rules");
  }

  if (!setEquals(requiredContexts(desired), requiredContexts(existing))) {
    changed.push("required_status_checks");
  }

  // Rule parameters, checked against the canonical shape. The rules
  // themselves come from the canonical body — adding a rule to
  // `assets/protect-main-ruleset.json` puts its parameters under
  // comparison with no edit here — and a rule the *server* lacks is
  // skipped entirely. That skip is what keeps a `code_quality` rule
  // dropped by a prior 422 retry from producing a parameter diff of its
  // own; the missing rule is already reported by the rule-types set
  // compare above as `rules` drift. A canonical rule carrying no
  // parameters at all (`deletion`, `non_fast_forward`) iterates an
  // empty key set and is harmless.
  for (const desiredRule of desired.rules) {
    const existingRule = findRule(existing, desiredRule.type);
    if (!existingRule) {
      continue;
    }
    compareRuleParams(
      changed,
      desiredRule,
      existingRule,
      PARAM_COMPARE_SKIPS[desiredRule.type] ?? [],
    );
  }

  return { changed };
}

/** Return a copy of a ruleset body with the `code_quality` rule dropped. */
function withoutCodeQuality(body: RulesetBody): RulesetBody {
  return { ...body, rules: body.rules.filter((r) => r.type !== "code_quality") };
}

/**
 * Whether a body carries a `code_quality` rule (so the caller knows a
 * `code-quality-422` retry is applicable at all).
 */
function hasCodeQuality(rules: readonly RulesetRule[]): boolean {
  return rules.some((r) => r.type === "code_quality");
}

/**
 * Converge one repo's `protect-main` ruleset.
 *
 * Flow:
 * 1. List rulesets. If an active org ruleset governs the default branch,
 *    delete the repo-level `protect-main` copy (if any) and defer.
 * 2. Otherwise build the desired body (default-branch-resolved + App
 *    bypass union + the repo's own required checks), read any existing repo `protect-main`, semantic-
 *    compare, and create / update / report-unchanged.
 * 3. A `code_quality`-attributable 422 on the write is retried once with
 *    that rule dropped, then reported as `codeQualitySkipped`.
 *
 * @param client the rulesets client (already authenticated).
 * @param owner the target repo's owner (org/user).
 * @param repo the target repo's name (without owner).
 * @param defaultBranch the repo's default branch (for the ref-name compare).
 * @param appBypass the Apps to ensure as `pull_request` bypass actors
 *   (each with its resolved app_id, or `undefined` when not installed).
 * @param dryRun when `true`, decide and report without writing.
 * @param requiredChecks the repo's own check names, required as written:
 *   nothing looks up whether a check has reported under them.
 */
export async function convergeProtectMainRuleset(
  client: RulesetsClient,
  owner: string,
  repo: string,
  defaultBranch: string,
  appBypass: readonly AppBypass[],
  dryRun: boolean,
  requiredChecks: readonly string[] = [],
): Promise<RulesetConvergeResult> {
  const uninstalledApps = appBypass.filter((a) => a.appId === undefined).map((a) => a.slug);

  const rulesets = await client.listRulesets(owner, repo);
  const existingRepoCopy = rulesets.find(
    (r) => r.name === RULESET_NAME && r.source_type !== "Organization",
  );

  // 1. Org ruleset governs → delete repo copy (if any) and defer.
  if (orgRulesetGoverns(rulesets)) {
    if (existingRepoCopy && !dryRun) {
      await client.deleteRuleset(owner, repo, existingRepoCopy.id);
    }
    return {
      outcome: "org-governed",
      ...(uninstalledApps.length > 0 ? { uninstalledApps } : {}),
      reason: existingRepoCopy
        ? "org-level ruleset governs the default branch; deleted the repo-level protect-main copy and deferred"
        : "org-level ruleset governs the default branch; no repo-level copy to delete, deferred",
    };
  }

  // 2. No org ruleset → converge the repo-level copy.
  const desired = buildDesiredRuleset(appBypass, requiredChecks);

  if (!existingRepoCopy) {
    if (dryRun) {
      return {
        outcome: "created",
        ...(uninstalledApps.length > 0 ? { uninstalledApps } : {}),
      };
    }
    const write = await writeWithCodeQualityRetry(desired, (body) =>
      client.createRuleset(owner, repo, body),
    );
    return {
      outcome: "created",
      ...(uninstalledApps.length > 0 ? { uninstalledApps } : {}),
      ...(write.codeQualitySkipped ? { codeQualitySkipped: true } : {}),
    };
  }

  const existing = await client.getRuleset(owner, repo, existingRepoCopy.id);
  // Union the desired bypass actors onto the existing ones so a PUT
  // preserves every actor the repo already had (never a replacement that
  // drops the operator's other bypasses).
  const desiredWithUnion: RulesetBody = {
    ...desired,
    bypass_actors: unionBypassActors(existing.bypass_actors, desired.bypass_actors),
  };
  const { changed: changedFields } = rulesetSemanticDiff(desiredWithUnion, existing, defaultBranch);

  if (changedFields.length === 0) {
    return {
      outcome: "unchanged",
      ...(uninstalledApps.length > 0 ? { uninstalledApps } : {}),
    };
  }

  if (dryRun) {
    return {
      outcome: "updated",
      changedFields,
      ...(uninstalledApps.length > 0 ? { uninstalledApps } : {}),
    };
  }

  const write = await writeWithCodeQualityRetry(desiredWithUnion, (body) =>
    client.updateRuleset(owner, repo, existing.id, body),
  );
  return {
    outcome: "updated",
    changedFields,
    ...(uninstalledApps.length > 0 ? { uninstalledApps } : {}),
    ...(write.codeQualitySkipped ? { codeQualitySkipped: true } : {}),
  };
}

/**
 * Run a create/update write, retrying once without the `code_quality`
 * rule when the first attempt returns a `code_quality`-attributable 422.
 * Returns whether the rule ended up dropped.
 */
async function writeWithCodeQualityRetry(
  body: RulesetBody,
  write: (body: RulesetBody) => Promise<{ kind: "ok" | "code-quality-422" }>,
): Promise<{ codeQualitySkipped: boolean }> {
  const first = await write(body);
  if (first.kind === "ok") {
    return { codeQualitySkipped: false };
  }
  // code-quality-422: retry once with the rule dropped. If the body had
  // no code_quality rule to begin with, this cannot recur — but the
  // client only returns this kind on a code_quality-attributable 422, so
  // a body carrying the rule is the expected case.
  if (!hasCodeQuality(body.rules)) {
    throw new Error(
      "ruleset write returned a code_quality 422 but the desired body has no code_quality rule to drop",
    );
  }
  const retry = await write(withoutCodeQuality(body));
  if (retry.kind === "ok") {
    return { codeQualitySkipped: true };
  }
  throw new Error(
    "ruleset write still returned a code_quality 422 after dropping the code_quality rule",
  );
}

/**
 * The `protect-automerge-branches` body: the shape
 * `assets/protect-automerge-branches-ruleset.json` carries, with `appIds` as
 * its whole bypass list. Each bypasses `always`, since these Apps push to
 * the branches directly rather than through a pull request.
 */
export function buildAutomergeBranchesRuleset(appIds: readonly number[]): RulesetBody {
  const template = JSON.parse(
    readAssetText("protect-automerge-branches-ruleset.json"),
  ) as RulesetBody;
  return {
    ...template,
    bypass_actors: appIds.map((appId) => ({
      actor_id: appId,
      actor_type: "Integration",
      bypass_mode: "always",
    })),
  };
}

/**
 * Whether two rules of one type set the same parameters. An unset option and
 * one that is `false` are the same: the asset leaves an option it does not
 * grant unset, and the server may spell it either way.
 */
function ruleParamsEqual(a: RulesetRule, b: RulesetRule): boolean {
  const keys = new Set([...Object.keys(a.parameters ?? {}), ...Object.keys(b.parameters ?? {})]);
  return [...keys].every((key) =>
    jsonEquals(a.parameters?.[key] ?? false, b.parameters?.[key] ?? false),
  );
}

/**
 * The fields of an existing `protect-automerge-branches` ruleset that differ
 * from the desired body, empty when converged. Every compare is exact, the
 * bypass list included: unlike on `protect-main`, an actor added by hand is
 * drift, because each one is a way onto a branch that merges unreviewed.
 */
function automergeBranchesDiff(desired: RulesetBody, existing: ExistingRuleset): string[] {
  const changed: string[] = [];
  if (existing.target !== desired.target) {
    changed.push("target");
  }
  if (existing.enforcement !== desired.enforcement) {
    changed.push("enforcement");
  }
  for (const list of ["include", "exclude"] as const) {
    const want = new Set(desired.conditions.ref_name[list]);
    if (!setEquals(want, new Set(existing.conditions.ref_name[list]))) {
      changed.push(`conditions.ref_name.${list}`);
    }
  }
  const actors = (body: RulesetBody) => new Set(body.bypass_actors.map(bypassKey));
  if (!setEquals(actors(desired), actors(existing))) {
    changed.push("bypass_actors");
  }
  const rulesMatch =
    setEquals(ruleTypes(desired), ruleTypes(existing)) &&
    existing.rules.every((rule) => {
      const desiredRule = findRule(desired, rule.type);
      return desiredRule !== undefined && ruleParamsEqual(desiredRule, rule);
    });
  if (!rulesMatch) {
    changed.push("rules");
  }
  return changed;
}

/**
 * Converge one repo's `protect-automerge-branches` ruleset: create it when
 * absent, replace it when any field differs, and leave it alone otherwise.
 * It requires no status check, so it needs nothing on the default branch
 * first. An org-level ruleset never stands in for it, since none is known to
 * cover these branches.
 *
 * @param appIds the app_ids of the Apps that may create and push to the
 *   branches. The caller resolves every one: an App left out is locked out.
 * @param dryRun when `true`, decide and report without writing.
 * @throws Error on any failed read or write.
 */
export async function convergeProtectAutomergeBranches(
  client: RulesetsClient,
  owner: string,
  repo: string,
  appIds: readonly number[],
  dryRun: boolean,
): Promise<RulesetConvergeResult> {
  const desired = buildAutomergeBranchesRuleset(appIds);
  const summary = (await client.listRulesets(owner, repo)).find(
    (r) => r.name === AUTOMERGE_RULESET_NAME && r.source_type !== "Organization",
  );

  if (!summary) {
    if (!dryRun) {
      await writeWithCodeQualityRetry(desired, (body) => client.createRuleset(owner, repo, body));
    }
    return { outcome: "created" };
  }

  const existing = await client.getRuleset(owner, repo, summary.id);
  const changedFields = automergeBranchesDiff(desired, existing);
  if (changedFields.length === 0) {
    return { outcome: "unchanged" };
  }
  if (!dryRun) {
    await writeWithCodeQualityRetry(desired, (body) =>
      client.updateRuleset(owner, repo, existing.id, body),
    );
  }
  return { outcome: "updated", changedFields };
}
