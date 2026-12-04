/**
 * The GHAS / repo-security + merge-button settings-convergence step
 * (issue #15). Pure API mutations — no files, no PR. Reads the current
 * state via {@link RepoSettingsClient.readSettings} and writes only
 * what differs, so a converged repo produces no mutation on a repeat
 * sweep but the push-protection-bypass enablement, which has no stable
 * read and is written on every pass.
 *
 * Independent-concern error posture: each setting is converged and
 * reported on its own. A 422 entitlement error on a write is
 * report-and-skip and does not stop the remaining settings for that
 * repo. A 422 enabling Code Security is the exception to report-and-skip:
 * it reports the setting `failed`, which the sweep records as the repo's
 * failure, and the remaining settings still converge.
 * Only an *unexpected* error (a thrown network/parse error, or an unexpected
 * non-ok/non-422 status from a write) propagates, so the sweep's
 * per-repo try/catch can record that repo as `failed`.
 */
import { PROPERTY_NAMES } from "../github/properties.js";
import type { RepoSettingsClient } from "../github/settings.js";

/**
 * One setting's outcome for a single repo. `failed` is a write GitHub
 * rejected that the sweep records as the repo's failure without
 * throwing, so the repo's other settings still converge.
 */
export type SettingOutcome = "changed" | "already-converged" | "skipped" | "failed";

/** Per-setting result, keyed by a short human-readable name. */
export interface SettingResult {
  readonly setting: string;
  readonly outcome: SettingOutcome;
  /** Why it was skipped (entitlement 422, unavailable endpoint, etc) or failed. */
  readonly reason?: string;
}

/**
 * A repo's resolved `gh-repo-config-private-code-security` value: whether
 * the sweep enables Code Security on it when it is private.
 */
export type PrivateCodeSecurity = "enable" | "leave-as-is";

/** Full result of converging one repo's GHAS + merge-button settings. */
export interface GhasConvergeResult {
  readonly results: readonly SettingResult[];
  /** `true` when the repo's visibility is `private` or `internal`. */
  readonly privateRepo: boolean;
  /**
   * `true` when the repo's property is `enable` and Code Security is on:
   * already, or turned on by this run. `false` under a dry run that would
   * turn it on, since nothing was written.
   */
  readonly codeSecurityEnabled: boolean;
  /**
   * `true` when this run turned Code Security on: it was off when read,
   * and the enabling write succeeded. Never `true` under a dry run.
   */
  readonly codeSecurityEnabledThisPass: boolean;
  /**
   * `true` when every setting was already-converged — i.e. no
   * drift-correcting write was needed. These results do not gate it:
   * the push-protection-bypass enablement, since GitHub exposes no
   * stable per-repo `GET` for its current state, so that one call is
   * always attempted best-effort on every converge pass and always
   * reports `changed` on success; private
   * vulnerability reporting's `skipped` on a repo that is not public,
   * where GitHub does not offer it; and Code Security's `skipped` under
   * `leave-as-is`.
   */
  readonly noop: boolean;
}

const SETTING_NAMES = {
  vulnerabilityAlerts: "vulnerability-alerts",
  automatedSecurityFixes: "automated-security-fixes",
  secretScanning: "secret-scanning",
  secretScanningPushProtection: "secret-scanning-push-protection",
  pushProtectionBypass: "push-protection-delegated-bypass",
  privateVulnerabilityReporting: "private-vulnerability-reporting",
  codeSecurity: "code-security",
  mergeButton: "merge-button-settings",
} as const;

/**
 * Converge one repo's GHAS / repo-security toggles and merge-button /
 * PR-hygiene settings.
 *
 * @param client the settings client (already authenticated).
 * @param owner the target repo's owner (org/user).
 * @param repo the target repo's name (without owner).
 * @param dryRun when `true`, decide and report diffs without writing.
 * @param privateCodeSecurity the repo's resolved
 *   `gh-repo-config-private-code-security`; consulted on a private repo
 *   only.
 */
export async function convergeGhasSettings(
  client: RepoSettingsClient,
  owner: string,
  repo: string,
  dryRun: boolean,
  privateCodeSecurity: PrivateCodeSecurity = "leave-as-is",
): Promise<GhasConvergeResult> {
  const current = await client.readSettings(owner, repo);
  // Both visibility-dependent arms below classify the repo from
  // `visibility` alone; an unrecognized one is neither public nor private.
  const privateRepo = current.visibility === "private" || current.visibility === "internal";
  const results: SettingResult[] = [];
  // Results that report a setting the repo cannot carry, or the sweep is
  // told to leave, rather than drift, so they never make a converged
  // repo's `noop` false.
  const noopExempt = new Set<SettingResult>();

  // Dependabot alerts.
  if (current.vulnerabilityAlertsEnabled) {
    results.push({ setting: SETTING_NAMES.vulnerabilityAlerts, outcome: "already-converged" });
  } else if (dryRun) {
    results.push({ setting: SETTING_NAMES.vulnerabilityAlerts, outcome: "changed" });
  } else {
    const res = await client.enableVulnerabilityAlerts(owner, repo);
    results.push(outcomeFromResponse(SETTING_NAMES.vulnerabilityAlerts, res));
  }

  // Dependabot security updates (enablement only).
  if (current.automatedSecurityFixesEnabled) {
    results.push({ setting: SETTING_NAMES.automatedSecurityFixes, outcome: "already-converged" });
  } else if (dryRun) {
    results.push({ setting: SETTING_NAMES.automatedSecurityFixes, outcome: "changed" });
  } else {
    const res = await client.enableAutomatedSecurityFixes(owner, repo);
    results.push(outcomeFromResponse(SETTING_NAMES.automatedSecurityFixes, res));
  }

  // Private vulnerability reporting — GitHub offers it on public repos
  // only, so any other visibility is neither read nor written. It is
  // only ever enabled: a repo that goes private needs nothing undone.
  if (current.visibility !== "public") {
    const skip: SettingResult = {
      setting: SETTING_NAMES.privateVulnerabilityReporting,
      outcome: "skipped",
      reason: `not offered on a ${current.visibility ?? "non-public"} repo`,
    };
    results.push(skip);
    noopExempt.add(skip);
  } else if (current.privateVulnerabilityReportingEnabled) {
    results.push({
      setting: SETTING_NAMES.privateVulnerabilityReporting,
      outcome: "already-converged",
    });
  } else if (dryRun) {
    results.push({ setting: SETTING_NAMES.privateVulnerabilityReporting, outcome: "changed" });
  } else {
    const res = await client.enablePrivateVulnerabilityReporting(owner, repo);
    results.push(outcomeFromResponse(SETTING_NAMES.privateVulnerabilityReporting, res));
  }

  // Code Security — converged on a private repo only, where it is billed
  // per active committer, so each repo's property value decides. Any other
  // repo gets no result for it.
  if (privateRepo) {
    if (privateCodeSecurity !== "enable") {
      const skip: SettingResult = {
        setting: SETTING_NAMES.codeSecurity,
        outcome: "skipped",
        reason: `${PROPERTY_NAMES.privateCodeSecurity} is leave-as-is`,
      };
      results.push(skip);
      noopExempt.add(skip);
    } else if (current.codeSecurity === "enabled") {
      results.push({ setting: SETTING_NAMES.codeSecurity, outcome: "already-converged" });
    } else if (dryRun) {
      results.push({ setting: SETTING_NAMES.codeSecurity, outcome: "changed" });
    } else {
      const res = await client.enableCodeSecurity(owner, repo);
      if (res.status === 422) {
        // Unlike the entitlement 422 on the other settings, this is a
        // failure: the repo's property asks for Code Security, and
        // without it default setup cannot converge.
        results.push({
          setting: SETTING_NAMES.codeSecurity,
          outcome: "failed",
          reason: `enabling Code Security was rejected (${res.status})`,
        });
      } else {
        results.push(outcomeFromResponse(SETTING_NAMES.codeSecurity, res));
      }
    }
  }

  // Secret scanning + push protection — PATCH only the sub-keys that
  // differ from the current security_and_analysis block.
  const secretScanningPatch: {
    secretScanning?: boolean;
    secretScanningPushProtection?: boolean;
  } = {};
  if (current.secretScanning !== "enabled") {
    secretScanningPatch.secretScanning = true;
  }
  if (current.secretScanningPushProtection !== "enabled") {
    secretScanningPatch.secretScanningPushProtection = true;
  }
  if (Object.keys(secretScanningPatch).length === 0) {
    results.push({ setting: SETTING_NAMES.secretScanning, outcome: "already-converged" });
    results.push({
      setting: SETTING_NAMES.secretScanningPushProtection,
      outcome: "already-converged",
    });
  } else if (dryRun) {
    if (secretScanningPatch.secretScanning !== undefined) {
      results.push({ setting: SETTING_NAMES.secretScanning, outcome: "changed" });
    } else {
      results.push({ setting: SETTING_NAMES.secretScanning, outcome: "already-converged" });
    }
    if (secretScanningPatch.secretScanningPushProtection !== undefined) {
      results.push({
        setting: SETTING_NAMES.secretScanningPushProtection,
        outcome: "changed",
      });
    } else {
      results.push({
        setting: SETTING_NAMES.secretScanningPushProtection,
        outcome: "already-converged",
      });
    }
  } else {
    const res = await client.patchSecurityAndAnalysis(owner, repo, secretScanningPatch);
    const outcome = outcomeFromResponse("secret-scanning-and-push-protection", res);
    if (secretScanningPatch.secretScanning !== undefined) {
      results.push({ ...outcome, setting: SETTING_NAMES.secretScanning });
    } else {
      results.push({ setting: SETTING_NAMES.secretScanning, outcome: "already-converged" });
    }
    if (secretScanningPatch.secretScanningPushProtection !== undefined) {
      results.push({ ...outcome, setting: SETTING_NAMES.secretScanningPushProtection });
    } else {
      results.push({
        setting: SETTING_NAMES.secretScanningPushProtection,
        outcome: "already-converged",
      });
    }
  }

  // Push-protection bypass lockdown — best-effort, never a hard
  // failure: attempt the delegated-bypass enablement and surface the
  // residual manual step honestly rather than inventing a stable
  // "nobody" toggle.
  if (dryRun) {
    results.push({ setting: SETTING_NAMES.pushProtectionBypass, outcome: "changed" });
  } else {
    const res = await client.enableSecretScanningDelegatedBypass(owner, repo);
    if (res.ok) {
      results.push({ setting: SETTING_NAMES.pushProtectionBypass, outcome: "changed" });
    } else {
      results.push({
        setting: SETTING_NAMES.pushProtectionBypass,
        outcome: "skipped",
        reason:
          `delegated bypass enablement unavailable (${res.status}) — configure ` +
          `"who can bypass" = nobody in the repo's Code security settings ` +
          "(no stable public REST toggle)",
      });
    }
  }

  // Merge button / PR-hygiene settings.
  const mergeButtonPatch: {
    allowMergeCommit?: boolean;
    allowSquashMerge?: boolean;
    allowRebaseMerge?: boolean;
    allowAutoMerge?: boolean;
    deleteBranchOnMerge?: boolean;
  } = {};
  if (!current.allowMergeCommit) {
    mergeButtonPatch.allowMergeCommit = true;
  }
  if (current.allowSquashMerge) {
    mergeButtonPatch.allowSquashMerge = false;
  }
  if (current.allowRebaseMerge) {
    mergeButtonPatch.allowRebaseMerge = false;
  }
  if (!current.allowAutoMerge) {
    mergeButtonPatch.allowAutoMerge = true;
  }
  if (!current.deleteBranchOnMerge) {
    mergeButtonPatch.deleteBranchOnMerge = true;
  }
  if (Object.keys(mergeButtonPatch).length === 0) {
    results.push({ setting: SETTING_NAMES.mergeButton, outcome: "already-converged" });
  } else if (dryRun) {
    results.push({ setting: SETTING_NAMES.mergeButton, outcome: "changed" });
  } else {
    const res = await client.patchMergeButtonSettings(owner, repo, mergeButtonPatch);
    results.push(outcomeFromResponse(SETTING_NAMES.mergeButton, res));
  }

  // The push-protection-bypass setting is excluded from the `noop`
  // calculation: it is always attempted best-effort (no stable read of
  // its current state exists) and always reports `changed` on success,
  // so including it would make `noop` false on every single converge
  // pass, defeating its purpose as "nothing else needed correcting." So
  // are the results in `noopExempt`.
  const noopEligible = results.filter(
    (r) => r.setting !== SETTING_NAMES.pushProtectionBypass && !noopExempt.has(r),
  );
  const codeSecurityOutcome = results.find(
    (r) => r.setting === SETTING_NAMES.codeSecurity,
  )?.outcome;
  const codeSecurityEnabledThisPass = codeSecurityOutcome === "changed" && !dryRun;
  return {
    results,
    privateRepo,
    codeSecurityEnabled: codeSecurityOutcome === "already-converged" || codeSecurityEnabledThisPass,
    codeSecurityEnabledThisPass,
    noop: noopEligible.every((r) => r.outcome === "already-converged"),
  };
}

/**
 * Map a write response to a {@link SettingResult}'s outcome/reason.
 *
 * - 2xx -> `changed`.
 * - 422 -> `skipped` (entitlement — GHAS features unavailable on an
 *   unentitled private repo). Not a sweep failure.
 * - any other non-ok -> throws, so the caller's per-repo try/catch (in
 *   `sweep.ts`) records this repo as `failed` rather than silently
 *   swallowing an unexpected error.
 */
function outcomeFromResponse(setting: string, res: Response): SettingResult {
  if (res.ok) {
    return { setting, outcome: "changed" };
  }
  if (res.status === 422) {
    return {
      setting,
      outcome: "skipped",
      reason: `entitlement required (422) — feature unavailable on this repo`,
    };
  }
  throw new Error(`Failed to write ${setting}: ${res.status} ${res.statusText}`);
}
