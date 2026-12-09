#!/usr/bin/env node
// CLI entry point, built from src/ (see package.json "bin").
//
// Subcommands:
//   version  — print the converger's current version (slice 1, #12).
//   sweep    — run the selection-loop sweep over an org, reading the
//              org custom properties that drive it, applying the
//              precedence table + version and config-hash skip,
//              converging each due repo's files (#14) and
//              GHAS/merge-button settings (#15),
//              stamping processed repos (slice 2, #13), and merging the
//              converger's own green open PRs (#24). Reads config from
//              the environment (GH_REPO_CONFIG_ORG, GH_REPO_CONFIG_TOKEN,
//              GH_REPO_CONFIG_APP_SLUG, optional GH_REPO_CONFIG_DRY_RUN,
//              optional GH_REPO_CONFIG_FILE — the per-org config file
//              (#91) — and optional GH_REPO_CONFIG_SWEEPER_REPO, the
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
  CURRENT_VERSION,
  describeDefaultModeProvenanceFailure,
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
      // `awaitingChecks` is one bucket of every PR the merge pass left
      // open, and a held one waits for a person rather than for a check
      // (issue #92) — so the summary counts the two apart instead of
      // calling them all "awaiting checks".
      const held = report.awaitingChecks.filter((a) => a.outcome === "awaiting-human");
      console.log(
        `Sweep complete: ${report.stamped.length} stamped, ` +
          `${report.skippedCurrent} up-to-date, ` +
          `${report.skippedUnmanaged} unmanaged, ` +
          `${report.failed.length} failed, ` +
          `${report.merged.length} PR(s) merged, ` +
          `${report.awaitingChecks.length - held.length} PR(s) awaiting checks, ` +
          `${held.length} PR(s) held for a human, ` +
          `${report.rulesetDeferred.length} ruleset(s) deferred, ` +
          `${report.staleConfigurationsUnfinished.length} stale CodeQL deletion(s) unfinished` +
          (report.dryRun ? " (dry-run, no stamps or merges written)" : ""),
      );
      for (const { repo, result } of report.convergeResults) {
        if (result.noop) {
          console.log(`  ${repo}: no diff, no PR`);
        } else if (result.pullRequest) {
          console.log(
            `  ${repo}: PR #${result.pullRequest.number} ` +
              `${
                result.pullRequest.unchanged
                  ? "unchanged"
                  : result.pullRequest.updated
                    ? "updated"
                    : "opened"
              } ` +
              `(${result.pullRequest.url})`,
          );
        } else {
          console.log(`  ${repo}: ${result.changed.length} file(s) would change (dry-run, no PR)`);
        }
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
      // CodeQL default-setup convergence outcome, and the stale
      // `/language:*` configurations it deleted, or in a dry run would.
      for (const { repo, result } of report.defaultSetupResults) {
        if (result.outcome !== "already-converged") {
          console.log(
            `  ${repo}: default-setup ${result.outcome}${result.reason ? ` — ${result.reason}` : ""}`,
          );
        }
        if (result.outcome !== "skipped" && result.outcome !== "failed") {
          console.log(`  ${repo}: ${describeStaleConfigurations(result, report.dryRun)}`);
        }
      }
      // protect-main ruleset convergence outcome (issue #16).
      for (const { repo, result } of report.rulesetResults) {
        const extra = [];
        if (result.changedFields && result.changedFields.length > 0) {
          extra.push(`changed: ${result.changedFields.join(", ")}`);
        }
        if (result.codeQualitySkipped) extra.push("code quality skipped (rule type not available)");
        if (result.uninstalledApps && result.uninstalledApps.length > 0) {
          extra.push(`uninstalled bypass App(s): ${result.uninstalledApps.join(", ")}`);
        }
        console.log(
          `  ${repo}: protect-main ruleset ${result.outcome}` +
            (extra.length > 0 ? ` (${extra.join("; ")})` : ""),
        );
      }
      for (const repo of report.rulesetDeferred) {
        console.log(
          `  ${repo}: protect-main ruleset deferred — file PR not yet merged (retry next tick)`,
        );
      }
      for (const repo of report.staleConfigurationsUnfinished) {
        console.log(
          `  ${repo}: stale CodeQL deletion unfinished — an analysis is still deletable ` +
            `after its deletion (retry next tick)`,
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
