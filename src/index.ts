/**
 * Public entry point for the converger package.
 *
 * Slice 1 (issue #12) exposed a readable "current version." Slice 2
 * (issue #13) added the selection-loop walking skeleton: the sweep
 * that reads the selection/stamp org custom properties, applies
 * the precedence table + version, config-hash, settings-hash and
 * `dependabot.yml` skip, and stamps processed repos.
 * Slice 3 (issue #14) adds the real convergence pipeline
 * (`src/converge/`): rendering `dependabot.yml` plus the gate/guard
 * workflows and scripts from `assets/`, and writing them via the
 * git-data API (`src/github/contents.ts`). Slice (issue #15) adds the
 * GHAS / repo-security and merge-button settings convergence step
 * (`src/converge/ghas.ts`, `src/github/settings.ts`) — pure API
 * mutations, no files, no PR. Slice (issue #16, absorbing #17)
 * completes the protection convergence: the CodeQL payload set
 * (`src/converge/files.ts`, rendered through the #14 pipeline), the
 * server-side CodeQL default-setup off (`src/converge/default-setup.ts`,
 * `src/github/code-scanning.ts`), and the `protect-main` ruleset
 * (`src/converge/ruleset.ts`, `src/github/rulesets.ts`) — the latter two
 * pure API mutations, with the ruleset asserted only after the repo's
 * file convergence has reached the default branch (the ordering gate
 * in `src/sweep.ts`). The `protect-automerge-branches` ruleset, converged
 * by the same two modules, waits for nothing.
 */
export { CURRENT_VERSION, PACKAGE_NAME } from "./version.js";

export {
  resolveManaged,
  normalizeMode,
  normalizeDefaultMode,
  type SelectionMode,
  type DefaultMode,
} from "./config/selection.js";

export {
  parseOrgConfig,
  readOrgConfig,
  assertVersionPinSatisfied,
  parseSweeperRepo,
  SWEEPER_UPDATE_POLICIES,
  DEFAULT_SWEEPER_UPDATE_POLICY,
  type AppIdentity,
  type OrgConfig,
  type OrgConfigWarningSink,
  type SweeperUpdatePolicy,
} from "./config/org-config.js";

export {
  parseRepoConfig,
  readRepoConfig,
  REPO_CONFIG_PATH,
  type RepoConfig,
  type RepoConfigRead,
} from "./config/repo-config.js";

export { isBehind } from "./version-compare.js";

export {
  decideRepo,
  decideRepoFromRaw,
  formatStamp,
  type RepoAction,
  type RepoDecision,
  type RepoProperties,
} from "./stamp/decide.js";

export {
  OrgPropertiesClient,
  PartialStampError,
  PROPERTY_NAMES,
  MAX_REPOS_PER_BATCH,
  type DefaultModeProvenance,
  type DefaultModeRead,
  type OrgPropertiesClientOptions,
  type RepoPropertyValues,
} from "./github/properties.js";

export {
  MERGEABILITY_RETRY_DELAYS_MS,
  MergeClient,
  type MergeClientOptions,
  type TestMergeResult,
  type OpenPullRequest,
  type CheckState,
  type RequiredCheckResult,
  type MergeOutcome,
  type MergeAttemptResult,
  type NewCommitResult,
  type EvaluateAndMergeOptions,
} from "./github/merge.js";

export {
  runSweep,
  runSweepFromEnv,
  describeDefaultModeProvenanceFailure,
  describePrivateCodeSecurityProvenanceFailure,
  describeStaleConfigurations,
  describeConvergeResult,
  describeLabelResult,
  type SweepReport,
  type SweepRepoResult,
  type SweepConvergeResult,
  type SweepGhasResult,
  type SweepDefaultSetupResult,
  type SweepStaleConfigurationsResult,
  type SweepLabelResult,
  type SweepRulesetResult,
  type SweepWouldOpenResult,
  type SweepOptions,
} from "./sweep.js";

export {
  ContentsClient,
  FILE_MODE,
  GITLINK_MODE,
  type ContentsClientOptions,
  type TreeFile,
  type ExistingEntry,
  type RepoInfo,
  type CommitInfo,
  type BranchCommit,
  type PullRequestResult,
  type OpenPullRequestRef,
} from "./github/contents.js";

export {
  renderTemplate,
  renderDependabotYml,
  renderPrAutomationTemplate,
  renderAutoRebaseSchedule,
  renderSweepSchedule,
  assertNoUnresolvedTokens,
  unresolvedTokenWitness,
  renderNamedGroupsBlock,
  assertDependabotIgnore,
  assertDependabotCooldownExclude,
  assertAdditionalDependabotGroups,
  prAutomationIdentityTokens,
  presentEcosystems,
  DEPENDABOT_ECOSYSTEMS,
  DEPENDABOT_REGISTRY_ECOSYSTEMS,
  DEFAULT_NAMED_DEPENDABOT_GROUPS,
  DEFAULT_PR_AUTOMATION_IDENTITY,
  DO_NOT_MERGE_LABEL,
  NAMED_DEPENDABOT_GROUPS,
  PR_AUTOMATION_CONSTANTS,
  REPO_CONTEXT_TOKENS,
  UNRESOLVED_TOKEN_PATTERN,
  type NamedDependabotGroups,
  type DependabotRegistries,
  type OrgRenderOptions,
  type PrAutomationIdentity,
  type RepoContext,
} from "./converge/render.js";

export {
  buildDesiredFiles,
  COMMUNITY_FILE_PATHS,
  SWEEPER_WORKFLOW_PATH,
  sweeperHumanApprovalPaths,
  sweeperPolicyReleasesHold,
  type DesiredFile,
  type DesiredFilesOptions,
  type SweeperOptions,
  type CommunityFileContent,
} from "./converge/files.js";

export { readOrgCommunityFiles, COMMUNITY_SOURCE_REPO } from "./converge/community.js";

export { ASSETS_DIR, readAssetText } from "./converge/assets.js";

export { reconcilePins, type TagCommitLookup } from "./converge/pin-reconcile.js";

export {
  convergeRepoFiles,
  dependabotYmlIsCurrent,
  CONVERGE_BRANCH,
  type ConvergeOptions,
  type ConvergeResult,
} from "./converge/writer.js";

export {
  RepoSettingsClient,
  type RepoSettingsClientOptions,
  type RepoSecuritySettings,
  type SecurityAnalysisStatus,
} from "./github/settings.js";

export {
  convergeGhasSettings,
  type GhasConvergeResult,
  type PrivateCodeSecurity,
  type SettingResult,
  type SettingOutcome,
} from "./converge/ghas.js";

export {
  CodeScanningClient,
  type CodeScanningClientOptions,
  type DefaultSetupState,
  type DefaultSetupStatus,
  type DefaultSetupReadResult,
  type CodeScanningAnalysis,
  type AnalysesListResult,
  type AnalysisDeleteResult,
  type DefaultBranchFile,
} from "./github/code-scanning.js";

export {
  convergeDefaultSetup,
  deleteStaleConfigurations,
  STALE_CATEGORY_PREFIX,
  CODE_SECURITY_ENABLE_RETRY_DELAYS_MS,
  type DefaultSetupOptions,
  type DefaultSetupOutcome,
  type DefaultSetupConvergeResult,
  type PreviewedMerge,
  type StaleConfigurationsOptions,
  type StaleConfigurationsResult,
} from "./converge/default-setup.js";

export {
  LabelsClient,
  convergeDoNotMergeLabel,
  type LabelsClientOptions,
  type NewLabel,
  type LabelConvergeResult,
} from "./github/labels.js";

export {
  RulesetsClient,
  type RulesetsClientOptions,
  type RulesetSummary,
  type RulesetBody,
  type ExistingRuleset,
  type BypassActor,
  type RulesetRule,
  type RefNameCondition,
  type RulesetWriteResult,
  type InstallationInfo,
} from "./github/rulesets.js";

export {
  convergeProtectMainRuleset,
  convergeProtectAutomergeBranches,
  buildAutomergeBranchesRuleset,
  buildDesiredRuleset,
  unionBypassActors,
  orgRulesetGoverns,
  rulesetSemanticDiff,
  RULESET_NAME,
  AUTOMERGE_RULESET_NAME,
  type AppBypass,
  type RulesetOutcome,
  type RulesetConvergeResult,
  type RulesetSemanticDiffResult,
} from "./converge/ruleset.js";

export {
  findMissingPermissions,
  assertPrAutomationPermissions,
  assertConvergerIdentity,
  requireAppId,
  PR_AUTOMATION_REQUIRED_PERMISSIONS,
  type MissingPermission,
  type PermissionLevel,
} from "./converge/app-permissions.js";

export {
  runPreflightFromEnv,
  checkConvergerPermissions,
  readInstallationPermissions,
  signAppJwt,
  CONVERGER_REQUIRED_PERMISSIONS,
  type ConvergerPermission,
  type InstallationReadOptions,
} from "./github/preflight.js";
