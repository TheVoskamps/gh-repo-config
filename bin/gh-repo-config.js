#!/usr/bin/env node
// CLI entry point, built from src/ (see package.json "bin").
//
// Subcommands:
//   version  — print the converger's current version (slice 1, #12).
//   sweep    — run the selection-loop sweep over an org, reading the
//              org custom properties that drive it, applying the
//              precedence table + version, config-hash, settings-hash
//              and `dependabot.yml` skip, converging each due repo's files,
//              GHAS/merge-button settings, do-not-merge label and
//              rulesets, stamping processed repos, merging the
//              converger's own green open PRs, and deleting the stale CodeQL
//              configurations of every managed repo whose settings
//              file and file list were read. Reads config from
//              the environment (GH_REPO_CONFIG_ORG, GH_REPO_CONFIG_TOKEN,
//              GH_REPO_CONFIG_APP_SLUG, GH_REPO_CONFIG_FILE — the
//              per-org config file — optional
//              GH_REPO_CONFIG_DRY_RUN and optional
//              GH_REPO_CONFIG_SWEEPER_REPO, the
//              owner/repo the sweep runs from); intended to be invoked by
//              the sweep workflow, which mints the App installation
//              token.
//   preflight — check the converger App installation's granted
//              permissions against what the sweep needs, exiting
//              non-zero with the shortfall, or the failed read, on
//              stderr. Reads GH_REPO_CONFIG_ORG, GH_REPO_CONFIG_APP_SLUG,
//              GH_REPO_CONFIG_INSTALLATION_ID, GH_REPO_CONFIG_APP_CLIENT_ID,
//              GH_REPO_CONFIG_APP_PRIVATE_KEY and optional GITHUB_API_URL;
//              run by the sweep workflow between the token mint and the
//              sweep.
import {
  AUTOMERGE_RULESET_NAME,
  CURRENT_VERSION,
  RULESET_NAME,
  describeConvergeResult,
  describeDefaultModeProvenanceFailure,
  describeLabelResult,
  describePrivateCodeSecurityProvenanceFailure,
  describeStaleConfigurations,
  runPreflightFromEnv,
  runSweepFromEnv,
} from "../dist/index.js";

const [, , command] = process.argv;

switch (command) {
  case "version":
  case undefined:
    console.log(CURRENT_VERSION);
    break;
  case "sweep":
    try {
      const report = await runSweepFromEnv();
      // `awaitingChecks` holds every PR the merge pass settled as staying
      // open. A held one waits for a person rather than for a check, so the
      // summary counts the two apart instead of calling them all "awaiting
      // checks". A dry run counts the PRs the real run would open and leave
      // open among them. The PRs it cannot tell the merge of are in
      // `mergeUnknown` instead, and are counted apart from both.
      const opensMerged = report.wouldOpen.filter((a) => a.outcome === "merged");
      const opensLeft = report.wouldOpen.filter((a) => a.outcome !== "merged");
      const left = [...report.awaitingChecks, ...opensLeft];
      const held = left.filter((a) => a.outcome === "awaiting-human");
      const cleanupWarnings = report.staleConfigurationsResults.filter(
        ({ result }) => result.warning !== undefined,
      );
      // A dry run counts the stamps and merges the real run would make.
      const stamped = report.dryRun ? report.converged : report.stamped;
      const mergedCount = report.merged.length + opensMerged.length;
      console.log(
        `Sweep complete: ${stamped.length} stamped, ` +
          `${report.skippedCurrent} up-to-date, ` +
          `${report.skippedUnmanaged} unmanaged, ` +
          `${report.failed.length} failed, ` +
          `${mergedCount} PR(s) merged, ` +
          `${left.length - held.length} PR(s) awaiting checks, ` +
          `${held.length} PR(s) held for a human, ` +
          (report.dryRun
            ? `${report.mergeUnknown.length} PR(s) not yet known to merge or not, `
            : "") +
          `${report.rulesetDeferred.length} ruleset(s) deferred, ` +
          `${cleanupWarnings.length} stale CodeQL deletion warning(s)` +
          (report.dryRun ? " (dry-run, no stamps or merges written)" : ""),
      );
      for (const { repo, result } of report.convergeResults) {
        console.log(`  ${repo}: ${describeConvergeResult(result, report.dryRun)}`);
      }
      // GHAS / merge-button settings-convergence outcome (issue #15) —
      // changed vs. already-converged vs. skipped-or-failed-and-why, per
      // repo.
      for (const { repo, result } of report.ghasResults) {
        if (result.noop) {
          console.log(`  ${repo}: settings already converged`);
          continue;
        }
        for (const setting of result.results) {
          if (setting.outcome === "changed") {
            console.log(`  ${repo}: ${setting.setting} changed`);
          } else if (setting.outcome === "skipped" || setting.outcome === "failed") {
            console.log(`  ${repo}: ${setting.setting} ${setting.outcome} — ${setting.reason}`);
          }
        }
      }
      // CodeQL default-setup convergence outcome.
      for (const { repo, result } of report.defaultSetupResults) {
        if (result.outcome !== "already-converged") {
          console.log(
            `  ${repo}: default-setup ${result.outcome}${result.reason ? ` — ${result.reason}` : ""}`,
          );
        }
      }
      // The stale `/language:*` CodeQL configuration deletion, which runs on
      // every managed repo whose settings file and file list were read, so a
      // repo it found nothing on gets no line. A warning never affects the exit code.
      for (const { repo, result } of report.staleConfigurationsResults) {
        if (
          result.deleted.length > 0 ||
          result.skipped !== undefined ||
          result.warning !== undefined
        ) {
          console.log(`  ${repo}: ${describeStaleConfigurations(result, report.dryRun)}`);
        }
      }
      // The repos whose do-not-merge label the sweep created, or in a dry
      // run would.
      for (const { repo, result } of report.labelResults) {
        if (result.outcome === "created") {
          console.log(`  ${repo}: ${describeLabelResult(result, report.dryRun)}`);
        }
      }
      // Ruleset convergence outcomes, one line per ruleset the sweep
      // converged on the repo.
      for (const { name, repo, result } of [
        ...report.automergeRulesetResults.map((r) => ({ name: AUTOMERGE_RULESET_NAME, ...r })),
        ...report.rulesetResults.map((r) => ({ name: RULESET_NAME, ...r })),
      ]) {
        const extra = [];
        if (result.changedFields && result.changedFields.length > 0) {
          extra.push(`changed: ${result.changedFields.join(", ")}`);
        }
        if (result.codeQualitySkipped) extra.push("code quality skipped (rule type not available)");
        if (result.uninstalledApps && result.uninstalledApps.length > 0) {
          extra.push(`uninstalled bypass App(s): ${result.uninstalledApps.join(", ")}`);
        }
        console.log(
          `  ${repo}: ${name} ruleset ${result.outcome}` +
            (extra.length > 0 ? ` (${extra.join("; ")})` : ""),
        );
      }
      for (const repo of report.rulesetDeferred) {
        console.log(
          `  ${repo}: protect-main ruleset deferred — file PR not yet merged, ` +
            `or another converger PR merged this tick (retry next tick)`,
        );
      }
      for (const repo of report.rulesetUnknown) {
        console.log(
          `  ${repo}: whether the protect-main ruleset is converged and the repo stamped ` +
            `is not known yet — it turns on whether a converger PR merges`,
        );
      }
      // The sweep ran its full tick either way — every repo decided and
      // converged as usual. An unprovisioned selection default only
      // changes what is reported and what is exited with, alongside the
      // failed-repos exit path below. An unprovisioned Code Security
      // default also leaves the private repos with no value of their own
      // unstamped.
      let failure = false;
      for (const provenanceFailure of [
        describeDefaultModeProvenanceFailure(report),
        describePrivateCodeSecurityProvenanceFailure(report),
      ]) {
        if (provenanceFailure) {
          console.error(provenanceFailure);
          failure = true;
        }
      }
      if (report.failed.length > 0) {
        console.error(
          `Sweep had ${report.failed.length} failed repo(s): ${report.failed.join(", ")}`,
        );
        failure = true;
      }
      if (failure) {
        process.exit(1);
      }
    } catch (err) {
      console.error(`Sweep failed: ${err instanceof Error ? err.message : err}`);
      process.exit(1);
    }
    break;
  case "preflight":
    try {
      const shortfall = await runPreflightFromEnv();
      if (shortfall) {
        console.error(shortfall);
        process.exit(1);
      }
    } catch (err) {
      console.error(`Preflight failed: ${err instanceof Error ? err.message : err}`);
      process.exit(1);
    }
    break;
  default:
    console.error(`Unknown command: ${command}`);
    console.error("Usage: gh-repo-config [version|sweep|preflight]");
    process.exit(1);
}
